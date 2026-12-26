# Sealed maintenance of the VM1 Update Control reader

## Scope

The independent supervisor can prepare a runtime and leave the API and WSS
channel stopped. Activation requires a separate decision. No listener, grant,
unit, account or installer is registered here. Keep the legacy Polkit denial
with SHA-256 `b06012603ef8f90599f33629960e2de69cb2e66b4898fc3100e2586757e7e19c`.
The existing helper and workflow pins remain unchanged. The existing installer
with the permissive rule cannot bootstrap this path.

## Authority

`vm1_coordinator.prepare(host)` runs inside an independently provisioned
supervisor. Only the trusted parent supplies the host, the Update Control
owner and the protected paths. The parent must independently verify the
authenticated owner, current repository membership and administrative
approval. The classifier remains report-only even with complete evidence.
Neither an artifact, a controller UID, a browser attestation, a TTY enrollment
nor a Worker reservation establishes maintenance consent.

The protected decision root contains the exact plan bytes under
`<operationId>.json` and a compact decision under `<decisionId>.json`.
A separately administered root contains the revocable `active.json` approval.
The owner uses the Update Control `usr_<UUID>` contract. The operation,
decision and approval UUIDs are distinct. Both records bind the same owner,
repository, ledger, operation, decision, exact plan hash, predecessor and
target commits, archive and both manifest hashes, and the digest of the
sorted verifier pin list. The pins cover the static worker, contract,
interpreter, verifier unit, both runtime units and Polkit denial.

The decision uses purpose `uc-vm1-sealed-prepare-v1`. The approval uses kind
`vm1-independent-maintenance-v1` and pins the exact decision bytes. The
decision lasts at most 30 minutes and ends at the plan expiry. The approval
window must fit within it. Revocation fences forward actions. Keep all three
files protected against replacement by the producer, controller, reader and
release service. Files contain no credential material.

## Supervisor contract

The release administrator must independently establish the supervisor
identity, immutable program and unit paths, dedicated controller group,
producer isolation, authoritative readbacks, OFF flags, settled jobs and
writer exclusion before any operational use. The host supplies a previously
bound private Unix sequential-packet listener with a finite timeout, root-owned
ancestors and mode 0660. The only packet fields are action, operationId and
planSha256. The kernel supplies the peer UID. The only actions are
`verify_start`, `verify_reset_expected` for exit 47 and `verify_stop`.
The authority checks the same boot, invocation, pins, sealed slot and durable
claim. The unprivileged stage must return a proof for the exact input after
cleanup. It may never select a command, service, destination or approval.

The supervisor holds one maintenance lock and updates the existing receipt.
It pauses the channel before the API, verifies offline writer exclusion on
Linux, validates the existing v5 DDL, checksums, integrity, foreign keys and
settled work, and verifies a private snapshot. It materializes only verified
package bytes, records the exact pointer intent and rechecks authority before
the atomic switch. Update Control retains the only release ledger.

## Recovery

The supervisor bounds the encoded receipt, including its final newline, to
4096 bytes before replacing the last observation. Journal updates compare the
exact persisted bytes under the original lock. Replay, inspection and recovery
check the decision scope and the evidence required by the recorded phase.
Malformed evidence does not prove success or authorize another attempt. A
legacy receipt remains readable for historical status only.

`reconcile(host, operation, plan_hash)` uses the original receipt. It never
resubmits the candidate. A claimed effect requires independent readback. An
unknown boot, invocation, writer, incompatible release or changed ledger keeps
the operation fenced. Recovery can finish verifier cleanup or restore the exact
compatible predecessor, API first and channel only if previously active.
After a snapshot, each restored service needs its own prior claim and
independent observation. A terminal receipt describes the recorded operation,
not current service health or permission to activate.
Never restore a snapshot over later effects. Never reopen the legacy route.

## Boot fence

Stopping a unit does not survive a reboot. Before the release pointer moves,
the host must keep API and channel from starting on boot and prove it
(`fence_units`, `units_fenced`). A successful preparation stays fenced until a
separate activation decision; recovery lifts the fence only after the previous
pointer is verified. The host adapter chooses the mechanism, for example
disabling the units and reading back `is-enabled`, and must qualify it on the
real host. `systemctl mask` cannot replace a unit file installed in
`/etc/systemd/system`.

## After a reboot during an operation

`reconcile` requires the original boot, so it keeps answering `outcome_unknown`
and every later operation stays blocked. This is deliberate: no tool resolves
it. With a separate administrative decision, an operator must:

1. Revoke the approval (remove `active.json`) and confirm it. Never issue the
   same operation, decision or approval identifier again, and never delete
   `consumed/` in the state directory.
2. Confirm API and channel are stopped and fenced. Do not start them yet.
3. Read the receipt. Keep it and the snapshot; never restore the snapshot.
4. Confirm the ledger still matches `ledgerSha256`, when recorded. If it does
   not, stop here.
5. Verify the `expectedCurrentSha` tree against its manifest and point
   `current` at it.
6. Lift the fence, start the API, check health, then start the channel only if
   `channelWasActive` was true.
7. Move the receipt out of the state directory into the incident record.

This procedure has not been rehearsed.

## Local verification

Run as an unprivileged Linux user with a private writable temporary directory.

```sh
python3 -I -B tooling/oracle-runtime-maintenance.test.py -v
node --test tooling/ci/resolve-impact.test.mjs
```

The fixture uses a separate controller process, a named Unix socket, real
kernel peer credentials, a non-root staging subprocess, synthetic packages,
the original v5 migration SQL, real SQLite WAL and file locks, persisted
receipts, snapshots and runtime links. PID 1, service health, administrative
roles, owner consent and verifier isolation are simulated. The processes share
a test UID. Operational admission still requires independent review of actual
host identities, socket ownership, service confinement, effective policies,
package provenance, authenticated health and a separate administrative
installation and reversal path.
