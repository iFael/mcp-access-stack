// Fabricated Worker observations. No provider access or publication methods.
import { createHash } from "node:crypto";

export const uuid = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
export const hash = b => createHash("sha256").update(b).digest("hex");
export const worker = "mcp-v3-update-control";
const contentType = "application/javascript+module";
export const origin = "https://mcp-v3-update-control.example.workers.dev";
export const moduleFor = bytes => ({ name: "worker.js", content_type: contentType,
  content_base64: bytes.toString("base64") });
export const local = { sha: "b".repeat(40), js: Buffer.from("export default {};"), css: Buffer.from("body{}") };
export const descriptor = (name, text) => ({ type: "plain_text", name, text });

export function workerSnapshot(build = local, accountId = "1".repeat(32)) {
  const a = {
    accountId, workerId: "2".repeat(32), versionId: uuid(1), deploymentId: uuid(2),
    operationId: uuid(3), sha: build.sha, ciRunId: 91, jsSha256: hash(build.js),
    cssSha256: hash(build.css), manifestSha256: hash("immutable provider manifest"),
  };
  const bindings = [
    descriptor("MCP_UPDATE_CONTROL_PUBLIC_URL", origin + "/"),
    descriptor("UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL", "owner@example.test"),
    ...["ORACLE_CHANNEL_TOKEN", "ADMIN_HMAC_KEY", "TOTP_ENCRYPTION_KEY",
      "ORACLE_WORKFLOW_PROVIDER_TOKEN", "ORACLE_WORKFLOW_HMAC_KEY"]
      .map(name => ({ type: "secret_text", name: "UPDATE_CONTROL_" + name })),
    ...["AuthState", "OracleChannel"].map((kind, index) => ({
      name: index ? "UPDATE_CONTROL_ORACLE_CHANNEL" : "UPDATE_CONTROL_AUTH_STATE",
      type: "durable_object_namespace", namespace_id: String(index + 5).repeat(32),
      class_name: "UpdateControl" + kind,
    })),
  ];
  const subdomain = { enabled: true, previews_enabled: false };
  const repository = { id: 1379020190, full_name: "iFael/mcp-access-stack" };
  const state = {
    accountId: a.accountId, environment: "production", mainSha: a.sha,
    ci: { id: 91, workflow_id: 363022257, event: "push", status: "completed", conclusion: "success", run_attempt: 1,
      path: ".github/workflows/ci.yml", head_branch: "main", head_sha: a.sha, repository, head_repository: repository },
    worker: { id: a.workerId, name: worker, subdomain: { ...subdomain, url: origin },
      references: { domains: [] }, observability: { logs: { enabled: true, invocation_logs: true } } },
    routes: [], subdomain,
    deployment: { id: a.deploymentId, versions: [{ version_id: a.versionId, percentage: 100 }] },
    version: { id: a.versionId, number: 7, urls: [], annotations: {}, bindings, main_module: "worker.js",
      modules: [moduleFor(Buffer.from("export default { old: true };"))],
      compatibility_date: "2026-08-17", migration_tag: "v2", compatibility_flags: [],
      assets: { config: { base_path: "/", run_worker_first: false }, asset_manifest_sha256: a.manifestSha256 } },
    asset: { versionId: a.versionId, path: "/assets/update-control.css", manifestSha256: a.manifestSha256,
      css: Uint8Array.from(build.css) },
    inventory: { total: 1, versions: [{ id: a.versionId, number: 7 }] },
  };

  // Complete, independently observed aliases and namespace metadata in the OFF fixture only.
  state.version.aliases = [];
  state.inventory.versions[0].aliases = [];
  state.namespaces = { total: 2, local: bindings.filter(b => b.type === "durable_object_namespace")
    .map(b => ({ id: b.namespace_id, class: b.class_name, sqlite: true })) };

  return { a, state };
}
