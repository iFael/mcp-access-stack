# Provisioning boundary: optional VM2 launch broker

Do not bundle these privileged bootstrap files into a VM2 application release or
let OFF installation, CI, Oracle Run Command, or an app account provision them.
Existing mask, unit, runtime grants and credentials remain unchanged by this patch.

One protected host administrator operation (not a new per-launch approval) must:

* Review and install the root-owned launcher broker and socket/unit files from
  the exact approved source, and enroll a **separate** nologin
  `mcp-vm2-launch-authority` UID/GID with no sudo, shell, other group grants or
  ability to edit the launch state, policy, or unit. Its authenticated outbound
  relay is the sole socket client; no VM TCP listener.
* Establish the independent launch issuer. Install only its pinned 44-byte
  Ed25519 DER SPKI as root-owned `/etc/mcp-vm2/launch-issuer.spki.der` (0644).
  Never repurpose the enrollment, production writer, workflow, or release
  signing key. Keep the independent private key outside VM2 and CI.
* Seal root-only `/etc/mcp-vm2/launch-broker-policy.v1.json` (0600). Configure
  `schemaVersion:1`, initially `enabled:false`, exact `policyRevision`,
  machine ID, dedicated `submitterUid`, issuer SPKI SHA-256, protected
  `snapPolicySha256` and `enrollmentSha256`, and full canonical auxiliary
  launch binding. The application release identity comes from its official
  verified OFF install record and the unit pin from the existing exact
  protected systemd fragment. Neither the app nor launcher changes this file.
* Create root-only mode0700 `/var/lib/mcp-vm2-launch-broker` and single
  mode0600 root-owned `operation.lock` and `slot.json` only after independently
  proving initial quiescence and no previous broker authority. Initial
  `slot.json`: `{"schemaVersion":1,"generation":0,"phase":"off","activeOperationId":null,"lastIssuedAtMs":0,"history":{}}`.
  Do not reset this journal (including on crash, failed ACK or rotation).
* Admit and verify the dedicated outbound relay/issuer and blocked-default
  behavior before enabling the policy. Only a separate approved protected
  host provisioning operation may unmask the exact existing browser unit;
  leave it disabled/static, `Restart=no`, no drop-ins or socket triggers.
  This broker never unblocks a masked unit. It does not install, enable,
  remask, stop, change configuration or grant a site. A protected operator
  must establish the approved unit and initial OFF state before first start.
* Follow the established broker/Edge signed health and separate scope-ready
  readback. Host-claimed means a single systemd dispatch, never proves an
  OAuth/site grant or active browser. Recover uncertain dispatch only through
  protected operator reconciliation; no automatic replay/restart or forced
  cleanup. A second request after a validated native off receipt supplies the
  exact expected previous generation; Edge separately proves actual ticket
  expiry and enrollment freshness.

On systemd v255, this sandbox explicitly keeps only the existing
`CAP_SETUID` ambient so the broker can lower its fixed read-only OFF probe to
the dedicated browser UID/GID. Keep `NoNewPrivileges=yes`, the existing
`CAP_SETUID CAP_SETGID` bounding set, and all remaining sandbox controls.
The probe switches to the exact non-root identity and must not retain
effective, permitted or ambient capabilities across execution. Verify this
once at protected bootstrap provisioning; never run the OFF probe as root.

Policy writers must acquire the same exclusive operation lock and rewrite the
sealed policy atomically. Disable it to deny future starts; in-flight work may
already be dispatched. Also revoke the independent issuer/Edge policy and wait
for confirmed lease retirement and native OFF; a persisted receipt or a command
exit does not establish service/session termination. Never reset the journal or
delete an inconsistent lock. If the receipt conflicts with live state, leave
blocked and escalate to the protected operator. No generic host write or shell
is exposed to the relay.
