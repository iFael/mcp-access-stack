"""Test durable OCI operation reconciliation without contacting OCI."""
import importlib.util
import json
import hashlib
import os
import socket
from pathlib import Path
import tempfile
from types import SimpleNamespace as NS
import unittest

spec = importlib.util.spec_from_file_location("issuer", Path(__file__).with_name("oracle-admin-issuer.py"))
issuer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(issuer)
ID = "b6ed7ef2-f66a-47d2-832e-e5cd1d50ba48"
OTHER = "a6ed7ef2-f66a-47d2-832e-e5cd1d50ba48"
INSTANCE = "ocid1.instance.oc1.sa-saopaulo-1.test"
COMPARTMENT = "ocid1.tenancy.oc1..test"
COMMAND = "ocid1.instanceagentcommand.oc1..test"
REQUEST = {**issuer.BASE, "action": "submit", "operationId": ID}


class Fake:
    def __init__(self):
        self.creates = []
        self.lookups = []
        self.inspections = []
        self.inspect_error = None
        self.fail = False
        self.found = None
        self.execution = NS(instance_agent_command_id=COMMAND, instance_id=INSTANCE,
                            lifecycle_state="ACCEPTED", content=None)

    def inspect(self, *args):
        self.inspections.append(args)
        if self.inspect_error:
            raise self.inspect_error

    def create(self, *args):
        self.creates.append(args)
        if self.fail:
            raise TimeoutError()
        return COMMAND

    def get(self, command, instance):
        self.lookups.append((command, instance))
        return self.execution

    def find(self, *args):
        return self.found


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.provider = Fake()
        self.subject = issuer.Issuer(self.state, INSTANCE, COMPARTMENT, self.provider)

    def test_inspection_is_target_bound_and_does_not_reserve_operation(self):
        request = {**REQUEST, "action": "inspect"}
        self.assertEqual(self.subject.execute(request)["status"], "issuer_read_ready")
        self.assertEqual(self.provider.inspections, [(INSTANCE, COMPARTMENT)])
        self.assertFalse(self.subject.path.exists())
        self.assertFalse(self.provider.creates)
        self.provider.inspect_error = TimeoutError()
        self.assertEqual(self.subject.execute(request)["status"], "unavailable")
        self.provider.inspect_error = type("Denied", (Exception,), {"status": 403})()
        self.assertEqual(self.subject.execute(request)["status"], "permission_required")
        self.assertFalse(self.subject.path.exists())
        self.assertFalse(self.provider.creates)

    def test_status_never_creates(self):
        self.assertEqual(self.subject.execute({**REQUEST, "action": "status"})["status"], "not_found")
        self.assertFalse(self.provider.creates)

    def test_repeated_submit_reconciles_and_preserves_identity(self):
        self.assertEqual(self.subject.execute(REQUEST)["status"], "submitted")
        recreated = issuer.Issuer(self.state, INSTANCE, COMPARTMENT, self.provider)
        self.assertEqual(recreated.execute(REQUEST)["status"], "running")
        self.assertEqual(self.provider.creates, [(INSTANCE, COMPARTMENT, ID)])
        self.assertEqual(self.provider.lookups, [(COMMAND, INSTANCE)])
        self.assertEqual(recreated.execute({**REQUEST, "operationId": OTHER})["status"], "operation_conflict")

    def test_lost_response_never_recreates(self):
        self.provider.fail = True
        self.assertEqual(self.subject.execute(REQUEST)["status"], "outcome_unknown")
        self.assertEqual(self.subject.execute(REQUEST)["status"], "outcome_unknown")
        self.assertEqual(self.subject.execute({**REQUEST, "operationId": OTHER})["status"], "operation_conflict")
        self.provider.found = COMMAND
        self.assertEqual(self.subject.execute({**REQUEST, "action": "status"})["status"], "running")
        self.assertEqual(len(self.provider.creates), 1)

    def test_success_needs_exact_receipt(self):
        self.subject.execute(REQUEST)
        result = self.provider.execution
        result.lifecycle_state = "SUCCEEDED"
        result.content = NS(output_type="TEXT", exit_code=0, text='{"status":"active","bytes":4294967296}')
        self.assertEqual(self.subject.execute({**REQUEST, "action": "status"})["swapBytes"], 4294967296)
        result.content.text = '{"status":"active","bytes":1}'
        self.assertEqual(self.subject.execute(REQUEST)["status"], "outcome_unknown")
        result.content.text = '{"status":"active","bytes":4294967296}'
        result.instance_id = "another"
        self.assertEqual(self.subject.execute(REQUEST)["status"], "outcome_unknown")

    def test_failed_execution_not_success_or_retry(self):
        self.subject.execute(REQUEST)
        self.provider.execution.lifecycle_state = "FAILED"
        self.assertEqual(self.subject.execute(REQUEST)["status"], "outcome_unknown")
        self.assertEqual(len(self.provider.creates), 1)

    def test_configuration_drift_refused(self):
        self.subject.execute(REQUEST)
        other = issuer.Issuer(self.state, "different", COMPARTMENT, self.provider)
        self.assertEqual(other.execute(REQUEST)["status"], "outcome_unknown")
        self.assertEqual(len(self.provider.creates), 1)

    def test_strict_input(self):
        for invalid in ({**REQUEST, "target": "primary"}, {**REQUEST, "script": "id"},
                        {**REQUEST, "operationId": "../escape"}, {**REQUEST, "operation": "shell"}):
            with self.assertRaises(ValueError):
                self.subject.execute(invalid)
        self.assertFalse(self.provider.creates)

    def test_sdk_inspection_only_lists_exact_target(self):
        calls = []
        def list_executions(*args, **kwargs):
            calls.append((args, kwargs))
            return NS(data=[])
        sdk = NS(retry=NS(NoneRetryStrategy=lambda: "none"),
                 compute_instance_agent=NS(models=NS(),
                     ComputeInstanceAgentClient=lambda *a, **k: NS(list_instance_agent_command_executions=list_executions)))
        issuer.OciProvider(sdk, {}).inspect(INSTANCE, COMPARTMENT)
        self.assertEqual(calls, [((COMPARTMENT, INSTANCE), {"limit": 1, "retry_strategy": "none"})])

    def test_sdk_request_has_fixed_content_target_and_retry_token(self):
        calls = []
        def create(details, **kwargs):
            calls.append((details, kwargs))
            return NS(data=NS(id=COMMAND, target=NS(instance_id=INSTANCE), compartment_id=COMPARTMENT))
        def model(**kwargs):
            return NS(**kwargs)
        names = ["CreateInstanceAgentCommandDetails", "InstanceAgentCommandTarget",
                 "InstanceAgentCommandContent", "InstanceAgentCommandSourceViaTextDetails",
                 "InstanceAgentCommandOutputViaTextDetails"]
        models = NS(**{name: model for name in names})
        sdk = NS(retry=NS(NoneRetryStrategy=lambda: "none"),
                 compute_instance_agent=NS(models=models,
                     ComputeInstanceAgentClient=lambda *a, **k: NS(create_instance_agent_command=create)))
        provider = issuer.OciProvider(sdk, {})
        self.assertEqual(provider.create(INSTANCE, COMPARTMENT, ID), COMMAND)
        detail, options = calls[0]
        self.assertEqual(detail.target.instance_id, INSTANCE)
        self.assertEqual(detail.compartment_id, COMPARTMENT)
        self.assertEqual(detail.content.source.text, issuer.SCRIPT)
        self.assertEqual(detail.content.output.output_type, "TEXT")
        self.assertEqual(options["opc_retry_token"], ID)
        self.assertEqual(options["retry_strategy"], "none")

    def test_policy_never_runs_issuer_as_root(self):
        deploy = Path(__file__).parent.parent / "deploy/linux"
        service = (deploy / "mcp-v3-oracle-admin-issuer@.service").read_text()
        listener = (deploy / "mcp-v3-oracle-admin-issuer.socket").read_text()
        for required in ("User=mcp-v3-oracle-issuer", "NoNewPrivileges=true", "StandardInput=socket", "StandardOutput=socket"):
            self.assertIn(required, service)
        for required in ("ListenStream=/run/mcp-v3-oracle-admin-issuer.sock", "SocketMode=0660", "SocketGroup=mcp-access-stack", "Accept=yes", "MaxConnections=1"):
            self.assertIn(required, listener)
        self.assertFalse((deploy / "mcp-v3-oracle-admin-issuer.sudoers").exists())

    def test_kernel_peer_uid(self):
        left, right = socket.socketpair()
        with left, right:
            self.assertEqual(issuer.peer_uid(left.fileno()), os.getuid())

    def test_installer_pins_reviewed_artifacts(self):
        root = Path(__file__).parent.parent
        installer = (root / "deploy/linux/Install-McpV3OracleAdminPolicy.sh").read_text()
        for name in ("tooling/oracle-admin-issuer.py", "tooling/oracle-host-admin.py",
                     "deploy/linux/mcp-v3-oracle-admin.sudoers", "deploy/linux/mcp-v3-oracle-admin-issuer.socket",
                     "deploy/linux/mcp-v3-oracle-admin-issuer@.service"):
            digest = hashlib.sha256((root / name).read_bytes()).hexdigest()
            self.assertIn(digest, installer)


if __name__ == "__main__":
    unittest.main()
