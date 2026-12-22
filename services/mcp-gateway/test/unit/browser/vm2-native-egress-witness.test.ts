import { createHash } from "node:crypto";
import { describe, expect, it } from "@jest/globals";
import { parseNativeVm2KernelWitness, readProtectedNativeVm2Config } from
  "../../../src/browser/vm2-native-egress-witness.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const bytes = (value: object) => Buffer.from(JSON.stringify(value) + "\n");
describe("protected native VM2 kernel witness", () => {
  it("ties the closed metadata to both fixed ports, UID scope, release and config", () => {
    const config = {
      schemaVersion: 1, sourceCommit: "a".repeat(40), archiveSha256: "b".repeat(64),
      catalogContractRevision: "c".repeat(64), extensionPublicKey: "A".repeat(60),
      protectedOrigins: ["https://control.example.org"], qualifierUnitSha256: "d".repeat(64),
      nftBinarySha256: "e".repeat(64), viewerPolicyRevision: 11,
    };
    const exact = readProtectedNativeVm2Config(bytes(config));
    expect(exact?.runtimeConfigSha256).toBe(hash(bytes(config).toString()));
    expect(exact?.viewerPolicyRevision).toBe(11);
    expect(readProtectedNativeVm2Config(bytes({ ...config, viewerPolicyRevision: 0 }))).toBeNull();
    expect(readProtectedNativeVm2Config(bytes({ ...config, exposed: true }))).toBeNull();
    const witness = { schemaVersion: 1, kind: "kernel-nft-output-v1", uid: 993,
      bootId: "00000000-0000-0000-0000-000000000001", cgroupPath: "user.slice/user-993.slice",
      cgroupDevice: "22", cgroupInode: "153", sourceCommit: config.sourceCommit,
      archiveSha256: config.archiveSha256, runtimeConfigSha256: exact?.runtimeConfigSha256 ?? "",
      bridgePort: 3361, proxyPort: 3362,
      policyCommitment: hash(JSON.stringify(["mcp-vm2-native-verified-nft-v1", "user.slice/user-993.slice", "153", 3361, 3362])),
      observedAtMs: 1_800_000_000_000 };
    expect(parseNativeVm2KernelWitness(bytes(witness))).toEqual(witness);
    for (const mutation of [{ uid: 991 }, { proxyPort: 3363 }, { cgroupInode: "154" },
      { kernelConfirmed: true }, { cgroupPath: "user.slice" }]) {
      expect(parseNativeVm2KernelWitness(bytes({ ...witness, ...mutation }))).toBeNull();
    }
  });
});
