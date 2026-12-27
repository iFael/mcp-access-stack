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

## Gateway rollout and recovery card

Use one owner-operated, exclusive release window. Freeze changes to main, deployments, version uploads, settings and automation until the decision to retain or return. Verify the successful canonical push CI and the reviewed main SHA before each dispatch. Preserve the current gateway account, the `mcp-access-stack` Worker and its existing automation. The `recovery-preserve` lane carries the existing placement configuration through a code-only change. It neither boots VM2 nor changes an authorization. Do not use a dispatcher that lacks this lane.

| Fixed field | Value |
| --- | --- |
| `expected_active_deployment_id` | `4c2a6b0a-a3b5-4194-a507-78f30bd60533` |
| `expected_active_version_id` | `5a4d684e-67b0-44a6-88e3-16e06cf9dd8f` |
| Stage `expected_contract_revision` | `4ed4adbe74e5d6830c31b4cb5ec429bb1b3058b74c4ebb67641153d661d45a89` |
| `vm2_rollout_lane` | `recovery-preserve` |
| Rotation, acquire-only and reviewed continuation where shown | All false |

1. Read the GET-only inventory on the reviewed SHA. Verify one deployment at 100%, both fixed IDs, the exact historical receipt and the latest immutable version. A partial history is insufficient to prove inheritance. The protected job independently scans the full inventory twice and checks version numbers. Stop on uncertain results or a competing publisher.
2. Dispatch `edge-cas-candidate-stage.yml` once on main, with the fixed fields and operation `9ed66477-6d1e-43da-b2bf-7a89da18e7c3`. The job creates an immutable version without routing traffic. Require the first attempt, exact source, one upload receipt, the operation tag, unchanged traffic and recovery placement. Record the run ID and the new version ID. Reconcile before proceeding.
3. Use `edge-catalog-activate.yml` on the same SHA, original pins and successful `stage_run_id`. Select `pilot_action=activate`, leave `pilot_deployment_id` empty and use operation `c1fcb5fa-5d7e-4d39-a089-e5059b9f2c35`. The protected job checks both directions and the historical receipt before directing 100% to the staged version. Require the exact new deployment receipt, active version, preserved settings, contract, health, authenticated MCP reads and observation outcome. Record the serving deployment ID separately from the version ID.
4. If health, normal MCP access or ownership checks regress, stop the exercise. Use the GET-only inventory or the official account to reconcile current traffic, including if MCP itself is unavailable. Do not retry a write or use Re-run. If and only if the pilot is serving at 100% and the original deployment is its direct predecessor, use the same protected activation workflow with the same SHA, **original** pins and stage run. Select `pilot_action=return-to-origin`, set `pilot_deployment_id` to the **serving pilot deployment ID**, and use operation `d593bc3f-f232-4ca6-886b-f226dee30a6a`. The workflow checks the exact stage, operator, pilot receipt, immediate predecessor and both versions again. It can return despite an unhealthy serving candidate. It selects only the original immutable version. Require a new deployment serving that version at 100%, exact history, gateway health and authenticated reads. The one-use marker survives a return.
5. If a response is lost, reconcile by reading the provider. A missing or conflicting receipt, a changed SHA, a newer upload, an unrelated deployment, a partial rollout or uncertain control over publishing blocks any further write. Preserve evidence for a fresh review. The provider does not offer an atomic compare-and-swap for this POST. The workflow's serial group cannot exclude publishers outside GitHub.

### Eligibility after the release window

The stage, activation and emergency return are bound to one release window.
Once the operator retains the deployment and main advances, the old stage
and its recovery inputs cannot approve another change. A later incident
requires a fresh comparison of the serving deployment, source, CI and
available recovery path. Keep the consumed observation marker intact.

The [VM1 supervisor procedure](../tooling/vm1-coordinator-cutover.md)
requires its own live session checks, independent administrative approval,
continuous writer exclusion and verified recovery. The pilot receipt and
client output cannot meet any of these requirements.
