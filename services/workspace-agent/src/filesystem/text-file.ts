import { createHash, randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, link, lstat, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  abortSignalError,
  AppError,
  type LineEnding,
  type TextEncoding,
} from "@vs-code-gpt/shared";
import * as iconv from "iconv-lite";
import { decodeBufferToText } from "./text-encoding.js";

export interface TextFileContents {
  text: string;
  sizeBytes: number;
  sha256: string;
  encoding: TextEncoding;
  lineEnding: LineEnding;
  bom: Buffer;
}

export async function readTextFile(
  absolutePath: string,
): Promise<TextFileContents> {
  const buffer = await readTextBuffer(absolutePath);
  const decoded = decodeBufferToText(buffer);
  return {
    text: decoded.text,
    sizeBytes: buffer.byteLength,
    sha256: hashBuffer(buffer),
    encoding: decoded.encoding as TextEncoding,
    lineEnding: detectLineEnding(decoded.text),
    bom: readBom(buffer),
  };
}

export async function readSearchTextFile(
  absolutePath: string,
  maxFileBytes: number,
): Promise<string> {
  const buffer = await readTextBuffer(absolutePath, maxFileBytes);
  return decodeBufferToText(buffer).text;
}

// Serialize MCP file mutations, including overlapping aggregate/repository
// workspaces in the same agent process. External processes do not share this lease.
let mutationTail: Promise<void> = Promise.resolve();
export async function withFileMutation<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = mutationTail;
  let release!: () => void;
  mutationTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    if (signal?.aborted) throw abortSignalError(signal, "File mutation was cancelled before admission.");
    return await action();
  } finally { release(); }
}

export async function readStableBuffer(absolutePath: string, maxBytes?: number, requireSingleLink = false): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await consumeStableFile(absolutePath, maxBytes, requireSingleLink, chunk => chunks.push(Buffer.from(chunk)));
  return Buffer.concat(chunks);
}

export async function hashStableFile(absolutePath: string, maxBytes?: number, requireSingleLink = false): Promise<string> {
  const hash = createHash("sha256");
  await consumeStableFile(absolutePath, maxBytes, requireSingleLink, chunk => { hash.update(chunk); });
  return hash.digest("hex");
}

async function consumeStableFile(
  absolutePath: string,
  maxBytes: number | undefined,
  requireSingleLink: boolean,
  consume: (chunk: Buffer) => void,
): Promise<void> {
  const initial = await lstat(absolutePath);
  if (!initial.isFile() || initial.isSymbolicLink() || (requireSingleLink && initial.nlink !== 1)) {
    throw new AppError("NOT_A_FILE", "Expected a regular, non-linked file.");
  }
  if (maxBytes !== undefined && initial.size > maxBytes) {
    throw new AppError("FILE_TOO_LARGE", "File exceeds the configured workspace file-size limit.");
  }
  const handle = await open(absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const same = (other: typeof initial) => other.isFile() &&
      other.dev === initial.dev && other.ino === initial.ino &&
      other.size === initial.size && other.mtimeMs === initial.mtimeMs &&
      other.ctimeMs === initial.ctimeMs && (!requireSingleLink || other.nlink === 1);
    if (!same(await handle.stat())) {
      throw new AppError("INVALID_ARGUMENT", "File identity changed before read.");
    }
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < initial.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, initial.size - offset), offset);
      if (bytesRead === 0) throw new AppError("INVALID_ARGUMENT", "File changed during read.");
      consume(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0 ||
        !same(await handle.stat()) || !same(await lstat(absolutePath))) {
      throw new AppError("INVALID_ARGUMENT", "File changed during read.");
    }
  } finally { await handle.close(); }
}

export async function atomicWriteBuffer(
  absolutePath: string,
  content: Buffer,
  expectedSha256: string | null,
  reauthorize: () => Promise<void>,
  newMode = 0o666 & ~process.umask(),
): Promise<void> {
  const parentDirectory = path.dirname(absolutePath);
  const parentCanonical = await realpath(parentDirectory);
  const parent = process.platform === "linux"
    ? await open(parentCanonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    : undefined;
  const pinnedParent = parent ? `/proc/self/fd/${parent.fd}` : parentDirectory;
  const destination = path.join(pinnedParent, path.basename(absolutePath));
  const tempPath = path.join(pinnedParent, `.vs-code-gpt-${randomBytes(16).toString("hex")}.tmp`);
  let tempIdentity: Stats | undefined;
  let committed = false;
  const desiredHash = hashBuffer(content);
  const ownsTemporary = async () => {
    if (!tempIdentity || await realpath(pinnedParent) !== parentCanonical) return false;
    const current = await lstat(tempPath);
    return current.isFile() && !current.isSymbolicLink() &&
      current.dev === tempIdentity.dev && current.ino === tempIdentity.ino;
  };
  const checkParent = async () => {
    await reauthorize();
    if (await realpath(parentDirectory) !== parentCanonical ||
        await realpath(pinnedParent) !== parentCanonical) {
      throw new AppError("INVALID_PATH", "Write parent changed after authorization.");
    }
  };
  try {
    await checkParent();
    let mode = newMode;
    if (expectedSha256 !== null) {
      if (await hashStableFile(destination) !== expectedSha256) {
        throw new AppError("INVALID_ARGUMENT", "File changed before replacement; refresh SHA-256.");
      }
      mode = (await lstat(destination)).mode & 0o777;
    }
    const temp = await open(tempPath, "wx", 0o600);
    try {
      tempIdentity = await temp.stat();
      await temp.writeFile(content);
      await temp.sync();
    } finally { await temp.close(); }
    await checkParent();
    if (!await ownsTemporary()) throw new AppError("INVALID_PATH", "Temporary write file was redirected.");
    await chmod(tempPath, mode);
    if (await hashStableFile(tempPath, content.byteLength, true) !== desiredHash) {
      throw new AppError("INVALID_ARGUMENT", "Temporary write content changed before publication.");
    }
    await checkParent();
    if (!await ownsTemporary()) throw new AppError("INVALID_PATH", "Temporary write file was redirected.");
    if (expectedSha256 === null) {
      // Publish without overwriting any concurrently created destination.
      try { await link(tempPath, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new AppError("INVALID_ARGUMENT", "Destination was created concurrently; no overwrite performed.");
        }
        throw error;
      }
    } else {
      if (await hashStableFile(destination) !== expectedSha256) {
        throw new AppError("INVALID_ARGUMENT", "File changed before replacement; refresh SHA-256.");
      }
      // Atomic visibility, with CAS for cooperating MCP writers. An unrelated
      // external process is not locked by Node's portable rename API.
      await rename(tempPath, destination);
      tempIdentity = undefined;
    }
    committed = true;
    if (await hashStableFile(destination, content.byteLength) !== desiredHash ||
        await realpath(parentDirectory) !== parentCanonical) {
      throw new AppError("EXECUTION_OUTCOME_UNKNOWN", "Write committed but destination verification failed; reconcile the exact path.");
    }
  } catch (error) {
    if (committed && !(error instanceof AppError && error.code === "EXECUTION_OUTCOME_UNKNOWN")) {
      throw new AppError("EXECUTION_OUTCOME_UNKNOWN", "Write committed but destination verification failed; reconcile the exact path.", { cause: error });
    }
    throw error;
  } finally {
    // Never clean a replacement pathname or a redirected parent.
    if (tempIdentity && await ownsTemporary().catch(() => false)) {
      await unlink(tempPath).catch(() => undefined);
    }
    await parent?.close();
  }
}

export function hashBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function detectLineEnding(text: string): LineEnding {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const withoutCrlf = text.replace(/\r\n/g, "");
  const lf = (withoutCrlf.match(/\n/g) ?? []).length;
  const cr = (withoutCrlf.match(/\r/g) ?? []).length;
  const kinds = Number(crlf > 0) + Number(lf > 0) + Number(cr > 0);
  if (kinds === 0) return "none";
  if (kinds > 1) return "mixed";
  if (crlf > 0) return "crlf";
  if (lf > 0) return "lf";
  return "cr";
}

export function normalizeReplacementLineEndings(
  value: string,
  lineEnding: LineEnding,
): string {
  if (lineEnding === "mixed" || lineEnding === "none") return value;
  const normalized = value.replace(/\r\n|\r|\n/g, "\n");
  if (lineEnding === "crlf") return normalized.replace(/\n/g, "\r\n");
  if (lineEnding === "cr") return normalized.replace(/\n/g, "\r");
  return normalized;
}

export function countOccurrences(value: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (offset <= value.length - needle.length) {
    const index = value.indexOf(needle, offset);
    if (index === -1) break;
    count += 1;
    offset = index + needle.length;
  }
  return count;
}

export function encodeTextPreservingFormat(
  text: string,
  encoding: TextEncoding,
  bom: Buffer,
): Buffer {
  const iconvEncoding = encoding === "latin1" ? "latin1" : encoding;
  const encoded = iconv.encode(text, iconvEncoding);
  const roundTrip = iconv.decode(encoded, iconvEncoding);
  if (roundTrip !== text) {
    throw new AppError(
      "INVALID_ARGUMENT",
      `Patched content cannot be represented safely as ${encoding}.`,
    );
  }
  return bom.byteLength === 0 ? encoded : Buffer.concat([bom, encoded]);
}

async function readTextBuffer(
  absolutePath: string,
  maxFileBytes?: number,
): Promise<Buffer> {
  if (maxFileBytes !== undefined && (await stat(absolutePath)).size > maxFileBytes) {
    throw new AppError("FILE_TOO_LARGE", "File exceeds the configured size limit.");
  }

  const buffer = await readFile(absolutePath);
  if (maxFileBytes !== undefined && buffer.byteLength > maxFileBytes) {
    throw new AppError("FILE_TOO_LARGE", "File exceeds the configured size limit.");
  }
  if (buffer.includes(0) && !hasUtf16Bom(buffer)) {
    throw new AppError("BINARY_FILE", "Binary files are not supported.");
  }
  return buffer;
}

function hasUtf16Bom(buffer: Buffer): boolean {
  return (
    buffer.length >= 2 &&
    ((buffer[0] === 0xff && buffer[1] === 0xfe) ||
      (buffer[0] === 0xfe && buffer[1] === 0xff))
  );
}

function readBom(buffer: Buffer): Buffer {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return Buffer.from([0xef, 0xbb, 0xbf]);
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return Buffer.from([0xff, 0xfe]);
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return Buffer.from([0xfe, 0xff]);
  }
  return Buffer.alloc(0);
}
