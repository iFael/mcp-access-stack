import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { inventoryGatewayTraffic, inventoryWorkerVersions, InventoryError, formatInventoryError } from "./list-cloudflare-worker-versions.mjs";
import { collectProductionWitness, commitment } from "./cloudflare-vm2-prod-witness.mjs";

const ACCOUNT = "a".repeat(32);
const TOKEN = "synthetic-read-token";
const VERSION = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createItem = (n, meta = {}) => ({
  id: VERSION(n),
  created_on: "2026-10-11T02:17:05.000Z", source: "wrangler", ...meta,
  author_email: "private@example.com",
  resources: { bindings: [{ name: "SECRET_TOKEN", value: "private-credential" }] },
});
function mockPages(pages, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u.href, method: init.method });
    assert.equal(u.origin, "https://api.cloudflare.com");
    assert.equal(u.pathname, `/client/v4/accounts/${ACCOUNT}/workers/workers/mcp-access-stack/versions`);
    assert.equal(u.searchParams.get("per_page"), "20");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer " + TOKEN);
    if (opts.networkError) throw new Error("private-network-secret");
    const page = Number(u.searchParams.get("page"));
    const data = opts.badPayload || { success: true, result: pages[page - 1] ?? [],
      result_info: opts.noResultInfo ? undefined : { page, per_page: 20, total_pages: pages.length } };
    return new Response(JSON.stringify(data), { status: opts.httpStatus ?? 200 });
  };
  return { calls, fetchImpl };
}
async function fails(fetchImpl, code, overrides = {}) {
  await assert.rejects(inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN, ...overrides }, fetchImpl),
    e => e instanceof InventoryError && e.code === code);
}

test("only GET requests; sanitized IDs, UTC timestamps and allowlisted sources", async () => {
  const pages = [Array.from({ length: 20 }, (_, i) => createItem(i + 1)), [
    createItem(21, { source: "private-secret-from-API", created_on: "not-a-date" }),
    createItem(22, { source: "api" }),
  ]];
  const m = mockPages(pages);
  const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, m.fetchImpl);
  assert.equal(result.worker, "mcp-access-stack");
  assert.equal(result.status, "complete");
  assert.equal(result.versions.length, 22);
  assert.equal(result.versions[0].createdOn, "2026-10-11T02:17:05.000Z");
  assert.deepEqual(result.versions[20], { id: VERSION(21), createdOn: null, source: "unverified" });
  assert.equal(result.versions[21].source, "api");
  assert.equal(m.calls.length, 2);
  assert.ok(m.calls.every(c => c.method === "GET"));
  const output = JSON.stringify(result);
  for (const forbidden of ["private", ACCOUNT, TOKEN, "SECRET_TOKEN", "bindings", "author_email", "resources"]) {
    assert.ok(!output.includes(forbidden), forbidden);
  }
});
test("bounded pagination declares partial inventory rather than claiming exhaustive coverage", async () => {
  const pages = Array.from({ length: 8 }, (_, p) =>
    Array.from({ length: 20 }, (_, i) => createItem(p * 20 + i + 1)));
  const m = mockPages(pages);
  const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, m.fetchImpl);
  assert.equal(result.status, "bounded_partial");
  assert.equal(result.pagesRead, 5);
  assert.equal(result.versions.length, 100);
  assert.equal(m.calls.length, 5);
});
test("pagination without metadata remains partial at hard page cap", async () => {
  const m = mockPages(Array.from({ length: 5 }, (_, p) =>
    Array.from({ length: 20 }, (_, i) => createItem(p * 20 + i + 1))), { noResultInfo: true });
  const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, m.fetchImpl);
  assert.equal(result.status, "bounded_partial");
});
test("short page without API pagination metadata must not claim completeness", async () => {
  const m = mockPages([[createItem(1)]], { noResultInfo: true });
  const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, m.fetchImpl);
  assert.equal(result.status, "bounded_partial");
  assert.equal(result.versions.length, 1);
});
test("optional pagination fields do not cause rejection or assert exhaustive coverage", async () => {
  const shapes = [
    {},
    { count: 1 },
    { page: 1 },
    { per_page: 20 },
    { total_pages: 1 },
    { page: 1, per_page: 20 },
    { page: 1, total_pages: 1 },
    { per_page: 20, total_pages: 1 },
  ];
  for (const resultInfo of shapes) {
    const m = mockPages([], { badPayload: {
      success: true,
      result: [createItem(1)],
      result_info: resultInfo,
    } });
    const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, m.fetchImpl);
    assert.equal(result.status, "bounded_partial");
    assert.equal(result.versions.length, 1);
    assert.equal(m.calls.length, 1);
  }
});
test("incomplete metadata still fetches bounded full pages without claiming completeness", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.method, "GET");
    const page = Number(new URL(url).searchParams.get("page"));
    calls.push(page);
    return new Response(JSON.stringify({
      success: true,
      result: page === 1
        ? Array.from({ length: 20 }, (_, i) => createItem(i + 1))
        : [createItem(21)],
      result_info: { count: page === 1 ? 20 : 1 },
    }), { status: 200 });
  };
  const result = await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, fetchImpl);
  assert.equal(result.status, "bounded_partial");
  assert.deepEqual(calls, [1, 2]);
  assert.equal(result.versions.length, 21);
});
test("invalid or contradictory optional fields fail closed with fixed diagnostic categories", async () => {
  const scenarios = [
    [{ page: 2, per_page: 20, total_pages: 2 }, "PAGINATION_PAGE_MISMATCH"],
    [{ page: 1, per_page: 21, total_pages: 1 }, "PAGINATION_PER_PAGE_MISMATCH"],
    [{ page: 1, per_page: 20, total_pages: "1" }, "PAGINATION_TOTAL_PAGES_INVALID"],
    [{ page: 1, per_page: 20, total_pages: 0 }, "PAGINATION_TOTAL_PAGES_INVALID"],
    [{ page: 1, per_page: 20, total_pages: 1.5 }, "PAGINATION_TOTAL_PAGES_INVALID"],
  ];
  for (const [resultInfo, code] of scenarios) {
    await fails(mockPages([], { badPayload: {
      success: true, result: [createItem(1)], result_info: resultInfo,
    } }).fetchImpl, code);
  }
});
test("empty non-final page and invalid pagination shape fail closed", async () => {
  await fails(mockPages([], { badPayload: { success: true,
    result: [], result_info: { total_pages: 3, page: 1, per_page: 20 },
  } }).fetchImpl, "PAGINATION_EMPTY_NONFINAL");
  await fails(mockPages([], { badPayload: { success: true,
    result: [], result_info: ["unsafe"],
  } }).fetchImpl, "PAGINATION_SHAPE_INVALID");
});
test("duplicate IDs and conflicting pagination fail closed", async () => {
  const list = Array.from({ length: 20 }, (_, i) => createItem(i + 1));
  await fails(mockPages([list, [createItem(1)]]).fetchImpl, "DUPLICATE_VERSION_ID");
  await fails(mockPages([[createItem(1)]], { badPayload: {
    success: true, result: [createItem(1)],
    result_info: { page: 2, per_page: 20, total_pages: 2 },
  }}).fetchImpl, "PAGINATION_PAGE_MISMATCH");
});
test("negative API responses, shape errors, and network errors are sanitized", async () => {
  await fails(mockPages([], { httpStatus: 403 }).fetchImpl, "CLOUDFLARE_READ_FAILED");
  await fails(mockPages([], { networkError: true }).fetchImpl, "CLOUDFLARE_NETWORK_FAILED");
  await fails(mockPages([], { badPayload: { success: false, errors: [{ message: "secret" }] } }).fetchImpl, "RESPONSE_SHAPE_INVALID");
  await fails(mockPages([], { badPayload: { success: true, result: { items: "unsafe" } } }).fetchImpl, "RESPONSE_SHAPE_INVALID");
  await fails(mockPages([], { badPayload: { success: true, result: [{ id: "bad" }] } }).fetchImpl, "VERSION_ID_INVALID");
});
test("HTTP failures expose only the numeric status, never credentials or response data", async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    const mock = mockPages([], { httpStatus: status });
    let diagnostic;
    try {
      await inventoryWorkerVersions({ accountId: ACCOUNT, token: TOKEN }, mock.fetchImpl);
    } catch (error) {
      assert.ok(error instanceof InventoryError);
      assert.equal(error.code, "CLOUDFLARE_READ_FAILED");
      assert.equal(error.httpStatus, status);
      diagnostic = formatInventoryError(error);
    }
    assert.equal(diagnostic, "cloudflare_inventory: CLOUDFLARE_READ_FAILED http_status=" + status);
    assert.ok(!diagnostic.includes(TOKEN));
    assert.ok(!diagnostic.includes(ACCOUNT));
    assert.equal(mock.calls.length, 1);
  }
  assert.equal(formatInventoryError(new Error("private-token-value")),
    "cloudflare_inventory: UNEXPECTED_ERROR");
  assert.equal(formatInventoryError(new InventoryError("CLOUDFLARE_READ_FAILED", "secret")),
    "cloudflare_inventory: CLOUDFLARE_READ_FAILED");
});

test("invalid input fails before contacting Cloudflare", async () => {
  const m = mockPages([]);
  await fails(m.fetchImpl, "ACCOUNT_ID_INVALID", { accountId: "bad" });
  await fails(m.fetchImpl, "READ_TOKEN_MISSING", { token: "" });
  assert.equal(m.calls.length, 0);
});
test("oversized responses fail closed without exposing body", async () => {
  const payload = { success: true, result: { items: [], noise: "private-".repeat(40000) } };
  await fails(mockPages([], { badPayload: payload }).fetchImpl, "RESPONSE_TOO_LARGE");
});
// Check the command used by the read-only inventory, including the active deployment.
const args = { accountId: ACCOUNT, token: TOKEN };
const root = "https://api.cloudflare.com/client/v4/accounts/" + args.accountId + "/workers/scripts/mcp-access-stack";
const versionsRoot = root.replace("/workers/scripts/", "/workers/workers/");
const active = { id: VERSION(3), versions: [{ version_id: VERSION(1), percentage: 100 }] };

function fixture(options = {}) {
  const calls = [];
  let deployments = 0, versions = 0;
  const fetchImpl = async (url, init) => {
    calls.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer " + args.token);
    assert.equal(init.body, undefined);
    assert.ok(init.signal instanceof AbortSignal);
    if (url === root + "/deployments") {
      deployments++;
      if (options.network) throw new Error("private transport text");
      const entries = deployments === 2 && options.after ? options.after : options.before ?? [active];
      return Response.json({ success: options.success ?? true, result: { deployments: entries,
        annotation: "private data", ...options.extra }, ...options.envelope }, { status: options.status ?? 200 });
    }
    assert.equal(url, versionsRoot + "/versions?page=1&per_page=20");
    versions++;
    const items = (versions === 2 && options.later ? options.later : options.first ?? [1, 2])
      .map(n => ({ id: VERSION(n), number: 100 - n + (options.renumber ? versions : 0), source: "api", created_on: "2026-01-01T00:00:00Z" }));
    return Response.json(options.badList ?? { success: true, result: items, errors: [] });
  };
  return { calls, run: () => inventoryGatewayTraffic(args, fetchImpl) };
}

test("sandwiches immutable inventory in matching single-deployment GETs and rereads the first page", async () => {
  const f = fixture({ before: [{ ...active, author_email: "private", annotations: { "workers/message": "private" } }] });
  const result = await f.run();
  assert.deepEqual(result.traffic, { deploymentId: VERSION(3), versionId: VERSION(1), percentage: 100, firstListed: true });
  assert.equal(result.status, "bounded_partial");
  assert.deepEqual(f.calls.map(u => u.slice(root.length)), [
    "/deployments", "/versions?page=1&per_page=20", "/versions?page=1&per_page=20", "/deployments",
  ]);
  for (const s of ["private", args.accountId, args.token, "author_email"]) assert.ok(!JSON.stringify(result).includes(s));
});

test("checks the exact public origin receipt, with no free text in the report", async () => {
  const observed = { id: "4c2a6b0a-a3b5-4194-a507-78f30bd60533", strategy: "percentage",
    versions: [{ version_id: "5a4d684e-67b0-44a6-88e3-16e06cf9dd8f", percentage: 100 }],
    annotations: { "workers/message": "MCP Edge catalog 151 stage 51629767117 operation c3200a9f-0b9b-4de9-b287-9c8cff65eae7 run 51631370722" } };
  for (const change of [{}, { strategy: undefined }, { annotations: { "workers/message": "private" } }]) {
    const result = await fixture({ before: [{ ...observed, ...change }], badList: {
      success: true, result: [{ id: observed.versions[0].version_id, number: 17 }],
    } }).run();
    assert.equal(result.traffic.historicalOrigin, !Object.keys(change).length);
    assert.doesNotMatch(JSON.stringify(result), /private|workers\/message|MCP Edge/u);
  }
  await assert.rejects(fixture({ before: [observed], after: [{ ...observed, annotations: {} }],
    badList: { success: true, result: [{ id: observed.versions[0].version_id, number: 17 }] } }).run(), /INVENTORY_CHANGED/u);
});

test("requires the same collection shape as the protected stage and names only the failing read", async () => {
  for (const [params, code] of [
    [{ envelope: { errors: [{ message: "private" }] } }, "DEPLOYMENTS_ERRORS"],
    [{ badList: { success: true, result: [createItem(1)], errors: ["private"] } }, "VERSIONS_ERRORS"],
    [{ badList: { success: true, result: { items: [createItem(1)] } } }, "RESPONSE_SHAPE_INVALID"],
    [{ badList: { success: true, result: [createItem(1)], result_info: { count: 2 } } }, "PAGINATION_COUNT_MISMATCH"],
  ]) await assert.rejects(fixture(params).run(), e => formatInventoryError(e) === "cloudflare_inventory: " + code);
});

test("a null errors field on a positive numbered collection is explicitly reported, never exhaustive", async () => {
  const items = [{ id: VERSION(1), number: 91 }, { id: VERSION(2), number: 90 }];
  const result = await fixture({ badList: { success: true, result: items, errors: null,
    result_info: { page: 1, per_page: 20, total_pages: 1, count: 2 } } }).run();
  assert.equal(result.versionErrorsField, "null");
  assert.equal(result.status, "bounded_partial");
  assert.equal(result.traffic.firstListed, true);
});

for (const [name, change, code] of [
  ["reported error", { errors: [{ message: "private" }] }, "VERSIONS_ERRORS"],
  ["bad error field", { errors: {} }, "VERSIONS_ERRORS_SHAPE"],
  ["missing sequence", { errors: null, result: [createItem(1)] }, "VERSION_NUMBERS_UNVERIFIED"],
  ["duplicate sequence", { errors: null, result: [{ id: VERSION(1), number: 9 }, { id: VERSION(2), number: 9 }] }, "VERSION_NUMBERS_UNVERIFIED"],
  ["negative result", { errors: null, success: false }, "RESPONSE_SHAPE_INVALID"],
  ["malformed list", { errors: null, result: {} }, "RESPONSE_SHAPE_INVALID"],
]) test("reports only independently checked traffic on " + name, async () => {
  const f = fixture({ badList: { success: true, result: [{ id: VERSION(1), number: 1 }], ...change } });
  await assert.rejects(f.run(), err => {
    assert.equal(err.code, code);
    assert.deepEqual(err.trafficOnly, { deploymentId: VERSION(3), versionId: VERSION(1), percentage: 100 });
    assert.doesNotMatch(JSON.stringify(err), /private|firstListed/u);
    return true;
  });
  assert.equal(f.calls.filter(q => q.endsWith("/deployments")).length, 2);
});
test("an ambiguous list and changed traffic yield no evidence", async () => {
  for (const change of [
    { envelope: { errors: null } },
    { badList: { success: true, errors: [{}], result: [] }, after: [{ ...active, id: VERSION(4) }] },
    { badList: { success: true, errors: [{}], result: [] }, after: [] },
  ]) await assert.rejects(fixture(change).run(), err => err instanceof InventoryError && !err.trafficOnly);
});
test("a changed version number on the same IDs cannot be reconciled", async () => {
  const f = fixture({ renumber: true });
  await assert.rejects(f.run(), err => err.code === "INVENTORY_CHANGED" && !err.trafficOnly);
});

test("reports an active version separately from a newer unserved version", async () => {
  const result = await fixture({ first: [2, 1] }).run();
  assert.equal(result.traffic.firstListed, false);
  assert.equal(result.traffic.versionId, VERSION(1));
  assert.equal(result.versions[0].id, VERSION(2));
});

for (const [label, change] of Object.entries({
  "ambiguous deployment": { before: [] },
  "extra deployment": { before: Array(101).fill(active) },
  "split traffic": { before: [{ ...active, versions: [...active.versions, ...active.versions] }] },
  "partial traffic": { before: [{ ...active, versions: [{ version_id: VERSION(1), percentage: 99 }] }] },
  "string percentage": { before: [{ ...active, versions: [{ version_id: VERSION(1), percentage: "100" }] }] },
  "private ID": { before: [{ ...active, id: "private" }] },
  "non-version": { before: [{ ...active, versions: [{ version_id: "private", percentage: 100 }] }] },
  "unknown active": { first: [2, 3] },
  "same version redeployed": { after: [{ ...active, id: VERSION(4) }] },
  "reroute": { after: [{ ...active, versions: [{ version_id: VERSION(2), percentage: 100 }] }] },
  "version during read": { later: [4, 1, 2] },
  "error in provider reply": { envelope: { errors: [{ message: "private" }] } },
  "oversized response": { extra: { note: "private".repeat(50000) } },
  "access denied": { status: 403 },
  "provider error": { success: false },
  "network failure": { network: true },
})) test("returns no traffic evidence on " + label, async () => {
  await assert.rejects(fixture(change).run(), e => {
    assert.ok(e instanceof InventoryError);
    assert.doesNotMatch(formatInventoryError(e), /private|synthetic-read/u);
    return true;
  });
});

test("rejects incorrect inputs before the first read", async () => {
  let count = 0;
  for (const input of [{ ...args, accountId: "wrong" }, { ...args, token: "" }]) {
    await assert.rejects(inventoryGatewayTraffic(input, async () => { count++; }), InventoryError);
  }
  assert.equal(count, 0);
});

test("inventory workflow is isolated, main-pinned, read-only, and has no release action", async () => {
  const yaml = await import("yaml");
  const text = await readFile(".github/workflows/cloudflare-version-inventory.yml", "utf8");
  const doc = yaml.parseDocument(text, { uniqueKeys: true });
  assert.equal(doc.errors.length, 0);
  const flow = doc.toJS();
  assert.ok(flow.on.workflow_dispatch.inputs.expected_main_sha.required);
  assert.ok(flow.on.workflow_dispatch.inputs.operation_id.required);
  assert.equal(flow["run-name"], "${{ format('mcp-cloudflare-inventory-{0}', inputs.operation_id) }}");
  assert.ok(JSON.stringify(flow.jobs.preflight).includes("OPERATION_ID"));
  assert.ok(JSON.stringify(flow.jobs.preflight).includes("GITHUB_RUN_ATTEMPT"));
  assert.deepEqual(flow.permissions, { contents: "read" });
  assert.equal(flow.jobs.inventory.environment, "cloudflare-observability");
  assert.equal(flow.jobs.inventory.permissions.contents, "read");
  assert.equal(flow.concurrency["cancel-in-progress"], false);
  const steps = flow.jobs.inventory.steps;
  assert.equal(steps.filter(s => s.uses?.startsWith("actions/checkout@")).length, 1);
  assert.equal(steps.find(s => s.uses?.startsWith("actions/checkout@")).with.ref,
    "${{ inputs.expected_main_sha }}");
  assert.equal(steps.find(s => s.uses?.startsWith("actions/checkout@")).with["persist-credentials"], false);
  const audit = JSON.stringify(flow);
  assert.ok(audit.includes("CF_PROVENANCE_READ_TOKEN"));
  assert.ok(audit.includes("list-cloudflare-worker-versions.mjs"));
  for (const forbidden of ["wrangler versions upload", "wrangler deploy", "CLOUDFLARE_API_TOKEN"]) {
    assert.ok(!audit.includes(forbidden), forbidden);
  }

  // The legacy inventory still cannot upload; only the protected witness has an exception.
  assert.deepEqual(Object.keys(flow.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(flow.jobs), ["preflight", "inventory", "vm2-witness-attestation"]);
  assert.equal(flow.env, undefined);
  assert.equal(flow.jobs.preflight.if, "${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' }}");
  assert.deepEqual(flow.jobs.preflight.permissions, { contents: "read" });
  assert.deepEqual(flow.jobs.inventory.permissions, { contents: "read" });
  const witness = flow.jobs["vm2-witness-attestation"];
  assert.deepEqual(witness.needs, ["preflight", "inventory"]);
  assert.equal(witness.if, "${{ inputs.read_kind == 'vm2-witness' && needs.preflight.result == 'success' && needs.inventory.result == 'success' }}");
  assert.deepEqual(witness.permissions, { contents: "read", "id-token": "write", attestations: "write" });
  assert.equal(witness.environment, undefined);
  assert.equal(witness.env, undefined);
  assert.doesNotMatch(JSON.stringify(witness), /\b(?:secrets|CF_PROVENANCE_READ_TOKEN|CF_ACCOUNT_ID|CLOUDFLARE_ACCOUNT_ID)\b/iu);
  assert.deepEqual(witness.steps.map(step => step.uses ?? null), [
    null, "actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6",
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  ]);
  assert.match(witness.steps[0].run, /WITNESS_OUTBOUND_SCOPE_INVALID/u);
  assert.match(witness.steps[0].run, /writeFileSync\(e\.RUNNER_TEMP\+'\/receipt\.json'/u);
  const receipt = "${{ runner.temp }}/receipt.json";
  assert.deepEqual(witness.steps[1].with, { "subject-path": receipt });
  const uploads = Object.entries(flow.jobs).flatMap(([job, config]) => config.steps
    .filter(step => /^actions\/upload-artifact(?:@|$)/iu.test(step.uses ?? ""))
    .map(step => ({ job, step })));
  assert.deepEqual(uploads, [{ job: "vm2-witness-attestation", step: {
    name: "Upload only sanitized commitments",
    uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
    with: {
      name: "vm2-prod-witness-${{ inputs.operation_id }}", path: receipt,
      "if-no-files-found": "error", "retention-days": 1,
    },
  } }]);
});

const WITNESS_WORKER = "b".repeat(32);
const WITNESS_NAMESPACE = "c".repeat(32);
const WITNESS_REQUEST = { planSha: "d".repeat(64), stage: "before", nonce: VERSION(10), headSha: "e".repeat(40) };
const WITNESS_DEPLOYMENT = { id: VERSION(20), versions: [{ version_id: VERSION(21), percentage: 100 }] };
const WITNESS_HISTORY = { id: VERSION(30), versions: [{ version_id: VERSION(31), percentage: 100 }] };
const WITNESS_DATE = "2026-08-17";
function mockProductionWitness({ deployments = [WITNESS_DEPLOYMENT], after = deployments, versionFields = {} } = {}) {
  const base = "/client/v4/accounts/" + ACCOUNT + "/workers";
  const worker = "/workers/mcp-access-stack";
  const list = "/scripts/mcp-access-stack/deployments";
  const version = "/workers/" + WITNESS_WORKER + "/versions/" + VERSION(21);
  const calls = [];
  let deploymentReads = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.slice(base.length);
    assert.equal(u.origin, "https://api.cloudflare.com");
    assert.ok(u.pathname.startsWith(base + "/"));
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.authorization, "Bearer " + TOKEN);
    calls.push({ path, search: u.search });
    let result;
    if (path === worker) result = { name: "mcp-access-stack", id: WITNESS_WORKER,
      subdomain: { enabled: true, previews_enabled: false, url: "https://mcp-access-stack.synthetic.workers.dev" } };
    else if (path === list) result = { deployments: deploymentReads++ === 0 ? deployments : after };
    else if (path === version) result = { id: VERSION(21), compatibility_date: WITNESS_DATE, bindings: [
      { name: "MCP_SESSION", type: "durable_object_namespace", class_name: "McpSession", namespace_id: WITNESS_NAMESPACE },
    ], ...versionFields };
    else assert.fail("unexpected witness GET");
    return Response.json({ success: true, errors: [], result });
  };
  const read = () => collectProductionWitness(
    { accountId: ACCOUNT, token: TOKEN, request: WITNESS_REQUEST }, fetchImpl, () => 1234567);
  const expected = [worker, list, version, worker, list].map(path => ({ path, search: "" }));
  return { read, calls, expected };
}

test("witness compatibility: bounded history uses only the first active deployment", async () => {
  const m = mockProductionWitness({ deployments: [WITNESS_DEPLOYMENT, WITNESS_HISTORY],
    versionFields: { compatibility_flags: [] } });
  const out = await m.read();
  assert.equal(out.commitments.deployment, commitment(WITNESS_REQUEST.planSha, "deployment", VERSION(20)));
  assert.equal(out.commitments.version, commitment(WITNESS_REQUEST.planSha, "version", VERSION(21)));
  assert.deepEqual(m.calls, m.expected);
});

test("witness compatibility: omitted and explicit empty flags yield identical commitments", async () => {
  const omitted = mockProductionWitness();
  const explicitEmpty = mockProductionWitness({ versionFields: { compatibility_flags: [] } });
  const explicit = mockProductionWitness({ versionFields: { compatibility_flags: ["z_flag", "a_flag"] } });
  assert.deepEqual(await omitted.read(), await explicitEmpty.read());
  const out = await explicit.read();
  assert.equal(out.commitments.runtime,
    commitment(WITNESS_REQUEST.planSha, "runtime", JSON.stringify([WITNESS_DATE, ["a_flag", "z_flag"]])));
  for (const m of [omitted, explicitEmpty, explicit]) assert.deepEqual(m.calls, m.expected);
});

test("witness compatibility: malformed lists, split traffic, changed deployments and invalid flags fail closed", async () => {
  const scenarios = [
    [{ deployments: {} }, "CF_PRODUCTION_DEPLOYMENT_LIST_SHAPE_UNVERIFIED"],
    [{ deployments: [] }, "CF_PRODUCTION_DEPLOYMENT_LIST_SIZE_UNVERIFIED"],
    [{ deployments: Array(101).fill(WITNESS_DEPLOYMENT) }, "CF_PRODUCTION_DEPLOYMENT_LIST_SIZE_UNVERIFIED"],
    [{ deployments: [{ ...WITNESS_DEPLOYMENT, versions: [{ version_id: VERSION(21), percentage: 50 },
      { version_id: VERSION(31), percentage: 50 }] }, WITNESS_DEPLOYMENT] }, "CF_PRODUCTION_TRAFFIC_NOT_SINGLE_100"],
    [{ after: [{ ...WITNESS_DEPLOYMENT, id: VERSION(30) }], versionFields: { compatibility_flags: [] } },
      "CF_PRODUCTION_CHANGED_DURING_METADATA_READ"],
    ...[null, "", ["a_flag", "a_flag"]].map(compatibility_flags =>
      [{ versionFields: { compatibility_flags } }, "CF_PRODUCTION_VERSION_METADATA_UNVERIFIED"]),
  ];
  for (const [options, message] of scenarios) await assert.rejects(mockProductionWitness(options).read(), { message });
});
