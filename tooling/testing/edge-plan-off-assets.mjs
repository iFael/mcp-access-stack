// Local comparison only. The archive and the expected bytes cannot authenticate
// each other, a provider inventory, an owner decision or a publisher fence.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";
import { hash as blake3 } from "blake3-wasm";
import { yauzl } from "playwright-core/lib/utilsBundle";

const CONFIG = "b2c28f06f99a7ee3f234fc2c1fd251ab9f6821652dbff8215a7b8031e9a498d2";
const CSS = "assets/update-control.css";
const limits = new Map([["build.json", 4096], ["worker.js", 16 << 20], [CSS, 1 << 20]]);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = obj => sha(JSON.stringify(obj));
const need = condition => { if (!condition) throw new Error("OFF_BYTES"); };
const scope = Object.freeze({
  mode: "offline", provenance: "unverified", providerManifest: "unknown", aliasInventory: "unknown",
  exclusivePublisher: "unverified", eligibleForReservation: false, authorizes: false, attempted: false,
});

// Only the three regular members of --pack-off. Use the lockfile's in-memory
// reader. Bind its local and central headers and require gap-free ZIP32 spans,
// including any signed streaming descriptors. Never extract a path to disk.
async function members(bytes) {
  const end = bytes.length - 22;
  need(end >= 20 && bytes.readUInt32LE(end) === 0x06054b50 && bytes.readUInt32LE(end + 4) === 0
    && bytes.readUInt16LE(end + 8) === limits.size && bytes.readUInt16LE(end + 10) === limits.size
    && bytes.readUInt16LE(end + 20) === 0 && bytes.readUInt32LE(end - 20) !== 0x07064b50);
  const directory = bytes.readUInt32LE(end + 16);
  need(directory + bytes.readUInt32LE(end + 12) === end);
  const zip = await promisify(yauzl.fromBuffer)(bytes, { lazyEntries: true, strictFileNames: true });
  const files = new Map();
  let offset = 0;
  try {
    need(zip.entryCount === limits.size && zip.readEntryCursor === directory);
    for (let i = 0; i < limits.size; i++) {
      const cursor = zip.readEntryCursor;
      const next = once(zip, "entry");
      zip.readEntry();
      const [entry] = await next;
      const { fileName, externalFileAttributes: attrs, generalPurposeBitFlag: flags,
        compressionMethod: method, compressedSize, uncompressedSize } = entry;
      need(limits.has(fileName) && !files.has(fileName) && entry.fileNameRaw.equals(Buffer.from(fileName))
        && entry.relativeOffsetOfLocalHeader === offset && !entry.extraFieldLength && !entry.fileCommentLength
        && bytes.readUInt16LE(cursor + 34) === 0 && [0, 3].includes(entry.versionMadeBy >>> 8)
        && !(attrs & 0xffde) && [0, 8].includes(attrs >>> 28)
        && !(flags & ~0x808) && [0, 8].includes(method) && [10, 20].includes(entry.versionNeededToExtract)
        && compressedSize > 0 && uncompressedSize > 0 && uncompressedSize <= limits.get(fileName));
      const local = await promisify(zip.readLocalFileHeader.bind(zip))(entry);
      need(local.fileName.equals(entry.fileNameRaw) && !local.extraFieldLength
        && ["versionNeededToExtract", "generalPurposeBitFlag", "compressionMethod", "lastModFileTime",
          "lastModFileDate"].every(key => local[key] === entry[key]));
      const stream = Boolean(flags & 8);
      need(["crc32", "compressedSize", "uncompressedSize"].every(key => local[key] === (stream ? 0 : entry[key])));
      offset = local.fileDataStart + compressedSize;
      need(offset <= directory);
      const compressed = bytes.subarray(local.fileDataStart, offset);
      let data = compressed;
      if (method === 8) {
        const result = inflateRawSync(compressed, { info: true, maxOutputLength: uncompressedSize });
        need(result.engine.bytesWritten === compressedSize);
        data = result.buffer;
      }
      need(data.length === uncompressedSize && crc32(data) === entry.crc32);
      if (stream) {
        need(bytes.readUInt32LE(offset) === 0x08074b50 && bytes.readUInt32LE(offset + 4) === entry.crc32
          && bytes.readUInt32LE(offset + 8) === compressedSize && bytes.readUInt32LE(offset + 12) === uncompressedSize);
        offset += 16;
      }
      files.set(fileName, data);
    }
    need(offset === directory && zip.readEntryCursor === end);
    return files;
  } finally {
    zip.close();
  }
}

export async function compareOffAssets(archive, expected) {
  let stage = "pins";
  try {
    // Take a snapshot before the first await. No caller-selected URL, file,
    // decoder, inventory flag or purported authorization enters the comparison.
    const fields = ["sourceSha", "archiveSha256", "archiveBytes", "moduleSha256", "cssSha256", "configSha256"];
    need(Object.getPrototypeOf(expected) === Object.prototype && Reflect.ownKeys(expected).length === fields.length);
    const [source, zipHash, length, jsHash, cssHash, configHash] = fields.map(
      name => Object.getOwnPropertyDescriptor(expected, name)?.value);
    need(typeof source === "string" && /^[a-f0-9]{40}$/u.test(source) && source !== "0".repeat(40) && configHash === CONFIG
      && [zipHash, jsHash, cssHash].every(s => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s) && s !== "0".repeat(64))
      && Number.isSafeInteger(length) && length > 0 && length <= (16 << 20));
    stage = "archive";
    need(Buffer.isBuffer(archive) && archive.length === length);
    const bytes = Buffer.from(archive);
    need(sha(bytes) === zipHash);
    const files = await members(bytes);
    stage = "build";
    const js = files.get("worker.js");
    const css = files.get(CSS);
    need(sha(js) === jsHash && sha(css) === cssHash
      && !["UPDATE_CONTROL_OAUTH_REPROVISION_HMAC_KEY", "MCP_OWNER_TOKEN",
        "https://mcp-v3-update-control.example.workers.dev/", "https://uc-test.workers.dev/"].some(s => js.includes(s)));
    const build = { sha: source, worker: "mcp-v3-update-control", jsSha256: jsHash,
      cssSha256: cssHash, configSha256: CONFIG };
    need(files.get("build.json").equals(Buffer.from(JSON.stringify(build) + "\n")));

    // Match pinnedManifest's tree and Wrangler 4.135.0's unwrapped upload map.
    // The V5 decision field has no specified encoding for this representation.
    stage = "comparison";
    const path = "/" + CSS;
    const hash = blake3(css.toString("base64") + "css").toString("hex").slice(0, 32);
    const comparisonOnly = Object.freeze({
      treeSha256: digest([{ bytes: css.length, mime: "text/css", path, sha256: cssHash }]),
      uploadMapSha256: digest({ [path]: { hash, size: css.length } }),
    });
    return Object.freeze({ ...scope, status: "local_match", comparisonOnly });
  } catch {
    return Object.freeze({ ...scope, status: "blocked", stage });
  }
}
