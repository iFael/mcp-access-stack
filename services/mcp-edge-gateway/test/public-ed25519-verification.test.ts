import { beforeAll, describe, expect, it } from "@jest/globals";

// Public fixture from RFC 9421, B.1.4 (SPKI) and B.2.6 (message and signature).
// https://www.rfc-editor.org/rfc/rfc9421.html#appendix-B.1.4
// https://www.rfc-editor.org/rfc/rfc9421.html#appendix-B.2.6
const publicSpki = decodeBase64("MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs=");
const signature = decodeBase64(
  "wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==",
);
const base = new TextEncoder().encode([
  '"date": Tue, 20 Apr 2021 02:07:55 GMT',
  '"@method": POST',
  '"@path": /foo',
  '"@authority": example.com',
  '"content-type": application/json',
  '"content-length": 18',
  '"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
].join("\n"));

// A different valid public key: RFC 8032, section 7.1, TEST 1.
// https://www.rfc-editor.org/rfc/rfc8032.html#section-7.1
const otherPublicKey = Uint8Array.from(
  "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a".match(/../g) ?? [],
  byte => Number.parseInt(byte, 16),
);

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

function flippedFirstByte(value: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const copy = value.slice();
  copy[0] = copy[0]! ^ 1;
  return copy;
}

describe("Native Web Crypto verifies a public Ed25519 RFC vector offline", () => {
  const algorithm = { name: "Ed25519" };
  let publicKey: CryptoKey;

  beforeAll(async () => {
    publicKey = await crypto.subtle.importKey("spki", publicSpki, algorithm, false, ["verify"]);
  });

  it("accepts the exact RFC 9421 signature base and signature", async () => {
    expect(publicKey.type).toBe("public");
    expect(publicKey.usages).toEqual(["verify"]);
    await expect(crypto.subtle.verify(algorithm, publicKey, signature, base)).resolves.toBe(true);
  });

  it("rejects a one-byte change in the signature base", async () => {
    await expect(crypto.subtle.verify(algorithm, publicKey, signature, flippedFirstByte(base))).resolves.toBe(false);
  });

  it("rejects a one-byte change in the signature", async () => {
    await expect(crypto.subtle.verify(algorithm, publicKey, flippedFirstByte(signature), base)).resolves.toBe(false);
  });

  it("rejects the unchanged signature base and signature with a different valid public key", async () => {
    const wrongKey = await crypto.subtle.importKey("raw", otherPublicKey, algorithm, false, ["verify"]);
    await expect(crypto.subtle.verify(algorithm, wrongKey, signature, base)).resolves.toBe(false);
  });
});
