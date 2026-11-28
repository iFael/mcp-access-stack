#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { userInfo } from "node:os";
import { importCredentialServiceKey } from "@mcp-access-stack/edge-protocol";
import { createCredentialQualificationService } from "./qualification-service.js";

async function main(): Promise<void> {
  // Enrollment is a separate host gate. Never launch this on the shared
  // workspace account; its protected release and credentials are installed
  // by an authorized system administrator, not by MCP shell commands.
  if (process.platform !== "linux" || !process.getuid || process.getuid() === 0 ||
      userInfo().username === "mcp-access-stack") throw Error("isolated_identity_required");
  const directory = process.env.CREDENTIALS_DIRECTORY;
  const owner = process.env.MCP_CREDENTIAL_QUALIFICATION_OWNER;
  if (!directory || !isAbsolute(directory) || !owner) throw Error("qualification_enrollment_required");
  const file = await open(join(directory, "qualification-hmac"), constants.O_RDONLY | constants.O_NOFOLLOW);
  const keyBytes = new Uint8Array(32);
  let raw: Buffer | undefined;
  let key: CryptoKey;
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o137) !== 0 ||
        (info.uid !== 0 && info.uid !== process.getuid()) ||
        info.size < 64 || info.size > 65) throw Error("invalid_qualification_credential");
    raw = await file.readFile();
    if ((raw.length !== 64 && raw.length !== 65) ||
        (raw.length === 65 && raw[64] !== 10)) throw Error("invalid_qualification_credential");
    function nibble(byte: number): number {
      if (byte >= 48 && byte <= 57) return byte - 48;
      if (byte >= 97 && byte <= 102) return byte - 87;
      throw Error("invalid_qualification_credential");
    }
    for (let i = 0; i < keyBytes.length; i++) keyBytes[i] = nibble(raw[i * 2]!) * 16 + nibble(raw[i * 2 + 1]!);
    key = await importCredentialServiceKey(keyBytes);
  } finally {
    keyBytes.fill(0);
    raw?.fill(0);
    await file.close();
  }
  const service = createCredentialQualificationService({ key, ownerUserId: owner });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void service.close().catch(() => { process.exitCode = 1; });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await service.listen(9383);
}

void main().catch(() => {
  // Do not print exception details, environment, input, or file contents.
  console.error("credential_qualification_start_failed");
  process.exitCode = 1;
});
