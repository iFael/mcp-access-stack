"""OFF composition of the first VM1 attempt and the Linux parent's membership.

Only the independent parent can bind these capabilities. Preliminary membership
checks are observational. The supervisor must still enforce the original lock,
observe once under it, and check every exact claimed receipt around each effect.
No selector, approval callback, Worker session or default transport is supplied.
"""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace

from vm1_authority import Authority, digest, document, require
from vm1_first_files import watch_for
from vm1_first_session import OwnerSession
from vm1_first_update import UNAVAILABLE, _Phase, _Window, _bound_attempt
from vm1_membership import Membership, exact

_FACTORY = object()


class _HostMembership(Membership):
    """Keep the normal scope, both identity checks, live denials and lease."""
    def __init__(self, host_session, window):
        super().__init__(window.authority, window.sources)
        require(self.raw == window.intent.membership)
        self._host_session = host_session

    def _identity(self):
        s = self._host_session
        s._owner.check()
        until = s._window._identity()  # Live MCP owner and all pinned documents.
        s._window.check_files()
        return min(until, s._owner.binding[1])

    def observe(self, *, action, boot, roles, stage, binding):
        with self._host_session._use(membership=True):
            controls = super().observe(action=action, boot=boot, roles=roles, stage=stage, binding=binding)
            require(self.lease == self._host_session._window.intent.lease_id)
            return controls

    def check_exclusion(self):
        with self._host_session._use(membership=True):
            require(self._identity() == self.session_end)
            super().check_exclusion()


class FirstHostSession:
    """A single in-process owner attempt. No grant follows from this object."""
    def __init__(self, factory, args, bound):
        require(factory is _FACTORY)
        observe, observed, owner, intent, run_id = bound
        original = args["authority"]
        require(type(original) is Authority and type(observed) is Authority and original is not observed
                and replace(original, read=observed.read) == observed
                and type(owner) is OwnerSession and owner.waited and owner.binding is not None)
        watch_for(observed)
        self._original, self._authority, self._owner = original, observed, owner
        self._observe, self._phase, self._busy = observe, None, False
        self._boot, self._roles, self._stage = args["boot"], deepcopy(args["roles"]), args["stage"]
        window = self._window = _Window(observed, args["sources"], intent, run_id, args["supervisor"])
        grant = document(window.grant)
        require(grant["approvalId"] == args["approval_id"] and grant["decisionId"] == intent.decision_id
                and grant["decisionSha256"] == digest(window.decision))
        window._counterproof(window.action, dict(grant, approvalSha256=digest(window.grant)),
                             window.rid, window.challenge, window.value, window.approved)
        self._membership = _HostMembership(self, window)

    @property
    def original(self):
        return self._original

    @property
    def authority(self):
        return self._authority

    @property
    def membership(self):
        return self._membership

    def invalidate(self):
        self._owner.invalidate()
        if self._phase is not None:
            self._phase._closed = True

    def _current(self):
        self._owner._available()
        m, w = self._membership, self._window
        exact(m.row, w.row)
        require(m.authority is w.authority is self._authority and m.sources is w.sources
                and m.raw == w.intent.membership and self._authority.read(m.path) == m.raw
                and m.lease in (None, w.intent.lease_id))
        watch_for(self._authority)
        require(w._now() < min(w.until, self._owner.binding[1]))

    @contextmanager
    def _use(self, *, membership=False):
        try:
            require(not self._busy)
            self._busy = True
            self._current()
            yield
            self._current()
            # Final file reads are charged to the same live challenge.
            if membership:
                Membership.check_exclusion(self._membership)
            else:
                self._phase._window.check_exclusion()
        except BaseException as error:
            self.invalidate()
            if not isinstance(error, Exception):
                raise
            raise ValueError(UNAVAILABLE) from None
        finally:
            self._busy = False

    def check(self):
        """Fresh owner, documents and writer exclusion only. Never checks an effect."""
        self.membership.observe(action=self._window.action, boot=self._boot, roles=self._roles,
                                stage=self._stage, binding=None)

    def observe(self, *, snapshot):
        """Exactly once, after the supervisor has bound its locked coordinator."""
        with self._use():
            require(self._phase is None)
            phase = self._observe(snapshot=snapshot)
            require(type(phase) is _Phase and phase._window.session is self._owner
                    and phase._window.authority is self._authority and phase._window.intent is self._window.intent
                    and phase._window.raw == self._membership.raw and phase._window.pin == self._window.pin)
            self._phase = phase
            return phase

    def check_claimed(self, record):
        with self._use():
            require(self._phase is not None)
            self._phase.check_claimed(record)


@contextmanager
def first_host_session(**attempt):
    """Same keyword arguments as open_attempt. Do not pass any controller inputs."""
    session = None
    try:
        with _bound_attempt(**attempt) as bound:
            try:
                session = FirstHostSession(_FACTORY, attempt, bound)
                session.check()
            except Exception:
                raise ValueError(UNAVAILABLE) from None
            yield session
            session.check()
    finally:
        if session is not None:
            session.invalidate()
