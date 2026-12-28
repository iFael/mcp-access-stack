"""Unprivileged publication of synthetic, previously reviewed decisions only."""
import os
from pathlib import Path
import stat
import sys
import unittest
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vm1_authority import compact, document
import vm1_first_update_test as fixture
from vm1_first_update_test import TEMPLATE
from vm1_membership_test import uid
from vm1_preparer_bundle import SUPERVISOR
import vm1_first_witness as witness


class DeliveryTests(unittest.TestCase):
    def ready(self, action="prepare"):
        return fixture.FirstAttempt().ready(action)

    def trial(self, c, review, **kw):
        args = dict(authority=c.auth, approval_id=c.approval, decision_id=c.intent.decision_id,
                    lease_id=c.intent.lease_id, supervisor=c.intent.supervisor_sha256,
                    prior=c.history["record"], recorded=c.history["recordedAt"], handover=c.intent.handover,
                    sources=c.w.sources, roles=c.w.roles, boot=c.w.boot, stage=c.w.stage,
                    workflow=TEMPLATE.read_bytes(), review=review,
                    github_read=c.github, github_get_commit_checks=c.obs.check)
        return witness.ReviewedDelivery(**dict(args, **kw))

    def approved(self, c, review):
        # Fixture supplies the two private files. No publisher produces them.
        fixture.FirstAttempt().publish(c, review, order=())
        return compact(c.proof), c.files[c.active]

    def test_all_phases_preserve_bytes_and_revoke_during_observation(self):
        self.assertNotIn("vm1_first_witness", SUPERVISOR)
        for action in ("prepare", "activate", "revert"):
            with self.subTest(action=action), self.ready(action) as c:
                def sign(review):
                    c.delivery = self.trial(c, review)
                    pair = c.pair = self.approved(c, review)
                    return c.delivery.publish(*pair, live=lambda: True)

                with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c, sign=sign) as phase:
                    self.assertFalse(phase.report()["authorizes"])
                    self.assertEqual([p.read_bytes() for p in c.targets], list(c.pair))
                    for path in c.targets:
                        info = path.lstat()
                        self.assertEqual((info.st_nlink, stat.S_IMODE(info.st_mode)), (1, 0o400))
                    c.original = c.targets[1].lstat().st_ino
                    witness.withdraw(c.auth, *c.pair)
                    c.removed = True
                self.assertTrue(c.removed)
                self.assertTrue(c.session.closed)
                first, active = c.targets
                saved = active.with_name("withdrawn-" + c.approval + ".json")
                self.assertFalse(active.exists())
                self.assertEqual(saved.stat().st_ino, c.original)
                self.assertEqual((first.read_bytes(), saved.read_bytes()), c.pair)
                with self.assertRaises(ValueError):
                    c.delivery.publish(*c.pair, live=lambda: True)
                with self.assertRaises(ValueError):
                    witness.withdraw(c.auth, *c.pair)

    def test_no_publication_on_conflict_or_invalid_decision(self):
        for action in ("prepare", "activate", "revert"):
            for reason in ("withdrawn", "incomplete", "changed", "bad-proof", "bad-grant", "stale",
                           "decision", "lease", "expired", "marker", "different-main", "prior", "template",
                           "unconfirmed", "previous", "order", "denied"):
                with self.subTest(action=action, reason=reason), self.ready(action) as c:
                    def sign(review):
                        edits = {}
                        if reason == "template":
                            edits["workflow"] = b""
                        if reason == "prior":
                            edits["prior"] = {} if action == "prepare" else None
                        if reason == "lease":
                            edits["lease_id"] = uid()
                        if reason == "decision":
                            edits["decision_id"] = uid()
                        item = self.trial(c, review, **edits)
                        proof, grant = self.approved(c, review)
                        if reason == "incomplete":
                            proof = b""
                        if reason == "bad-proof":
                            proof = compact(dict(document(proof), challengeSha256="d"*64))
                        if reason == "bad-grant":
                            grant = compact(dict(document(grant), approvalId=uid()))
                        if reason == "stale":
                            proof = compact(dict(document(proof), intentSha256="1"*64))
                        if reason == "marker":
                            c.jobs[-1]["name"] = "vm1-first-" + "b"*64
                        if reason == "different-main":
                            c.obs.ref["sha"] = "9"*40
                        if reason == "order":
                            c.run["createdAt"] = c.obs.ci["createdAt"]
                        if reason == "expired":
                            c.w.now = c.w.record["expiresAt"]
                        if reason == "changed":
                            def edit(kind):
                                if kind == "run_jobs":
                                    c.jobs[0]["id"] += 1
                            c.on_read = edit
                        if reason == "withdrawn":
                            c.targets[1].with_name("withdrawn-" + c.approval + ".json").write_bytes(grant)
                        if reason == "previous":
                            c.targets[0].write_bytes(b"preserve")
                        live = {"unconfirmed": 1, "denied": False}.get(reason, True)
                        return item.publish(proof, grant, live=lambda: live)

                    with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c, sign=sign):
                        self.fail("unexpected approval")
                    self.assertFalse(c.targets[1].exists())
                    if reason == "previous":
                        self.assertEqual(c.targets[0].read_bytes(), b"preserve")
                    else:
                        self.assertFalse(c.targets[0].exists())

    def test_stale_owner_and_prior_proof_are_rejected_before_publication(self):
        for action in ("activate", "revert"):
            for reason in ("owner", "prior", "clock", "exclusion", "boot", "role", "stage"):
                with self.subTest(action=action, reason=reason), self.ready(action) as c:
                    def sign(review):
                        item = c.delivery = self.trial(c, review)
                        pair = self.approved(c, review)
                        if reason == "boot":
                            item.boot = "3"*32
                        if reason == "stage":
                            item.stage = "1"*64
                        if reason == "role":
                            item.roles["release_uid"] += 1
                        if reason == "exclusion":
                            c.w.controls["otherWriters"] = "unknown"
                        if reason == "owner":
                            c.w.repo.update(role="reader")
                        if reason == "prior":
                            old = c.history["record"]["authority"]["approvalId"]
                            (c.auth.administration / ("first-" + old + ".json")).unlink()
                        if reason == "clock":
                            with patch.object(witness.time, "clock_gettime_ns", return_value=item.open_ns+200_000_000_000):
                                return item.publish(*pair, live=lambda: True)
                        return item.publish(*pair, live=lambda: True)

                    with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c, sign=sign):
                        self.fail("stale authority accepted")
                    self.assertTrue(c.delivery.invalid)
                    self.assertFalse(any(path.exists() for path in c.targets))

    def test_archived_id_blocks_a_new_window_even_if_the_original_files_disappear(self):
        with self.ready() as c:
            saved = c.targets[1].with_name("withdrawn-" + c.approval + ".json")
            saved.write_bytes(c.files[c.active])
            with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c):
                self.fail("restored retired decision")
            self.assertFalse(c.requests)

    def test_archived_id_blocks_an_identical_copy_of_active(self):
        with fixture.FileRevocation().files() as c:
            saved = c.auth.administration / ("withdrawn-" + c.approval + ".json")
            saved.write_bytes(c.files[c.active])
            with self.assertRaises(ValueError), fixture.files.watch_decisions(c.auth) as guarded:
                c.review(authority=guarded)

    def test_caught_duplicate_or_slow_confirmation_cannot_publish(self):
        for reason in ("duplicate", "slow"):
            with self.subTest(reason=reason), self.ready() as c:
                def sign(review):
                    item = self.trial(c, review)
                    pair = self.approved(c, review)
                    def guard():
                        if not hasattr(c, "lost"):
                            c.lost = True
                            if reason == "duplicate":
                                with self.assertRaises(ValueError):
                                    item.publish(*pair, live=lambda: True)
                            else:
                                c.w.now = c.w.record["expiresAt"]
                        return True
                    return item.publish(*pair, live=guard)
                with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c, sign=sign):
                    self.fail("stale approval")
                self.assertTrue(c.lost)
                self.assertFalse(any(p.exists() for p in c.targets))

    def test_partial_publication_never_repairs_or_overwrites(self):
        for reason in ("second-link", "sync", "loss", "occupied", "last-sync", "last-check"):
            with self.subTest(reason=reason), self.ready() as c:
                def sign(review):
                    item = c.delivery = self.trial(c, review)
                    pair = c.pair = self.approved(c, review)
                    first, active = c.targets
                    original = os.link
                    def link(*args, **kwargs):
                        if first.exists():
                            if reason == "second-link":
                                raise OSError("unavailable")
                            if reason == "occupied":
                                active.write_bytes(b"preserve")
                        return original(*args, **kwargs)
                    real_sync = os.fsync
                    def sync(fd):
                        if (reason == "sync" and first.exists()) or (reason == "last-sync" and active.exists()):
                            raise OSError("private")
                        real_sync(fd)
                    with patch.object(os, "link", link), patch.object(os, "fsync", sync):
                        def guarded():
                            return not ((reason == "loss" and first.exists()) or
                                        (reason == "last-check" and active.exists()))
                        return item.publish(*pair, live=guarded)

                with self.assertRaises(ValueError), fixture.FirstAttempt().begin(c, sign=sign):
                    self.fail("unexpected publication")
                self.assertEqual(c.targets[0].read_bytes(), c.pair[0])
                with self.assertRaises(ValueError):
                    c.delivery.publish(*c.pair, live=lambda: True)
                if reason == "occupied":
                    self.assertEqual(c.targets[1].read_bytes(), b"preserve")
                elif reason in ("last-sync", "last-check"):
                    self.assertEqual(c.targets[1].read_bytes(), c.pair[1])
                    witness.withdraw(c.auth, *c.pair)
                    self.assertFalse(c.targets[1].exists())
                else:
                    self.assertFalse(c.targets[1].exists())


if __name__ == "__main__":
    unittest.main()
