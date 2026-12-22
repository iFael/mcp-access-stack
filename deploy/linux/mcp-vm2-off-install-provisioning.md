# VM2 fixed OFF installer scope (inert provisioning plan)

This is an additional explicitly approved **operation** under the existing VM2
launch issuer and root broker identity, not another signer, login, or general
administrative channel. Do not enable or provision from a routine release.
The root broker socket/unit and its current sandbox remain unchanged.

Initial protected provisioning must independently pin the reviewed root
bootstrap installer, exact broker helper, and exact fixed
`mcp-vm2-off-install.service` unit (from the inert template). It must provide
root-owned mode 0700 `/var/lib/mcp-vm2-launch-broker/off-install-operations`,
and a root-owned mode 0600 `/etc/mcp-vm2/off-install-broker-policy.v1.json`
with exactly `schemaVersion:1`, `enabled`, `prepareEnabled`, `readmissionEnabled`,
`installerSha256`, `helperSha256`, `unitSha256`, `unitTemplateSha256`. Keep disabled until independent reviewed
root configuration and existing signer scope `MCP_VM2_OFF_INSTALL_SIGNING_ENABLED`
are both authorized. No arbitrary systemd unit is selectable. The dedicated
unit has no Internet address families, shell, general sudo or broad Gateway
privileges. Its writable application/config parents are required only for the
existing installer's atomic current and published-grant transitions; bootstrap
and unrelated authorization policy files are explicitly read-only in the service.
The fixed readmission path additionally needs atomic writes for its exact
inactive unit, existing launch broker policy, and native runtime descriptor.
Both `prepareEnabled` and `readmissionEnabled` must be explicitly true for an automatic rotation. Install the
independently reviewed `mcp-vm2-browser-only.service.in` as root:root 0444 under
the protected bootstrap path and pin its digest in the existing install scope.
Render the initial native unit with the same template, existing three protected
credential paths and the fixed native runtime credential line immediately after
the ingress credential. Pin the installed launcher/qualifier/actual unit hashes
independently. No new capability, socket, signer, or persistent login.

The separately protected `MCP_VM2_OFF_PREPARE_SIGNING_ENABLED` scope and
explicit root `prepareEnabled` flag permit only the signed exact
`prepare-off-install-grant` operation. The same fixed service accepts one
immutable prepare claim under the existing active pointer, independently
rechecks the sealed acquisition and official artifact, and writes only
the exact root0400 pending grant (maximum 600 seconds). It never publishes
or installs under that permit. Ambiguity blocks future mutations. The
immutable prepare-by-grant linkage binds the signed catalog revision to
the independently authorized later install; no catalog is inferred from
runtime output.

Each supported automatic rotation must already possess an independently verified
official final signed package, the existing root-authorized pending one-shot
grant, and an authenticated terminal previous browser OFF receipt. The existing
authority lane durably records the verified pending grant before asking the
existing issuer to sign the exact narrow domain. The broker durably reserves a
full signed one-use claim and starts only the fixed service without waiting.
The service rechecks the same signed claim, protected hashes, old release and
physical mask, candidate proof and deadline; it durably marks started before
calling the official fixed installer flags. The start permit must remain live
until install invocation; a bounded separate completion window permits only
readback of an already begun operation. No automatic re-execution, rollback or
grant revoke after an ambiguous effect. The broker returns terminal success
only from its immutable result after the official inspector's installed_off and
verified readmission while the service remains inactive and disabled/static.
The new catalog revision comes from the verified signed acquisition/preparation
journal, never from caller input or the installed code. Only release source,
archive digest and catalog revision rotate. No launcher or qualifier upgrade,
mutable credentials, template change, or automatic browser start is implied.
A freshly rendered unit must match the independently approved installed unit
hash. A protected bootstrap change requires separate administration.
The existing active pointer blocks boot until verified terminal success.
Interrupted readmission retains the active pointer and journals; never
reset a policy, unmask a backup, restart, or rerun on an ambiguous result.

For reconciliation, read the exact operation claim/started/result and the
existing official installer one-shot journal; an active pointer on uncertainty
blocks future starts. Do not remove the immutable records. Disabling the signer
scope and root broker scope prevents new operations; disabling the fixed unit
prevents its later start. If an authorized grant was published but not claimed,
only the existing explicitly scoped official revoke operation may disarm it
after exact readback. A complete or possibly complete install must not be
automatically reverted or retried. A stale active pointer requires separate
verified administrative reconciliation. No runtime or configuration has been
provisioned by this plan.
