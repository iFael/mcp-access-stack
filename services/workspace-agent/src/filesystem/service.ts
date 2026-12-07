import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  abortSignalError,
  AppError,
  type ListFilesInput,
  type ListFilesResult,
  type ListWorkspaceRootsResult,
  type PatchFileInput,
  type PatchFileResult,
  type ReadFileInput,
  type ReadFileResult,
  type ReadBinaryFileInput,
  type ReadBinaryFileResult,
  type SearchFilesInput,
  type SearchFilesResult,
  type WriteFileInput,
  type WriteFileResult,
  type DeleteFileInput,
  type DeleteFileResult,
} from "@vs-code-gpt/shared";
import type { ResolvedWorkspace } from "../internal-types.js";
import { collectAuthorizedFiles, listAuthorizedWorkspaceRoots } from "./discovery.js";
import { searchAuthorizedFiles } from "./search.js";
import { PathSecurity, toNativeAbsolute } from "../path-security.js";
import { deleteWindowsFile } from "./windows-delete.js";
import {
  atomicWriteBuffer,
  countOccurrences,
  detectLineEnding,
  encodeTextPreservingFormat,
  hashBuffer,
  normalizeReplacementLineEndings,
  readTextFile,
  readStableBuffer,
  hashStableFile,
  withFileMutation,
} from "./text-file.js";

export class FileService {
  constructor(
    private readonly openReadHandle: (target: string) => Promise<FileHandle> =
      (target) => open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
    private readonly openStageDirectory: (target: string) => Promise<FileHandle> =
      (target) => open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  ) {}

  async listFiles(
    workspace: ResolvedWorkspace,
    input: ListFilesInput,
    signal?: AbortSignal,
  ): Promise<ListFilesResult> {
    const security = new PathSecurity(workspace);
    const collected = await collectAuthorizedFiles(workspace, security, input, signal);
    return {
      files: collected.files.map(({ logicalPath }) => logicalPath),
      truncated: collected.truncated,
    };
  }

  async listWorkspaceRoots(
    workspace: ResolvedWorkspace,
    signal?: AbortSignal,
  ): Promise<ListWorkspaceRootsResult> {
    const security = new PathSecurity(workspace);
    return listAuthorizedWorkspaceRoots(workspace, security, signal);
  }

  async readFile(
    workspace: ResolvedWorkspace,
    input: ReadFileInput,
  ): Promise<ReadFileResult> {
    const security = new PathSecurity(workspace);
    const authorized = await security.authorizeExistingFileRead(input.path, "read_file");
    const contents = await readTextFile(authorized.canonicalPath);
    const lines = contents.text.split(/\r?\n/);
    const startLine = input.startLine ?? 1;
    const requestedEndLine = input.endLine ?? lines.length;
    const endLine = Math.min(requestedEndLine, lines.length);
    const selected = startLine > lines.length ? "" : lines.slice(startLine - 1, endLine).join("\n");

    return {
      path: authorized.logicalPath,
      content: selected,
      startLine,
      endLine: startLine > lines.length ? startLine - 1 : endLine,
      totalLines: lines.length,
      sizeBytes: contents.sizeBytes,
      sha256: contents.sha256,
      encoding: contents.encoding,
      lineEnding: contents.lineEnding,
    };
  }

  async readBinaryFile(
    workspace: ResolvedWorkspace,
    input: ReadBinaryFileInput,
  ): Promise<ReadBinaryFileResult> {
    const security = new PathSecurity(workspace);
    const authorized = await security.authorizeExisting(input.path, "file");
    const contents = await readFile(authorized.canonicalPath);
    if (contents.byteLength > workspace.limits.maxFileBytes) {
      throw new AppError(
        "LIMIT_EXCEEDED",
        "File exceeds the configured workspace file-size limit.",
      );
    }
    return {
      path: authorized.logicalPath,
      contentBase64: contents.toString("base64"),
      sizeBytes: contents.byteLength,
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
  }

  async searchFiles(
    workspace: ResolvedWorkspace,
    input: SearchFilesInput & { caseSensitive: boolean },
    signal?: AbortSignal,
  ): Promise<SearchFilesResult> {
    if (signal?.aborted) {
      throw abortSignalError(signal, "Search operation was cancelled.");
    }
    const security = new PathSecurity(workspace);
    const collected = await collectAuthorizedFiles(
      workspace,
      security,
      {
        ...(input.root === undefined ? {} : { root: input.root }),
        ...(input.glob === undefined ? {} : { glob: input.glob }),
      },
      signal,
    );

    return searchAuthorizedFiles({
      files: collected.files,
      query: input.query,
      caseSensitive: input.caseSensitive,
      maxFileBytes: workspace.limits.maxFileBytes,
      maxSearchResults: workspace.limits.maxSearchResults,
      maxSearchSnippetBytes: workspace.limits.maxSearchSnippetBytes,
      initialTruncated: collected.truncated,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async writeFile(
    workspace: ResolvedWorkspace,
    input: WriteFileInput,
    signal?: AbortSignal,
  ): Promise<WriteFileResult> {
    return withFileMutation(async () => {
      const security = new PathSecurity(workspace);
      const authorized = await security.authorizeWriteTarget(input.path);
      const guarded = input.expectedSha256 !== undefined;
      if (guarded && (input.expectedSha256 === null) !== authorized.created) {
        throw new AppError("INVALID_ARGUMENT", "Destination existence does not match the write precondition.");
      }
      const limit = guarded ? workspace.limits.maxFileBytes : undefined;
      const before = authorized.created || input.backupPath === undefined ? undefined :
        await readStableBuffer(authorized.absolutePath, limit, guarded);
      const sha256Before = authorized.created ? null : before !== undefined ? hashBuffer(before) :
        await hashStableFile(authorized.absolutePath, limit, guarded);
      if (guarded && (input.expectedSha256?.toLowerCase() ?? null) !== sha256Before) {
        throw new AppError("INVALID_ARGUMENT", "Destination SHA-256 changed; refresh before writing.");
      }

      let output: Buffer;
      if (input.sourcePath !== undefined) {
        const source = await security.authorizeExistingFileRead(input.sourcePath, "read_file");
        // Compare beneath the enrolled canonical root: the configured root can
        // legitimately contain a Windows short name or a registered root alias.
        // A redirected child or the destination itself is still rejected.
        const comparison = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
        if (comparison(source.canonicalPath) === comparison(toNativeAbsolute(workspace.canonicalRootPath, authorized.logicalPath)) ||
            comparison(toNativeAbsolute(workspace.canonicalRootPath, source.logicalPath)) !== comparison(source.canonicalPath) ||
            (await lstat(source.absolutePath)).isSymbolicLink()) {
          throw new AppError("INVALID_PATH", "Copy source must be a distinct regular file without path redirection.");
        }
        output = await readStableBuffer(source.canonicalPath, workspace.limits.maxFileBytes, true);
        if (hashBuffer(output) !== input.expectedSourceSha256?.toLowerCase()) {
          throw new AppError("INVALID_ARGUMENT", "Copy source SHA-256 changed.");
        }
        const current = await security.authorizeExistingFileRead(input.sourcePath, "read_file");
        if (current.canonicalPath !== source.canonicalPath) {
          throw new AppError("INVALID_PATH", "Copy source was redirected.");
        }
      } else {
        output = Buffer.from(input.content!, "utf8");
      }

      const reauthorize = async (logicalPath: string, absolutePath: string) => {
        if (signal?.aborted) throw abortSignalError(signal, "File mutation was cancelled.");
        const current = await security.authorizeWriteTarget(logicalPath);
        if (current.absolutePath !== absolutePath) {
          throw new AppError("INVALID_PATH", "Write target changed after authorization.");
        }
      };

      if (!guarded) {
        await mkdir(path.dirname(authorized.absolutePath), { recursive: true });
      }
      // Guarded writes use existing parents, preventing implicit creation outside
      // the explicitly authorized destination and backup paths.
      if (guarded && output.byteLength > workspace.limits.maxFileBytes) {
        throw new AppError("FILE_TOO_LARGE", "Guarded write exceeds the configured workspace file-size limit.");
      }
      // Guarded operations require an existing destination parent before any
      // backup side effect. Authorization of an exact file need not grant read access to its parent.
      if (guarded) await realpath(path.dirname(authorized.absolutePath));
      const backup = input.backupPath === undefined ? undefined :
        await security.authorizeWriteTarget(input.backupPath);
      if (backup !== undefined && (!backup.created || !before ||
          backup.absolutePath === authorized.absolutePath)) {
        throw new AppError("INVALID_ARGUMENT", "Backup requires a distinct, absent path and an existing destination.");
      }
      if (backup !== undefined && before !== undefined) {
        await atomicWriteBuffer(backup.absolutePath, before, null,
          () => reauthorize(backup.logicalPath, backup.absolutePath), 0o600);
      }
      await atomicWriteBuffer(authorized.absolutePath, output, sha256Before,
        () => reauthorize(authorized.logicalPath, authorized.absolutePath));
      return {
        path: authorized.logicalPath,
        sizeBytes: output.byteLength,
        created: authorized.created,
        ...(guarded ? { sha256Before, sha256After: hashBuffer(output),
          ...(backup ? { backupPath: backup.logicalPath } : {}) } : {}),
      };
    }, signal);
  }

  async deleteFile(workspace: ResolvedWorkspace, input: DeleteFileInput, signal?: AbortSignal): Promise<DeleteFileResult> {
    return withFileMutation(() => this.deleteFileLocked(workspace, input), signal);
  }

  private async deleteFileLocked(workspace: ResolvedWorkspace, input: DeleteFileInput): Promise<DeleteFileResult> {
    const security = new PathSecurity(workspace);
    const logicalPath = security.authorizeWriteLogical(input.path);
    const authorized = await security.authorizeExisting(input.path, "file");
    security.authorizeWriteLogical(authorized.canonicalRelativePath);

    // Linux pins staging via procfs; Windows uses native handle disposition.
    // All other platforms remain fail-closed.
    if (input.dryRun !== true && process.platform !== "win32" && (process.platform !== "linux" ||
      constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined)) {
      throw new AppError("PERMISSION_DENIED", "Safe file deletion is unavailable on this platform.");
    }

    // Advisory, read-only validation: re-resolve after authorization and check
    // identity around the read. This is not a lock on the directory tree.
    const observed = await realpath(authorized.absolutePath);
    const samePath = process.platform === "win32"
      ? observed.toLowerCase() === authorized.canonicalPath.toLowerCase()
      : observed === authorized.canonicalPath;
    if (!samePath) {
      throw new AppError("INVALID_ARGUMENT", "File path changed after authorization.");
    }
    const initial = await lstat(authorized.absolutePath);
    if (!initial.isFile() || initial.isSymbolicLink()) {
      throw new AppError("NOT_A_FILE", "Deletion requires an existing regular file.");
    }
    const maxDeleteFileBytes = workspace.limits.maxDeleteFileBytes ?? workspace.limits.maxFileBytes;
    if (initial.size > maxDeleteFileBytes) {
      throw new AppError("FILE_TOO_LARGE", "File exceeds the workspace deletion-size limit.");
    }
    if (input.dryRun !== true && process.platform === "win32") {
      // Open the original path, not a resolved alias. The native helper pins
      // every ancestor and checks each handle against the authorized canonical
      // chain (including expansion of ordinary Windows short names).
      const currentHash = input.expectedSha256.toLowerCase();
      await deleteWindowsFile(authorized.absolutePath, authorized.canonicalPath, currentHash,
        Math.min(maxDeleteFileBytes, 64 * 1024 * 1024));
      return { path: logicalPath, sha256Before: currentHash, deleted: true, dryRun: false };
    }
    // Read through the opened descriptor, not by reopening the pathname.
    // This does not authorize destructive deletion; it only narrows the
    // read-only race between SHA validation and a concurrent name swap.
    const handle = await this.openReadHandle(authorized.absolutePath);
    try {
      const opened = await handle.stat();
      const sameIdentity = (other: typeof initial): boolean =>
        other.isFile() && !other.isSymbolicLink() &&
        other.dev === opened.dev && other.ino === opened.ino &&
        other.size === opened.size && other.mtimeMs === opened.mtimeMs;
      if (!sameIdentity(initial) || opened.size > maxDeleteFileBytes) {
        throw new AppError("INVALID_ARGUMENT", "Opened file identity changed during deletion dry-run.");
      }
      const openedPath = await realpath(authorized.absolutePath);
      const stillAuthorized = process.platform === "win32"
        ? openedPath.toLowerCase() === authorized.canonicalPath.toLowerCase()
        : openedPath === authorized.canonicalPath;
      if (!stillAuthorized || !sameIdentity(await lstat(authorized.absolutePath))) {
        throw new AppError("INVALID_ARGUMENT", "Deletion dry-run target was redirected.");
      }
      const currentHash = await hashDeletionTarget(handle, opened.size);
      const latest = await handle.stat();
      if (!sameIdentity(latest) || !sameIdentity(await lstat(authorized.absolutePath))) {
        throw new AppError("INVALID_ARGUMENT", "File identity changed during deletion dry-run.");
      }
      if (currentHash !== input.expectedSha256.toLowerCase()) {
        throw new AppError("INVALID_ARGUMENT", "File changed after it was read; refresh SHA-256 before deletion.");
      }
      if (input.dryRun === true) {
        return { path: logicalPath, sha256Before: currentHash, deleted: false, dryRun: true };
      }

      // Stage using the *opened parent directory*, never a pathname which may
      // have been redirected. Verify the moved inode against the validated file
      // descriptor before unlinking anything. An unexpected inode is preserved.
      const parentPath = path.dirname(authorized.canonicalPath);
      const parent = await open(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const pinnedParent = `/proc/self/fd/${parent.fd}`;
        if (await realpath(pinnedParent) !== parentPath ||
            await realpath(parentPath) !== parentPath) {
          throw new AppError("INVALID_ARGUMENT", "Deletion parent changed after authorization.");
        }
        const source = path.join(pinnedParent, path.basename(authorized.canonicalPath));
        if (!sameIdentity(await lstat(source)) ||
            await realpath(source) !== authorized.canonicalPath) {
          throw new AppError("INVALID_ARGUMENT", "Deletion target changed after validation.");
        }
        const stagingName = `.mcp-delete-${randomBytes(16).toString("hex")}`;
        const relativeParent = path.posix.dirname(authorized.canonicalRelativePath);
        security.authorizeWriteLogical(path.posix.join(relativeParent, stagingName));
        const stagingDirectory = path.join(pinnedParent, stagingName);
        await mkdir(stagingDirectory, { mode: 0o700 });
        let moved = false;
        let stageHandle: FileHandle | undefined;
        try {
          // Reopen with O_NOFOLLOW and pin the staging directory itself.
          // A replacement symlink must never redirect the staged rename.
          stageHandle = await this.openStageDirectory(stagingDirectory);
          const stageInfo = await stageHandle.stat();
          if (!stageInfo.isDirectory() ||
              stageInfo.uid !== process.getuid?.() ||
              (stageInfo.mode & 0o077) !== 0 ||
              await realpath(`/proc/self/fd/${stageHandle.fd}`) !==
                path.join(parentPath, stagingName)) {
            throw new AppError("INVALID_ARGUMENT", "Deletion staging directory was redirected.");
          }
          const staged = path.join(`/proc/self/fd/${stageHandle.fd}`,
            path.basename(authorized.canonicalPath));
          if (await realpath(pinnedParent) !== parentPath ||
              !sameIdentity(await lstat(source))) {
            throw new AppError("INVALID_ARGUMENT", "Deletion parent or target changed before staging.");
          }
          await rename(source, staged);
          moved = true;
          if (!sameIdentity(await lstat(staged)) ||
              !sameIdentity(await handle.stat()) ||
              await hashDeletionTarget(handle, opened.size) !== currentHash ||
              !sameIdentity(await handle.stat()) ||
              !sameIdentity(await lstat(staged)) ||
              await realpath(pinnedParent) !== parentPath) {
            throw new AppError("INVALID_ARGUMENT", "Staged inode is not the authorized file.");
          }
          await unlink(staged);
          moved = false;
        } catch (error) {
          if (moved && stageHandle) {
            // Link restoration never overwrites a concurrent replacement.
            // If the original name is occupied, preserve the quarantined entry
            // for manual reconciliation instead of deleting the wrong inode.
            const staged = path.join(`/proc/self/fd/${stageHandle.fd}`,
              path.basename(authorized.canonicalPath));
            try {
              await link(staged, source);
              await unlink(staged);
              moved = false;
            } catch {
              throw new AppError("INVALID_ARGUMENT", "Deletion requires staging reconciliation.");
            }
          }
          throw error;
        } finally {
          await stageHandle?.close();
          if (!moved) await rmdir(stagingDirectory);
        }
      } finally {
        await parent.close();
      }
      return { path: logicalPath, sha256Before: currentHash, deleted: true, dryRun: false };
    } finally {
      await handle.close();
    }
  }

  async patchFile(
    workspace: ResolvedWorkspace,
    input: PatchFileInput,
    signal?: AbortSignal,
  ): Promise<PatchFileResult> {
    return withFileMutation(() => this.patchFileLocked(workspace, input, signal), signal);
  }

  private async patchFileLocked(
    workspace: ResolvedWorkspace,
    input: PatchFileInput,
    signal?: AbortSignal,
  ): Promise<PatchFileResult> {
    const security = new PathSecurity(workspace);
    const authorized = await security.authorizeWriteTarget(input.path);
    if (authorized.created) {
      throw new AppError("FILE_NOT_FOUND", "Patch target must already exist.");
    }

    const contents = await readTextFile(authorized.absolutePath);
    if (contents.sha256 !== input.expectedSha256.toLocaleLowerCase("en-US")) {
      throw new AppError(
        "INVALID_ARGUMENT",
        "File changed after it was read; refresh the file and use its current SHA-256.",
      );
    }

    let patched = contents.text;
    let replacementsApplied = 0;
    for (const replacement of input.replacements) {
      const oldText = normalizeReplacementLineEndings(replacement.oldText, contents.lineEnding);
      const newText = normalizeReplacementLineEndings(replacement.newText, contents.lineEnding);
      const actualCount = countOccurrences(patched, oldText);
      const expectedCount = replacement.expectedCount ?? 1;
      if (actualCount !== expectedCount) {
        throw new AppError(
          "INVALID_ARGUMENT",
          `Replacement count mismatch: expected ${expectedCount}, found ${actualCount}.`,
        );
      }
      patched = patched.split(oldText).join(newText);
      replacementsApplied += actualCount;
    }

    const output = encodeTextPreservingFormat(patched, contents.encoding, contents.bom);
    const sha256After = hashBuffer(output);
    const changed = sha256After !== contents.sha256;

    const dryRun = input.dryRun ?? false;
    if (!dryRun && changed) {
      await atomicWriteBuffer(authorized.absolutePath, output, contents.sha256, async () => {
        if (signal?.aborted) throw abortSignalError(signal, "File mutation was cancelled.");
        await security.authorizeWriteTarget(authorized.logicalPath);
      });
    }

    return {
      path: authorized.logicalPath,
      sha256Before: contents.sha256,
      sha256After,
      encoding: contents.encoding,
      lineEnding: detectLineEnding(patched),
      replacementsApplied,
      sizeBytes: output.byteLength,
      changed,
      dryRun,
    };
  }
}

// Positional reads allow the same validated descriptor to be hashed again after
// the pinned rename. Read at most the observed size plus one EOF probe.
async function hashDeletionTarget(handle: FileHandle, size: number): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (bytesRead === 0) {
      throw new AppError("INVALID_ARGUMENT", "File size changed during deletion validation.");
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if ((await handle.read(buffer, 0, 1, position)).bytesRead !== 0) {
    throw new AppError("INVALID_ARGUMENT", "File size changed during deletion validation.");
  }
  return hash.digest("hex");
}
