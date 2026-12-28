"""In-memory identity and exclusion authorities. No service calls or secrets."""
from copy import deepcopy
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from maintenance_with_sealed_slot import PRIVATE_LEDGER, REPOSITORY, TTL_MS
from vm1_authority import Authority, compact, digest
from vm1_coordinator_admission import CHANNEL, DENIALS
from vm1_membership import Membership, Sources
from vm1_provision import LEGACY_RELEASE


def uid():
    return str(uuid4())


class Window:
    def __init__(self):
        self.now = 2_000_000_000_000
        self.owner = "usr_" + uid()
        self.subject = "usr_" + uid()
        self.issuer = "https://mcp-v3-update-control.example.workers.dev"
        self.boot = uuid4().hex
        self.stage = "3"*64
        self.roles = dict(authority_uid=45001, controller_uid=45008, controller_gid=45007,
                          producer_uid=45002, producer_gids=[45003], release_uid=45005,
                          stage_uid=45006, stage_gid=45009, read_uid=62379)
        self.binding = dict(ownerId=self.owner, repositoryId=REPOSITORY, operationId=uid(),
                            planSha256="5"*64, pinsSha256="f"*64, sourceCommitSha="a"*40,
                            previousManifestSha256=LEGACY_RELEASE[1], expectedCurrentSha=LEGACY_RELEASE[0],
                            artifactSha256="b"*64, manifestSha256="c"*64)
        self.record = dict(self.binding, kind="vm1-supervisor-membership-v1", workspaceId="mcp-access-stack",
                           issuer=self.issuer, subject=self.subject, bootId=self.boot, action="prepare",
                           rolesSha256=digest(compact(sorted(self.roles.items()))), stageSha256=self.stage,
                           rehearsalSha256="e"*64, issuedAt=self.now-1000, expiresAt=self.now+120_000)
        self.authority = Authority(Path("/decisions"), Path("/administration"), self.owner, PRIVATE_LEDGER,
                                   self.read, lambda: self.now * 1_000_000)
        self.repo = dict(id=REPOSITORY, name="mcp-access-stack", role="owner")
        self.user = dict(id=self.owner)
        self.admin = dict(issuer=self.issuer, subject=self.subject, role="admin", provider="local-totp",
                          status="active", expiresAt=self.now+500_000)
        self.controls = dict(schema=5, planning="off", control="off", dispatch="off", trustedExecution="off",
                             workerReservation="absent", legacy="denied", pendingJobs="none", otherWriters="denied")
        self.policy = dict(kind="vm1-live-exclusion-v1", controls=self.controls, writerLeaseId=uid(),
                           denials={key: True for key in DENIALS}, channel={key: True for key in CHANNEL},
                           legacy=dict(scheduling_closed=True, root_bypass_denied=True, active_count=0,
                                       unsettled_count=0), rehearsalSha256=self.record["rehearsalSha256"])
        stable = sorted((k, v) for k, v in self.record.items() if k not in ("action", "issuedAt", "expiresAt"))
        self.binding["continuitySha256"] = digest(compact(["vm1-continuity-v1", self.policy["writerLeaseId"], stable]))
        self.challenges = set()
        self.update = lambda event: None
        self.extra = b""
        self.sources = Sources(self.issuer, self.current_user, self.repository, self.session, self.proof)

    def read(self, path):
        assert path == Path("/administration/membership.json")
        return compact(self.record) + self.extra

    def session(self):
        self.update("admin")
        return deepcopy(self.admin)

    def current_user(self):
        self.update("user")
        return deepcopy(self.user)

    def repository(self, *, repositoryId):
        assert repositoryId == REPOSITORY
        self.update("repository")
        return deepcopy(self.repo)

    def proof(self, *, challenge):
        assert challenge not in self.challenges
        self.challenges.add(challenge)
        snapshot = dict(challenge=challenge, membershipSha256=digest(compact(self.record) + self.extra),
                        issuedAt=self.now, expiresAt=self.now+5000)
        snapshot.update(deepcopy(self.policy))
        self.update("policy")
        return snapshot

    def open(self):
        self.member = Membership(self.authority, self.sources)

    def observe(self, **edits):
        values = dict(action="prepare", boot=self.boot, roles=self.roles, stage=self.stage, binding=self.binding)
        return self.member.observe(**dict(values, **edits))


class MembershipTests(unittest.TestCase):
    def setUp(self):
        self.w = Window()

    def test_distinct_authenticated_subject_and_owner_rechecked_without_grant(self):
        w = self.w
        w.open()
        self.assertNotEqual(w.subject, w.owner)
        self.assertEqual(w.observe(binding=None), w.controls)
        self.assertEqual(w.observe(), w.controls)
        self.assertEqual(len(w.challenges), 2)
        w.repo["role"] = "reader"
        with self.assertRaises(ValueError):
            w.observe()

    def test_every_binding_field_and_type_is_required(self):
        for key in list(self.w.record):
            with self.subTest(key=key), self.assertRaises((ValueError, KeyError)):
                w = Window()
                del w.record[key]
                w.open()
                w.observe()
        for key in self.w.binding:
            with self.subTest(key=key), self.assertRaises(ValueError):
                w = Window()
                w.open()
                w.observe(binding=dict(w.binding, **{key: "9"*len(w.binding[key])}))

    def test_protected_context_does_not_accept_edge_binding_or_caller_input(self):
        for change in (dict(kind="edge-plan-binding-v1"), dict(extra="ok"), dict(subject="usr_x"),
                       dict(issuer=self.w.issuer+"/"), dict(workspaceId="other"), dict(ownerId="usr_"+uid()),
                       dict(expiresAt=True), dict(issuedAt=self.w.now+1), dict(expiresAt=self.w.now+TTL_MS),
                       dict(action="lookup"), dict(bootId=uuid4().hex), dict(repositoryId=uid()),
                       dict(expectedCurrentSha="e"*40), dict(previousManifestSha256="6"*64)):
            with self.subTest(key=list(change)), self.assertRaises(ValueError):
                w = Window()
                w.record.update(change)
                w.open()
                w.observe()

    def test_protected_context_cannot_install_its_own_issuer(self):
        for issuer in ("http://example.com", "https://a:b@x", "https://foo.test/", "https://foo.test#x",
                       "https://mcp-v3-update-control.example.workers.dev.evil", "https://bad\n.test"):
            with self.subTest(issuer=issuer), self.assertRaises(ValueError):
                w = Window()
                w.sources = Sources(issuer, w.current_user, w.repository, w.session, w.proof)
                w.record["issuer"] = w.admin["issuer"] = issuer
                w.open()
                w.observe()

    def test_identity_cannot_be_guessed_from_display_name_or_repository(self):
        for name, changes in (("user", dict(id="usr_"+uid(), displayName=self.w.owner)),
                              ("repo", dict(id="repo_"+uid())), ("repo", dict(name="elsewhere")),
                              ("admin", dict(subject=self.w.owner)), ("admin", dict(provider="github")),
                              ("admin", dict(status="revoked")), ("admin", dict(role="user")),
                              ("admin", dict(expiresAt=self.w.now)), ("admin", dict(issuer="https://example.org"))):
            with self.subTest(key=list(changes)), self.assertRaises(ValueError):
                w = Window()
                getattr(w, name).update(changes)
                w.open()
                w.observe()

    def test_revocation_or_substitution_during_call_blocks(self):
        for change in (lambda w: w.user.update(id="usr_"+uid()), lambda w: w.repo.update(role="viewer"),
                       lambda w: w.admin.update(status="revoked"), lambda w: w.admin.update(expiresAt=w.now),
                       lambda w: setattr(w, "extra", b"\n"), lambda w: setattr(w, "now", w.now+5000),
                       lambda w: setattr(w, "now", w.now-1)):
            w = Window()
            w.open()
            w.update = lambda event: change(w) if event == "policy" else None
            with self.subTest(change=change), self.assertRaises(ValueError):
                w.observe()

    def test_changed_action_boot_roles_and_stage_block_even_before_attachment(self):
        w = self.w
        w.open()
        for change in (dict(action="activate"), dict(boot=uuid4().hex), dict(stage="1"*64),
                       dict(roles=dict(w.roles, stage_uid=w.roles["read_uid"]))):
            with self.subTest(key=list(change)), self.assertRaises(ValueError):
                w.observe(binding=None, **change)

    def test_all_denials_and_off_controls_are_mandatory(self):
        for table in ("controls", "denials", "channel", "legacy"):
            for field in self.w.policy[table]:
                with self.subTest(field=field), self.assertRaises(ValueError):
                    w = Window()
                    value = w.policy[table][field]
                    w.policy[table][field] = {bool: 1, int: False, str: "on"}[type(value)]
                    w.open()
                    w.observe()

    def test_exclusion_challenge_cannot_be_reused_or_outlive_policy(self):
        for change in (dict(kind="report"), dict(challenge="1"*64), dict(extra=True),
                       dict(membershipSha256="5"*64), dict(rehearsalSha256="1"*64),
                       dict(issuedAt=self.w.now-1), dict(expiresAt=self.w.now+60_000),
                       dict(writerLeaseId=""), dict(expiresAt=self.w.now)):
            with self.subTest(key=list(change)), self.assertRaises(ValueError):
                w = Window()
                w.policy.update(change)
                w.open()
                w.observe()

    def test_expiry_covers_follow_up_work_even_when_wall_time_stalls(self):
        w = Window()
        w.open()
        with self.assertRaises(ValueError):
            w.member.check_exclusion()
        with patch("vm1_membership.time.monotonic_ns", return_value=100) as clock:
            w.observe()
            clock.return_value = 5_000_000_099
            w.member.check_exclusion()
            clock.return_value += 1
            with self.assertRaises(ValueError):
                w.member.check_exclusion()

    def test_an_unsuccessful_refresh_invalidates_previous_evidence(self):
        w = Window()
        w.open()
        w.observe()
        w.policy.update(writerLeaseId=uid())
        with self.assertRaises(ValueError):
            w.observe()
        with self.assertRaises(ValueError):
            w.member.check_exclusion()

    def test_same_window_cannot_change_membership_or_lose_and_reacquire_exclusion(self):
        for change in (lambda w: w.record.update(expiresAt=w.now+60000),
                       lambda w: w.policy.update(writerLeaseId=uid()),
                       lambda w: setattr(w, "now", w.record["expiresAt"])):
            w = Window()
            w.open()
            w.observe()
            change(w)
            with self.subTest(change=change), self.assertRaises(ValueError):
                w.observe()

    def test_fresh_activation_cannot_accept_a_reacquired_writer_lease(self):
        w = self.w
        w.open()
        w.observe()
        w.record.update(action="activate", expiresAt=w.now+180_000)
        w.open()
        self.assertEqual(w.observe(action="activate"), w.controls)
        w.policy.update(writerLeaseId=uid())
        w.open()
        with self.assertRaises(ValueError):
            w.observe(action="activate")

    def test_fresh_assignment_cannot_replace_the_original_admin_stage_or_rehearsal(self):
        for field in ("subject", "stage", "rehearsal"):
            w = Window()
            w.open()
            w.observe()
            w.record["action"] = "revert"
            if field == "subject":
                w.admin["subject"] = w.record["subject"] = "usr_"+uid()
            elif field == "stage":
                w.stage = w.record["stageSha256"] = "d"*64
            else:
                w.policy["rehearsalSha256"] = w.record["rehearsalSha256"] = "d"*64
            w.open()
            with self.subTest(field=field), self.assertRaises(ValueError):
                w.observe(action="revert")

    def test_starting_recovery_requires_a_new_scope_not_the_old_grant(self):
        w = self.w
        w.record["action"] = "reconcile"
        w.open()
        self.assertEqual(w.observe(action="reconcile"), w.controls)
        with self.assertRaises(ValueError):
            w.observe(action="prepare")

    def test_old_receipt_without_continuity_is_never_live_authority(self):
        w = self.w
        del w.binding["continuitySha256"]
        for action in ("prepare", "activate", "revert", "observe", "reconcile"):
            w.record["action"] = action
            w.open()
            with self.subTest(action=action), self.assertRaises(ValueError):
                w.observe(action=action)

    def test_administrator_session_must_not_roll_over_within_one_action(self):
        w = self.w
        w.open()
        w.observe()
        w.admin["expiresAt"] += 1000
        with self.assertRaises(ValueError):
            w.observe()


if __name__ == "__main__":
    unittest.main()
