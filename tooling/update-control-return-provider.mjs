// A point-in-time observation of the legacy scripts API. The filtered list
// cannot establish the latest unfiltered upload or guarantee a future return.
import { createHash } from "node:crypto";

const ACCOUNT_SHA256 = "6bb69bfda670fd355ba985319c6a6f9bd483691f0a274169939177921be2b0bd";
const DEPLOYMENT = "0348e4fc-7fdb-485e-a890-497615741a16";
const VERSION = "66f27a00-7a78-4745-8f70-5e774eddcfa0";
const MAX_BYTES = 256 * 1024;
const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
const empty = x => Array.isArray(x) && x.length === 0;
const uuid = x => typeof x === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(x)
  && x !== "00000000-0000-0000-0000-000000000000";
const validTime = x => Number.isSafeInteger(x) && x > 0 && new Date(x).getTime() === x;
// OFF diagnostics. Only module-private symbols select an output category.
// Never inspect or stringify a thrown value from an input, response or stream.
const reports = new Map();
function issue(cause, reason = "inconclusive_response") {
  const key = Symbol();
  reports.set(key, { reason, cause });
  return key;
}
const configuration = issue("settings", "configuration"), timeWindow = issue("clock", "configuration");
const transport = issue("request", "transport"), deadline = issue("timeout", "transport");
const target = issue("response_target", "transport"), stream = issue("stream", "transport");
const rate = issue("rate_signal", "rate_limit"), mismatch = issue("different_origin", "origin_mismatch");
const absent = issue("not_observed", "version_not_observed");
const invalid = Object.fromEntries([
  "unexpected", "http_access", "http_not_found", "http_request", "http_server", "http_status",
  "partial", "media_type", "body_missing", "declared_size", "body_size", "body_length",
  "utf8", "json", "duplicate_keys", "number_encoding", "success", "errors", "messages",
  "envelope", "pagination", "deployment_list", "deployment_order", "traffic", "version_list",
].map(cause => [cause, issue(cause)]));
function failed(phase, key) {
  const { reason, cause } = reports.get(key) ?? reports.get(invalid.unexpected);
  return Object.freeze({ status: "unverified", reason, phase, cause, activeAt100: false,
    latestDeployable: false, authorizes: false });
}
function check(ok, error) { if (!ok) throw error; }

// JSON allows exponents. Accept a positive, safe integer only if its
// decimal digits match the source exactly. Bound padding by input length,
// never by an exponent or by the magnitude of the numeric value.
function exactInteger(source, value) {
  if (/^\d+(?:\.0+)?$/u.test(source)) return true;
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  const parts = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/u.exec(source);
  if (!parts) return false;
  const [, whole, fraction = "", exponent] = parts;
  const digits = (whole + fraction).replace(/^0+/u, "");
  const expected = String(value);
  return Number(exponent) === expected.length - digits.length + fraction.length
    && digits.padEnd(expected.length, "0") === expected.padEnd(digits.length, "0");
}

function parse(bytes, filtered) {
  // Reject duplicate JSON fields, including escaped spellings. Count the
  // key tokens in valid JSON independently of the surviving object keys.
  let text, doc, keys = 0;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw invalid.utf8; }
  try {
    doc = JSON.parse(text, (key, value, context) => {
      if (record(value)) keys += Object.keys(value).length;
      if (typeof value === "number" && (key === "number" || key === "percentage") && Number.isInteger(value))
        check(exactInteger(context.source, value), invalid.number_encoding);
      return value;
    });
  } catch (error) { throw error === invalid.number_encoding ? error : invalid.json; }
  for (const [, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)) if (colon) keys--;
  check(keys === 0, invalid.duplicate_keys);
  check(record(doc), invalid.envelope);
  check(doc.success === true, invalid.success);
  check(empty(doc.errors), invalid.errors);
  check(empty(doc.messages) || (!filtered && doc.messages == null), invalid.messages);
  check(!filtered || !Object.hasOwn(doc, "result_info"), invalid.pagination);
  check(Object.keys(doc).every(k => ["success", "errors", "messages", "result", "result_info"].includes(k))
    && record(doc.result) && Object.keys(doc.result).every(k => k === (filtered ? "items" : "deployments")), invalid.envelope);
  // The deployments endpoint guarantees that the active deployment is
  // first. A later history page cannot identify the active deployment.
  if (!filtered && Object.hasOwn(doc, "result_info")) {
    const info = doc.result_info;
    check(Array.isArray(doc.result.deployments), invalid.deployment_list);
    const length = doc.result.deployments.length;
    check(record(info) && Object.entries(info).every(([k, v]) =>
      ["page", "per_page", "total_pages", "count", "total_count"].includes(k) && Number.isSafeInteger(v) && v > 0), invalid.pagination);
    const { page, per_page: size, total_pages: pages, count, total_count: total } = info;
    check((page === undefined || page === 1) && (count === undefined || count === length)
      && (size === undefined || (size >= length && size <= 100)) && (total === undefined || total >= length)
      && (!pages || !size || !total || Math.ceil(total / size) === pages), invalid.pagination);
  }
  return doc.result;
}

function active({ deployments }) {
  check(Array.isArray(deployments) && deployments.length > 0 && deployments.length <= 100, invalid.deployment_list);
  const ids = new Set();
  let latest = Infinity;
  for (const row of deployments) {
    check(record(row) && uuid(row.id) && !ids.has(row.id) && row.strategy === "percentage"
      && Array.isArray(row.versions) && row.versions.length > 0, invalid.deployment_list);
    ids.add(row.id);
    if (Object.hasOwn(row, "created_on")) {
      const at = Date.parse(row.created_on);
      check(typeof row.created_on === "string" && Number.isFinite(at) && at <= latest, invalid.deployment_order);
      latest = at;
    }
  }
  for (const row of deployments) {
    const seen = new Set();
    let total = 0;
    for (const part of row.versions) {
      check(record(part) && uuid(part.version_id) && !ids.has(part.version_id) && !seen.has(part.version_id)
        && Number.isFinite(part.percentage) && part.percentage > 0 && part.percentage <= 100, invalid.traffic);
      seen.add(part.version_id);
      total += part.percentage;
    }
    check(Math.abs(total - 100) < 0.001, invalid.traffic);
  }
  const first = deployments[0];
  return first.id === DEPLOYMENT && first.versions.length === 1
    && first.versions[0].version_id === VERSION && first.versions[0].percentage === 100;
}

function eligible({ items }) {
  if (items === undefined || empty(items)) return failed("eligibility", absent);
  check(Array.isArray(items) && items.length <= 100, invalid.version_list);
  const ids = new Set(), numbers = new Set();
  for (const row of items) {
    check(record(row) && uuid(row.id) && row.id !== DEPLOYMENT && !ids.has(row.id)
      && Number.isSafeInteger(row.number) && row.number > 0 && !numbers.has(row.number)
      && row.number <= items[0].number && (!Object.hasOwn(row, "metadata") || record(row.metadata)), invalid.version_list);
    ids.add(row.id);
    numbers.add(row.number);
  }
  // #414 counted 81 uploads. That count does not pin a sequential number.
  if (!ids.has(VERSION)) return failed("eligibility", absent);
  if (items[0].id !== VERSION) return failed("eligibility", mismatch);
  return Object.freeze({ status: "observed", activeAt100: true, latestDeployable: true, authorizes: false });
}

function rateLimited({ status, headers }) {
  return status === 429 || headers.has("retry-after")
    || ["x-ratelimit-remaining", "ratelimit-remaining"].some(key =>
      headers.has(key) && !/^[1-9]\d*$/u.test(headers.get(key)))
    || /(?:^|[;,])\s*r\s*=\s*0+(?=\s*(?:[;,]|$))/iu.test(headers.get("ratelimit") ?? "");
}

async function receive(send, url, token, signal, filtered) {
  let response;
  try {
    response = await send(url, { method: "GET", redirect: "error", credentials: "omit", cache: "no-store",
      headers: { authorization: "Bearer " + token, accept: "application/json" }, signal });
  } catch { throw transport; }
  check(!signal.aborted && response.redirected === false && response.url === url, target);
  check(!rateLimited(response), rate);
  const status = response.status;
  if (status === 401 || status === 403) throw invalid.http_access;
  if (status === 404) throw invalid.http_not_found;
  if (Number.isInteger(status) && status >= 400 && status < 500) throw invalid.http_request;
  if (Number.isInteger(status) && status >= 500 && status < 600) throw invalid.http_server;
  check(status !== 206 && !response.headers.has("content-range"), invalid.partial);
  check(status === 200, invalid.http_status);
  check(response.body, invalid.body_missing);
  check(/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/iu.test(response.headers.get("content-type") ?? ""), invalid.media_type);
  const length = response.headers.get("content-length");
  check(length === null || (/^[1-9]\d*$/u.test(length) && Number(length) <= MAX_BYTES), invalid.declared_size);
  const bytes = Buffer.alloc(MAX_BYTES);
  let size = 0;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      check(!signal.aborted, transport);
      if (done) break;
      check(value instanceof Uint8Array && value.length > 0 && size + value.length <= MAX_BYTES, invalid.body_size);
      bytes.set(value, size);
      size += value.length;
    }
  } catch (error) {
    throw error === invalid.body_size ? error : stream;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
  }
  check(length === null || response.headers.has("content-encoding") || size === Number(length), invalid.body_length);
  return parse(bytes.subarray(0, size), filtered);
}

export async function inspectReturn(input) {
  let phase = "setup";
  try {
    check(record(input), configuration);
    const { account, token, send, now, until } = input;
    check(typeof account === "string" && /^[a-f0-9]{32}$/u.test(account)
      && createHash("sha256").update(account).digest("hex") === ACCOUNT_SHA256
      && typeof token === "string" && token.length <= 4096 && /^[A-Za-z0-9._~+/-]+=*$/u.test(token)
      && typeof send === "function" && typeof now === "function" && validTime(until), configuration);
    const root = "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/scripts/mcp-v3-update-control/";
    let previous = 0;
    function remaining() {
      const time = now();
      check(validTime(time) && time >= previous && time < until, timeWindow);
      previous = time;
      return until - time;
    }
    async function get(filtered) {
      const url = root + (filtered ? "versions?deployable=true" : "deployments");
      const delay = Math.min(15000, remaining());
      phase = filtered ? "eligibility" : "deployment";
      const controller = new AbortController();
      let timer;
      try {
        const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(deadline), delay); });
        const result = await Promise.race([receive(send, url, token, controller.signal, filtered), timeout]);
        remaining();
        return result;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
    if (!active(await get(false))) return failed(phase, mismatch);
    const result = eligible(await get(true));
    remaining();
    return result;
  } catch (error) {
    return failed(phase, error);
  }
}
