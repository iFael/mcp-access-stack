# Sealed maintenance of the VM1 Update Control reader

## Scope

The independent supervisor can prepare a runtime and leave the API and WSS
channel stopped. Activation requires a separate decision. No listener, grant,
unit, account or installer is registered here. Keep the legacy Polkit denial
with SHA-256 `b06012603ef8f90599f33629960e2de69cb2e66b4898fc3100e2586757e7e19c`.
The existing helper and workflow pins remain unchanged. The existing installer
with the permissive rule cannot bootstrap this path.

## Installing the inactive verifier

This is an independent administrator operation on VM1. Keep the controller
and release services out of the bootstrap. First verify the eligible main
commit and its completed checks. On an isolated, clean main checkout with
the matching origin/main, as an unprivileged builder, run
`python3 -I -B tooling/vm1_preparer_bundle.py <full-main-sha> <absolute-new-file-outside-checkout>`.
Compare the printed SHA-256 with an independent build from the same commit.
The builder uses the tracked Python modules, the two worker scripts and the
unit file. No credentials, host configuration, archive or decision are inputs.
For each mode the command also compares every input byte with the Git blob
from the specified commit before opening the output. Use the command for
qualification. The in-memory build helpers are intended for disposable tests.

An independent administrator must verify the digest again **before execution**
and install the exact bundle without replacement under root-owned ancestors
that are not writable by others. The only entrypoint is
`/usr/bin/python3 -I -B /opt/mcp-access-stack/remote-host-admin/sealed-preparer/verify.pyz`
with a single action. The file must be regular, root:root, 0400, with one link.
Do not use a shell wrapper, install a new sudo rule or grant an agent access.

1. Use `inspect` first. Expect `absent` or an already verified
   `installed_inactive`. A blocked result identifies a fixed check name.
   Resolve discrepancies independently. Never replace a policy, installed
   unit, occupied slot, active receipt or unknown file to pass this check.
2. With explicit administrator approval use `install`. Verify
   `installed_inactive` again via `inspect`. The program uses the existing
   maintenance lock, creates a missing private state directory on first
   install, copies the pinned Node 26.10.0 binary and scripts, creates an
   empty private input directory and publishes the fixed unit last. It
   requests a systemd daemon reload and compares API and channel invocation
   IDs and PIDs before and after. It never starts or enables a unit.
3. To undo this static installation while idle and empty, inspect and
   explicitly use `rollback`. Confirm `absent`. The operation removes
   the verified unit, reloads systemd and retires the verified worker
   atomically before deleting its known files. Keep the lock, state,
   receipts and independently supplied bundle. Runtime rollback is separate.

After any lost response, inspect before deciding. `staged` admits
completion or removal of the verified files. `install_reload_required`
admits only an explicit install to finish the reload. For
`rollback_reload_required` or `cleanup_required`, only explicit rollback
can continue. Do not retry an uncertain start or maintenance operation.
An existing root-owned 0750 legacy state directory in the registered group
can be used for this static operation only. The supervisor still requires
0700. A matching negative rule file alone does not attest effective policy.

For the original 0750 state directory, treat expired successful legacy
preparations as history solely for static installation. Require a complete
list of valid receipts, their original lock, the enrolled group, both live
readers and a prior success for the independently pinned release
`1e9cf46ad49287450d03ca697655e141abc89aed`. Verify its pointer, manifest,
all files and modes. Recheck receipt identities and the link under the lock.
Running, uncertain, foreign or unexpired preparations and a successful
sealed preparation block this path. Keep every receipt and snapshot. This
check does not attest the ledger, consent or activation of a new release.

The original legacy service created the predecessor link as root with
effective group `mcp-v3-host-admin` (986). Do not change this link's
ownership in place. Its change time must predate both running readers.
Only the independently pinned original link at the fixed `current` path
can use that group as the predecessor. The digest binds the exact target,
inode, mode, link count, size, ctime and mtime to the pre-enrollment
observation. The pinned release and manifest, administrative group, protected
state, original lock and exactly one matching expired successful legacy
receipt must also agree. Check again on each read, including process
attestation. Never learn a new pin from a request or receipt. Recreating
the link, even with the same target, invalidates this exception. Verify
every pending link as root:root before the atomic rename in either
direction, including return to the predecessor.

The disposable Ubuntu job exercises the real filesystem transaction,
daemon reload, static service, kernel confinement and exit codes 0, 47, 0.
Its reader identities, reader unit files and policy file are isolated test
witnesses. Qualify the live host separately. None of these steps enrolls
the supervisor or authorizes runtime preparation, activation or VM2 work.

### Inactive directories and unprivileged stage

The import-only [layout library](vm1_layout.py) targets the original VM1
after the static verifier from [#609](https://github.com/iFael/mcp-access-stack/pull/609)
has been installed and checked. It has no service, CLI or enrollment path.
No application or workflow calls it. Use it only with a separate, specific
administrative decision and exclusive control of these paths. Keep the
installed verifier, its predecessor and the denial policy intact.

On two clean, unprivileged builders at the same eligible main SHA, use the
bundle command above with `--layout` and separately with `--stage`. Compare
both archives byte for byte, including the embedded `stage.pyz`. Authenticate
the two digests independently before import. On VM1 the administrator must
keep the verified ZIP immutable throughout use and run isolated Python
with `-I -B -S`. Never import from the runtime, a writable checkout or a
controller-supplied module path.

1. Open the verified library with `open_layout(stage_digest)`. Call
   `run("inspect")` first. Only `absent` supplies an observation suitable for
   creation. A busy lock, missing history, occupied input slot, changed
   services, reserved Worker, mismatched predecessor or verifier blocks
   the operation. Kernel lock verification requires the host PID and mount
   namespaces. The library never opens the ledger or snapshot contents.
2. With explicit authorization, pass that observation once to
   `run("prepare", observation)`. This creates only the private `sealed`
   child and `/var/lib/mcp-vm1-sealed-artifacts` (root 0700), followed by
   the verified `stage.pyz` beside `verify.pyz` (root 0444). Anonymous
   file publication must work without replacement. Keep the returned
   `prepared_inactive` receipt private. Confirm `present` by inspection.
   The stage user, scratch area, supervisor, authority, writer exclusion
   and runtime handover remain separate. No unit starts or reloads.
3. Only a separately approved withdrawal while idle can use
   `run("withdraw", receipt)`. It checks the original readers, history,
   lock, file identities and empty directories again before each removal.
   Confirm `withdrawn` and inspect for `absent`. Inspection never supplies
   a withdrawal receipt. Neither an existing installation nor replacement
   bytes establish ownership of an item.

On interruption, unexpected state or lost response, inspect and preserve
the original evidence. A partial or occupied layout requires independent
reconciliation. Never retry, replace a file, change modes or clear a directory
to make the inspection pass. This step grants no maintenance authority.

### Locked service identities on the original host

This independent administrative step can only prepare five local system
identities and a volatile scratch directory. It starts no program as a
new identity, changes no existing account, grants no privilege and does
not enroll a decision maker. It leaves the installed verifier and stage
unchanged. There is no startup hook or automatic reconstruction after boot.

| NSS user and private group | UID and GID |
| --- | --- |
| `mcp-vm1-controller` | 870 |
| `mcp-vm1-producer` | 871 |
| `mcp-vm1-stage` | 872 |
| `mcp-vm1-authority` | 873 |
| `mcp-vm1-release` | 874 |

The operator must first rule out equivalent assignments, concurrent
identity or policy changes and conflicting external mounts. Names alone
cannot establish ownership. Use a separate, protected administration
session. Never run this step from a repository agent or give it sudo.
Verify the exact protected main commit and two independent builds, including
the archive digest, before using the library. Build only in an unprivileged
clean checkout with a new output file outside the checkout.

```sh
python3 -I -B tooling/vm1_preparer_bundle.py <full-main-sha> <absolute-archive> --roles
```

The [library](vm1_identities.py) has no executable entry point. Use
`open_accounts()` only with the pinned immutable archive, isolated Python,
no site imports, bytecode disabled and a private umask. The installed stage
must still match the approved 2946b710 build. The original readers, layout,
release, legacy records and pending Worker checks must still pass. Both
the maintenance lock and the existing POSIX account lock are checked in
the kernel. The [identity checks](vm1_role_checks.py) pin the supported
Ubuntu NSS libraries and reject competing records, numeric ownership,
named ACLs, live process credentials and group collisions. Filesystem
inventory reads ownership and ACL metadata, never the contents of user
files. It skips the top-level procfs and sysfs trees. These observations
do not enforce a continuous writer policy or prove administrative authority.

Inspect once. An absent state supplies the private precondition for
`prepare`. Publish one complete, root-owned systemd userdb directory with
locked, non-login identities, no home creation and matching numeric
aliases. Never overwrite or merge into any existing directory. After NSS
readback, lock status and explicit sudo denial checks, create only
`/run/mcp-vm1-private-stage` with mode 0700 for the stage UID and GID.
Require an exact readback. Keep the private removal receipt with the
operator. A present state never reissues it.

If verification fails immediately after publication, the library can
retire only its own intact new entries. A separately approved withdrawal
requires the original private receipt, unchanged metadata, unused IDs and
empty scratch. If interrupted, never repeat preparation, remove a partial
tree, reuse a receipt or infer success from one account. Inspect and
reconcile changed boot, missing scratch, altered identities, partial
effects or a lost receipt with the independent administrator. The five
UIDs establish no human identity or execution approval.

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
The owner is the MCP V3 repository owner. Both the owner and the Update
Control subject use `usr_<UUID>` identifiers, in separate contexts. A
protected mapping is required even if the identifiers happen to match.
The operation,
decision and approval UUIDs are distinct. Both records bind the same owner,
repository, ledger, operation, decision, exact plan hash, predecessor and
target commits, archive and both manifest hashes, the continuity digest
and the digest of the sorted verifier pin list. The pins cover the static worker, contract,
interpreter, verifier unit, both runtime units and Polkit denial.

The decision uses purpose `uc-vm1-sealed-prepare-v1`. The approval uses kind
`vm1-independent-maintenance-v1` and pins the exact decision bytes. The
decision lasts at most 30 minutes and ends at the plan expiry. The approval
window must fit within it. Revocation fences forward actions. Keep all three
files protected against replacement by the producer, controller, reader and
release service. Files contain no credential material.

### Owner observation without an execution grant

The manual [owner observation](../.github/workflows/vm1-owner-intent.yml)
has no repository permissions, checkout, deployment environment or host
connection. It reads two public inputs, `expected_main_sha` and
`intent_sha256`. Give the owner the human-readable action, repository,
origin, target, expiry and intended effect to review independently before
dispatch. Never paste the local documents, identities or credentials into
Actions. For qualification use only disposable inputs marked as a rehearsal.

1. Pin the verified workflow bytes and the exact protected main commit
   with a successful first push CI run. Build `vm1_owner_intent.Intent`
   in a separate trusted verifier. Bind a fresh challenge, decision UUID,
   supervisor digest and uninterrupted lease to the exact membership bytes.
   Preparation uses the exact plan. For a later action use a fresh window
   and the compact output of `approve_scope(record, action)` from the
   independent parent, including the previous receipt digest. An expired
   preparation decision cannot be renewed by this process.
2. Compute `Intent.commitment(now_ms)` locally. The owner uses the exact
   commit and digest once on main. Record the new run ID. The first job
   checks GitHub's actor and repository IDs, ref, attempt and input formats.
   A second job exposes a digest bound to this run in its name. The digest
   contains no private request fields in the clear.
3. Call `observe` with the same request, run ID, trusted workflow bytes,
   clock and live callbacks from one authenticated MCP V3 workspace.
   Check the latest run, both jobs, push CI, current main, commit checks
   and owner membership. On uncertainty stop and inspect that same run.
   Never re-run to repair a missing observation.

The report always has `authorizes=False`. An account dispatch can originate
from automation. The observation proves neither human presence nor continuous
membership. It cannot attest the Worker session, establish exclusivity,
consume a decision or replace independent administrative confirmation.
The verifier is outside the supervisor bundle. No host action, Worker
reservation, publication or VM2 operation accepts this report as a grant.

### Manual witness for the first VM1 update

The [manual workflow](../.github/workflows/vm1-first-owner.yml) records the
owner's action on a protected main commit. It has no checkout, repository
permissions, secrets, host access or deployment step. Its default phase
`no-action` fails closed. Leave it idle until a supervised attempt is open.
Do not dispatch a test run, reuse an earlier digest or rerun a job.

The host path remains **disabled**. The [qualifier](vm1_first_update.py)
is excluded from every administrator bundle. The live parent still requires
the original Worker session. No switch or controller parameter can select
the alternative. The earlier observation workflow and its run #1 can never
satisfy a decision.

The laboratory checks what a future independent parent would have to verify
to replace only the missing session confirmation on the first move away
from the pinned VM1 release `1e9cf46a`. Keep the original pointer fingerprint,
previous manifest, legacy receipt, same boot, live owner, independent
administrator, writer lease, rollback rehearsal and all ordinary supervisor
checks. The alternative has no scope for a second update, Worker publication,
changes to VM2 or reconciliation after a reboot.

1. For each of `prepare`, `activate` and `revert`, the owner reviews a new
   phase, decision, challenge, deadline, full SHA and local commitment.
   Only the phase, SHA and digest would be public inputs. The commitment
   includes the template pin, the original link, exact protected documents,
   supervisor and continuity digests. A handover includes the previous
   receipt, snapshot and ledger hashes. Reversal also covers any recorded
   activation attempt. The previous approval cannot be renewed.
2. The pinned workflow binds the protected main branch, repository and
   account IDs, workflow path, first attempt, phase, digest and run ID.
   The qualifier checks main, successful push CI, complete checks, latest
   dispatch and both jobs twice through trusted MCP V3 capabilities. The
   successful account action alone gives no evidence of continuous human
   presence. A duplicate, pending job or changed view blocks the window.
3. The independent administrator must countersign **after** the dispatch.
   In addition to `active.json`, the model requires a separate protected
   `first-<approvalId>.json` binding the exact approval and action to the
   run. Its strict fields are defined by `_counterproof`. Retain the prior
   bindings for the receipt chain. A missing or changed binding blocks
   the check. Neither the workflow nor the qualifier creates these files.
   The host must remember revocation even if old bytes reappear.
4. Only a trusted parent holding the original lock could supply `snapshot`.
   Its fresh challenge covers the verified origin, actual current release,
   full sealed history, all validated consumption markers, boot, private
   stage, supervisor and the rollback rehearsal. The uninterrupted lease
   and active MCP V3 owner must be checked throughout. A caller-supplied
   object, a polling loop or two agreeing observations cannot establish
   these facts. Any gap ends the window. During preparation both sealed
   history and consumption must be empty. Handover requires the exact
   prepared record and every preceding marker, with no other operation.
5. `qualify` returns a historical report with `authorizes=False` or
   fails. Only `open_attempt` starts an observation before the dispatch.
   It runs no command and has no writer. The parent retains the same
   lock, consumes the identifiers with `Coordinator.consume` or
   `Handover.reserve` before the first effect and preserves all markers
   after archival. A partial claim requires review.
6. After consumption, `check_claimed` compares the parent's exact expected
   receipt with the protected state, verifies every marker and repeats
   the live checks. Check immediately after all claims and at each write.
   During preparation the slot appears one write before the boot anchor.
   Only the same live window can check that exact addition to its reserved
   receipt. Verify both slot identities and both hashes. The persisted
   validator still refuses to resume an incomplete checkpoint.
   A handover first shows its untouched predecessor
   between reservation and the first journal write. A phase cannot move
   backwards or switch the pointer back. Only a separately approved
   reversal can return the previous release. The window closes permanently
   on the first error or terminal receipt. A new process cannot open the
   same window over existing markers.

#### One attempt in the Linux laboratory

The parent first protects the plan, decision and membership. The independent
administrator reserves a fresh approval UUID. Retain earlier decisions and
proofs. Retire a prior active approval separately after reconciling its
outcome. Any existing `active.json` or proof with the new ID blocks entry.

Enter `vm1_first_update.open_attempt` **before** asking for either approval.
It starts both directory watches, checks the owner and generates a fresh
challenge internally. Only its digest goes to the independent witness. The
digest of the entire intent binds that challenge. A new process cannot
reuse an earlier dispatch even if every file is restored. The parent must
also retain durable revocations and all consumed IDs across processes.

The import-only [host session](vm1_first_host_session.py) keeps the same
attempt open while the Linux parent binds its coordinator. Before the
lock, the parent may check the owner, the unchanged decision files and
writer exclusion. These checks do not establish the local state or consume
an operation. The trusted parent must attach the
[receipt observer](vm1_first_barrier.py) once under the original lock,
on the same process and thread. Reuse the watched authority and membership
throughout that attempt.

The observer owns no write. The parent holds its own private record and
pairs each `before` with `after` around exactly one durable write. An
impossible transition fails before the write. The preview cannot advance
the live sequence. Recheck the actual bytes, file identity, time and
protected state after the write. During preparation the reservation
precedes the three consumption markers. During activation and reversal
the two new markers precede the first change to the predecessor receipt.
Bracket each set of markers with `before_markers` and `after_markers`.
Call `effect` on both sides of a pointer change. Keep the independent
writer guard in force even when no observer call is running.

A lost observation, partial write or missing acknowledgement ends the
attempt. Preserve the receipt and reconcile the same operation under
independent review. Never retry an effect to fill a gap. Even `finish`
on a verified terminal receipt returns `authorizes: false`. These modules
are outside the supervisor bundle. They provide no installed parent,
command, transport or approval.

The [MCP V3 observer](../services/mcp-edge-gateway/src/control-plane/vm1-owner-session.ts)
also serves the [one-use gateway pilot](../docs/vm1-owner-session-pilot.md).
That pilot fixes the operation, reference, client and three checks. It has
no transport to the [VM1 receiver](vm1_first_session.py). A successful
completion frame carries `false`. Never reuse the pilot, its challenges,
its consumption marker or the client's output as a phase approval.

The VM1 receiver remains confined to the laboratory. The trusted parent
supplies `owner_session` separately from the administrator and the owner
workflow. Keep the original authenticated connection open.
The issuer verifies it with its existing OAuth authority, checks the
pinned user, registered client and project ownership, and consumes the
operation and phase once, even if the response is lost. A later phase
needs its own observation and approvals. A restart cannot resume one.

Both ends hash the same ordered array of ASCII values using compact JSON
and SHA-256. The array contains the protocol name, repository ID, owner ID,
operation ID, phase, original SHA, candidate SHA, intent digest, challenge
digest, start and expiration in Unix milliseconds. Each check echoes a
fresh random challenge and increasing sequence. The receiver pins the
observation ID and the earlier of the access and attempt expirations.
No token crosses this boundary. Every valid answer says
`authorizes: false`. Check before and after witnessing, around each
receipt check and again before leaving the context.

In the Linux laboratory the parent can pass an already accepted private
Unix `SOCK_SEQPACKET` connection to [LocalOwnerChannel](vm1_first_channel.py).
Keep custody of the original unprivileged child until the channel closes.
Pin its PID, UID and GID independently of any message. The endpoint compares
the connection credentials and each packet's kernel credentials, watches the
child's pidfd, and refuses queued data, hangup, truncation or a silent peer.
The only outbound packet is a compact JSON object with `kind` set to
`vm1-first-probe-v2`, `scopeSha256`, `challenge` and `sequence`. The peer must
already have independently bound that scope. It returns the existing v2
check object. The receiver supplies an absolute monotonic deadline in
`deadline_ns` for the entire exchange. A custom transport must enforce it
during I/O. A time check after a blocking call cannot stop a stalled read.

The local endpoint has no listener or remote client. For a direct connection
to Node, use the separate `LocalOwnerStream` endpoint on an already accepted
Unix stream. Frame each compact document with one LF, limit each frame to
1024 bytes and keep one deadline across all fragments. Check credentials
on every fragment. Both endpoints require the same independent process
pin. Local process credentials alone cannot prove a live authenticated
session with the gateway or fence host writes.
A failed or repeated use of the observer, a thread change or an interrupted
receipt check invalidates the attempt even if the caller catches the error.

A plain HTTP request can lose its client before the first response byte
without an immediate abort event. Use the `vm1-first-session-v2` scope
and require a `vm1-first-session-check-v2` response. Refuse both earlier
formats. Keep the original durable marker namespace so earlier spent
attempts stay spent.

The laboratory issuer accepts only a WebSocket upgrade authenticated by
the original owner on the configured MCP resource. It creates its own
pair. The trusted actor must return the client endpoint (`peer`) only as
the upgrade response to that exact request. Never transfer it to a second
request, the VM or the controller. The actor retains the other endpoint
and the check capability. Only the fixed pilot has a registered upgrade
handler. It cannot accept a host challenge or a maintenance plan.

For each VM challenge, check the live identity and marker, then send a
compact JSON text array to that same client. Its five entries are
`vm1-owner-probe-v1`, observation UUID, scope digest, sequence and a fresh
32-byte random nonce encoded as lowercase hex. The client checks its
expected scope, observation and sequence, and returns exactly the same
array with the first entry changed to `vm1-owner-ack-v1`. No host challenge,
decision, bearer or approval travels on this connection. Check the live
identity and marker again after the reply. There is no grant or command
in either direction.

Opening and each complete check have a ten-second limit, also bounded by
the applicable expiration. A closed, silent or failed peer, an unsolicited,
duplicate, late or different frame, or a stalled read ends the observation.
Never reconnect to resume it. This exchange proves that the client replied
during the check. It cannot prove human presence, continued connectivity
after the reply or exclusion of host effects between checks.

The import-only `firstOwnerGateway` fixture uses the gateway's OAuth issuer
settings and connects its account store and OAuth runtime to the same
transactional observer. The observer settings exclude the owner secret.
A lazy runtime rebuild must retain the same storage. A committed change to
a watched record, including revocation or a repository rename, invalidates
the marker in the same transaction. Restoring the value does not restore the
observation. A validation without a write or a transaction that rolls back
does not invalidate the marker.

Construct the fixture once on a new storage handle. The same handle cannot
mix an ordinary gateway and a gateway under observation, in either order.
This in-memory check is local to one JavaScript isolate. It cannot detect
another handle, another process or a writer using the underlying storage
directly. The registered gateway binds the writer protections and its own
fixed observer in [the pilot adapter](../services/mcp-edge-gateway/src/control-plane/vm1-session-pilot.ts).
The fixture remains outside the registered gateway.

#### Private delivery and withdrawal under observation (disabled)

In the unprivileged Linux fixture, bind
[`ReviewedDelivery`](vm1_first_witness.py) inside the single witness
callback, before requesting either decision. A separate administrator
supplies the exact reviewed proof and grant as private bytes. The delivery
code has no issuance operation. It cannot use a workflow result as a grant.
It requires a separate live guard, a matching owner and writer lease,
two identical GitHub views, and the retained earlier proofs for a handover.
The phase verifier rechecks these inputs independently.

The fixture requires a private parent on the same filesystem as the
administration directory. It closes both writable handles to anonymous
files before linking the read-only proof and then the active grant.
It checks the original directory and syncs each publication separately.
Keep the directory watches and the independent exclusion active throughout.
The two links are separate effects. On any interruption, retain all entries
and reconcile the original operation. Never overwrite, retry or infer the
outcome from a filename.

Withdrawal checks both documents and moves the exact active grant to
`withdrawn-<approval-id>.json` without replacement. Keep that record and
the original proof permanently. The retired ID blocks another first
window even if an old active file reappears. Loss of either document or
an uncertain withdrawal requires independent containment. A local file
alone cannot guarantee revocation or block a privileged writer.
The delivery fixture rejects root, has no command or service and stays
outside the supervisor bundle.

#### Windows owner's response to a live challenge (disabled)

The [in-memory responder](vm1_owner_client/FirstOwnerObservation.cs)
implements the client side of the WebSocket exchange. It has no command
line, token, login flow, issuer registration or network destination. Keep
it out of the runtime. The earlier observation-only client is spent and
cannot participate.

In the [disabled adapter](vm1_owner_client/FirstOwnerHandoff.cs), the trusted
application supplies one already authenticated `IFirstOwnerSession` and the
independently selected operation, phase and main SHA **before** delivery.
Bind the owner, official MCP resource, exact `workspaces:read` scope, access
deadline and withdrawal signal to that session. The application must cancel
on every loss or replacement, including a change that is later undone.
It owns revocation and one authenticated upgrade to the original issuer
with redirects disabled. It must close a pending request on cancellation.

Pass `Observe` exclusive custody of the read-only private stream and a
separate cancellation signal from its custodian. Allow one compact JSON
array containing the `first-v2` proposal and scope digest followed by one
LF. Ten seconds or the earlier access deadline bounds the entire read.
Keep the stream open and silent. Any extra data, read failure, EOF or
withdrawal ends the observation, including during the upgrade. Never put
the proposal or digest in a command, terminal, log, workflow or chat.

The responder reconstructs the full ordered scope before passing a proposal
to the upgrade. It consumes the attempt locally even on failure. The
authenticated gateway remains responsible for durable consumption and
continuous identity checks. The client stops on an invalid or repeated
probe, a changed observation, a second call, withdrawal, expiry, silence
or closure. No reply, return or exception can confirm a phase. Keep the
separate manual dispatch, independent countersignature and host controls.

Run `pwsh -NoProfile -File tooling/vm1_owner_client/Test-Observation.ps1`
with PowerShell 7.4 or later. The suite uses synthetic identities and an
in-memory peer. It cannot contact the gateway or a VM.

#### Companion session adapter (disabled)

[`FirstOwnerDesktop.mts`](vm1_owner_client/FirstOwnerDesktop.mts) composes
the standard desktop OAuth client and Companion in an isolated process.
It observes only the original registered connection. The desktop supplies
the independently selected owner, client, enrolled device, operation,
phase and main SHA. An absent or changed registration stops the observation.
The client checks the identity and repository before reading a private
proposal. Do not attach a file, terminal, ordinary socket, or a second reader.

[The receiver](vm1_owner_client/FirstOwnerProcess.mts) starts a dedicated
child through a trusted launcher only on demand. The launcher must supply
a new process with no stdin, separate private stdout and stderr pipes and
an independent signal of withdrawal. An error, a diagnostic, process exit
or a loss of custody ends the observation even if another handle delays
EOF. No launcher, executable or connection settings are selected here.

[The Linux parent](vm1_owner_recipient.py) requires a pinned sender and a
single assignment over a private sequential-packet socket. It verifies the
sender's kernel credentials and the pipe identity. It monitors the process,
status socket and pipe through delivery and the following wait. The trusted
parent must authenticate the sender and the recipient independently,
retain the original pidfd and terminate the phase on any loss. A queued
assignment proves neither the remote identity nor approval. These adapters
cannot authenticate a remote session or provision their custodian.

The optional [OpenSSH launcher](vm1_owner_client/FirstOwnerSsh.mts)
uses only a profile supplied by the trusted application. It requires an
absolute local identity path and a separate, prevalidated known-hosts
file. The fixed command has no interactive input, shell on the client,
forwarding or connection reuse. The caller must protect the executable,
profile and files, and independently authenticate the account and host.
The Windows tests cover argument construction with a simulated process.

The [Linux receiver](vm1_owner_ssh.py) requires a separate custodian to
verify the SSH session, the selected unprivileged command and account,
its output destination and the owner mapping before admitting the peer.
It checks both live process handles, parentage, socket ownership and
kernel credentials. A single anonymous pipe carries the offer. Loss of
the session or command ends delivery. The receiver cannot verify the
remote desktop or issue an approval. There is no command registration,
SSH configuration, live listener or credential provisioning here.

The same desktop access must satisfy both authenticated MCP identity
reads and the observation upgrade. Keep it on the desktop. Reacquisition,
replacement, expiry, loss of custody and channel failure close the
observation permanently. Even normal termination returns no approval.
The ordinary Companion does not load this file. No runtime or gateway
configuration enables this composition.

After building the Companion graph with Node 26, run the tests from the
repository root with filesystem writes, network and subprocesses disabled.

```sh
node --permission --allow-fs-read=. --experimental-test-module-mocks --test --test-isolation=none tooling/vm1_owner_client/FirstOwnerDesktop.test.mjs
node --permission --allow-fs-read=. --test --test-isolation=none tooling/vm1_owner_client/FirstOwnerProcess.test.mjs
node --permission --allow-fs-read=. --test --test-isolation=none tooling/vm1_owner_client/FirstOwnerSsh.test.mjs
```

On Linux, run `python3 -I -B -S tooling/vm1_owner_recipient_test.py` and
`python3 -I -B -S tooling/vm1_owner_ssh_test.py` as an unprivileged user.
These tests use local processes, Unix sockets and private pipes.

#### Pairing a recipient before delivery (disabled)

The laboratory `PairedSession` entry binds the owner selected by the
administrative parent to a live Companion before the private proposal
can leave the host. Keep the ordinary gateway, connector and desktop
entry points unchanged. No SSH command is installed by these modules.

1. Independently verify the owner, OAuth client, registered device and
   the running Oracle process. Pin the process handle, connector instance,
   generation and catalog revision. Derive the expected profile locally.
   A log line or a value supplied by a new connection cannot select them.
2. Start the separate fixed `vm1-owner-selection-v1` stream under the
   same custody rules as delivery. It carries only the operation, phase,
   commit, scope digest and deadline. Keep both SSH sessions and both
   command processes under observation. Either loss ends the attempt.
3. The authenticated Companion presents this selection on its existing
   socket. The supervisor sends a commitment to the intended profile,
   selection and connector identity on the private stream. The connector
   forwards that digest on the same authenticated primary connection.
   The local acknowledgement confirms receipt only.
4. The actor checks the live registration, revocation state, socket,
   agreement and unused marker. Only the matching waiting acknowledgement
   permits a separate, single private proposal delivery. The desktop must
   compare its scope digest and deadline again before the observation.

A clean stop after a verified response allows a distinct phase on the
same primary connection. Keep the same operation, target, profile and
connector. Require a new observation socket, scope, phase marker and
independent review for each phase. Preparation may lead to activation
or directly to reversal. Only reversal can follow activation. Reversal
is terminal. Loss of custody, disconnection, timeout or a partial
exchange cannot resume a phase. The transport has no decision authority.

### Negotiated transport in the Linux laboratory

The [gateway bridge](../services/mcp-edge-gateway/src/control-plane/vm1-owner-transport.ts)
and [connector port](../services/mcp-gateway/src/edge/vm1-owner-port.ts)
are available only through trusted code. No workflow, public route, CLI
option, listener or deployed configuration enables them. The installed
connector does not implement the extension. Never send a new frame to it.

1. Construct the isolated fixture and supply a new port to the existing
   primary connector. Require verified WSS, primary bearer authentication,
   the persisted active contract and a single identified primary connection.
   The gateway adds a random `vm1ObservationV1` UUID to its hello. Only a
   capable connector echoes it in its ready message. Without both messages
   the transport stays inactive. A new connection gets a different offer.
2. The trusted host supplies the port with an already connected private
   Unix stream, its independently calculated scope digest and the original
   deadline. The port sends a fresh attempt ID. The gateway returns
   `waiting` on that exact link. Only then can the host send the proposal
   over a separate private channel to the already authenticated owner.
   The direct fixture calls `openTransport` with the authenticated
   upgrade and the independently supplied scope. A mismatched digest or deadline fails before consumption.
   Return the peer only on that upgrade. The connector never receives the
   owner's credential, a plan or a decision. The actor retains the only
   capability to check the owner.
3. Each [frame](../packages/edge-protocol/src/vm1-owner-transport.ts) binds
   the offer, connector instance, generation, attempt, digest and expiry.
   Recheck the actual socket, receipt and runtime before and after processing.
   The actor verifies the owner for every fresh host challenge. No observation
   is queued for reconnect. A withdrawal closes the local stream even between
   probes. Each side enforces an independent ten-second silence deadline.
4. The witness returns the run ID directly or a single
   `concurrent.futures.Future` for a longer wait. In the latter case the
   original thread watches the peer and pidfd, sends fresh owner probes
   at most two seconds after each confirmation and checks once more on
   completion. This does not extend the expiry or change the dispatch.
   Reconcile any outstanding request separately if the observation ends.
5. After approval, a trusted GitHub read or checks provider may return a
   fresh Future for each already submitted read. The same thread watches
   for owner loss and changes to the protected files while awaiting it.
   It checks the owner again on completion. Keep the two complete provider
   observations independent. Do not reuse a Future or start effects while
   a read is outstanding. A failed or interrupted read ends the attempt.
   Other blocking callbacks must finish inside the remaining budget.

Check the original exclusion deadline again after verifying the owner,
lock, boot and receipts. Both the host clock and monotonic time bound the
result of a challenge. A fresh answer from the owner cannot extend it.
The independent policy must remain in force even while awaiting reads.
Each observation still needs its own live exclusion challenge.

The [alternate entry](../services/mcp-edge-gateway/src/control-plane/vm1-owner-entry.ts)
exercises the upgrade without handing an opening capability to a caller.
It is absent from the deployed entry and Wrangler configuration. Use it in
an isolated actor with synthetic accounts and no outgoing network access.
The actor inherits the normal RPC surface and claims the guarded writers
and connector together, once, during construction.

The trusted test harness must supply the [owner, client and device](../services/mcp-edge-gateway/src/control-plane/vm1-owner-device.ts)
and a separate signal for loss of custody before the Companion connects.
Use the isolated `forOwnerPhase` factory before constructing the actor.
The [phase selection](../services/mcp-edge-gateway/src/control-plane/vm1-owner-phase.ts)
binds exactly one operation, phase, main SHA, primary connector instance,
generation and catalog revision. It requires a fresh actor for the fixed
singleton. Never restore an earlier choice from a socket or resume a
selection after a restart. Without the selection the alternate actor
cannot negotiate the observation.

Before acknowledging the wait, the gateway pins the original Companion
socket and its receipt. It reads the identity and device in a transaction
and watches for changes from that point. It takes a separate supervisor
witness once, without passing the connector's proposed values to the
witness. The witness must already bind the same target, scope digest and
deadline. A committed change or loss of either signal ends the attempt.
A rolled-back transaction does not withdraw it. No request can supply
the selection, the witness or an approval.

Only the normal authenticated Companion upgrade can associate a new
socket with the selected client. The observation requires the same
access grant, credential version and one ready socket for the active
device. Check these inside the transaction that consumes the phase
marker and again during each probe. The gateway retains the revocation
key and credential version for comparison. Keep the bearer on the client
and the gateway, away from the host relay.

A replacement socket, restored attachment, committed device revocation
or loss of the selected connection cannot resume a phase. An ordinary
refresh token revocation alone does not establish withdrawal of its
access grant. Check the access grant itself. The selection and withdrawal
signal still need an independent trusted source. The registered Worker
has no such binding and cannot run this test.

The test owner upgrades the same `GET /mcp` with its own bearer and
`X-MCP-VM1-Observation`. Join these fields with a single dot, in order:
`first-v2`, operation UUID, phase, main SHA, intent digest, challenge digest,
issue time and expiry in decimal Unix milliseconds, then the acknowledged
attempt UUID. Never put these fields
in a URL or log. The actor supplies the repository and predecessor and
derives the owner from authentication. The client can only echo the current
attempt. It cannot select an owner, socket, connector, plan, effect or approval. Exclude the old pilot
operation and client. The registered worker rejects this new format.

Capture the waiting attempt before authentication. Verify that the same
attempt still waits and compare the canonical scope with the host digest
before opening. Repeat the identity and scope checks in the guarded
transaction before consuming the phase marker. A stale response cannot
transfer to a replacement attempt, even one with the same digest. Never
forward the owner bearer or proposal to the connector. A successful
upgrade still requires live probes and grants no authority.

#### Private Linux rendezvous (disabled)

The [supervisor callback](vm1_connector_peer.py) and
[connector binding](../services/mcp-gateway/src/edge/vm1-connector-peer.ts)
are for isolated qualification. Neither service imports these entry points.
The independent supervisor needs a live pidfd from the previously verified
connector invocation, its PID, UID and GID, umask 0077 and a separate
authenticated delivery channel. Never learn them from the new connection.
The connector can run under a user manager. Match the actual process in
the initial PID namespace. A same-named unit can be unrelated.

In the disposable Linux environment the administrator already controls
`/run/mcp-vm1-owner-transport`, a private directory owned by root with
the connector group, mode 0750 and no ACL. The connector watches just
this directory during a negotiated generation. An absent or untrusted
directory disables the offer. The supervisor binds a private Unix stream
in the empty directory, sets permissions only on the new socket and
publishes it with no replacement. Remove the name on accept. A stale
entry blocks another attempt. Never change a deployed unit, create a
group or reuse the intake, decision or reservation directory to test it.

Require `SO_PEERCRED`, the kernel's `SO_PEERPIDFD`, the original pidfd and
per-fragment credentials. On the stream, send the pin and expiry as one
canonical `vm1-first-arm-v1` record. Require `vm1-first-waiting-v1` for
the same pin and expiry, the fresh attempt ID and `authorizes: false`.
The receipt confirms a pending slot only. It cannot extend the ten-second
silence deadline or replace a live probe. Deliver the proposal and digest
once to the waiting client. It must independently check the scope and
expected digest before upgrading. Never put OAuth data on this stream.
A failed delivery, silence, queued data or loss requires a terminal stop.

In the laboratory, enter `vm1_connector_peer.private_delivery` before
arming the connector and retain that context through the last check.
The independent parent supplies the previously authenticated recipient
and the unbuffered, non-blocking write end of a dedicated anonymous pipe
to that recipient's private channel. Pass the yielded callback only to
the rendezvous above. It binds the exact scope and emits one atomic record
after the wait acknowledgement. Never expose a pipe end to the connector.
The adapter cannot authenticate a pipe reader, establish a remote channel
or detect undisclosed copies of either handle. Require independent custody
and both endpoint identities throughout. A write establishes no receipt.

Keep the private stream and both processes under independent supervision.
Termination of an observation cannot stop a host write by itself. A separate
authority must interrupt effects on loss, enforce writer exclusion even
between phases and attest the boot and rollback controls. No automatic
probe establishes human presence or permission to update.

Before any operational use, prove that **every** identity, client, project
and revocation mutation uses the same transactional actor. A storage path
outside it can hide an intervening change. Independently authenticate the
channel and fence host effects throughout any uncertainty, including loss
of the actor, a disconnect or timeout. Session evidence cannot establish
human presence, continuous writer exclusion or rollback readiness.

The laboratory witness receives the phase, SHA, intent digest and challenge
digest. Only the first three are workflow inputs. After the protected
dispatch completes, the independent administrator verifies the exact
decision and prepares each protected file as an anonymous `O_TMPFILE` on
the same filesystem outside the watched roots. Flush and sync it, retain a
read-only descriptor and close the writer. Use `linkat` on that descriptor
to publish `first-<approvalId>.json` first and `active.json` second. Each
inode goes from zero links to exactly one. An existing name must fail.
Sync the directory before returning the run ID. If the filesystem cannot
do this, stop. Do not fall back to rename or an in-place write.

The same watches remain armed throughout publication. Only the two ordered
`IN_CREATE` events are accepted. Linux can coalesce consecutive
`IN_MOVED_TO` events for the same name, hiding a replacement even when the
move cookies differ. Two creates of that name require an intervening
removal or move. A different order, extra event, lost watch or queue
overflow ends this attempt. Normal reads remain possible. The events do
not attest how an inode was prepared. The independent administrator must
also enforce the write protocol and protect all open handles.

Under the original maintenance lock, call the function yielded by
`open_attempt` exactly once with the trusted `snapshot` capability. The
dispatch must be newer than both the decision and the challenge. Keep the
context open through the last `check_claimed` and check context exit. A
thread change, process change, failed check or interruption ends the window.
Do not reopen it or reuse its dispatch. `watch_decisions` over pre-existing
files is only suitable for a report.

Local observation cannot fence a host effect or attest continuous exclusion.
An independent host must enforce those properties through every action and
the prepared wait, including during a lost connection or process exit.

The live coordinator has no binding to this code. Any future integration
must independently qualify its sources and timing, preserve the existing
checks before and after each effect and keep revocation and writer exclusion
effective between calls, including the wait after preparation. Never use a
saved report as a grant.

Run `python3 -I -B -S tooling/vm1_first_update_test.py` in an isolated
Linux checkout. The tests use disposable authorities and no network access.
Registration, installation and use of a real authority require a separate
decision and a qualified host implementation.

#### Interruptible validation of the disposable tree

The [Linux trial](vm1_first_stage.py) is import-only and excluded from
every installation bundle. Neither the coordinator nor the installed
stage calls it. It can qualify one data-only stage after the sealed
slot has been cleaned, while the original maintenance claim is held.
It cannot create or advance that claim, pause a reader, install a
candidate or change a service. Never substitute a trial result for
a grant. The live host still requires its original authority checks.

The independent parent must retain the original host, coordinator,
directory watches and owner stream. It must keep the read end of a
dedicated anonymous pipe private. Only the independent lease holder
can retain the write end. A byte, hangup or error ends the trial. The
pipe can only withdraw. Silence cannot establish writer exclusion.
The parent also watches the connector pidfd, the Unix stream and the
existing approval and decision watches. It never consumes an inotify
event or accepts an unsolicited owner message during the stage.

The child receives only the ordinary verifier input on stdin after
the stop sources are armed. The isolated launcher drops to the stage
identity with no supplementary groups. It arms a kernel parent-death
signal, checks the original parent and sets a one-shot alarm before
executing the same pinned interpreter and program. This bounds the
trial to a single fresh window, including time spent rechecking the
claim. The earliest approval, exclusion or owner deadline wins.
The parent never renews the deadline in flight. If a stop is readable
when the process exits, discard its output. Reconfirm the claim and
the original host guard around verification and cleanup.

An interruption may leave scratch data. Preserve it for independent
review. Never retry, remove a tree automatically or reuse an attempt.
The signal protects this one process on parent death. It cannot fence
another process, an accepted systemd job or a pending storage operation.
A suspended parent cannot process a withdrawal until it runs. The
independent alarm bounds the child but cannot prove instantaneous
revocation or continuity across suspend or reboot.

Run `python3 -I -B -S tooling/vm1_first_stage_test.py` as an ordinary
Linux user in a disposable checkout. The tests use an isolated
verifier and a separate fixture for the owner, policy and workflow.
The fixture has no external connection or authority.

#### Read-only evidence while the original lock is held

In a disposable Linux guest, `vm1_first_state.locked_snapshot(host, attest)`
can supply the local part of `snapshot`. Bind it once per phase to the
coordinator already running inside the original maintenance lock. No
installed program imports it. It cannot start a phase or obtain a lock.

For each fresh challenge, compare two readings around a call to the
independent witness. Check the membership and coordinator, the original
legacy receipt history, the protected pointer, the sealed record, consumed
markers, boot ID and stage. Match the single private read/write descriptor
to its inode and the kernel's whole-file exclusive `FLOCK` record in
`/proc/self/fdinfo`. A stable filename or open descriptor alone is
insufficient. Never reacquire a missing lock. Changes outside the expected
phase transitions, loss of a prior marker, reentry, a failed check or a
sample lasting ten seconds or longer invalidate the observer. Discard it
when the coordinator exits. The existing qualifier still checks the exact
set of claims, receipt sequence, live issuer and proof of ownership.

The witness must separately bind that challenge to the same operation,
phase, boot, stage, original pointer, supervisor, continuous writer lease
and verified rehearsal. It cannot supply the local readings. The two
samples cannot detect every release and reacquisition between them. They
do not prove that another process cannot access the database, protect a
future boot or establish the authenticity of a witness. Simulations are
only evidence about the qualifier. Any missing source still blocks use.

Run `python3 -I -B -S tooling/vm1_first_state_test.py` on Linux for the
unprivileged tests. These use disposable files, a real kernel lock and
simulated installation identity and independent testimony.

### Independent parent

Build the import-only supervisor library in the same clean, unprivileged
environment with the same approved commit as the verifier and private stage.

```sh
python3 -I -B tooling/vm1_preparer_bundle.py <full-main-sha> <absolute-new-zip-outside-checkout> --supervisor
```

Compare the printed SHA-256 and the archive bytes with an independent build.
Verify the approved digest before importing anything. The ZIP contains the
source commit and an explicit set of Python modules. It has no `__main__.py`,
worker payload, test provider, credential, site configuration or installer.
Keep it under the independent administrator's control, separate from
the candidate runtime. The protected parent must use an isolated interpreter
and a trusted module path. Never import shadow modules from the checkout,
the candidate, the current directory or a caller-provided path.

`vm1_parent.independent_host` binds all seven observer methods to one Linux
host. It accepts the protected authority, existing private endpoint, roles,
stage digest, authenticated `Sources` and `Readback` capabilities, and a
retained maintenance lease from the same independent parent. Create
one parent per action. It registers no service and never creates a listener,
login, enrollment, policy, approval or writer lease. Without the independent
sources the host is unavailable. The test providers are ineligible.

The administrator protects `membership.json` beside `active.json`. It is
a compact, private, non-secret mapping. It has no grant semantics. The
exact fields are defined by `Membership._scope`. Bind the workspace and
repository, the approved issuer and human subject, the repository owner,
boot, action, operation and plan, archive, both releases and manifests,
verifier pins, stage program, sorted role digest and independent rollback
rehearsal digest. The membership lasts at most 30 minutes. The action is
one of `prepare`, `activate`, `revert`, `observe` or `reconcile`.
An action change requires a fresh mapping. Removal or any byte change
during an action invalidates it.

The preparation decision and independent countersignature must include
`continuitySha256` from `vm1_membership.continuity`. The receipt retains
this digest without the identity mapping or lease ID. Only the action and
membership timestamps can change between windows. The same exclusion must
be held through the entire maintenance interval, including a prepared wait.
A new process rechecks the same lease against the original receipt.
Reacquisition, a new administrator, a different boot or changed evidence
requires incident review. Prior receipts remain readable as history.
Never add a digest to an existing receipt to enable a new effect.

The trusted parent obtains live evidence in four steps.

1. Read `get_current_user` before and after `get_repository` in the same
   authenticated MCP V3 context. Check the designated owner and the stable
   repository ID. A display name or a repository URL is insufficient.
2. The pinned issuer must attest its own active human bootstrap session
   using the Update Control identity checks, including revocation and
   expiry. Expose only `issuer`, `subject`, `role`, `provider`, `status`
   and the session deadline in Unix milliseconds (`expiresAt`). Keep
   session and identity material inside its existing authority.
3. An independent policy authority must hold the exclusive writer lease.
   For a fresh challenge return the exact `vm1-live-exclusion-v1` evidence
   checked by `Membership.observe`. It must reflect the current denials,
   legacy scheduler, controls, private channel and successful rehearsal of
   these two releases with v5 and the original database preserved. Use
   host time in milliseconds and a deadline at most ten seconds from the
   challenge. Any break in exclusion permanently ends that lease ID.
   A hash alone cannot establish that a rehearsal took place.
4. The checks can run many times inside one request. Supply synchronized,
   revocable views of the existing live authorities. Do not replay tool
   outputs or accept caller-provided snapshots. Disconnect, ambiguity,
   unavailability or loss of any required evidence must fail closed.

The parent verifies static accounts and supplementary groups through NSS,
the listener and socket metadata, and the absence of relevant queued jobs
and active legacy instances. Reader checks use the actual PID and invocation
pair on both sides of the authenticated read. A failed target may be
identified by its process and sole ownership of the SQLite files without
sending a credential. This path only supports an authorized return.
The separate handover decision and all database and tree checks still apply.

## Supervisor contract

The release administrator must independently establish the supervisor
identity, immutable program and unit paths, dedicated controller group,
producer isolation, authoritative readbacks, OFF flags, settled jobs and
writer exclusion before any operational use. The host supplies a previously
bound private Unix sequential-packet listener with a finite timeout, root-owned
ancestors and mode 0660. Enable `SO_PASSCRED` on that listener before it
accepts traffic. Keep the listener and accepted descriptors non-inheritable.
The supervisor compares the connection's kernel PID, UID and GID with the
credentials attached to the single packet. Both user and primary group
must match the dedicated controller. Reject a different sender, missing or
extra ancillary data, passed files and truncated packets before any claim.
The only packet fields are action, operationId and planSha256. Sender
identity alone cannot establish an approval or a live lease. The actions are
`verify_start`, `verify_reset_expected` for exit 47 and `verify_stop`.
The authority checks the same boot, invocation, pins, sealed slot and durable
claim. The unprivileged stage must return a proof for the exact input after
cleanup. It may never select a command, service, destination or approval.

### Isolated stage

Build the data-only verifier with the same clean-main bundle command and
an additional final `--stage` argument. Use a separate output file. The
independent administrator must provision the verified `stage.pyz` at the
same protected parent as `verify.pyz`, root:root mode 0444, readable by the
dedicated staging identity. The static unit installer neither provisions
this identity nor grants access to it. A pre-existing private empty
`/run/mcp-vm1-private-stage` must belong to that UID and GID, mode 0700.
Verify isolation from the producer, controller, supervisor, authority,
reader, network and release service before using the adapter.

The parent supplies the role, verified program hash and a live scope
check. It invokes only the installed Python verifier as the dedicated
unprivileged identity with an empty supplementary group list. A bounded
request and archive travel on stdin. The worker validates the manifest,
materializes and verifies the complete tree in disposable storage and
cleans it up. Its response binds the exact request, one-time challenge,
UID, GID, groups and scratch directory identity. The parent checks the
original archive, program, empty scratch directory and authority again.
No candidate code runs. A timeout, stale proof or leftover data blocks
the pause. Retain uncertain evidence for independent reconciliation.

The supervisor holds one maintenance lock and updates the existing receipt.
It requires a verified rollback tree and live compatibility before any
verifier action. After staging it rechecks health, the settled ledger and
the original service invocations before stopping a reader. If the channel
stops first, the API must still match and pass the checks before it stops.
An interruption after the first stop requires recovery or an uncertain
receipt. The supervisor rechecks rollback eligibility at the pointer
switch, at final observation and during the separate handover. Never
certify an activation after losing the verified route back.

It pauses the channel before the API, verifies offline writer exclusion on
Linux, validates the existing v5 DDL, checksums, integrity, foreign keys and
settled work, and verifies a private snapshot. It materializes only verified
package bytes, records the exact pointer intent and rechecks authority before
the atomic switch. Update Control retains the only release ledger.

The release directory and all of its descendants must match the pinned
manifest and the service access modes (0755 directories, 0644 regular files).
Check the predecessor before pausing and on recovery. Check the target before
switching and after the host observation. A missing candidate is staged in a
private sibling and published using Linux renameat2 with RENAME_NOREPLACE.
Unsupported filesystems, incomplete directory listings and name collisions
fail closed. Do not remove or repair an existing release in place. The host
must also prove that the service identities can traverse the runtime parents
and cannot write the releases, pointers or state.

### Linux parent for an existing legacy installation

Use `vm1_host.LinuxHost.prepare()` or `LinuxHost.reconcile(operation, plan_hash)`
inside the independent supervisor. Each call first checks the protected
installation. Both use the original `maintenance.lock` in the root-owned
0750 state directory with its registered administrative group. A missing
lock is an error. Retain the original JSON files, group, modes and snapshots.
Only expired, validated, terminal legacy records are eligible. Their
operation IDs cannot be used as operation, decision or approval IDs.
An altered receipt, swapped lock or changed boot invalidates the lease.

New sealed receipts, snapshots and consumed markers require a pre-existing
root-owned 0700 `sealed/` child of that directory. There is no lock in the
child. The archive directory is `/var/lib/mcp-vm1-sealed-artifacts`, also
root-owned 0700. The supervisor verifies the private path of the existing
orchestrator SQLite file. It never creates a release database. The stage
UID and group must be isolated from the other principals. Do not give the
controller, producer or stage the legacy administrative group.

The independent administrator must supply the observer's live sources,
owner-bound authority, role assignments, independently verified stage
digest and private listener. The observer must authenticate ownership and current
membership, check role separation, prove the effective controls and
writer exclusion even while both readers are offline, verify the running
version and authenticated health, and assess predecessor compatibility.
The host has no default observer, CLI or enrollment path. Installing only
the inactive verifier cannot satisfy any of these requirements.

The binding tests use a real unprivileged stage and SQLite database with
disposable files and kernel locks. PID 1, health, roles and decisions are
simulated. The separate hosted tests exercise PID 1 and the stage in isolation.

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

## Activation and reversal of a prepared release

Preparation ends with both readers stopped and fenced. The independent
parent may call `LinuxHost.activate(operation, plan_hash)` or
`LinuxHost.revert(operation, plan_hash)` only on the original boot. Neither
operation is exposed to a controller packet. Use the same lock, operation,
plan digest, protected receipt and SQLite database throughout. Keep the
receipt and all consumed markers until the incident or maintenance window
is formally closed.

1. The authenticated owner makes a new decision for the particular action.
   The independent administrator verifies it and issues a fresh revocable
   countersignature. The preparation approval cannot activate or revert.
   Reversal may follow preparation directly or a failed or completed activation.
2. Use the scope returned by `approve_scope(record, action)` with action
   `activate` or `revert`. The purpose is `uc-vm1-sealed-<action>-v1`.
   It binds the SHA-256 of the exact prior receipt, including any preceding
   activation claim for a reversal. The protected decision in the existing
   decision directory adds a fresh UUID `decisionId` and integer epoch
   milliseconds `issuedAt` and `expiresAt`, at most 30 minutes apart.
   The independently administered `active.json` binds the same fields,
   kind `vm1-independent-<action>-v1`, a fresh UUID `approvalId` and the
   exact decision file's `decisionSha256`. Its validity window must be
   within the decision window. Never renew a claimed action by replacing
   its approval.
3. Confirm the same authority, effective OFF controls, absence of other
   writers, immutable files, original boot, current pointer, complete
   predecessor and target trees, compatible rollback and valid snapshot.
   Both the exclusive offline v5 read and the ledger digest must match.
   The parent persists a claim before each service or pointer effect.
4. Release only the API fence. Start the API and confirm the expected
   process version, invocation, authenticated health and settled v5 schema.
   Only then release the channel fence. Start the channel only if it was
   active before preparation. Require its authenticated read-only round trip
   against the expected version, with stable invocation IDs and OFF controls.
   The parent checks the files and services again before recording `verified`.
   An independent observer must establish the identities and the results of
   these checks. A PID alone, an HTTP success code or the pointer alone
   cannot establish them.
5. On a failed readback, stop advancing. To return to the exact predecessor,
   obtain the separate reversal decision. If readers are active, prove their
   identity and inspect the settled ledger before stopping the channel and
   then the API. A nonempty WAL or changed database blocks this automatic
   path. Online verification requires existing private WAL and SHM files and
   a stable live writer. Never open an offline database as an online probe.
   On VM1 the supervisor runs each live SQL probe on a fresh Linux x86-64
   thread with a local libseccomp filter. SQLite may otherwise open a sidecar
   for writing or change ownership metadata even with `mode=ro`. Require
   the system `libseccomp.so.2`, read-only opens, query-only SQL and
   in-memory temporary data. Check each file's identity, size, mtime and
   ctime across the reader observations. Missing protections, concurrent
   changes or an unreadable WAL block the operation. Never fall back to
   unfiltered or immutable online reads. The thread restriction protects
   against SQLite's own filesystem side effects. Independent writer
   exclusion remains mandatory.
   Before stopping any active reader, persist the first reversal stop claim
   and protect both units against restart as described below. After the stops,
   verify the exclusive offline digest again, confirm both fences, claim and
   verify the atomic pointer return, and apply the same ordered service and
   health checks. Never replace the ledger or delete sidecars.
6. A repeated call reports historical success or uncertainty. It does not
   dispatch an effect twice. `LinuxHost.observe_handover(operation, plan_hash)`
   may close an already dispatched final service claim with the original
   valid decision and fresh complete readback. It cannot issue starts, stops,
   pointer changes or fence changes. A partial, expired, inconsistent or
   interrupted operation that cannot be closed this way requires independent
   incident review. An unresolved handover blocks another preparation.

These methods require prior enrollment and independent evidence. The
laboratory supplies synthetic authorities, health checks and PID 1 state.
The hosted Linux test separately demonstrates the order of release with
inert services. It does not establish production health or operator consent.

### Local API readback after startup

The installed reader profile on loopback port 9381 can answer
`GET /internal/v1/runtime-health` under the existing read authentication.
Use a fresh random 32-byte lowercase hex `X-MCP-Challenge` header and no
query or body. The WSS connector only implements its existing run operations.
Keep credentials inside the independently trusted local observer. Verify
that the listener belongs to the expected service before sending a request.

Match the challenge, source commit, manifest SHA-256 and systemd invocation
against independent live evidence. Expect schema 5, planning, control and
trusted execution off, and no pending release plan. Both maintenance and
the health probe reject every planned run, including an Edge plan or a
Worker reservation. Reconcile it through its own workflow before maintenance.
The reader pins the resolved module path and manifest at startup. It rechecks
them and the open ledger on each probe. A pointer change cannot relabel a
running reader.
Missing evidence, a changed identity or any unsuccessful response blocks
this proof. Ordinary run reads remain separate.

For activation of the new reader the Linux parent also calls
`vm1_reader_probe.verify`. It opens a pidfd for the API's systemd MainPID,
checks the pinned Node executable and open database, WAL and SHM inodes,
and waits briefly for the same process to hold the IPv4 loopback listener.
Before sending anything it checks the kernel socket inode of the accepted
connection against that PID. A matching port or user alone is insufficient.
Missing procfs access, process exit, a new invocation, an expired decision
or a lost reply stops the handover. Do not change permissions to pass.

The trusted observer's `send_health(connection, challenge)` must send one
authenticated GET on that already verified connection, with the fixed path
and header above. It cannot reconnect or reroute. Keep authentication in
the enrolled supervisor. The probe reads the reply itself and requires an
exact match before releasing the channel and again at final observation.
An absent sender blocks both initial preflight and activation before any
service change. Keep independent predecessor recovery available even then.
There is no credential file reader, automatic enrollment or alternate sender.
The existing independent process and WSS checks remain mandatory.

The Linux parent binds the previous reader's health check, activation
and reversal to pidfds for all active readers. It checks their cgroups,
effective identities and confinement, the fixed Node invocation and each
process's view of its entrypoint. Before and after the observation, the
link, Node executable and verified runtime tree must predate process
startup. An ambiguous timestamp, a changed link even to the same target,
an unreadable parent or a named file access ACL blocks the proof. These
checks use the local clock to reject inconsistent ordering. They cannot
establish which bytes were loaded in memory on their own. Keep independent
launch provenance and authenticated readbacks in force.

This probe covers the API process only. Check the full tree, service and
database ownership, exclusive writers, effective policy, independent
approval and authenticated WSS round trip separately. Older readers lack
the probe and still require independent verification for initial admission
and rollback. A 404, an empty run list or a PID cannot replace that proof.

### Authenticated read-only comparison

`vm1_readback.Readback` takes two trusted, already authenticated host
capabilities. Only the enrolled parent may supply the existing local read
authority as bytes and the Update Center `list_runs` call. The latter must
make one fresh, time-bounded request over the authenticated Worker channel
and return the unwrapped result. Never use fixtures, caches, log entries,
copied results or another direct loopback call for this purpose.

The adapter waits for the API to hold the listener and all three SQLite
files. It sends one authenticated GET on the kernel-verified connection.
For the standard read it checks the latest public result against the
settled, unscoped v5 rows and verifies pagination. If the channel is active,
the same fresh cursor and limit go through the Worker. The two complete
JSON results must agree, the channel process must retain one outbound
443 connection and both processes must hold the matching ends of a
loopback connection. These socket checks alone cannot authenticate a TLS
peer or prove which message was carried. Require the independent transport
and the live authority throughout. Any changed reader, lost response or
ledger discrepancy blocks the proof. Never persist response bodies.

### Local exclusion checks

Before a private ledger read, `vm1_exclusion` checks the systemd invocation,
the PID and the Node process holding the database, WAL and SHM. It checks
again after closing SQLite. It compares device and inode numbers against
the descriptor tables and memory mappings of other processes and their
threads. Offline, the supervisor's own exact lock descriptor is the only
exception. A second handle, including a read-only handle, blocks the check.
These observations require the host process and mount namespaces and
complete procfs visibility. A failed observation is inconclusive. Do not
change access rights to obtain a passing result.

Check the Worker decision directory before starting a reader. The
`worker-reservation-held` sibling of `worker-reservation` blocks maintenance
even if empty, inaccessible or a dangling link. Leave either directory
untouched on ambiguity. For a running API, compare the configuration
directory, reservation directory and absence of a binding in the host and
the reader's own filesystem view. A reader can keep a private mount after
the source directory has been renamed. A missing host path alone cannot
exclude this situation. Repeat the comparison while the same pidfd is
held, before and after the descriptor scan and reader observation.
These metadata checks do not grant access, close a reservation or replace
the independent writer policy.

Both readers register the same immutable `mcp-v3-public-release` v1
definition during startup. An absent definition would trigger an insert
after the snapshot. The supervisor checks the registered checksum and the
exact definition bytes before the verifier starts and on each v5 check.
If either check fails, keep the original reader in place and investigate.
Never seed or repair the production ledger during maintenance.

The API can register an independently authorized Worker decision at startup.
Even a dangling binding under `worker-reservation` stops the Linux parent.
It never reads, spends or removes this binding. Resolve it under the
separate Worker procedure. An empty ledger alone cannot exclude this case.

For private Worker history, v5 admission also checks the reservation within
the same SQLite snapshot. A terminal status alone is insufficient. The only
closed form supported by this reader is a failed run with exactly one
`worker.reserved` and one `worker.confirmed_no_effect`, both audited for the
same owner. The registered blueprint, private scope, idempotency key, source,
receipt and canonical event bytes must agree. Operation and decision IDs
and the dispatch run cannot be reused across reservations. Incomplete
records, attempts and unknown outcomes require reconciliation before
maintenance. These checks do not establish provider state, grant authority,
close reservations or replay operations.

These are point-in-time observations. Keep the independent writer policy,
the maintenance lease and the SQLite lock in force throughout their respective
windows. No scan can prevent a future opener.

The independent administrator opens and locks the original file once
with `maintenance_file(STATE, existing=True)`. Its own separately
authorized suspension must protect that inode while it is locked. The
Linux parent takes that same, still open handle in
`vm1_exclusion.guarded_maintenance(handle)` and keeps both contexts open
across decisions, including idle periods. No handle, path or flag comes
from the controller. Each fresh
`independent_host(..., maintenance=lease)` borrows the existing
`maintenance.lock` for its own action. Preparation, reconciliation,
observation, activation and reversal never reacquire it. The parent checks
the same process, thread, directory, descriptor, file fingerprint and
kernel write lock, and pins the continuity digest across membership windows.
A failed check invalidates this local lease. Never resume by opening a
new descriptor or replaying the old action.

The ordinary `retain_maintenance()` rehearsal is insufficient for the
Linux host. An immutable inode cannot be reopened read/write. The
[read-only guard](vm1_legacy_guard.py) checks the existing descriptor,
the empty ext4 lock with precisely the extents and immutable flags,
the original helper, template and Polkit denial, the effective inert
template override and the manager's unit search path. It rejects alternate
instances, overrides and dependency links in that path. It rechecks
pending jobs and active instances. It never sets flags, creates an
override, starts a service or reloads the manager.

The observed barrier applies to the pinned enrollment and maintenance
paths. It cannot exclude an unrelated writer or an administrator who can
remove it. Keep independent enforcement in effect through failures, boot
and recovery. A dead process loses its flock. The immutable file and
persistent unit override must remain in place. Reconcile the same operation
under the independent authority before any intervention. Do not reopen
the legacy path or clear the protection automatically.

### Live writer observations in the Linux laboratory

The independent policy owner must already prevent competing writes and
maintain that protection across failures and reboots. The import-only
helpers below do not obtain a lease, install a policy, create a service
or authorize a maintenance action. They are outside the installed bundles.

* [MaintenancePeer](vm1_writer_peer.py) checks the administrator's view
  of the supervisor, its original process handle and the single visible
  descriptor with the exclusive whole-file lock. It requires Linux
  x86-64 with `SO_PEERPIDFD` and the host process and mount namespaces.
  Each sample must finish with the same peer, lock and withdrawal pipe.
  Samples cannot establish uninterrupted custody. Keep the local
  retained-lock checks and independent enforcement in place.
* [WriterGuard](vm1_writer_guard.py) consumes an already authenticated
  private Unix packet socket and a separate withdrawal pipe. It checks
  the sender on each reply and ties a unique challenge to the boot,
  operation, writer lease and policy digest. A guard reply covers only
  that witness. A lost reply or failed check closes the client.
* [WriterWindow](vm1_writer_window.py) binds one phase to the existing
  membership and guard. Supply a separate, live measurement for the
  remaining controls, including the legacy schedule, channel, dispatch
  and denials. The earliest expiry wins. Feed `window.observe` into
  `Sources.exclusion`. Before the private rendezvous, bind its exact
  scope once and pass `lifetime=window.bind_relay(scope)` to
  `connect_owner`. The same loss descriptors interrupt the offer,
  acknowledgement and idle waits. Check again on either side of the
  private delivery. Treat an interrupted send as uncertain.

Discard a failed window. Keep the independent protection and reconcile
the existing operation. A different socket or a fresh lease cannot
resume this attempt. The tests use disposable processes and synthetic
evidence. Run them as an unprivileged Linux user.

```sh
python3 -I -B -S tooling/vm1_writer_peer_test.py
python3 -I -B -S tooling/vm1_writer_window_test.py
```

#### Reader manager reload under the live guard

In the disconnected fixture, bind the verified phase through
`window.bind_reload(retained=..., binding=..., expires_at=...)` and pass the
returned capability to the independent parent as `reload_guard`. The normal
host starts with no such binding. The trusted parent still selects and reviews
the existing phase, retains its original maintenance lock and takes all
ordinary reader and filesystem checks.

The reader controller checks permission before requesting the pause. After
the pause it rechecks the boot and the exact local reader state before the
single fixed `daemon-reload` call. It does not request a second guard probe
while the guard holds the same socket. The guard checks the pending jobs on
the installed readers, legacy updater and three custody units. It also checks
the original supervisor lock and the unique kernel reference in PID 1.
No concurrent open is admitted during the reload window. Loss of the socket,
withdrawal pipe, process, lock, deadline or final acknowledgement closes the
window. Keep any fence already written and reconcile the original operation.

The guard's narrow supervisor observation may run in its own protected
mount namespace. It still checks procfs in the original PID namespace, the
supervisor in both original host namespaces and the same protected state
directory and lock from both filesystem views. This does not change the
host namespace requirements for the full process census or ledger check.

### Inactive writer guardian package

From the exact reviewed clean main commit, build the separate guardian
archive twice and compare its outer digest:

```sh
python3 -I -B -S tooling/vm1_preparer_bundle.py <main-sha> <absolute-archive-path> --writer-guardian
```

It contains the recovery capsule, the three static unit files and an
installer for the approved original host. Verify the full archive and
installer bytes before the administrator uses the installer. The
installation creates four files and the new capsule directory. It
checks both original live readers and their invocation before and after
the writes. It preserves existing entries and leaves all new units
inactive. A partial installation is an incident to reconcile.

The recovery entry accepts only a protected enrollment record from a
different boot for this exact capsule source. It installs an open
permission mark and requires PID 1 to retain the same mark before
signalling readiness. Every open is denied, and both reader gates refuse
startup during recovery. The default supervisor and runtime artifacts
are unchanged. The archive contains the importable custody protocol for
a separate authority. The administrator must qualify that live authority
before any activation or reader admission. A recovery record, dependency
link or start command changes production behavior and needs a separately
reviewed operation.

#### Upgrade the already installed, inactive capsule

For the pinned initial capsule, the installer accepts the same three
verified archive arguments followed by `--upgrade-inactive`. Use only
an independently approved archive containing the SSH terminal adapter.
The recovery entry and the three installed units must match the candidate.
The installer checks the original readers, the static inactive guardian
units, the absence of a recovery record and the exact original capsule.

The installer syncs the complete candidate beside the original and
atomically exchanges the two names. The installed path remains
`guardian.pyz`. The original inode remains at `guardian.previous.pyz`.
No unit starts, stops or reloads. An existing second file blocks another
attempt. After an interruption inspect the hashes at both names before
deciding what happened. Preserve both files for reconciliation.

If an administrator approves restoration while the original readers and
the guardian are still in the same inactive layout, pass the same reviewed
candidate archive with `--restore-inactive`. The exact candidate must
occupy the installed name and the pinned predecessor must occupy the
second name. The atomic exchange restores the original inode and retains
the candidate as evidence. A second restore is rejected.

### Independent terminal confirmation for a live writer phase

In the isolated host rehearsal, the independent root process opens
`open_terminal_review()` from its own foreground SSH session and supplies
it as `terminal` to `WriterCustody`. Keep the existing independent
`review` capability and withdrawal pipe. The terminal adds a second
approval check. It cannot supply the existing writer policy, a GitHub
decision or a complete host enrollment.

`WriterService.attach` prompts before delivering any phase descriptor.
The prompt identifies the preselected recipient, operation, exact membership,
maintenance lock and phase. The operator types the displayed approval once.
A different phase requires a fresh prompt. While the phase is active,
press Enter to withdraw or disconnect the SSH session. The terminal is part
of the same polling set as the withdrawal pipe and the selected process.
A queued ledger-open event, a different peer event or a loss during the
prompt stops the operation. Preserve the original receipt on interruption.

The capsule still starts only in recovery mode. A live parent must bind the
terminal and the existing independent policy before starting the guarded
operation. Rehearse with that exact parent, the retained kernel mark, the
installed reader fences and the actual root SSH setup before enabling it.

### Disposable offline lease diagnostic

[OfflineLeaseTrial](vm1_offline_lease.py) is import-only and excluded from the
administrator bundles. No live coordinator uses it. The test process must
already ignore SIGIO and keep its one non-inheritable lock description
private. Run `python3 -I -B -S tooling/vm1_offline_lease_test.py` as an
ordinary Linux user with a writable tmpfs at `/dev/shm`. The probe matches
the held descriptor's mount ID and device against a direct ext4 mount.
Only unprivileged tests also allow tmpfs. Reject OverlayFS even if a lease
appears to succeed, because an existing mapping can refer to the underlying
file instead.

While both readers are stopped, the trial checks the original SQLite OFD
write lock in the kernel and requests a short write lease during each
ordinary guard. A separate file description queued in an undelivered
SCM_RIGHTS message can be absent from all descriptor tables and mappings.
It still conflicts with this lease. A failed guard invalidates the trial.
Keep the existing host census, independent policy and v5 checks.

Any new open, even a read for hashing or backup, can request a break.
The trial releases before those reads. The kernel may force a break after
its own timeout. Copies of the same lock description do not conflict.
The probe cannot protect the directory, prevent future opens, cover the
interval between checks or protect a prepared wait. It provides no online
evidence and cannot establish or renew the independent writer lease.

## Boot fence

Stopping a unit does not survive a reboot. Before the release pointer moves,
the host must keep API and channel from starting on boot and prove it
(`fence_units`, `units_fenced`). A successful preparation stays fenced until a
separate activation decision; recovery lifts the fence only after the previous
pointer is verified. The host must prove durable exclusion across the entire
maintenance window. A disabled unit may still be pulled in by a dependency,
timer or other activation path. Check the effective units, drop-ins, queued
jobs and all start paths. Reading back `is-enabled` alone is insufficient.
`systemctl mask` cannot replace a unit file installed in `/etc/systemd/system`.
The supervisor rechecks both units and their fence after the final grant
read, including after the host reports the prepared release.

### Persistent reader conditions

`vm1_reader_units.ReaderUnits` supplies fixed systemd calls for the two
reader units. Only an independent host can construct it with the existing
operation, plan digest, original boot and a live, effect-specific lease.
The parent has to verify the durable receipt, lock, previous pointer,
authority and applicable recovery claim before permitting each effect.
The adapter has no standalone invocation or default grant.

During preparation, with both readers stopped, it publishes an operation-bound
drop-in for each unit. `RefuseManualStart=yes` blocks an explicit start. A negative
`ConditionPathExists` names that same persistent drop-in, so pulling the unit
in through a target also fails its condition. The original unit files,
enablement and credentials are unchanged. Both pinned files and PID 1 must
agree. A mixed, stale or unreadable pair is inconclusive. Never infer that
the fence is clear from a failed read. Only a matching lease can complete
or remove an interrupted pair, and a changed boot blocks both actions.
The adapter never starts a reader as part of fence removal.
During same-boot recovery only, a matching, partially applied drop-in can
establish that a unit is stopped. This observation cannot prove a complete
fence or permit a forward action. Verify both files and PID 1 again before
any restart.

### Returning from an active candidate

An uncertain process census can stop a reversal after either reader stops.
The reversal guard uses the existing two drop-ins before issuing the first
stop. Its scope is the current claim for `stop_channel` or, if the channel
is inactive, `stop_api`. The independent parent checks the permission to
protect the readers against that claim before each publication and reload.
Both live invocations must initially be free of drop-ins. An already fenced
inactive channel stays fenced. While publishing, the supervisor checks the
exact file and manager state it expects after each individual step. Only
the current in-memory operation can recognize the original live invocations
with its own conditions. It retains the file identities through the offline checks
and pointer change until each independent release step. Losing or replacing a
condition, even with identical contents, blocks the sequence. A new request
cannot adopt a live reader with a condition.

PID 1 must load both conditions without changing either invocation before
the supervisor can stop the channel and then the API. A partial pair can
still allow one unit to boot. Never claim protection or issue a stop in
that interval. A changed job, boot, file, grant, reader, ledger or exclusion
observation stops the sequence. Preserve the receipt and all files for
incident review. A stop claim records intent and cannot prove that either
stop ran. Reconcile both actual processes and both conditions independently.
A service already running may continue serving until explicitly stopped.
Neither this guard nor the reading of the receipt authorizes a new start,
a retry, a forced stop or bypass of independent writer exclusion.

The disposable Ubuntu proof uses the same names and two inert, isolated
sleep processes. It verifies direct refusal and a dependency's failed
condition after a manager reload, followed by explicit ordered recovery.
The job does not reboot the machine. A reboot changes the kernel boot
identifier and requires the independent incident procedure below.
The condition protects launches by these systemd units. The trusted host
must still exclude other writers and direct launches outside systemd.

## After a reboot during an operation

For an in-flight receipt with a boot anchor, `reconcile` requires the original
boot. A boot mismatch keeps the outcome unknown and blocks later operations.
Terminal receipts only report history. With a separate administrative decision
bound to the incident, the original identifiers and the exact predecessor,
an operator must:

1. Revoke the approval (remove `active.json`) and confirm it. Never issue the
   same operation, decision or approval identifier again, and never delete
   `consumed/` in the state directory.
2. Re-establish the exclusive maintenance lock and independent writer
   exclusion. Confirm the legacy denial, OFF controls, absence of pending
   starts, stopped verifier, empty slot and both runtime units stopped
   and fenced. Retain the fence if any observation is uncertain.
3. Verify the receipt against the protected plan, authority, phase and
   recorded pointer intent. Preserve it and any snapshot as incident
   evidence. Never restore the snapshot over the ledger.
4. Verify the offline v5 schema, checksums, integrity, foreign keys, settled
   operations, ledger digest and snapshot digest. If the interruption
   preceded a required digest, obtain an independent incident assessment
   before recovery. Missing evidence, unexplained changes, prior effects or
   an incompatible predecessor block this procedure.
5. Observe `current`. If already at the verified predecessor, leave it there.
   Only an exact target with a durable matching intent permits a return to
   the independently verified `expectedCurrentSha` tree. Record the recovery
   decision and read back the atomic switch before releasing the fence.
6. Keep the channel stopped until the previous API has proved the expected
   process version, authenticated health, v5 state and OFF controls. Then
   restore the channel only if `channelWasActive` was true. Verify its
   connection and the read-only round trip. Reconcile lost acknowledgements
   by observation under the original ID before any further action.
7. Only after closure, archive the exact receipt in the protected incident
   record, retain the consumed markers, and verify that replay is refused.

The local tests cover the recovery preconditions with simulated units.
Production reboot recovery requires a separate supervised rehearsal.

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
