# Update Control deployment

Status: versioned deployment preparation only. This documentation does not provision Cloudflare resources, write secrets, dispatch workflows, activate Oracle services, or enroll users.

## Public endpoint and Oracle channel

- The dedicated Worker is `mcp-v3-update-control`, configured in `services/update-control-worker/wrangler.jsonc` with `workers_dev: true` and `preview_urls: false`. Its production public origin is the configured `MCP_UPDATE_CONTROL_PUBLIC_URL` under `workers.dev`; no custom domain is required.
- The Worker hosts the independent MCP endpoint, local human-auth/enrollment pages, the fixed administrative bootstrap operation `/_operations/admin/bootstrap`, and the fixed OAuth reprovision operation `/_operations/oauth/reprovision`. Operation URLs are derived from the same public origin; there is no generic administrative mutation endpoint.
- The Oracle read API remains bound only to `127.0.0.1:9381` and uses the local `UPDATE_CONTROL_ORCHESTRATOR_TOKEN` credential. The Oracle connector initiates authenticated WSS outbound to the Worker using `UPDATE_CONTROL_ORACLE_CHANNEL_URL` and the dedicated `UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN` credential. The Worker does not initiate connections to Oracle.
- SQLite in the Oracle Orchestrator remains the sole authority for runs and events. The channel Durable Object holds only the active socket and in-flight RPC correlations; it does not persist run state.
- The public MCP catalog remains exactly `update_list_runs`, `update_get_run`, and `update_wait_events`; all three remain read-only. Identity and user administration are outside the MCP tool catalog.

## Local TOTP identity and authorization

- The Update Control itself is the authority for human identities. ChatGPT still uses OAuth authorization-code + PKCE, while the human proof is local e-mail plus RFC 6238 TOTP; no external IdP, tenant, app registration, Graph or Entra dependency participates in login.
- `UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL` pins the first local admin. `UPDATE_CONTROL_TOTP_ENCRYPTION_KEY` is a dedicated infrastructure secret used only to encrypt per-user TOTP seeds at rest with AES-GCM.
- Microsoft Authenticator may be used only as a generic RFC 6238 client through the local `otpauth://` QR; the runtime does not contact or trust Microsoft. Other compatible authenticator apps work with the same provisioning URI.
- The Worker persists local `userId`, e-mail, status and role. Canonical roles are `admin` and `user`; legacy `operator`/`viewer` records are read compatibly as `user`, while unknown roles fail closed. TOTP replay is blocked with the last accepted counter, and repeated failures cause a bounded temporary lockout.
- Enrollment emits one-time recovery codes exactly once; only their hashes are persisted. A recovery code is consumed after successful use.
- There is no human `Access password`, `MCP_OWNER_TOKEN`, replacement owner token, or password-recovery credential in the canonical login path.
- The first admin can only enroll while a short HMAC-opened bootstrap window is active and the submitted e-mail matches `UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL` case-insensitively. After the first user exists, new identities require a one-time invitation created by an authenticated local admin.
- The authenticated `/admin` surface is outside MCP. It uses a secure HttpOnly/SameSite session cookie plus CSRF protection for invitation creation, user revocation, and sign-out. The bootstrap admin remains the unique administrator; invited/enrolled non-bootstrap identities are always `user`, and the bootstrap admin cannot be demoted or revoked.
- Revoking a user immediately makes existing Update Control MCP access/refresh tokens unusable because token validation resolves the current local user state on every authorization.

## GitHub Actions deploy boundary

- [Update Control deployment](../.github/workflows/update-control-deploy.yml) admits only the repository owner's first manual dispatch on protected `main` for both `deploy` and `oracle-workflow-read-enrollment`. An app or delegated collaborator cannot initiate either job directly. Keep the Environment's `main` branch policy. This check does not add an Environment reviewer. The default `no-action` skips production jobs. Pull requests run validation without production credentials. A push never deploys.
- Enter the approved full 40-character lowercase commit. The job verifies the repository, owner and sender IDs, workflow, operation, detached checkout and protected branch head after Environment admission. It repeats a read-only GitHub check before preflight and before each Wrangler invocation. GitHub and Cloudflare credentials are used in separate steps. A skipped job or a successful run with no write is not evidence of deployment.
- Each secret update can create a version. If the head moves, a check fails, or a write has an uncertain outcome, stop and reconcile the original run, every preceding write and the actual provider state. Do not rerun or continue a partially applied pair. Earlier workflow revisions, other publishers and requests already in flight remain outside this check. The branch check cannot provide a Cloudflare lock.
- Wrangler is the locked workspace dependency. The workflow deploys only `services/update-control-worker/wrangler.jsonc`, passes the public URL plus bootstrap-admin e-mail variable, and installs protected Worker secrets through Wrangler stdin. It does not participate in the Edge release workflow.
- Before Wrangler runs, the preflight validates all required Environment inputs and reports setting names/status only. Required **secrets** are `UPDATE_CONTROL_CF_API_TOKEN`, `UPDATE_CONTROL_ORACLE_CHANNEL_TOKEN`, `UPDATE_CONTROL_ADMIN_HMAC_KEY`, and `UPDATE_CONTROL_TOTP_ENCRYPTION_KEY`. Required **variables** are `CLOUDFLARE_ACCOUNT_ID`, `MCP_UPDATE_CONTROL_PUBLIC_URL`, and `UPDATE_CONTROL_BOOTSTRAP_ADMIN_EMAIL`.
- The public URL must be a valid HTTPS root origin on the canonical Worker subdomain under `workers.dev`; both administrative HMAC and TOTP encryption key must satisfy their 64-hex contracts. Missing or malformed inputs stop before deployment; secret values are never printed.
- A published Worker with missing local-identity/admin-HMAC/channel configuration is not healthy. Stop and reconcile the same deploy before any bootstrap, OAuth reprovision, plugin connection, or Oracle connector activation.

## Administrative Worker candidate (OFF)

The validation job exercises the checked-out Worker module and CSS against a simulated publisher. On a matching main push, the existing Update Control planning CI job checks the same boundary against its pinned dry-run. Its first attempt retains `worker.js`, `assets/update-control.css` and `build.json` for seven days. Match the source SHA, successful main CI, workflow run ID, artifact ID, archive digest and individual hashes before trusting the files. The package excludes Wrangler metadata, credentials, runtime variables and source maps. The retained files are build evidence only. A later successful retry cannot replace a missing first-attempt artifact.

The existing `deploy` and enrollment operations write settings or credentials. Never use either to stage a candidate. The reusable OFF contract requires a provider-wide lock. Its test executor simulates a condition that GitHub concurrency cannot enforce. A trusted executor must exclude all publishers to the dedicated account's `mcp-v3-update-control` Worker, including dashboard, API, builds and other jobs. It must bind and consume the approved Update Control operation exactly once, fence stale writers at the mutation and hold exclusivity through readback. Two matching reads, a queue, a flag or an operator-supplied lock ID cannot establish that property.

Inside that boundary, require the full deployment and version IDs, the only active version at 100% equal to the latest upload, a complete inventory and unmodified runtime, secret descriptors and Durable Object namespaces. Prove the active CSS and provider manifest independently. Require Version URLs disabled, no alias and no new route. The [latest-version API](https://developers.cloudflare.com/api/workers/versions/latest/methods/edit/) inherits omitted fields. The reusable OFF contract sets the query parameter `deploy=false` explicitly. The only permitted body replaces the complete single-module array. Omit assets, bindings, aliases and deployment options from that body. [Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) can reach production resources even without a deployment.

The simulated executor supplies complete alias lists for each upload, a provider manifest digest and a paginated namespace inventory reduced to local class, ID and SQLite mode. These are test inputs. Before and after the simulated request, require explicit empty alias lists, both existing SQLite namespaces and the known legacy configuration. An omitted provider field cannot be synthesized from a public CSS response, an empty URL list or a local rebuild. The provider may lack this evidence, so the live path stays closed.

Verify the immediate successor, exact code, all settings and the unchanged deployment. A returned success must have an empty error list and identify the observed version. Reconcile ambiguous results under the original operation. Never retry a write, promote, delete or call a preview as recovery. A staged version becomes the latest upload. Keep the original active UUID for a separately authorized rollback. A code rollback does not undo data changes.

The OFF comparison closes its callback when the enclosing operation ends,
including on failure. A second invocation also invalidates any pending
comparison, even if the executor catches the error. A late callback cannot start a read, submit the
reviewed body or accept a receipt after that point. A request already
submitted can still take effect. Only independent enforcement at the
provider can fence a stale publisher while a request is in flight.

### Offline comparison of inherited settings

`assessInheritedTrial` compares a simulated observation before a code-only
change with one after it. There is no workflow mode, HTTP client, executor,
reservation or approval in this comparison. The inputs are laboratory
projections. They cannot authenticate an observation or establish that an
upload occurred. Every report has `authorizes: false` and `attempted: false`.

The origin profile is specific to the dedicated production account and
Worker, its public origin, the full deployment and rollback UUIDs, the
previous module digest and the 81 uploads counted in both observations.
The projection includes one module measurement for each version detail
and the path, SHA-256 and byte count of the CSS served by the active
deployment. The build binds the main SHA, push CI, configuration, candidate
module and CSS. The comparison requires the digest of the entire reviewed
single-module JSON Merge Patch with `deploy=false`. The
[latest-version API](https://developers.cloudflare.com/api/workers/versions/latest/methods/edit/)
inherits omitted fields from the latest upload. No asset upload, binding,
secret value, migration or routing instruction belongs in that body.

Require the original release to be latest before the hypothetical change,
one immediate successor, unchanged earlier uploads and 100% traffic still
on the original deployment. Compare the legacy SQLite classes, namespace
identities, routing, model, mirrored environment and binding descriptors.
Both retired labels must be present as inert descriptors on each side.
An unknown secret, a value attached to a secret or a change to either
namespace blocks the comparison. The code checks cannot establish whether
a secret value changed independently.

Both preview settings must be disabled. Check for conflicting URLs, domains,
routes and alias metadata throughout the inventory. Cloudflare documents
that disabling [Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)
also disables access through aliases. This property does not enumerate
aliases. A CSS response does not enumerate assets. The
[local archive comparison](update-control-off-asset-comparison.md) can
reconstruct the candidate's asset tree and upload map from reviewed bytes. The full provider
manifest and alias inventory remain `unknown`, including on a consistent
comparison. This evidence cannot replace either field in the generic
publisher or a private module-and-assets reservation.

A real change still requires fresh owner approval, a protected one-use
reservation for that purpose, authenticated measurements, exclusion of
every publisher at the mutation through readback and independent rollback
proof. The historical observations and this report satisfy none of these
requirements. Keep all production paths closed for this comparison.

#### A separate pre-write receipt in the laboratory

The lab uses a separate binding (`uc-worker-inherited-review-v2`) and purpose
(`uc-worker-private-inherited-module`). The installed reader rejects both.
The dispatch name `stage-inherited-module` exists only in test projections.
It is unavailable in Actions. There is no new grant, file on the host,
Cloudflare request, session, migration or traffic change. A v1 review lacks
the settings digest and cannot be reused or upgraded in place.

`assessInheritedReservation` compares a hypothetical first-attempt owner
dispatch and an earlier successful main build against the reviewed source,
the exact module-only request and a v5 receipt. The build must finish
before the dispatch second. The private decision must follow that entire
second. Express both GitHub times as whole seconds in epoch milliseconds.
Bind distinct operation, decision and publisher lease IDs, the owner, repository, absolute ledger
path, account, Worker ID, version and deployment. The decision pins the
source SHA, CI, build run, artifact ID and archive digest, module, config,
CSS and complete request body. It names the unknown provider manifest and
alias inventory explicitly. A local asset tree cannot stand in for either.

Before the test inserts a row, `matchesInheritedReview` checks the two
private files against separately supplied synthetic origin, request,
artifact, dispatch and scope data. The same check applies when reviewing a
receipt. The owner UUID, decision, operation, lease and fixed decision slot
must all differ from the active deployment and every upload ID.

The private `settingsSha256` covers the compact UTF-8 JSON array
`["uc-origin-v2", bindings, routing, compatibilityDate, flags, migrationTag, hasMigrations, namespaceCount]`.
Sort binding rows by name and routing entries by key in ascending ASCII
order. Each binding starts with its name and type. A secret ends there.
Append the SHA-256 of the JSON string for each plain variable. Append
class and namespace ID for each Durable Object. Routing contains the
explicit asset configuration pairs. Missing flags use `null` and
`hasMigrations` records field presence. Keep the settings and hashes private.
This comparison cannot detect a change to a secret value.

The inventory digest covers compact JSON pairs `[number, id]` in descending
version order. The namespace digest covers the two `[class, id]` pairs in
ascending class order. Both use SHA-256 over UTF-8. The receipt must match
the compact decision digest and blueprint, remain planned at sequence one
with no steps or gates, and fall inside the original half-open approval
window of at most 30 minutes. Even a match leaves the publisher unverified.
A lease ID cannot block other writers. The caller would need to authenticate
the sources and enforce exclusivity at the provider independently.

The Linux test substitutes a parser only in isolated child processes. It
uses a simulated protected directory, the compiled transaction and a
throwaway SQLite database. Concurrent inserts, a lost reply, restart,
revocation and conflict with the normal reader must preserve a single
private reservation. Stop if the pre-write receipt cannot be confirmed.
The receipt alone cannot consume a provider write. The existing closure
for **no effect** is invalid after an upload or an uncertain outcome.
Resolving effects and proving rollback remain separate requirements.

### Reviewing an uncertain attempt in the offline fixture

The [history check](../tooling/testing/edge-plan-inherited-history.mjs)
uses the original reservation and one isolated v5 snapshot. It cannot
publish, retry, or release a reservation. It has no transport or storage
adapter. The installed reader has no support for this schema. Only the
test inserts the following events in a temporary database.

| Sequence | Event | State held in v5 | What the test establishes |
| --- | --- | --- | --- |
| 1 | `worker.reserved` | `planned` | The original private reservation and both audit streams agree. |
| 2 | `worker.inherited_attempt` | `paused_outcome_unknown` | A single claim was recorded before a possible request. Delivery is unknown. |
| 3 | `worker.inherited_observation` | `paused_outcome_unknown` | The immediate successor was observed with the original deployment still active. Attribution and exclusivity remain unproved. |

The [offline journal](../tooling/testing/edge-plan-inherited-journal.mjs)
uses a disposable Linux v5 ledger with a single reservation. It has no
production entry point. Each transition checks the actual database file,
schema, migration checksums, scope and complete histories under
`BEGIN IMMEDIATE`. It compares the synthetic owner, decision, lease,
artifact, workflow and Worker state on fresh challenges. The conditional
update, event and audit entry commit together. A withdrawal before commit
rolls them all back. A separate transaction verifies the committed bytes.
An interrupted or inconclusive result never authorizes another attempt.

Four child processes compete for each transition in the Linux test. The
first winner loses its response after commit. The second transition can
record an observed successor only. The old version still carries the full
traffic allocation. These tests do not establish who sent a request,
exclude other publishers, settle a run or change the installed reader.

Compare the exact scope, blueprint, event sequence, time, actor and
canonical payload of both streams. Keep every attempted operation on hold
across restarts and after the decision expires. All recorded events,
including the observation of a successor, must predate expiration.
A later review can report an earlier observation without renewing the
decision. A successful SQLite
integrity check or a terminal run status cannot establish compatibility.
The ordinary reader must withhold unsupported receipts. The
ordinary no-effect decision cannot close an uncertain attempt. Reconcile
the original operation before considering any new write, traffic change,
or return to an older reader. No such resolution is enabled by this test.

### Checking a return in the offline fixture

The [return check](../tooling/testing/edge-plan-inherited-return.mjs)
starts from the third event above. It compares two consecutive observations
of a deployment serving the candidate with two later observations of a
new deployment serving the original version. Each deployment must carry
100% of traffic. The candidate remains the newest upload after the return.

The fixture models the [legacy script version list](https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/list/)
with `deployable=true` separately from the Worker ID inventory. This filter
ignores pagination. Bind each simulated GET to the account, script name,
deployment and observation time. Compare only the full version ID and
number in each `result.items` entry with the latest 100 uploads. Require
the original in `preflight`, both versions in `staged` and both in the
`deployable` list of each subsequent observation. Other uploads may be
absent. A missing match leaves eligibility unverified. A match cannot
establish continued eligibility, resource integrity or a safe Durable
Object lifecycle.

The same offline comparison can inspect the reserved snapshot before
an attempt and the observed candidate before a traffic change. An uncertain
attempt cannot serve as either snapshot. The filtered result for a
reservation must match the observation time. A reread later than the
original review requires a complete matching `preflightState` at the
new instant. Retain that measurement with its original time in the staged
history, strictly before the claim. At staging, the latest upload has
no traffic. Require a separate `stagedActive` detail for the version still
serving 100% from the Worker ID endpoint at that observation. Bind its
account, Worker, deployment, time and full version ID. Compare its normalized
module, bindings and settings with the reviewed original. Match the IDs and
numbers of both details to the complete inventory and the eligible subset.
An entry in a client cache populated from the list cannot supply a detail.

The inherited binding checks require the workflow dispatch switch to be
absent or an exact disabled plain-text setting, with an identical environment
mirror. The comparison preserves the reviewed binding count. It exposes
neither values nor descriptors and cannot attest continuous provider
exclusion, the connector process setting or real-time authority.

Each of the four observations must include the serving version detail in
`state.version` and the other upload's detail in `inactiveVersion`. Compare
the rollback version while the candidate serves, then the latest candidate
after traffic returns. The inventory row alone lacks the module, routing
and binding descriptors. Match both details against the reviewed versions,
including both inert labels and the environment mirror. Match the namespaces
and deployment chain, and attribute the public CSS only to the serving
version. Never request a preview for this comparison.

Reject a new deployment ID
that repeats a version, a decision, the fixed decision slot, the owner,
a lease, an operation, a prior deployment or a journal identifier.

A consistent comparison describes historical data only. The reservation
stays in `paused_outcome_unknown`. The simulated return neither proves
publisher exclusion nor supplies the provider manifest or alias inventory.
The fixture verifies that the same reservation and history remain held.

### Filesystem isolation in a disposable v5 reader

Bind the decision to the path resolved by the ledger inside the actual
reader. With a systemd private state directory the configured path can
traverse an alias. The resolved parent can be under `/var/lib/private`.
The configured name and the resolved name are different decision inputs
even when they currently address the same file. Do not accept both forms
or derive a trusted path from the decision.

The isolated Linux rehearsal uses a synthetic v5 ledger and a fresh
read-only mount for one invocation. It starts empty. The administrator
separates that directory from the next startup view **before** placing
any test instruction. The detached directory has the reserved sibling
name `worker-reservation-held`. A private binding can remain visible to
the original process even when a host lookup or a subsequent invocation
sees an empty directory. Removal must deny further receipt reads while
preserving the reservation. Reuse of a numeric service UID must never
confer a previous instruction.

No such mount or startup coordination is configured in the service.
The host must identify the real invocation and verify isolation, revocation,
reader access and the absolute path independently. An ordinary restart,
a shared group directory or a copy of a decision does not establish these
properties. Keep the production configuration private. The rehearsal
neither enables inherited settings nor authorizes a provider write.

### Rollback eligibility

The one-time GitHub check is retired. Its provider response was
inconclusive. It established neither the active traffic split nor
deployability of the previous version. Preserve the original run.
Do not rerun it, restore its workflow or use a deployment as a probe.

The remaining [provider comparison](../tooling/update-control-return-provider.mjs)
is for offline tests with synthetic responses only. Its negative report
separates the last phase reached (`setup`, `deployment` or `eligibility`)
from a fixed cause. An HTTP access refusal, an unreadable body, a different
deployment and a missing version require different investigation. Treat
false result flags on an unverified report as unknown. Keep bearer values,
raw responses, provider messages and exception text out of the report.
The historical check has no such categories. Its exact cause remains unknown.

For integer traffic and version values, equivalent JSON exponents must
match the exact decimal digits. Rounding into a valid value is rejected.
Run the fixture with network and writes disabled.

```sh
node --permission --allow-fs-read=. --test --test-isolation=none tooling/update-control-return-provider.test.mjs
```

A positive result describes only the time of the observation. Asset
coverage, publisher exclusion and eligibility after a change still need
independent evidence. Keep the private reservation and independent
return checks in the release procedure.

### Completed Worker checks

In the deployment workflow, the default `no-action` starts no jobs. The remaining manual choices, `deploy` and `oracle-workflow-read-enrollment`, both write to production. Neither is a diagnostic or a private staging operation.

The temporary staging and inspection choices have been removed. The one-time stage ended at #390. The module and asset check ended at #394. The later reads were #409 (unrecognized field), #411 (skipped) and #414 (two stable observations). Do not repeat a completed or skipped run. The last inspection reported `usage_model=standard`. It made no provider write. Per-Worker billing can differ from account defaults. Treat a change or an unreported model as a reason to stop.

A future inspection needs a new reviewed operation, fresh artifact, full protected main SHA, successful push CI and exact prior history, including skipped runs. Check the repository owner's identity, first attempt, deadline, active deployment and queues before reading. Reconcile the original run ID on uncertainty. A read cannot authorize publication or prove an exclusive publisher window, a durable pre-write reservation or access to create an asset session.

### One-time return evidence

The separate `update-control-rollback-evidence.yml` workflow can measure the
pinned active version and its presence in the deployable list. Its first
dispatch uses the owner's reviewed protected main commit, successful push CI
and planning artifact. The first job step that reads GitHub sees no provider
credential. It also pins the prior production workflow results and the
already consumed read. The original workflow remains retired.

The provider step uses the existing production credential for two GET
requests. A failed observation reports only the stage and a fixed reason.
Leave the run and its output intact and reconcile it by ID. A successful
result applies to that observation window. It does not provide exclusivity,
grant a reservation or change traffic.

### Offline module and asset checks

Verify the reference bytes, complete single-file public tree, MIME type and Wrangler-compatible upload hash. Verify the artifact ID and archive digest independently. Keep provider credentials confined to the fixed provider origin. Use bounded, serial reads without redirects or retries. Stop on a rate signal. Never use a provider write to check permission.

Compare the single active rollback UUID with latest. Read namespace metadata only, with matching local script, class, ID and SQLite required for both legacy classes. Keep the existing migration mode. An absent declarative export is not proof of storage. Report binding issues as fixed categories. Never log names from unexpected bindings or their values. Keep the old CSS comparison and manifest availability as observations of the live version. The approved package has its own asset tree. Disabled previews block alias routing but cannot enumerate every alias.

The expected outcome is a **hold** even if all local checks pass. The GET channel cannot prove authority for a new asset session, an exclusive external publisher window, or a durable pre-write receipt. Resolve the evidence gaps before considering any separate release operation. Retain the original run after failure or uncertainty.

The OFF checks retain the URL field from every page for comparison. A nonempty or malformed URL list on any upload blocks the check, even if that version has no alias. The checks also reject alias annotations, nonempty alias lists and malformed metadata. Missing alias lists cannot establish complete coverage. Both planning and dispatch switches must be absent or explicitly off. Unsupported version fields produce fixed categories only. A recognized category still blocks qualification.

The private module-and-assets simulation may project exactly two retired authentication descriptors together. This exception is restricted to the dedicated account, Worker, deployment, full active and latest version UUID and audited candidate module hash. Each entry must contain only its expected name and secret type, with an identical environment mirror. The projection uses only the name, inheritance type and source UUID. The report includes only a count and a flag. Extra, missing, duplicate or malformed bindings and conflicting observations block the projection. The candidate build also rejects either literal retired name. That check supplements source review and cannot prove absence of dynamic lookups. The generic publisher and standalone projection still reject both bindings. No protected workflow has been renewed.

## Administrative HMAC boundary

- `UPDATE_CONTROL_ADMIN_HMAC_KEY` is infrastructure authority only. It does not represent Rafael or any other human identity and cannot produce a local `userId`.
- Administrative operations use HMAC-SHA-256 with separate domain separators and bind method, fixed path, operation UUID, and a short timestamp. The Worker strips client-supplied internal markers and injects trusted markers only after successful top-level verification.
- `.github/workflows/update-control-admin-bootstrap.yml` is `workflow_dispatch`, main-only and Environment-backed. It takes a stable operation UUID plus functional `mode=diagnose|bootstrap`; there is no confirmation phrase. `bootstrap` opens only the bounded first-admin enrollment window, while `diagnose` is read-only. Once any user exists, bootstrap fails closed.
- `.github/workflows/update-control-oauth-reprovision.yml` is `workflow_dispatch`, main-only and Environment-backed. It takes a stable operation UUID plus functional `mode=diagnose|apply`; there is no confirmation phrase. The same UUID must be preserved while reconciling a single operation.
- OAuth reprovision invalidates Update Control OAuth clients, pending authorizations, access-token signing material, refresh state, revocations, and admin web sessions while preserving local identities, encrypted TOTP credentials, recovery hashes, roles, status, bootstrap history, and invitation state. Ambiguous or `outcome_unknown` operations must be reconciled with the same UUID; there is no blind retry or secret rotation.
- Neither administrative workflow uses GitHub OIDC/JWKS, `id-token: write`, `MCP_OWNER_TOKEN`, or `UPDATE_CONTROL_OWNER_TOKEN_NEXT`.

## Oracle service boundary

- `mcp-v3-oracle-read-api.service` listens only on `127.0.0.1:9381`, reads the protected Orchestrator bearer from systemd credentials, and stores its ledger outside the versioned release tree.
- `mcp-v3-update-control-oracle-channel.service` is a separate outbound connector. It reads the WSS URL from `/etc/mcp-access-stack/update-control/oracle-channel.env` and channel/API credentials through protected systemd credential files. It has no inbound listener, offline RPC queue, or run cache.
- The units and credential paths are versioned templates only. They are not installed, enabled, started, or restarted by this code-only change.

## Oracle runtime maintenance

The independently administered, digest-bound runtime maintenance plan may include the optional boolean `pauseChannel`. Only an explicit `true` in the root-owned approved plan permits stopping an active outbound WSS channel; existing plans remain restricted to an already inactive channel. The broker still requires the same operation ID, current/candidate commit, artifact digest, expiration and plan digest. The broker cannot authorize or stage its own package.

The root-only helper entrypoint `enroll <plan-sha256>` reads the exact independently approved JSON bytes from standard input (maximum 4096 bytes, validity at most 45 minutes). It stages only `/tmp/mcp-orchestrator-<sourceCommitSha>.tar.gz`, verifies the package digest, holds the maintenance lock, preserves the operation binding, rejects active/conflicting approvals and unresolved maintenance, and publishes the protected plan atomically. It never submits maintenance or stops a service. This host primitive is not exposed through the Oracle broker. The existing Windows owner enrollment channel supplies it via `remote_host_enrollment` actions `inspect_runtime_maintenance_approval` and `authorize_runtime_maintenance`, scoped to the canonical owner, repository and Oracle materialization. The local consent dialog displays both commits, package and plan digests, expiry, operation ID and pause choice, and verifies the canonical plan hash. The companion binds its durable dispatch marker to the exact plan; an uncertain dispatch must be inspected with the same ID and fields, not repeated. The pinned root capsule only invokes `enroll` with those bytes and verifies the protected plan before reporting authorization. This path requires the updated companion, broker and Oracle helper to be separately installed; it does not grant additional root commands or replace the independently authorized maintenance submission.

An independent Oracle administrator can enroll the same plan without Windows by invoking the installed root-owned helper as `sudo /usr/local/libexec/mcp-v3-oracle-runtime-maintenance.py approve <plan-sha256>` from an authenticated interactive host terminal, providing the exact digest-bound JSON bytes on standard input. The helper displays all plan fields (including the explicit pause choice) and the plan digest on `/dev/tty`, and accepts only `APPROVE <operationId>` from that terminal. Missing terminal, EOF, mismatched digest, expired/conflicting plan or refusal cannot enroll a new plan. The existing root authority and enrollment checks remain unchanged; neither the MCP broker nor a web session gains permission to approve. After enrollment, the Oracle-side `remote_host_admin` maintenance inspection can reconcile the same operation ID and its plan digest before a separately authorized submission. This route does not depend on the Windows companion and does not change its update or security policy.

The maintenance helper records the original channel state before making service changes, stops the channel before the API, verifies both are inactive, and validates an offline SQLite backup before preparing the candidate. Pre-dispatch drift blocks the operation. If preparation fails, it restores only the originally active units, API first, when the original release and installed unit templates still match. Otherwise the existing outcome-unknown receipt and backup are preserved for administrative reconciliation; do not retry with a new ID.

Successful preparation leaves both units stopped; activation of the new runtime is separate. Before starting the API, confirm schema compatibility and recovery of the verified snapshot. A prior binary that does not recognize a newly applied migration cannot be used as a binary-only rollback. Do not restore an earlier snapshot after new effects without reconciling them. Start the API before the WSS channel and verify the authenticated read path. No live receipt-authority migration is implied.

### Private reservation for the administrative Worker

Only the Oracle read process, in isolated existing-schema-5 mode, admits this reservation at startup. The installed ledger path requires v5 even without an environment override. Verify the original v5 DDL, migration checksums, settled attempts, sole writer, units, package provenance and restorable offline snapshot before maintenance. Do not start on a missing or empty database. The existing maintenance approval covers the runtime package only. It grants no publishing authority.

An independent administrator must authenticate the repository owner separately and make the following two compact JSON records available through the protected approval reader under `/etc/mcp-access-stack/update-control/worker-reservation`. The directory chain must be root-owned and protected. Files must be single-link root-owned regular files, at most 4096 bytes, mode 0400, 0440, 0600 or 0640. Verify access under the actual service identity without changing permissions. Absent or inaccessible records leave admission off.

- The active binding `68a4c956-49c6-42f7-97e2-3cdfa40956ed.json` contains only `kind=uc-worker-authority-v1`, the independently verified Update Control `ownerId`, `decisionId` and `decisionSha256`. The digest covers the exact compact UTF-8 serialization of the decision, preserving key order and excluding the optional final newline.
- The decision in `<decisionId>.json` binds `ownerId`, fresh distinct UUIDs `decisionId` and `operationId`, the canonical `repositoryId`, resolved absolute `ledgerPath`, dedicated `account`, `worker=mcp-v3-update-control`, and UTC epoch milliseconds `issuedAt`, `expiresAt` valid for at most 30 minutes.
- The reader rejects the terminal manual deployment workflow IDs through #414 as either `runId` or `ciRunId`. A fresh ID still needs independent verification of the workflow, operation, actor, attempt, SHA and current status.
- For `purpose=uc-worker-private-module-assets`, include `sourceSha`, `ciRunId`, `moduleSha256`, `manifestSha256`, `archiveSha256`, `configSha256`, `baseVersionId`, `deploymentId`, `workflowId=374299629`, `runId` and `attempt=1`. The administrator must check the protected run and package independently. Never include credentials or asset session material.

The existing authenticated `get_run` with the exact operation UUID returns the receipt only under a matching live decision. Check the UUID, `uc-worker-reservation` version 1, `planned`, sequence 1, source SHA, zero steps and `targetRelease=uc-<decisionSha256>`. Verify the digest independently against the full approved decision. The digest alone, copied output and workflow logs cannot authorize effects. A lost ACK requires lookup of the original ID. Revocation or expiration prevents fresh receipt verification and leaves the fence in place. No workflow may rely on a cached receipt.

Each receipt must come from one SQLite snapshot of the reservation, its immutable private scope and both complete histories. Match the counts, sequence, action, time, actor and canonical payload of every event and audit pair. Any extra event, step or health gate blocks verification. A disagreement between the blueprint and the private scope blocks new operations. Preserve the full history for investigation. A successful ordinary listing cannot establish the integrity of a private receipt.

Only after independent proof of no effect may the same owner close the reservation with a fresh decision and binding. Use the common fields above, the original operation ID, `purpose=uc-worker-confirm-no-effect`, `receiptSha256` equal to the original decision digest, `expectedLastSeq=1` and `evidenceSha256` for the reviewed proof. The terminal receipt is `failed` at sequence 2 with the original target digest. Unknown or applied outcomes remain fenced. There is no dispatch, claim, asset session or activation capability here.

Require a closed, audited reservation and no pending attempts before reverting to the previous v5 reader. Preserve all events and keep the legacy writer disabled. An older binary cannot enforce this fence. Never roll back the ledger over new state.


### Maintenance helper observability transition

Distribute the coordinated Companion release before changing the live maintenance helper. The enrollment capsule accepts exactly the previous and candidate SHA-256 digests of that helper. All other file and approval checks remain in force. The capsule preserves the exact previous protected enrollment installer when present and validates the installer again before invoking it. Unknown installer bytes stop enrollment.

Use the root-admin installer from a verified package under `/opt/mcp-access-stack/remote-host-admin/helper-update`. The `runtime-maintenance-helper` phase replaces only the verified helper on the enrolled primary. The `runtime-maintenance-helper-rollback` phase restores the exact old helper from `tooling/oracle-runtime-maintenance.rollback.py` in that protected package. Confirm an exclusive administrative window without pending maintenance before either phase. Keep the compatible Companion active while changing or restoring the helper. Both phases leave the broker, stager, systemd units, policy and database intact. They neither enroll nor submit runtime maintenance.

Submit diagnostics go to the existing broker journal. They identify the operation, plan digest and fixed phase code. A successful start request indicates queue acceptance. The original maintenance receipt remains authoritative for the result. A timeout, nonzero exit or uncertain response still requires reconciliation of the same operation.

## Oracle workflow bridge read enrollment

`Update Control - Deployment` has a separate `oracle-workflow-read-enrollment` operation. This operation binds enrollment to the requested full `main` SHA and the existing `update-control-production` environment. It validates and installs just the dedicated workflow provider token and signing key. The existing Worker code, Oracle source-read credentials, and control settings are outside this operation. Wrangler secret changes can create Worker configuration versions.

Stage the independent workflow provider token on the connector host and the independent HMAC on the Oracle host using the existing protected file requirements. Confirm `MCP_V3_ORACLE_WORKFLOW_PROVIDER_DISPATCH_ENABLED=0` on the connector and leave `UPDATE_CONTROL_ORACLE_WORKFLOW_DISPATCH_ENABLED` unset on the Worker. Use a known existing lightweight GitHub tag and its exact commit to prove `verify_lightweight_tag` over the workflow bridge, then verify `update_list_runs` on the existing read surface. Dispatch requires both a separate Worker switch and the connector's release gate and repository ACL. Validate permissions and obtain separate approval before enabling either write switch.
