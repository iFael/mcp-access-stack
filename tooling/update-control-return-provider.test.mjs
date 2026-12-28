// No network. The public fixture carries only reviewed identifiers.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { reservation } from "./testing/edge-plan-inheritance.mjs";
import { inspectReturn } from "./update-control-return-provider.mjs";

const { before } = reservation();
const { accountId: account, deployment: { id: deployment }, version: { id: version } } = before;
const other = "df6e5d5b-4786-46fe-88da-288c37df4fdc";
const last = "97599a67-496b-4b67-9cd7-5b0749935c10";
const root = "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/scripts/mcp-v3-update-control/";
const urls = [root + "deployments", root + "versions?deployable=true"];
const token = "synthetic-not-a-credential";
const start = 1800000000000;
const bad = "inconclusive_response";
const data = () => [
  { success: true, errors: [], messages: [], result: { deployments: [
    { id: deployment, strategy: "percentage", created_on: "2026-12-20T12:00:00Z",
      versions: [{ version_id: version, percentage: 100 }] },
    { id: last, strategy: "percentage", created_on: "2026-12-19T10:00:00Z",
      versions: [{ version_id: other, percentage: 100 }] },
  ] } },
  { success: true, errors: [], messages: [], result: { items: [
    { id: version, number: 109, metadata: { author_email: "private@example.test", source: "api",
      created_on: "2026-12-20T12:00:00Z", hasPreview: false } },
    { id: other, number: 17 },
  ] } },
];

function reply(body, url, init = {}) {
  const response = body instanceof Response ? body : Response.json(body, init);
  return Object.defineProperty(response, "url", { value: url });
}

async function run({ reason, count = 2, modify = () => {}, respond = (doc, url) => reply(doc, url),
  options = {} } = {}) {
  const docs = data(), calls = [];
  modify(...docs);
  const result = await inspectReturn({ account, token, now: () => start, until: start + 30000,
    send(url, init) {
      const n = calls.length;
      calls.push([url, init, init.signal.aborted]);
      return respond(docs[n], url, n, init);
    }, ...options });
  assert.deepEqual(result, reason ? { status: "unverified", reason, activeAt100: false,
    latestDeployable: false, authorizes: false }
    : { status: "observed", activeAt100: true, latestDeployable: true, authorizes: false });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(calls.map(call => call[0]), urls.slice(0, count));
  for (const [, { signal, ...init }, wasAborted] of calls) {
    assert.deepEqual(init, { method: "GET", redirect: "error", cache: "no-store", credentials: "omit",
      headers: { authorization: "Bearer " + token, accept: "application/json" } });
    assert.ok(signal instanceof AbortSignal && !wasAborted && signal.aborted);
  }
  return result;
}

test("only two serial GETs, no pagination, eligible subset and no assumption that 81 uploads means version 81", async () => {
  let completed = false;
  await run({ respond(doc, url, n) {
    if (n === 1 && !completed) throw Error("parallel request");
    const text = JSON.stringify(doc, null, 2);
    return reply(new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(Buffer.from(text));
        controller.close();
        if (n === 0) completed = true;
      },
    }), { headers: { "content-type": "application/json; charset=UTF-8" } }), url);
  } });
  for (const number of [1, 81, 182]) await run({ modify(a, b) {
    delete a.messages;
    b.result.items = [{ id: version, number }];
  } });
});

test("deployment history can include documented first-page metadata without following it", async () => {
  for (const info of [{ page: 1, count: 2, per_page: 10, total_count: 81, total_pages: 9 },
    { count: 2 }, { page: 1, total_pages: 1 }, {}])
    await run({ modify: a => a.result_info = info });
  for (const info of [null, [], { count: 3 }, { per_page: 1 }, { page: 2 }, { page: "1" },
    { total_count: 1 }, { total_pages: 0 }, { page: 1, cursor: "other" },
    { per_page: 100, total_count: 81, total_pages: 2 }])
    await run({ modify: a => a.result_info = info, reason: bad, count: 1 });
});

for (const [label, options] of Object.entries({
  "synthetic account": { account: "a".repeat(32) }, "other account": { account: account.toUpperCase() },
  "extra path": { account: account + "/workers" }, "token omitted": { token: undefined },
  "empty token": { token: "" }, "newline in token": { token: token + "\nX-Test: private" },
  "unbounded token": { token: "a".repeat(4097) }, "wrong token type": { token: [token] },
  "missing transport": { send: undefined }, "missing clock": { now: undefined },
  "bad clock": { now: () => NaN }, "bad deadline": { until: Infinity },
  "expired deadline": { until: start }, "invalid date": { until: Number.MAX_SAFE_INTEGER },
})) test("no reads on " + label, () => run({ options, count: 0, reason: "configuration" }));

for (const [label, fn] of Object.entries({
  "different active deployment": d => d.id = "db83c63a-6db6-428c-af9e-8ab9b878c662",
  "active version shares only the prefix": d => d.versions[0].version_id = version.slice(0, 8) + other.slice(8),
  "split traffic": d => {
    d.versions[0].percentage = 75;
    d.versions.push({ version_id: other, percentage: 25 });
  },
})) test(label, () => run({ count: 1, reason: "origin_mismatch",
  modify: a => fn(a.result.deployments[0]) }));

for (const [label, fn] of Object.entries({
  "no deployments": d => d.length = 0, "duplicate deployment": d => d.push(d[0]),
  "older row ordered first": d => d.reverse(), "wrong strategy": d => d[0].strategy = "other",
  "missing active version": d => d[0].versions.pop(), "ambiguous history": d => d[1].id = version,
  "invalid share": d => d[0].versions[0].percentage = "100",
  "invalid timestamp": d => d[0].created_on = "unknown",
})) test(label, () => run({ count: 1, reason: bad, modify: a => fn(a.result.deployments) }));

for (const [label, fn] of Object.entries({
  "wrong list shape": b => b.result = b.result.items,
  "non-array items": b => b.result.items = {},
  "pagination": b => b.result_info = { total_pages: 2 },
  "duplicate version": b => b.result.items.push({ id: other, number: 1 }),
  "duplicate number": b => b.result.items[1].number = 109,
  "later item has higher number": b => b.result.items[1].number = 110,
  "deployment as version": b => b.result.items[1].id = deployment,
  "nil UUID": b => b.result.items[1].id = "00000000-0000-0000-0000-000000000000",
  "only a prefix": b => b.result.items[0].id = version.slice(0, 8),
  "missing version ID": b => { delete b.result.items[1].id; },
  "missing number": b => { delete b.result.items[0].number; },
  "unsafe number": b => b.result.items[0].number = Number.MAX_SAFE_INTEGER + 1,
  "negative number": b => b.result.items[1].number = -1, "zero": b => b.result.items[1].number = 0,
  "fraction": b => b.result.items[1].number = 1.5, "string": b => b.result.items[0].number = "109",
  "invalid metadata": b => b.result.items[0].metadata = false,
  "missing messages": b => { delete b.messages; }, "null messages": b => b.messages = null,
  "over 100 versions": b => b.result.items = Array.from({length: 101}, (_, n) => n
    ? { id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), number: n }
    : b.result.items[0]),
})) test(label, () => run({ reason: bad, modify: (_, b) => fn(b) }));

test("absence is unverified, including when the filter omits items", async () => {
  for (const items of [[], undefined, [{ id: other, number: 81 }]])
    await run({ reason: "version_not_observed", modify: (_, b) => b.result.items = items });
  await run({ reason: "origin_mismatch", modify(_, b) {
    b.result.items[0].id = other;
    b.result.items[1].id = version;
  } });
});

for (const n of [0, 1]) {
  const on = n === 0 ? "deployments " : "deployable ";
  for (const [label, mutate] of Object.entries({
    "provider error": doc => doc.errors.push({ code: 403, message: token + "\n::error::private" }),
    "missing errors": doc => { delete doc.errors; }, "null errors": doc => doc.errors = null,
    "error shadow": doc => doc.error = {}, "messages": doc => doc.messages.push({message: "::error::private"}),
    "unsuccessful": doc => doc.success = false, "null result": doc => doc.result = null,
  })) test(on + label, () => run({ reason: bad, count: n + 1, modify: (...docs) => mutate(docs[n]) }));

  const raw = (value, headers = {}) => new Response(value, { headers: { "content-type": "application/json", ...headers } });
  for (const [label, [reason, generate]] of Object.entries({
    "redirect response": ["transport", (_, url) => Object.defineProperty(reply({}, url), "redirected", {value:true})],
    "other origin": ["transport", doc => reply(doc, "https://example.test/")],
    "transport exception": ["transport", () => { throw Error(token + "\n::set-output name=token::private"); }],
    "erroring reader": ["transport", (_, url) => reply(raw(new ReadableStream({
      start(controller) { controller.error(new Error(token)); },
    })), url)],
    "429": ["rate_limit", (doc, url) => reply(doc, url, { status: 429 })],
    "retry after": ["rate_limit", (doc, url) => reply(doc, url, { headers: { "retry-after": "1" } })],
    "quota": ["rate_limit", (doc, url) => reply(doc, url, { headers: { "x-ratelimit-remaining": "0" } })],
    "Cloudflare quota": ["rate_limit", (doc, url) => reply(doc, url, { headers: { ratelimit: '"default";r=0;t=15' } })],
    "403": [bad, (doc, url) => reply(doc, url, { status: 403 })],
    "partial response": [bad, (doc, url) => reply(doc, url, { status: 206 })],
    "body range": [bad, (doc, url) => reply(doc, url, { headers: { "content-range": "bytes 0-1/20" } })],
    "wrong type": [bad, (doc, url) => reply(raw(JSON.stringify(doc), { "content-type": "text/html" }), url)],
    "unreadable body": [bad, (_, url) => reply(raw(null), url)],
    "invalid UTF-8": [bad, (_, url) => reply(raw(Buffer.of(0xff)), url)],
    "oversize body": [bad, (doc, url) => reply(raw(JSON.stringify(doc) + " ".repeat(256 * 1024)), url)],
    "truncated JSON": [bad, (doc, url) => reply(raw(JSON.stringify(doc).slice(0, -1)), url)],
    "duplicate escaped key": [bad, (doc, url) => reply(raw('{"succe\\u0073s":false,' + JSON.stringify(doc).slice(1)), url)],
    "rounded number": [bad, (doc, url) => reply(raw(JSON.stringify(doc).replace(n ? "109" : "100",
      n ? "109.00000000000000001" : "100.00000000000000001")), url)],
  })) test(on + label, () => run({ reason, count: n + 1,
    respond: (doc, url, i) => i === n ? generate(doc, url) : reply(doc, url) }));

  for (const [label, stall] of [
    ["send", () => new Promise(() => {})],
    ["body", (_, url) => reply(raw(new ReadableStream()), url)],
  ]) test(on + "deadline bounds a stalled " + label, { timeout: 2000 }, () => run({
    options: { until: start + 15 }, reason: "transport", count: n + 1,
    respond: (doc, url, i) => i === n ? stall(doc, url) : reply(doc, url),
  }));

  for (const [label, end] of [["expired", start + 30000], ["reversed", start - 1]]) {
    test(on + label + " clock", () => {
      let time = start;
      return run({ options: { now: () => time }, count: n + 1, reason: "configuration",
        respond(doc, url, i) { if (i === n) time = end; return reply(doc, url); } });
    });
  }
}

test("malformed inputs and a throwing clock cannot escape the fixed report", async () => {
  for (const input of [null, undefined, 0, { get account() { throw Error(token); } }]) {
    const result = await inspectReturn(input);
    assert.equal(result.status, "unverified");
    assert.ok(["configuration", bad].includes(result.reason));
    assert.deepEqual(result, { status: "unverified", reason: result.reason, activeAt100: false,
      latestDeployable: false, authorizes: false });
  }
  await run({ options: { now: () => { throw Error(token); } }, reason: bad, count: 0 });
});

test("the deadline explicitly cancels a stalled body without a second request", {timeout: 2000}, async () => {
  let cancelled = 0;
  await run({ options: { until: start + 15 }, reason: "transport", count: 1,
    respond: (_, url) => reply(new Response(new ReadableStream({ cancel() { cancelled++; } }),
      { headers: { "content-type": "application/json" } }), url) });
  assert.equal(cancelled, 1);
});

test("mismatched length, excessive declared size and malformed charset are inconclusive", async () => {
  for (const headers of [{ "content-length": "1" }, { "content-length": "262145" },
    { "content-type": 'application/json; charset="UTF-8' }])
    await run({ count: 1, reason: bad, respond: (doc, url) => reply(doc, url, { headers }) });
});

test("metadata and provider-controlled injection strings never reach the result", async () => {
  const report = await run({ modify(a, b) {
    const value = token + '\n::warning::"fake": true "x":{}\n';
    a.result.deployments[0].annotations = { "workers/message": value };
    b.result.items[0].metadata.author_email = value;
  } });
  assert.equal(JSON.stringify(report),
    '{"status":"observed","activeAt100":true,"latestDeployable":true,"authorizes":false}');
});
