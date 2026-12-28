import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { yazl } from "playwright-core/lib/utilsBundle";
import { compareOffAssets } from "./edge-plan-off-assets.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceSha = "a".repeat(40);
const configSha256 = "b2c28f06f99a7ee3f234fc2c1fd251ab9f6821652dbff8215a7b8031e9a498d2";
const css = Buffer.from("body { color: #333; }\n");
const js = Buffer.from("throw Error('never execute the packaged module')\n");
const path = "assets/update-control.css";
const scope = {
  mode: "offline", provenance: "unverified", providerManifest: "unknown", aliasInventory: "unknown",
  exclusivePublisher: "unverified", eligibleForReservation: false, authorizes: false, attempted: false,
};
const zipPins = bytes => ({ archiveSha256: sha(bytes), archiveBytes: bytes.length });

async function fixture({ stream = false, compress = true, entries = x => x, change = x => x,
  code = js, style = css, config = configSha256 } = {}) {
  const zip = new yazl.ZipFile();
  const build = { sha: sourceSha, worker: "mcp-v3-update-control", jsSha256: sha(code),
    cssSha256: sha(style), configSha256: config };
  const metadata = Buffer.from(change(JSON.stringify(build) + "\n"));
  for (const [name, data, mode = 0o100600] of entries([["worker.js", code], ["build.json", metadata], [path, style]])) {
    const options = { mode, compress, mtime: new Date("2026-01-01T12:00:00Z") };
    if (stream) zip.addReadStream(Readable.from([data]), name, options);
    else zip.addBuffer(data, name, options);
  }
  zip.end();
  const bytes = await buffer(zip.outputStream);
  return { bytes, pins: { sourceSha, ...zipPins(bytes), moduleSha256: sha(code), cssSha256: sha(style),
    configSha256: config } };
}

async function denied({ bytes, pins }, stage) {
  const result = await compareOffAssets(bytes, pins);
  assert.deepEqual(result, { ...scope, status: "blocked", stage });
}

test("OFF compares the same exact tree and unwrapped upload map across supported ZIP encodings", async () => {
  // Independent byte vector for the 22-byte stylesheet. The wrapped session
  // body's SHA-256 begins 16966c07 and the raw stylesheet's begins 97e2e949.
  const comparisonOnly = {
    treeSha256: "2101bb7f3c9121a04a7ddd1305cc6f940b9171b6847e26d87ffa976e6305c906",
    uploadMapSha256: "178f93848fc6bc2287e43360c81020f2fa09f742fd6902e452968bd9f4d0f436",
  };
  for (const stream of [true, false]) for (const compress of [true, false]) {
    const { bytes, pins } = await fixture({ stream, compress, entries: rows => rows.reverse() });
    const result = await compareOffAssets(bytes, pins);
    assert.deepEqual(result, { ...scope, status: "local_match", comparisonOnly });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.comparisonOnly));
  }
});

test("self-consistent alternate inputs cannot claim remote inventory, aliases, provenance or authorization", async () => {
  const { bytes, pins } = await fixture({ style: Buffer.from("/* é */\n"), code: Buffer.from("private-content") });
  const result = await compareOffAssets(bytes, pins);
  assert.deepEqual(result, { ...scope, status: "local_match", comparisonOnly: {
    treeSha256: "da0b8b79c74f3888d7ef531bd7eabe7f06668249ab604c7addf73ae55ab637d3",
    uploadMapSha256: "2f3e1ddda6db0e1365f1bfbc58695d844ad333bf3b449d7f5e7f1e60d5a033d7",
  } });
  assert.doesNotMatch(JSON.stringify(result), /private-content|manifestSha256|worker\.js|assets\/|é/u);
  for (const field of ["providerManifest", "aliasInventory", "exclusivePublisher", "provenance", "authorizes",
    "eligibleForReservation", "manifestSha256", "ciRunId", "artifactId"]) {
    await denied({ bytes, pins: { ...pins, [field]: true } }, "pins");
  }
});

test("comparison requires independent pins for every input and snapshots the bytes before reading", async () => {
  const { bytes, pins } = await fixture();
  for (const key of Object.keys(pins)) {
    const incomplete = { ...pins };
    delete incomplete[key];
    await denied({ bytes, pins: incomplete }, "pins");
    const value = key === "archiveBytes" ? bytes.length - 1 : "f".repeat(pins[key].length);
    const stage = key === "configSha256" ? "pins" : key.startsWith("archive") ? "archive" : "build";
    await denied({ bytes, pins: { ...pins, [key]: value } }, stage);
    const zero = key === "archiveBytes" ? 0 : "0".repeat(pins[key].length);
    await denied({ bytes, pins: { ...pins, [key]: zero } }, "pins");
  }
  await denied(await fixture({ config: "d".repeat(64) }), "pins");
  await denied({ bytes, pins: { ...pins, get sourceSha() { assert.fail("getter"); } } }, "pins");
  const pending = compareOffAssets(bytes, pins);
  bytes.fill(0);
  pins.cssSha256 = "0".repeat(64);
  assert.equal((await pending).status, "local_match");
});

test("package excludes extra, missing, duplicate, renamed, linked, empty and over-limit members", async () => {
  for (const entries of [
    rows => [...rows, ["metadata", js]], rows => rows.slice(1),
    ([module, build]) => [module, build, module],
    ([module, build]) => [module, build, ["assets/UPDATE-CONTROL.css", css]],
    ([module, build]) => [module, build, [path, css, 0o120777]],
    ([module, build]) => [module, build, [path, css, 0o040755]],
  ]) await denied(await fixture({ entries }), "archive");
  for (const options of [{ code: Buffer.alloc(0) }, { style: Buffer.alloc(0) },
    { style: Buffer.alloc((1 << 20) + 1) }, { change: () => " ".repeat(4097) }]) {
    await denied(await fixture(options), "archive");
  }
});

test("reject noncanonical OFF metadata and forbidden module literals even when the ZIP is repinned", async () => {
  for (const change of [s => s.trimEnd(), s => s.replace("\n", "\r\n"), s => "\ufeff" + s,
    s => s.replace("{", '{"sha":"' + sourceSha + '",'), s => s.replace("{", '{"assets":{},'),
    s => s.replace("mcp-v3-update-control", "other"), s => s.replace(configSha256, "c".repeat(64)),
    s => s.replace(sha(js), "d".repeat(64)), s => s.replace(sha(css), "e".repeat(64))]) {
    await denied(await fixture({ change }), "build");
  }
  for (const literal of ["MCP_OWNER_TOKEN", "UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY",
    "https://uc-test.workers.dev/", "https://mcp-v3-update-control.example.workers.dev/"]) {
    await denied(await fixture({ code: Buffer.from(literal) }), "build");
  }
});

test("corrupt archive structure and payloads are rejected separately from the outer digest", async () => {
  for (const stream of [false, true]) {
    const { bytes, pins } = await fixture({ stream });
    const end = bytes.length - 22;
    const central = bytes.readUInt32LE(end + 16);
    const data = 30 + bytes.readUInt16LE(26);
    const descriptor = data + bytes.readUInt32LE(central + 20);
    const changes = [
      b => b.subarray(0, end), b => Buffer.concat([b, Buffer.of(0)]),
      b => { b[30] ^= 1; }, b => { b[data] ^= 1; }, b => { b[central + 16] ^= 1; },
      b => { b[central + 8] |= 1; }, b => { b[central + 34] = 1; },
      b => { b.writeUInt32LE(1, central + 42); }, b => { b.writeUInt16LE(1, end + 4); },
      b => { b.write("../bad.js", 30); b.write("../bad.js", central + 46); },
      b => { b.writeUInt32LE(1, central + 24); if (!stream) b.writeUInt32LE(1, 22); },
      b => { b.writeUInt16LE(12, 8); b.writeUInt16LE(12, central + 10); },
    ];
    if (stream) changes.push(b => { b[descriptor] ^= 1; }, b => { b[descriptor + 4] ^= 1; });
    for (const change of changes) {
      const copy = Buffer.from(bytes);
      const damaged = change(copy) ?? copy;
      await denied({ bytes: damaged, pins: { ...pins, ...zipPins(damaged) } }, "archive");
    }
  }
});
