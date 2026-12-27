# One-use VM1 session observation

The MCP gateway can observe one owner connection for the first VM1 update. The pilot has no transport to VM1. It cannot prepare, activate, revert, publish, start a browser or issue a grant. The only durable observation entry records consumption of one attempt. When a watched writer commits a change during the observation, that transaction also invalidates the entry.

| Field | Fixed value |
| --- | --- |
| Operation | `6c163088-33eb-4f0a-bc73-38c0bd6e2e53` |
| Phase | `prepare` |
| Origin | `1e9cf46ad49287450d03ca697655e141abc89aed` |
| Reference under observation | `419385503a9f9c47d8613d5ec183f94940d85564` |
| Observation plan SHA-256 | `7ed081807a45d5a4b0be1c87538f40819d03c337df131cac533e91c1e05e9fe5` |
| Issuer | `https://mcp-access-stack.rafaeldamasio77.workers.dev/` |
| OAuth client label | `VM1 - observacao sem troca - 6c163088` |

The reference names the previously reviewed code used for the exercise. The protected gateway rollout must pin the actual reviewed release SHA separately. The gateway does not attest to the live VM version or GitHub state.

## Release and exercise

1. Verify the exact push CI, the current immutable deployment, the preserved recovery configuration, publisher exclusion and a protected path back to the previous version. Follow the [gateway release procedure](../tooling/release/EDGE-VM2-ROLLOUT.md). Check the receipt and health after activation. A local rollback exercise alone cannot establish provider readiness.
2. The owner uses a reviewed local client with PKCE, one loopback redirect and the official issuer. The owner session is sensitive even with `workspaces:read`. Keep tokens in memory. Revoke renewal before observation and request access revocation on every exit. Stop on any unexpected prompt, missing revocation response or uncertain outcome. Do not send the callback or credentials to chat, logs or a VM.
3. The client selects the pilot explicitly on the authenticated WebSocket upgrade at `/mcp`. The `X-MCP-VM1-Observation` header contains the operation UUID, a dot and a fresh 32-byte challenge encoded as lowercase hexadecimal. The client label is a routing constraint. The gateway authenticates the owner, checks the client registration and repository membership in the admission transaction and consumes the operation before returning the connection. The registration must precede or coincide with token issue by less than five minutes. The entire exercise ends within 90 seconds of token issue.
4. Verify the scope digest and each sequence before replying. The digest covers the ordered scope fields in `vm1-owner-session.ts`, encoded as a compact UTF-8 JSON array. The time fields are the access token issue time in milliseconds and that time plus 90000. The peer checks three fresh probes on the same connection. A valid completion frame is `["vm1-owner-observed-v1",observationId,scopeSha256,3,false]`. A normal socket close alone proves nothing. The final boolean must be false.
5. A missing or invalid reply, logout, loss of access, expiration, interruption or actor restart prevents completion. Keep the one-use marker even on failure or rollback. Never replay an uncertain attempt or retarget the operation. Require separate review before any new exercise.

A completed observation proves that the authenticated client answered three bounded checks. It does not establish continuous human presence. Any actual VM1 effect still requires its own authorization, live custody and exclusion, independent administrative approval and verified recovery.
