// Run after the workspace build with Node 26 from the repository root.
// node --permission --allow-fs-read=. --experimental-test-module-mocks --test --test-isolation=none tooling/vm1_owner_client/FirstOwnerDesktop.test.mjs
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Agent } from "node:https";
import { PassThrough, Readable } from "node:stream";
import { mock, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { COMPANION_PROTOCOL_VERSION as protocolVersion } from "@mcp-access-stack/edge-protocol";
import { CompanionConnector } from "@vs-code-gpt/remote-mcp-gateway/dist/companion/connector.js";
import { DesktopOAuthClient } from "@vs-code-gpt/remote-mcp-gateway/dist/companion/desktop-oauth.js";

assert(process.permission && !process.permission.has("net") && !process.permission.has("child") &&
  !process.permission.has("fs.write"), "Use the isolated Node invocation at the top of this file.");

const issuer = "https://mcp-access-stack.rafaeldamasio77.workers.dev/";
const scope = "workspaces:read";
const repositoryId = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
const wss = issuer.replace("https:", "wss:");
const failed = error => error.message === "VM1 observation unavailable" && !error.cause;
const hex = () => randomBytes(32).toString("hex");
let state;

// Only transport is synthetic. The real companion acquires the existing
// in-memory access once and completes its normal hello/registration exchange.
class Socket extends EventEmitter {
  static OPEN = 1;
  constructor(url, options) {
    super();
    assert(options.rejectUnauthorized && !options.followRedirects && !options.perMessageDeflate);
    assert(options.headers.authorization === state.authorization);
    const companion = String(url) === wss + "companion";
    if (!companion) {
      assert.equal(String(url), wss + "mcp");
      assert.deepEqual(Object.keys(options.headers), ["authorization", "x-mcp-vm1-observation"]);
      assert.equal(options.headers["x-mcp-vm1-observation"], state.proposal);
      assert.equal(options.maxPayload, 256);
    }
    state.calls.push(companion ? "companion" : "upgrade");
    state[companion ? "device" : "observer"] = this;
    this.readyState = 0;
    if (!companion && state.mode === "pending") return;
    this.protocol = !companion && state.mode === "subprotocol" ? "unused" : "";
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.emit("open");
      if (companion) this.message({ type: "companion-hello", protocolVersion });
    });
  }
  message(body) { this.emit("message", Buffer.from(JSON.stringify(body)), false); }
  send(text, complete) {
    state.private(text);
    if (this === state.device) {
      assert.equal(JSON.parse(text).type, "companion-ready");
      assert.equal(JSON.parse(text).registration.deviceId, state.deviceId);
      state.sent++;
      const deviceId = state.mode === "substitute" ? "dev_" + randomUUID() : state.deviceId;
      this.message({ type: "companion-registered", protocolVersion, deviceId });
    } else state.replies.push(text);
    if (state.mode !== "blocked send") complete?.();
  }
  terminate() { this.close(1000); }
  close(code) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code);
  }
}

function request(url, options, receive) {
  assert.equal(String(url), issuer + "mcp");
  assert(options.headers.authorization === state.authorization);
  assert(options.rejectUnauthorized && options.agent === false && options.method === "POST");
  const req = new EventEmitter();
  req.end = body => {
    state.private(body);
    const { id, method, params } = JSON.parse(body);
    assert.equal(method, "tools/call");
    const user = params.name === "get_current_user";
    assert.deepEqual(params, user ? { name: "get_current_user", arguments: {} } :
      { name: "get_repository", arguments: { repositoryId } });
    state.calls.push(params.name);
    if (state.mode === "pending read") return;
    const structuredContent = user ? { id: state.userId } :
      { id: repositoryId, name: "mcp-access-stack", role: state.mode === "role" ? "reader" : "owner" };
    const response = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent } }))]);
    response.statusCode = state.mode === "redirect" ? 307 : 200;
    response.complete = true;
    receive(response);
  };
  return req;
}

mock.module("node:https", { exports: { Agent, request } });
mock.module("ws", { exports: { default: Socket } });
const { qualificationDesktop } = await import("./FirstOwnerDesktop.mts");

function fixture(mode, action) {
  const now = Date.now();
  const userId = "usr_" + randomUUID();
  const deviceId = "dev_" + randomUUID(), clientId = "mcp-" + randomUUID();
  const exp = Math.floor(now / 1000) + 120;
  const claims = { iss: issuer, aud: issuer + "mcp", scope, sub: "user:" + userId, user_id: userId,
    owner_scope: "owner", client_id: clientId, exp, iat: exp - 120 };
  if (mode === "issuer") claims.iss = "https://other.invalid/";
  if (mode === "resource") claims.aud += "?other";
  if (mode === "subject") claims.sub += "a";
  if (mode === "expired") claims.exp = claims.iat;
  const accessToken = "synthetic." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".unsigned";
  const selected = { ownerId: userId, clientId, deviceId, action, operationId: randomUUID(), mainSha: hex().slice(0, 40) };
  const t = { ...selected, userId, issued: now - 100, until: now + (mode === "phase expiry" ? 250 : 60000),
    intent: hex(), challenge: hex(), attempt: randomUUID(), observation: randomUUID() };
  state = { mode, userId, deviceId, sent: 0, saved: 0, authorization: "Bearer " + accessToken, calls: [], replies: [],
    private(data) { assert(!String(data).includes(accessToken) && !String(data).includes("Bearer")); } };
  const blocked = () => { state.calls.push("forbidden"); throw Error("unexpected login or credential operation"); };
  const auth = { now: () => Date.now() - 60000, edgeBaseUrl: new URL(issuer), credentialStore: { read: blocked, write: blocked, clear: blocked },
    fetchImpl: blocked, openBrowser: blocked };
  const options = {
    internalAssertion: randomBytes(32).toString("base64url"), localBaseUrl: new URL("http://127.0.0.1:1"),
    displayName: "isolated", capabilities: [], log(entry) { state.private(JSON.stringify(entry)); },
    repositories: { listWorkspaceSummaries: () => [], getDeviceId: () => state.deviceId,
      listMaterializationAnnouncements: () => [], setDeviceId: () => { state.saved++; } },
  };
  assert.throws(() => qualificationDesktop({ ...auth, edgeBaseUrl: new URL("https://other.invalid/") }, options), failed);
  assert.throws(() => qualificationDesktop(auth, { ...options,
    repositories: { ...options.repositories, getDeviceId: () => undefined } }), failed);
  const app = qualificationDesktop(auth, options);
  assert.deepEqual(Object.keys(app), ["companion", "bind"]);
  const oauth = Reflect.get(app.companion, "options").oauth;
  assert(app.companion instanceof CompanionConnector && oauth instanceof DesktopOAuthClient);
  const expiresAtMs = mode === "access expiry" ? now + 250 : exp * 1000 + (action === "prepare" ? -5000 : 5000);
  // Seed only the test instance. No login or external credential store.
  assert.equal(Reflect.get(oauth, "session"), null);
  assert(Reflect.set(oauth, "session", Object.freeze({ accessToken, expiresAtMs,
    scope: mode === "scope" ? scope + " extra" : scope })));
  const original = oauth.getAccessToken.bind(oauth);
  oauth.getAccessToken = signal => { state.calls.push("acquire"); return original(signal); };

  return { app, oauth, selected, t };
}

for (const mode of ["missing", "changed", "substitute"]) {
  test("no enrollment on " + mode + " device at hello", async () => {
    const { app } = fixture(mode, "prepare");
    if (mode === "missing") state.deviceId = undefined;
    if (mode === "changed") state.deviceId = "dev_" + randomUUID();
    const host = new AbortController();
    const running = app.companion.run(host.signal);
    try {
      await turn();
      assert.equal(state.sent, mode === "substitute" ? 1 : 0);
      assert.equal(state.saved, 0);
      assert.equal(state.device.readyState, 3);
      assert.deepEqual(state.calls, ["acquire", "companion"]);
    } finally {
      host.abort();
      await running;
    }
  });
}

function encode(t) {
  const { userId, operationId, action, mainSha, intent, challenge, issued, until, attempt } = t;
  const ordered = ["vm1-first-session-v2", repositoryId, userId, operationId, action,
    "1e9cf46ad49287450d03ca697655e141abc89aed", mainSha, intent, challenge, issued, until];
  t.pin = createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
  state.proposal = ["first-v2", operationId, action, mainSha, intent, challenge, issued, until, attempt].join(".");
  return Buffer.from(JSON.stringify([state.proposal, t.pin]) + "\n");
}

const refused = {
  "different owner": 4, "different client": 4, "different device": 2, "missing client": 4,
  unregistered: 0, scope: 2, issuer: 2, expired: 2, resource: 2, subject: 3, redirect: 3, role: 4,
  writable: 2, file: 2, path: 2, shared: 2, object: 2, encoded: 2, queued: 2, absent: 2,
  pilot: 2, previous: 2, withdrawn: 2, "pending read": 3, "early loss": 4,
};
const change = {
  operation: t => { t.operationId = randomUUID(); },
  owner: t => { t.userId = "usr_" + randomUUID(); },
  action: t => { t.action = "activate"; },
  main: t => { t.mainSha = hex().slice(0, 40); },
  future: t => { t.issued += 5000; },
  past: t => { t.until = Date.now() - 1; },
  long: t => { t.until = t.issued + 1800001; },
  short: t => { t.issued = 1; },
  attempt: t => { t.attempt = "invalid"; },
  challenge: t => { t.challenge = "0".repeat(64); },
  intent: t => { t.intent += "\n"; },
};
const wire = {
  empty: () => Buffer.alloc(0),
  truncated: b => b.subarray(0, -1),
  extra: b => Buffer.concat([b, Buffer.from("!")]),
  double: b => Buffer.concat([b, b]),
  line: b => Buffer.from(b.toString().trimEnd() + "\r\n"),
  stale: (b, t) => Buffer.from(b.toString().replace(t.pin, hex())),
  invalid: () => Buffer.from("[null,null]\n"),
  oversized: () => Buffer.alloc(393, 65),
  escaped: b => Buffer.from(b.toString().replace("first", "\\u0066irst")),
  unreadable: () => Buffer.of(255, 10),
};
const corrupt = {
  reused: (p, t) => { p[4] = t.first; },
  sequence: p => { p[3] = 1; },
  skipped: p => { p[3] = 3; },
  digest: p => { p[2] = hex(); },
  observation: p => { p[1] = randomUUID(); },
  pin: (p, t) => { p[4] = t.pin; },
  initial: (p, t) => { p[4] = t.challenge; },
  reply: p => { p[0] = "vm1-owner-ack-v1"; },
  whitespace: p => JSON.stringify(p) + " ",
  zero: p => { p[4] = "0".repeat(64); },
  tiny: p => { p[4] = "a"; },
  large: () => "x".repeat(257),
  null: () => "null", array: () => "[]", approval: () => '{"approval":true}',
  empty: () => "", utf8: () => Buffer.of(255), binary: p => JSON.stringify(p),
};

function run(mode, exercise) {
  test("owner / " + mode, { timeout: 3000 }, async () => {
    const action = ["prepare", "activate", "revert"].includes(mode) ? mode : "prepare";
    const { app, oauth, selected, t } = fixture(mode, action);
    const host = new AbortController(), lost = new AbortController();
    let demanded = false;
    const input = mode === "writable" ? new PassThrough() : new Readable({
      objectMode: mode === "object", read() { demanded = true; },
    });
    const peer = { input, lost: lost.signal };
    const running = mode === "unregistered" ? undefined : app.companion.run(host.signal);
    try {
      await turn();
      if (running) assert.equal(app.companion.diagnosticConnectionState, "registered");
      if (mode === "file") input.fd = 3;
      if (mode === "path") input.path = "fixture";
      if (mode === "shared") input.on("readable", () => {});
      if (mode === "encoded") input.setEncoding("utf8");
      if (mode === "queued") input.push(Buffer.from("!"));
      if (mode === "absent") delete peer.lost;
      if (mode === "withdrawn") lost.abort();
      if (mode === "previous") selected.mainSha = "1e9cf46ad49287450d03ca697655e141abc89aed";
      if (mode === "pilot") selected.operationId = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
      if (mode === "different owner") selected.ownerId = "usr_" + randomUUID();
      if (mode === "different device") selected.deviceId = "dev_" + randomUUID();
      if (mode === "different client") selected.clientId = "mcp-" + randomUUID();
      if (mode === "missing client") delete selected.clientId;
      const ended = assert.rejects(app.bind(selected, peer), failed);
      await turn();
      const calls = ["acquire", "companion", "get_current_user", "get_repository", "upgrade"];
      if (Object.hasOwn(refused, mode)) {
        if (mode === "pending read" || mode === "early loss") lost.abort();
        assert.deepEqual(state.calls, calls.slice(0, refused[mode]));
        if (mode.startsWith("different ") || mode === "missing client") assert(!demanded);
      } else {
        assert.deepEqual(state.calls, calls.slice(0, 4));
        selected.operationId = randomUUID();
        await exercise({ input, lost, app, oauth, t, calls });
      }
      await ended;
      assert(input.destroyed);
      if (state.observer) assert.equal(state.observer.readyState, 3);
      assert(!state.calls.includes("forbidden"));
      const again = new Readable({ read() {} });
      await assert.rejects(app.bind(selected, { input: again, lost: new AbortController().signal }), failed);
      assert(again.destroyed);
    } finally {
      host.abort();
      lost.abort();
      await running;
    }
  });
}

for (const mode of Object.keys(refused)) run(mode);
for (const [name, mutate] of Object.entries(change)) run("selection " + name, async ({ input, t }) => {
  mutate(t);
  input.push(encode(t));
  await turn();
  assert(!state.observer);
});
for (const [name, mutate] of Object.entries(wire)) run("delivery " + name, async ({ input, t }) => {
  input.push(mutate(encode(t), t));
  if (name === "empty" || name === "truncated") input.push(null);
  await turn();
  assert(!state.observer);
});

function probe(t, sequence) { return ["vm1-owner-probe-v1", t.observation, t.pin, sequence, hex()]; }
function answer(p) { return JSON.stringify(["vm1-owner-ack-v1", ...p.slice(1)]); }
async function open({ input, t, calls }) {
  const bytes = encode(t);
  for (let i = 0; i < bytes.length; i += 17) input.push(bytes.subarray(i, i + 17));
  await turn();
  assert.deepEqual(state.calls, calls);
}

for (const [name, mutate] of Object.entries(corrupt)) run("probe " + name, async context => {
  await open(context);
  const { t } = context;
  const first = probe(t, 1);
  t.first = first[4];
  state.observer.message(first);
  const second = probe(t, 2);
  const raw = mutate(second, t) ?? JSON.stringify(second);
  state.observer.emit("message", Buffer.from(raw), name === "binary");
  state.observer.message(probe(t, 2));
  assert.deepEqual(state.replies, [answer(first)]);
});

for (const mode of ["prepare", "activate", "revert", "invalidate", "reacquire", "supersede", "shutdown",
                    "device changed", "repeat", "custody", "eof", "read error", "more", "pause", "pending", "subprotocol",
                    "blocked send", "phase expiry", "access expiry"]) {
  run(mode, async context => {
    await open(context);
    const { input, app, oauth, t, lost, calls } = context;
    if (mode === "phase expiry" || mode === "access expiry") {
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(state.observer.readyState, 3);
    }
    if (mode === t.action) {
      const frames = [probe(t, 1), probe(t, 2)];
      for (const frame of frames) state.observer.message(frame);
      assert.deepEqual(state.replies, frames.map(answer));
      state.observer.close(1000);
      return;
    }
    if (mode === "device changed") {
      state.deviceId = "dev_" + randomUUID();
      state.observer.message(probe(t, 1));
    }
    if (mode === "invalidate") oauth.invalidateAccessToken();
    if (mode === "reacquire") { await oauth.getAccessToken(); calls.push("acquire"); }
    if (mode === "supersede") state.device.close(4000);
    if (mode === "shutdown") app.companion.stop();
    if (mode === "repeat") await assert.rejects(app.bind({}, undefined), failed);
    if (mode === "custody" || mode === "pending") lost.abort();
    if (mode === "eof") input.push(null);
    if (mode === "read error") input.destroy(new Error(t.pin));
    if (mode === "more") input.push(Buffer.from("!"));
    if (mode === "pause") input.pause();
    if (mode === "blocked send") state.observer.message(probe(t, 1));
    await turn();
    state.observer.message(probe(t, mode === "blocked send" ? 2 : 1));
    assert.equal(state.replies.length, mode === "blocked send" ? 1 : 0);
    assert.deepEqual(state.calls, calls);
  });
}
