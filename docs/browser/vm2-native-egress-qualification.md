# Native VM2 browser: protected kernel egress qualification

This is an inert design. An existing signed VM2 OFF release is not a reason
to enable a native browser, install this unit, change nftables, or admit
traffic. Those steps require a separate host approval and a verified
readback on the exact VM2. The legacy browser-only v1 gate does not use it.

## Initial administrative gate

* Install only the reviewed, root-owned fixed launcher/broker and this exact
  root oneshot unit. Pin the rendered qualifier unit and distro nft binary
  digests in the protected native runtime descriptor. The existing restricted
  broker and the Gateway keep their present privilege boundaries. No unit
  activation prefix, broad sudo, arbitrary options, or secret sharing.
* Administer only the selected dedicated VM2 user's cgroup. The verified
  table is `inet mcp_vm2_native_egress` with a post-DNAT output base chain at
  priority 90 and policy accept **for unrelated cgroups**. Its only rules
  match the exact root-owned `user.slice/user-UID.slice` ancestor and allow
  TCP to `127.0.0.1` via `lo` on ports 3361 and 3362, followed by drop for
  all remaining traffic from that ancestor. The Gateway's system unit is
  not in that ancestor. Unsupported kernel/userspace JSON, extra rules,
  a stale cgroup identity or either busy port blocks native admission.
* Provision the root-managed volatile witness parent and its separate lock
  using the inert tmpfiles template. The witness has no OAuth tokens, site
  URLs, user account identifiers, or private keys. The rendered v2 runtime
  unit adds only the pinned deployment credential
  `LoadCredential=vm2-native-runtime:/etc/mcp-vm2/native-browser-runtime.v1.json`.
  This mode-0400 root record supplies the selected release, archive digest,
  active catalog revision, packaged extension public identity, protected
  control-plane origins, qualifier unit SHA256 and nft binary SHA256.
* Only the ephemeral qualification unit has CAP_NET_ADMIN and AF_NETLINK.
  Its installed reviewed code runs one hardcoded **listing** of the selected
  kernel table and cannot accept external commands. CAP_NET_ADMIN itself
  is not a kernel-enforced read-only capability: pinning the exact immutable
  unit/binary/broker and restricting this role to an approved short oneshot
  are mandatory. Do not give that capability to the Gateway or broker unit.
  If that one-time capability or the table cannot be approved, leave native
  v2 unavailable rather than trusting exported rules or a stale receipt.

## Per-start automated interlock

1. The existing broker checks the exact signed intent and records the
   protected reservation. Under its operation lock it starts only the
   individually pinned qualifier, and waits with a hard deadline.
2. The qualifier uses its own lock plus the same shared maintenance lock;
   it never reenters the broker's exclusive operation lock. It verifies the
   actual root cgroup inode and live kernel table, then atomically publishes
   a root-owned witness for this boot, cgroup, and current protected release.
3. The broker rechecks policy, quiescence, exact witness produced since this
   request and freshness under 120 seconds, then the still-current intent.
   Only then can it start the original named runtime unit. No human click
   is required on later starts after this initial setup.
4. Gateway v2 attaches by the existing authenticated WSS in provisional
   mode. It can start the confined Snap browser only after the scoped
   endpoints actually bind and the witness matches the same root inode,
   UID, boot, config and release. Scope-ready needs native extension and
   DNR readback; browser operations additionally require the supervisor
   ACK of the authenticated physical lease. Neither a heartbeat nor
   this initial witness can renew a tab's separate site authorization.
5. Public HTTPS CDN/API destinations are available only to the isolated
   browser after it proves the native per-tab DNR resource rules. The proxy
   still resolves and pins only global public addresses and never admits
   HTTP or a private/link-local/metadata peer. Exact top-level authorization
   cannot be replaced by a resource rule. If any native member expires or
   is revoked, shared collateral tunnels are paused until the native DNR
   readback confirms that exact member retired; sibling tab/lease identities
   stay intact. Install/modify the kernel ACL only under verified OFF and
   the approved maintenance window, never during a live member's lease.

## Review, proof and rollback

The kernel table must be observed from the real pinned nft binary once in
the grouped owner-approved acceptance. Demonstrate the approved endpoints
and rejection of all other local/IPv4/IPv6/direct DNS and UDP paths from
the exact confined browser context. Confirm the separate Gateway outbound
WSS and existing paired viewer/input in the same acceptance. Local fixtures
of the parser are not proof that a portable or host runtime is confined.

On failure, leave the slot unavailable; require positive supervisor reap
and OFF readback before reverting any launcher or policy. Disable v2 launch
authority and preserve the last authorized release and stale-state evidence.
Never remove the egress policy while an admitted browser scope is running.
Do not silently fall back to v1, open another firewall route, or replay a
consumed start under the original operation ID.

The root-only native runtime config binds a positive `viewerPolicyRevision`
from the deployed independent native Edge policy. The slot revision, request
body and watch link are not policy authority. Configure both sides to match
before admitting a native phase, and revoke/reap before changing the pinned
config or Edge policy. Browsing, viewer phase and PoP use the same attested
provider and last physically supervisor-acknowledged lease.
