# VM1 maintenance coordinator: cutover admission

The isolated runner proof is not a deployment or an approval service. Keep the
new host operation disabled; no socket, unit, identity, credential, or fallback
is registered by this change. The classifier only reports what the supplied
read-only observations do and do not prove. Caller-provided JSON is not
authorization, transport identity, attestation, or trustworthy provenance.

## Candidate connection

Use a dedicated Unix sequential-packet socket with root-owned ancestors, socket
mode 0660, and a group unique to the controller. Verify the accepted endpoint and
the kernel UID, then allow only the fixed actions defined by the sealed
maintenance policy and bind them to the exact plan and durable receipt.
The producer cannot share the controller's group or identities, elevate,
alter service definitions, or access the authority's files. The read API and
release connector must not have access to authority material. Use restrictive
mounts and explicit denies; a role name, uid, mode, a successful socket test,
or ProtectSystem alone is not proof.

## Before switching

1. Collect read-only observations from the actual target and reconcile release
   pointers, jobs, and receipts. Do not equate absent or unreadable with denied.
2. Close new legacy submissions, drain jobs, reconcile uncertain receipts and
   verify no legacy path can regain write access or bypass the new boundary.
   If this cannot be proven, do not install authority credentials on that host.
3. Review a one-time cutover with the exact unit versions, owners, groups,
   denied access probes, and rollback states. Keep the old serving runtime
   intact throughout preflight. A clear report is only eligible for review;
   it does not enable the channel or approve any release.
4. If any proof fails, keep the new channel closed and remove only approved
   candidate changes. An uncertain claimed action is reconciled from the
   journal and readback; it is not replayed. Never restore the root legacy
   release route as a silent fallback after authority separation.
