import { pilotOriginReport } from "./edge-owner-pilot.mjs";
import { pathToFileURL } from "node:url";
import path from "node:path";

// Inventory is deliberately restricted to one Worker, GET, and 100 entries maximum.
// No author identities, bindings, script content, account id, or tokens enter output.
const API = "https://api.cloudflare.com/client/v4/accounts/";
const WORKER = "mcp-access-stack";
const ACCOUNT = /^[a-f0-9]{32}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const PER_PAGE = 20;
const MAX_PAGES = 5;
const MAX_BODY_BYTES = 256 * 1024;
const SOURCES = new Set(["unknown", "api", "wrangler", "terraform", "dash",
  "cf_cli", "dash_template", "integration", "quick_editor", "playground", "workersci"]);

export class InventoryError extends Error {
  constructor(code, status = null) {
    super(code);
    this.name = "InventoryError";
    this.code = code;
    this.httpStatus = Number.isInteger(status) && status >= 100 && status <= 599
      ? status : null;
  }
}
function fail(code, status = null) { throw new InventoryError(code, status); }
export function formatInventoryError(error) {
  const code = error instanceof InventoryError ? error.code : "UNEXPECTED_ERROR";
  return "cloudflare_inventory: " + code +
    (error instanceof InventoryError && error.httpStatus !== null
      ? " http_status=" + error.httpStatus : "");
}
function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function time(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
}
async function boundedJson(response) {
  if (response.status !== 200) fail("CLOUDFLARE_READ_FAILED", response.status);
  const reader = response.body?.getReader();
  if (!reader) fail("RESPONSE_STREAM_INVALID");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) fail("RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof InventoryError) throw error;
    fail("CLOUDFLARE_NETWORK_FAILED");
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(out));
  } catch { fail("RESPONSE_JSON_INVALID"); }
}
function parsePage(body, page) {
  // Use the array endpoint used by edge-stage-operation-versions.mjs.
  // The legacy scripts endpoint exposes a different, nested representation.
  if (!record(body) || body.success !== true || !Array.isArray(body.result) ||
      body.result.length > PER_PAGE) fail("RESPONSE_SHAPE_INVALID");
  const info = body.result_info;
  if (info !== undefined && !record(info)) fail("PAGINATION_SHAPE_INVALID");
  if (info && "count" in info && info.count !== body.result.length) fail("PAGINATION_COUNT_MISMATCH");
  if (info && "page" in info && info.page !== page) {
    fail("PAGINATION_PAGE_MISMATCH");
  }
  if (info && "per_page" in info && info.per_page !== PER_PAGE) {
    fail("PAGINATION_PER_PAGE_MISMATCH");
  }
  if (info && "total_pages" in info &&
      (!Number.isSafeInteger(info.total_pages) || info.total_pages < page)) {
    fail("PAGINATION_TOTAL_PAGES_INVALID");
  }
  if (info && Number.isSafeInteger(info.total_pages) &&
      info.total_pages > page && body.result.length === 0) {
    fail("PAGINATION_EMPTY_NONFINAL");
  }
  const items = body.result.map(item => {
    if (!record(item) || typeof item.id !== "string" || !UUID.test(item.id)) {
      fail("VERSION_ID_INVALID");
    }
    if ((body.errors === null || Object.hasOwn(item, "number")) &&
        (!Number.isSafeInteger(item.number) || item.number <= 0)) fail("VERSION_NUMBERS_UNVERIFIED");
    return {
      id: item.id,
      ...(item.number === undefined ? {} : { number: item.number }),
      createdOn: time(item.created_on),
      source: SOURCES.has(item.source) ? item.source : "unverified",
    };
  });
  const hasTotalPages = info && Number.isSafeInteger(info.total_pages);
  const hasMore = hasTotalPages
    ? page < info.total_pages : items.length === PER_PAGE;
  const completenessVerified = Boolean(hasTotalPages &&
    info.page === page && info.per_page === PER_PAGE);
  return { items, hasMore, completenessVerified, nullErrors: body.errors === null };
}
function validateInput(input) {
  if (typeof input?.accountId !== "string" || !ACCOUNT.test(input.accountId)) {
    fail("ACCOUNT_ID_INVALID");
  }
  if (typeof input.token !== "string" || input.token.length < 12) fail("READ_TOKEN_MISSING");
  return API + input.accountId + "/workers";
}

async function read(url, input, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: "Bearer " + input.token, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch { fail("CLOUDFLARE_NETWORK_FAILED"); }
  const body = await boundedJson(response);
  if (record(body) && body.success === true && Object.hasOwn(body, "errors") &&
      (!Array.isArray(body.errors) || body.errors.length)) {
    if (url.endsWith("/deployments")) fail("DEPLOYMENTS_ERRORS");
    // Only a positive, numbered list may report a null optional errors
    // field. Preserve that fact in the result. No list can grant a write.
    if (body.errors !== null) fail(Array.isArray(body.errors) ? "VERSIONS_ERRORS" : "VERSIONS_ERRORS_SHAPE");
  }
  return body;
}

async function pageAt(prefix, page, input, fetchImpl) {
  const url = prefix + "/workers/" + WORKER + "/versions?page=" + page + "&per_page=" + PER_PAGE;
  return parsePage(await read(url, input, fetchImpl), page);
}

export async function inventoryWorkerVersions(input, fetchImpl = fetch) {
  const prefix = validateInput(input);
  const seen = new Set();
  const versions = [];
  let pagesRead = 0;
  let hasMore = false;
  let completenessVerified = false;
  let nullErrors;
  const numbers = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const parsed = await pageAt(prefix, page, input, fetchImpl);
    if (page === 1) nullErrors = parsed.nullErrors;
    if (parsed.nullErrors !== nullErrors) fail("INVENTORY_CHANGED");
    for (const item of parsed.items) {
      if (seen.has(item.id)) fail("DUPLICATE_VERSION_ID");
      if (item.number !== undefined) {
        if (numbers.has(item.number)) fail("VERSION_NUMBERS_UNVERIFIED");
        numbers.add(item.number);
      }
      seen.add(item.id);
      versions.push(item);
    }
    pagesRead = page;
    hasMore = parsed.hasMore;
    completenessVerified = parsed.completenessVerified;
    if (!hasMore) break;
  }
  return { worker: WORKER, status: nullErrors || hasMore || !completenessVerified ? "bounded_partial" : "complete",
    ...(nullErrors ? { versionErrorsField: "null" } : {}), pagesRead, versions };
}

async function readTraffic(prefix, input, fetchImpl) {
  const body = await read(prefix + "/scripts/" + WORKER + "/deployments", input, fetchImpl);
  const rows = body?.result?.deployments;
  // As in the protected metadata witness, the first deployment serves traffic.
  if (body?.success !== true || !Array.isArray(rows) || !rows.length || rows.length > 100)
    fail("INVALID_DEPLOYMENT_HISTORY");
  const current = rows[0];
  const versions = current?.versions;
  if (typeof current?.id !== "string" || !UUID.test(current.id) ||
      !Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100 ||
      typeof versions[0].version_id !== "string" || !UUID.test(versions[0].version_id))
    fail("SINGLE_DEPLOYMENT_UNVERIFIED");
  return { deploymentId: current.id, versionId: versions[0].version_id, percentage: 100, ...pilotOriginReport(current) };
}

// A point-in-time observation. An independent stage must still enforce its
// own exact pins, configuration, exclusion and inheritance checks before upload.
export async function inventoryGatewayTraffic(input, fetchImpl = fetch) {
  const prefix = validateInput(input);
  const before = await readTraffic(prefix, input, fetchImpl);
  let inventory, again, problem;
  try {
    inventory = await inventoryWorkerVersions(input, fetchImpl);
    if (!inventory.versions.some(v => v.id === before.versionId)) fail("ACTIVE_VERSION_OUTSIDE_INVENTORY");
    again = await pageAt(prefix, 1, input, fetchImpl);
  } catch (error) {
    if (!(error instanceof InventoryError)) throw error;
    problem = error;
  }
  // A list failure cannot establish the latest version. Recheck traffic
  // independently and keep the command failed, even if both reads agree.
  const after = await readTraffic(prefix, input, fetchImpl);
  if (before.deploymentId !== after.deploymentId || before.versionId !== after.versionId ||
      before.historicalOrigin !== after.historicalOrigin) fail("INVENTORY_CHANGED");
  if (problem) {
    problem.trafficOnly = before;
    throw problem;
  }
  if (again.nullErrors !== (inventory.versionErrorsField === "null") ||
      JSON.stringify(again.items) !== JSON.stringify(inventory.versions.slice(0, PER_PAGE)))
    fail("INVENTORY_CHANGED");
  return { ...inventory, traffic: { ...before, firstListed: inventory.versions[0].id === before.versionId } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await inventoryGatewayTraffic({
      accountId: process.env.CF_ACCOUNT_ID,
      token: process.env.CF_PROVENANCE_READ_TOKEN,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error instanceof InventoryError && error.trafficOnly) {
      console.log(JSON.stringify({ worker: WORKER, status: "versions_unverified", trafficOnly: error.trafficOnly }));
    }
    console.error(formatInventoryError(error));
    process.exitCode = 1;
  }
}
