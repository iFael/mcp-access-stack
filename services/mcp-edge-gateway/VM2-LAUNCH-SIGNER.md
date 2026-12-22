# VM2 launch signing authority

This is an inert, separate Cloudflare Worker for one operation. It does not
grant a site or launch a browser. There is no route, workers.dev, version or
Preview URL, scheduled trigger, generic signing endpoint or application/VM
credential. Keep it out of the release or automatic deployment workflow.

## Provision once under explicit operator approval

1. First stage the reviewed public Edge version including the named
   Vm2LaunchAuthority entrypoint and exact private DO handler, with the
   broker disabled. A public request for /v1/reserved must not reach the DO.
   This permits creating the reciprocal binding without requiring the new
   Worker to be present on the initial Edge version.
2. Provision a separate Worker from vm2-launch-signer.wrangler.jsonc using
   the existing Cloudflare authority allowed to manage ONLY that Worker.
   Before arming, independently read back zero routes and domains, workers.dev
   and preview_urls both false, no tail consumers, and exactly the service
   binding MCP_VM2_LAUNCH_AUTHORITY to the protected Edge Worker entrypoint
   Vm2LaunchAuthority. Do not use the GitHub OFF-release token or pull secrets
   from the VM. There is no new native dependency or public domain.
3. Under the separate owner-approved launch policy, provision standard Ed25519
   PKCS#8 (48 raw DER bytes encoded in lowercase hex) only as the signer's
   MCP_VM2_LAUNCH_SIGNER_PKCS8_HEX secret. Export the canonical 44-byte
   Ed25519 SPKI independently. The VM2 root provisioner receives the public
   DER and pins SHA-256 separately. No private key is copied to VM2 or Edge.
   Use two different 32-byte base64url-no-padding channel secrets;
   MCP_VM2_LAUNCH_SIGNER_TOKEN authenticates Edge-to-signer, and
   MCP_VM2_LAUNCH_AUTHORITY_TOKEN authenticates signer-to-named-Edge RPC
   and its fixed internal DO hop. Both are delivered only to those two
   Workers using formal secret provisioning, not logs, repo or CLI arguments.
4. Provision MCP_VM2_LAUNCH_SIGNER_POLICY as a private, compact JSON secret
   with the exact fields version (1), enabled (boolean), policyRevision,
   binding (the exact ordered shared launch binding), issuerSpkiHex (44
   canonical DER bytes, lowercase hex), issuerSpkiSha256 (hex64), and integer
   notBeforeAtMs and expiresAtMs. Start with enabled false. Policy revision and
   approved binding include the exact owner, slot, client, site, profile and
   release/artifact/launcher/unit digests. Do not infer them from a URL or a
   GitHub name. Hold both policies OFF on missing or inconsistent trust pins.
5. Add only the Edge opt-in service binding MCP_VM2_LAUNCH_SIGNER to
   mcp-vm2-launch-signer through the reviewed deployment config. In preview
   and normal OFF deployments leave launch authority disabled. Activate the
   independently approved matching policy, only when the previously reviewed
   host OFF, qualification and production gates permit. Keep automatic unit
   restarts disabled. Key rotation and policy changes are new explicitly
   authorized actions, not a side effect of this build.

## Protocol and limits

The Edge caller first commits its reservation and releases the logical
serialization lock, then sends canonical JSON {intent,intentSha256} as a
bounded POST to https://vm2-launch-signing.internal/v1/sign over the binding.
The issuer checks its independent exact policy and asks the named Edge
entrypoint to read the still-current reserved record and current owner
authority in a fresh transaction (not the original caller's assertion). It
does this before and immediately after signing. A SHA-256 pin and a local
verification with the exact public SPKI ensure the configured key identity.
Signing uses WebCrypto Ed25519 over the shared canonical domain-separated
UTF-8 message. The only positive reply is {signature}, raw 64-byte lowercase
hex. Other requests and late/revoked/ambiguous reservations receive only
404/no-store. No raw request labels, token or exception details are logged.

The signer is not the replay authority, and no response is an actuation
receipt. An exact repeat cannot change the signed bytes; the Edge and host
latches remain mandatory and reconcile any uncertain dispatch by read only.
After signing, the Edge caller must revalidate its reservation before
enqueuing, and the host must validate and consume the exact signed intent
under its own bounds. No signed intent means no start, and a signed intent or
unit status never declares a live browser.

The inactive/off path is not an alternative signer. No use of the legacy
VM1 OCI issuer (fixed swap operation), VM2 enrollment Ed25519, bearer, or
GitHub App release authorizer. To revoke, first disable the authoritative
owner policy, then the separate signer policy and scoped credentials, and
reconcile the exact host lease using the existing OFF proof. Never retry an
uncertain start or restart on timeout.

One focused validation before activation: prove named-binding pass in an
isolated runner and exact sign verification using a synthetic key and exact
current reservation; verify old/revoked/altered reservation and wrong channel
refused, with no active Worker/route changes. Repository test:
node tooling/testing/run-jest.mjs --config services/mcp-edge-gateway/jest.config.ts --runInBand --runTestsByPath services/mcp-edge-gateway/test/vm2-launch-signer.test.ts
(after the canonical shared workspace build). No production secret is a test input.
