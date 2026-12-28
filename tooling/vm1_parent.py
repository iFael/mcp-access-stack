"""In-process independent Linux parent. No listener, service, credential or CLI."""
import os
import pwd
import stat

from sealed_admin_transport import listener_ready
from sealed_slot import fingerprint
from vm1_authority import protected_directory, require
from vm1_exclusion import active_reader
from vm1_host import LinuxHost
from vm1_ledger import online_files
from vm1_membership import Membership, continuity
from vm1_package import plain_access
from vm1_provision import LEGACY_RELEASE, enrolled_group
from vm1_readback import Readback
from vm1_stage import principal


def accounts(roles):
    # DynamicUser is checked from the live process and private database.
    # NSS only establishes the static groups. The independent policy must
    # still exclude elevation, alternate credentials and out-of-band starts.
    groups = {0, enrolled_group(), roles["read_uid"]}
    expected = {"controller": {roles["controller_gid"]}, "stage": {roles["stage_gid"]},
                "producer": set(roles["producer_gids"])}
    for role in ("controller", "stage", "producer", "authority", "release"):
        uid = roles[role + "_uid"]
        account = pwd.getpwuid(uid)
        actual = set(os.getgrouplist(account.pw_name, account.pw_gid))
        require(account.pw_uid == uid and account.pw_gid in actual and all(principal(g) for g in actual)
                and actual.isdisjoint(groups) and (role not in expected or actual == expected[role]))
        groups.update(actual)


def endpoint_stamp(endpoint):
    path, listener = endpoint.path, endpoint.listener
    protected_directory(path.parent)
    plain_access(path)
    info = path.lstat()
    require(stat.S_ISSOCK(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o660
            and (info.st_uid, info.st_gid, info.st_nlink) == (0, endpoint.group, 1)
            and listener_ready(listener, path))
    return fingerprint(info)


def independent_host(authority, endpoint, roles, stage_hash, sources, readback, *, maintenance, reload_guard=None):
    """Bind one protected membership window to the existing LinuxHost actions."""
    observer = LinuxObserver(authority, sources, readback)
    observer.host = LinuxHost(authority, endpoint, roles, stage_hash, observer,
                              maintenance=maintenance, reload_guard=reload_guard)
    return observer.host


class LinuxObserver:
    def __init__(self, authority, sources, readback):
        require(type(readback) is Readback)
        self.readback = readback
        self.membership = Membership(authority, sources)
        self.host = self.stamp = None

    def _live(self):
        h, member = self.host, self.membership
        require(h is not None and h.observer is self and h.authority is member.authority
                and h._request is not None)
        action, *scope = h._request
        require(scope == ([] if action == "prepare" else [member.row["operationId"], member.row["planSha256"]]))
        boot = h.boot_id()
        c = h._bound
        if c is not None:
            require(c.host is h and c.lease(c.intent) is True and h._units.scope[2] == boot)
            binding = c.binding
        elif action == "prepare":
            # Check scope before even a historical result can be returned.
            _, binding = h.authority.resolve()
        else:
            binding = None
        controls = member.observe(action=action, boot=boot, roles=h.roles, stage=h.stage_hash, binding=binding)
        h.maintenance.check(h.lock_root, pin=continuity(member.row, member.lease))
        require(h.boot_id() == boot and h._bound is c and (c is None or c.lease(c.intent) is True))
        member.check_exclusion()
        return controls

    def isolated(self, owner, roles):
        h = self.host
        require(owner == h.authority.owner and roles == h.roles
                and (h.endpoint.uid, h.endpoint.group) == (roles["controller_uid"], roles["controller_gid"]))
        accounts(roles)
        stamp = endpoint_stamp(h.endpoint)
        require(self.stamp in (None, stamp))
        self._live()
        require(endpoint_stamp(h.endpoint) == stamp)
        self.membership.check_exclusion()
        self.stamp = stamp
        return True

    def effective_controls(self):
        self.host.maintenance.check_legacy()
        return self._live()

    def rollback_compatible(self, source):
        self._live()
        c = self.host._bound
        require(c is not None and source == c.previous
                and (source, c.binding["previousManifestSha256"]) == LEGACY_RELEASE)
        self.membership.check_exclusion()
        # The coordinator verifies every byte and access mode of that tree.
        # _live also rechecks independent rehearsal evidence and the v5 policy.
        return True

    def _reader(self, source, invocations, *, healthy):
        h = self.host
        c = h._bound
        require(c is not None and source in (c.previous, c.target) and c.pointer() == source)
        rows = h._units._pair(transition=True)
        require(rows[0][0] == "active" and rows[1][0] in ("active", "inactive"))
        api = rows[0][3:5]
        channel = rows[1][3:5] if rows[1][0] == "active" else None
        if invocations is None:
            require(source == c.previous and healthy)
        else:
            require(invocations == (api[1], channel[1] if channel else ""))

        def current():
            self._live()
            require(h._bound is c and c.pointer() == source and h._units._pair(transition=True) == rows)
            self.membership.check_exclusion()
            return True

        current()
        if healthy:
            require(self.readback.serving(api, channel, current) is True)
        else:
            # A broken target need not answer HTTP to return to the predecessor.
            # Verify the sole owner without making any request to that target.
            path = h.authority.ledger
            before = online_files(path)
            require(source == c.target)
            owner = active_reader(before, stopping=h._units) if rows[0][1] else active_reader(before)
            require(owner == api and online_files(path) == before)
        return current()

    def healthy(self, source):
        return self._reader(source, None, healthy=True)

    def serving(self, source, api, channel):
        return self._reader(source, (api, channel), healthy=True)

    def owns_reader(self, source, api, channel):
        return self._reader(source, (api, channel), healthy=False)

    def send_health(self, connection, challenge):
        h = self.host
        self._live()
        c = h._bound
        require(c is not None and h._handover is not None and h._handover.c is c and c.pointer() == c.target)
        self.readback.send_health(connection, challenge)
