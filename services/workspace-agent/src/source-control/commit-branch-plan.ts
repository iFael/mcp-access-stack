import { createHash } from "node:crypto";
import type { CommitBranchInput } from "@vs-code-gpt/shared";

export const commitPurpose = "create-only-commit-branch";
export const commitRepo = "iFael/mcp-access-stack";
export const commitRepoId = 1379020190;
export const commitWorkspace = "mcp-access-stack";
export const gitId = /^(?!0{40}$)[a-f0-9]{40}$/u;

export function requireCommit(value: unknown, code = "COMMIT_BRANCH_DENIED"): asserts value {
  if (!value) throw Error(code);
}

export function object(value: unknown): Record<string, unknown> {
  requireCommit(value && typeof value === "object" && !Array.isArray(value), "INVALID_GITHUB_OBJECT");
  return value as Record<string, unknown>;
}

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function gitObject(type: "blob" | "tree", bytes: Buffer) {
  return createHash("sha1").update(type + " " + bytes.length + "\0").update(bytes).digest("hex");
}

function portable(path: string) {
  const segments = path.split("/");
  return path.length <= 240 && segments.length <= 20 && segments.every(segment =>
    /^[a-zA-Z0-9_.@+-]+$/u.test(segment) && !segment.endsWith(".") &&
    !/^(?:\.git|\.env|\.npmrc|\.netrc|\.ssh|aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/iu.test(segment));
}

// Snapshot before the first await. The approval binds the exact file set,
// base, expected result, modes by inheritance, and operation, never raw text.
export function prepareCommitPlan(input: CommitBranchInput) {
  const { branch, baseSha, treeSha, workspaceId, operationId } = input;
  requireCommit(workspaceId === commitWorkspace && gitId.test(baseSha) && gitId.test(treeSha) &&
    branch.length <= 100 && /^(?:fix|feat|docs|chore|refactor|test|validation)\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(branch) &&
    !/(?:^|[-/])(?:19|20)\d{2}(?:-?\d{2}){2}(?=$|-)/u.test(branch) &&
    input.files.length >= 1 && input.files.length <= 32, "INVALID_COMMIT_REQUEST");
  const files = input.files.map(file => ({ ...file })).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  let bytes = 0;
  const seen = new Set<string>();
  const directories = new Map<string, string>();
  for (const file of files) {
    requireCommit((file.before === null || gitId.test(file.before)) && portable(file.path) && !file.content.includes("\0"), "INVALID_BRANCH_FILE");
    const parts = file.path.split("/");
    const normalized = file.path.toLowerCase();
    requireCommit(!seen.has(normalized) && !directories.has(normalized), "DUPLICATE_BRANCH_PATH");
    for (let n = 1; n < parts.length; ++n) {
      const dir = parts.slice(0, n).join("/");
      const key = dir.toLowerCase();
      requireCommit(!seen.has(key) && (!directories.has(key) || directories.get(key) === dir), "BRANCH_PATH_COLLISION");
      directories.set(key, dir);
    }
    seen.add(normalized);
    const raw = Buffer.from(file.content);
    bytes += raw.length;
    requireCommit(raw.length <= 256 * 1024 && bytes <= 512 * 1024 && raw.toString() === file.content &&
      sha256(file.content) === file.sha256 && gitObject("blob", raw) !== file.before, "BRANCH_CONTENT_MISMATCH");
    Object.freeze(file);
  }
  const workflows = files.some(file => file.path.toLowerCase().startsWith(".github/workflows/"));
  const manifest = sha256(JSON.stringify([commitPurpose, workspaceId, commitRepo, operationId, branch, baseSha,
    treeSha, files.map(f => [f.path, f.before, f.sha256])]));
  return Object.freeze({ operationId, branch, baseSha, treeSha, manifest, workflows, files: Object.freeze(files) });
}
export type CommitPlan = ReturnType<typeof prepareCommitPlan>;
export type TreeChange = { path: string; type: "blob"; mode: "100644" | "100755"; content: string };

type Entry = { name: string; mode: string; sha: string; children?: Map<string, Entry> };
function treeId(entries: Map<string, Entry>): string {
  const parts = Array.from(entries.values(), entry => {
    const name = Buffer.from(entry.name);
    const id = entry.children ? treeId(entry.children) : entry.sha;
    const sortKey = entry.children ? Buffer.concat([name, Buffer.from("/")]) : name;
    const bytes = Buffer.concat([Buffer.from(entry.mode + " "), name, Buffer.from([0]), Buffer.from(id, "hex")]);
    return { sortKey, bytes };
  });
  return gitObject("tree", Buffer.concat(parts.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey)).map(p => p.bytes)));
}

// Verify the entire recursive tree including untouched siblings. Reject partial
// responses, path aliases, implicit mode changes and writes through links.
export function verifyCommitTree(frame: unknown, baseTree: string, plan: CommitPlan) {
  const source = object(frame);
  requireCommit(source.sha === baseTree && source.truncated === false &&
    Array.isArray(source.tree) && source.tree.length <= 20_000, "INCOMPLETE_BASE_TREE");
  const root = new Map<string, Entry>();
  const rows = source.tree.map(raw => {
    const row = object(raw);
    const { path, mode, type, sha } = row;
    requireCommit(typeof path === "string" && !path.includes("\0") && path.split("/").length <= 64 &&
      typeof sha === "string" && gitId.test(sha) && typeof mode === "string" && (
        (type === "tree" && mode === "040000") || (type === "commit" && mode === "160000") ||
        (type === "blob" && ["100644", "100755", "120000"].includes(mode))), "INVALID_BASE_ENTRY");
    return { path, mode: type === "tree" ? "40000" : mode, sha };
  });
  function locate(path: string, create: boolean) {
    const parts = path.split("/");
    const name = parts.pop()!;
    requireCommit(name && name !== "." && name !== "..");
    let parent = root;
    for (const part of parts) {
      const key = part.toLowerCase();
      if (!parent.has(key) && create) parent.set(key, { name: part, mode: "40000", sha: "", children: new Map() });
      const dir = parent.get(key);
      requireCommit(dir && dir.name === part && dir.children, "INVALID_BASE_DIRECTORY");
      parent = dir.children;
    }
    return { parent, name, key: name.toLowerCase() };
  }
  for (const { path, mode, sha } of rows.sort((a, b) => a.path.length - b.path.length)) {
    const { parent, name, key } = locate(path, false);
    requireCommit(!parent.has(key), "AMBIGUOUS_BASE_PATH");
    parent.set(key, { name, mode, sha, ...(mode === "40000" ? { children: new Map() } : {}) });
  }
  requireCommit(treeId(root) === baseTree, "BASE_TREE_MISMATCH");
  const changes = plan.files.map(({ path, before, content }): TreeChange => {
    const { parent, name, key } = locate(path, true);
    const old = parent.get(key);
    requireCommit(old ? old.name === name && old.sha === before : before === null, "BRANCH_PREIMAGE_MISMATCH");
    const mode = old?.mode ?? "100644";
    requireCommit(mode === "100644" || mode === "100755", "INVALID_BRANCH_MODE");
    parent.set(key, { name, mode, sha: gitObject("blob", Buffer.from(content)) });
    return { path, mode, type: "blob", content };
  });
  requireCommit(treeId(root) === plan.treeSha && plan.treeSha !== baseTree, "BRANCH_TREE_MISMATCH");
  return changes;
}
