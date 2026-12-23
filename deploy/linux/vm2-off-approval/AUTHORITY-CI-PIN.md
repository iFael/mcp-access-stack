# Independent CI pin compatibility

The authority still owns a static four-field root policy in
`/etc/mcp-vm2-report-authority/approval.json`. The OFF producer
workflow is checked against the exact pinned Git blob. The protected CI
baseline remains independently pinned; ordinary release source changes do not
require updating it. The authority reads current CI at the exact protected
main commit, checks the Git blob hash against GitHub contents bytes, and if
different reads the independent baseline by its pinned Git blob hash. Both
are bounded and verified. The only compatible deviation is an exact byte
insertion of up to eight unique literal broker test commands between the
existing launcher and supervisor test invocations in the exact named Linux
validation step. No baseline bytes may change, and no YAML rewriting,
shell expansions, extra commands, permissions, workflow/action changes,
deletions, or required-check changes qualify. The current Git blob and
SHA-256 are bound to all observations before the sole existing callback.

The root floor remains immutable. Only a reconciled confirmed receipt
may append a ratchet link in the existing private locked authority journal.
Each link binds the root floor, predecessor, exact candidate Git blob and
SHA-256, and is reauthenticated from its recorded source commit. Unique
chains are bounded by the eight additive commands. No unconfirmed or legacy
record advances the ratchet. Previously admitted additions cannot be removed.
Other CI semantic changes require separate independently approved policy.
The approval receipt format and OFF policy are unchanged.

## One-time installation

This document is a procedure, not authority to mutate VM1. First obtain a
separate owner-approved exact source/hash and exclusive maintenance window.
Read the fixed installed script and policy metadata, verify root ownership,
regular non-symlink single link, no group/world write, exact expected source
hash and root policy SHA, known helper pins, correct host, and current
protected source. Reconcile any outstanding callbacks; inspect journal
metadata only, with no credential or receipt-value logging. Ensure no
`dispatching` records or `.init`/`.tmp` stage files. Do not run journal
recovery or resend callbacks to manufacture readiness.

Stop only the existing timer (not disable or mask it). Wait for the oneshot
service to be naturally inactive and terminal; do not kill it. Acquire the
same fixed journal directory exclusive nonblocking lock and repeat the
policy/journal/source checks. Preserve a root-only preimage outside the
journal. Replace only the fixed installed authority Python source via
same-directory exclusive staging, verify exact bytes and mode/ownership,
compare old inode and digest immediately before atomic replacement, fsync
file and directory, and read back. Keep units, keys, App scopes, other
helpers and policy unchanged. If approved, an independent baseline migration
may seal current reviewed required CI tests in the one-time window. No
ongoing or automatic writes to policy occur.

After readback, start the original timer once before the next legitimate
protected-main push reaches its approval gate. The installed source alone
cannot approve; ordinary exact main CI and all independent checks must
succeed. Any uncertainty: stop, preserve evidence, only restore exact prior
source when policy/main/journal invariants justify it.

Expired releases are not recoverable via redelivery/rerun/manual approval.
After read-only exact run/attempt/environment/approval and no-dispatch
verification, owner may separately authorize normal cancellation of only
obsolete runs; preserve their artifacts and audit history. A genuine
reviewed corrective main commit creates a distinct producer run and unique
new CI/delivery. Check timer health, canonical CI result, the exact automatic
Bot receipt and official signed OFF artifact. Do not install or activate VM2
under this authority installation procedure.
