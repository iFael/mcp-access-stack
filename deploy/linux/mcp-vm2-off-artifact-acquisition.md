# VM2 fixed signed final artifact acquisition (inert)

Existing VM1 GitHub App Actions:read can request the exact approved final signed
artifact's official GitHub API 302 Location. GitHub documents a one-minute
lifetime. The read-only helper `verified_final_artifact_redirect` is not called
by the existing signing-only service. A separately approved producer must first
independently verify the official signed final bytes and protected source/run
metadata, then request the new narrow signed acquisition plan using the same
existing issuer, with current owner/slot/predecessor authorization.

Do not place the presigned URL in GitHub output, logs, environment, arguments,
persistent DO/mailbox storage, or share the App bearer. Only a private,
authenticated, non-persistent stream may hand the short-lived URL and exact
signed plan to the existing launch-authority identity, which connects to the
new fixed Unix socket. The durable plan holds URL SHA256 only. If the one-minute
private transfer cannot be authenticated or times out, stop; do not reuse the
URL, invent a receipt, or substitute a generic upload/SSH shell.

One-time independently approved root scope: root-owned immutable reviewed helper
and broker code, fixed acquisition unit/socket template, root0600
`/etc/mcp-vm2/off-artifact-acquisition.v1.json` with exactly
`schemaVersion:1,enabled,maintenanceEnabled,helperSha256,brokerSha256,unitSha256`; root0700
`/var/lib/mcp-vm2-launch-broker/off-acquisition-operations`. The existing
signer must explicitly authorize the separate `mcp-vm2-off-acquire/v1` domain
from a genuine durable exact acquisition plan; no boot, installer or OIDC
receipt signature is accepted. Code does not provision or extend that signer
scope. The requester must be the existing root broker's dedicated UID over
the fixed Unix socket and the VM2 must be independently verified terminal and physically OFF with the old source verifier policy. A one-time explicit maintenanceEnabled permission authorizes only the fixed OFF mask and source CAS after independently verified new signed bytes. Outbound HTTPS to actual official
GitHub artifact storage hosts and DNS must be approved/available, not presumed.
No inbound Internet listening, no extra persistent credential.

The fixed acquisition service resolves the official HTTPS hostname once,
requires public IPs, connects the pinned address with original TLS hostname,
and never follows another redirect or proxy. It verifies exact ZIP size/SHA,
the three fixed file names, signed manifest/bundle/archive bytes, and existing
offline official verifier before renaming one deterministic root candidate
directory under quarantine. It never creates the installer grant, switches
current, unmasks, starts the browser, executes an artifact, or authorizes a
release. The existing root grant/preinstall/signed installer controls remain
separate. The claimed acquisition journal stores no URL; uncertainty or timeout
requires read-only reconciliation, never a replay of the same operation.

Rollback: disable the acquisition authority scope and fixed socket, preserve
all claim/result records and exact root candidate bytes for reconciliation.
The current release is never switched. The fixed maintenance operation may mask the inactive exact unit, and update only the source in the existing verifier policy after independent verification; it retains the original unit and immutable operation record. On uncertainty the maintenance fence denies old boot; no automatic rollback, unmask, policy reset, or replay. The separately authorized official new launcher preparation must restore its exact pinned unit before new boot.
