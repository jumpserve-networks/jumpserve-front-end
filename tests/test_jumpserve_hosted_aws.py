"""Exercise hosted AWS request fencing, regional placement, and raw result handoff."""

import importlib.util
import base64
from configparser import ConfigParser
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
SPEC = importlib.util.spec_from_file_location("hosted_aws", ROOT / "scripts/jumpserve-hosted-aws.py")
broker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(broker)
contract = broker.contract
LAUNCHER_SPEC = importlib.util.spec_from_file_location("synthetic_ec2", ROOT / "scripts/jumpserve-synthetic-ec2.py")
launcher = importlib.util.module_from_spec(LAUNCHER_SPEC)
LAUNCHER_SPEC.loader.exec_module(launcher)


class HostedAwsTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = Path(scratch.name)
        self.paper = "b" * 64
        self.plan = {"version": contract.VERSION, "lease_minutes": 45, "nodes": [
            {"name": "sender", "region": "ap-southeast-2", "instance_type": "t4g.medium", "script": "printf client"},
            {"name": "receiver", "region": "eu-central-2", "instance_type": "t3.medium", "script": "printf server"},
        ], "links": [{"source": "sender", "target": "receiver", "protocol": "tcp", "port": 8080}]}

    def frozen_request(self):
        plan = contract.json_bytes(self.plan)
        protocol = contract.json_bytes({"version": "jumpserve-experiment-protocol-v1", "paper_sha256": self.paper,
                                        "experiments": [{"id": "live", "mode": "reproduction", "aws_testbed": contract.digest(plan)}]})
        return contract.request_bytes(protocol, "live", plan), protocol

    def test_only_the_frozen_plan_for_the_assessed_paper_can_request_a_lease(self):
        request, protocol = self.frozen_request()
        self.assertEqual(contract.read_request(request, protocol, self.paper)[1], self.plan)
        with self.assertRaisesRegex(ValueError, "another paper"):
            contract.read_request(request, protocol, "d" * 64)
        with self.assertRaisesRegex(ValueError, "checkpointed protocol"):
            contract.read_request(request, protocol + b"\n", self.paper)
        with self.assertRaisesRegex(ValueError, "checkpointed protocol"):
            contract.read_request(request + b"\n", protocol, self.paper)
        self.plan["links"][0]["target"] = "external"
        with self.assertRaisesRegex(ValueError, "leased peers"):
            self.frozen_request()

    def test_opted_in_regions_and_endpoint_availability_are_verified(self):
        def call(region, service, operation, **params):
            self.assertEqual(service, "ec2")
            if operation == "describe-regions":
                self.assertEqual(params, {"AllRegions": True})
                return {"Regions": [{"RegionName": "ap-southeast-2", "OptInStatus": "opt-in-not-required"},
                                    {"RegionName": "eu-central-2", "OptInStatus": "opted-in"}]}
            if operation == "describe-availability-zones":
                return {"AvailabilityZones": [{"ZoneName": region + "b"}]}
            self.assertEqual(operation, "describe-instance-type-offerings")
            self.assertEqual(params["LocationType"], "availability-zone")
            return {"InstanceTypeOfferings": [{"Location": region + "b", "InstanceType": params["Filters"][0]["Values"][0]}]}

        with patch.object(broker.aws, "verify_account"), patch.object(broker, "call", side_effect=call):
            self.assertEqual(broker.check_regions(self.plan["nodes"]), {"sender": "ap-southeast-2b", "receiver": "eu-central-2b"})
            self.plan["nodes"][1]["region"] = "ap-southeast-4"
            with self.assertRaisesRegex(ValueError, "unavailable to the JumpServe account"):
                broker.check_regions(self.plan["nodes"])

    def test_template_and_peer_links_allow_only_coordinator_and_leased_addresses(self):
        template = broker.node_template(self.plan["nodes"][0], "ap-southeast-2b", "3.5.1.2", "ssh-ed25519 fixture")
        resources = template["Resources"]
        self.assertFalse(resources["Vpc"]["Properties"]["EnableDnsSupport"])
        self.assertEqual(template["Parameters"]["Zone"]["Default"], "ap-southeast-2b")
        self.assertNotIn("IamInstanceProfile", resources["Node"]["Properties"])
        self.assertNotIn("0.0.0.0/0", json.dumps(resources["PeerSecurity"]))
        self.assertEqual(resources["PeerSecurity"]["Properties"]["SecurityGroupIngress"][0]["CidrIp"], "3.5.1.2/32")
        endpoints = {"sender": {"address": "3.5.1.3", "security_group": "sg-a1", "region": "ap-southeast-2"},
                     "receiver": {"address": "3.5.1.4", "security_group": "sg-b2", "region": "eu-central-2"}}
        with patch.object(broker, "call") as aws:
            broker.configure_links(endpoints, self.plan["links"])
        for request, direction, region, group, cidr in zip(aws.call_args_list, ["egress", "ingress"],
                                                            ["ap-southeast-2", "eu-central-2"],
                                                            ["sg-a1", "sg-b2"], ["3.5.1.4/32", "3.5.1.3/32"]):
            self.assertEqual(request.args, (region, "ec2", f"authorize-security-group-{direction}"))
            self.assertEqual(request.kwargs["GroupId"], group)
            permission, = request.kwargs["IpPermissions"]
            self.assertEqual(permission, {"IpProtocol": "tcp", "FromPort": 8080, "ToPort": 8080,
                                          "IpRanges": [{"CidrIp": cidr}]})

    def test_frozen_request_provisions_a_stack_for_each_region_and_returns_cleanup_evidence(self):
        request, protocol = self.frozen_request()
        (self.directory / "request.json").write_bytes(request)
        (self.directory / "protocol.json").write_bytes(protocol)
        assessment = str(uuid4())

        def lease(args, directory):
            self.assertEqual(args.assessment_id, assessment)
            self.assertEqual(args.scope, broker.aws.HOSTED_SCOPE)
            self.assertEqual([item.split("=")[0] for item in args.stack], ["ap-southeast-2", "eu-central-2"])
            self.assertLessEqual(args.ttl_minutes, 10)
            self.assertEqual(json.loads((self.directory / "receiver.template.json").read_bytes())
                             ["Parameters"]["Zone"]["Default"], "eu-central-2b")
            directory.mkdir()
            (directory / "state.json").write_bytes(contract.json_bytes({"stacks": [{"cleaned": True}, {"cleaned": True}]}))
            (self.directory / "workloads.json").write_bytes(contract.json_bytes([{"exit_code": 0}]))
            return 0

        with patch.object(broker, "check_regions", return_value={"sender": "ap-southeast-2b", "receiver": "eu-central-2b"}), \
                patch.object(broker, "coordinator_ipv4", return_value="3.5.1.2"), \
                patch.object(broker, "configure_profile"), patch.object(broker.aws, "run", side_effect=lease):
            broker.execute(self.directory, assessment, self.paper, time.time() + 650, recover=False)
        receipt = json.loads((self.directory / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "completed")
        self.assertEqual(receipt["cleanup"], "verified")
        self.assertEqual(receipt["request_id"], contract.digest(request))
        self.assertEqual(receipt["assessment_id"], assessment)

    def managed_fixture(self):
        account = "123456789012"
        self.plan = {
            "version": contract.RUNBOOK_VERSION, "lease_minutes": 10, "region": "us-west-2",
            "capability": "S3RoundTrip", "revision": "2", "document_sha256": "e" * 64,
            "inputs": {"InputBytes": "4096"},
        }
        entry = {key: self.plan[key] for key in ("capability", "revision", "document_sha256")}
        entry.update(regions=["us-west-2"], inputs=["InputBytes"], services=["s3"])
        request, protocol = self.frozen_request()
        (self.directory / "request.json").write_bytes(request)
        (self.directory / "protocol.json").write_bytes(protocol)
        return account, entry, contract.digest(request)

    def test_managed_experiment_runs_a_frozen_document_and_preserves_raw_observations(self):
        account, entry, request_id = self.managed_fixture()
        runbooks = broker.runbooks
        document = runbooks.DOCUMENT_PREFIX + entry["capability"]
        execution = str(uuid4())
        assessment = str(uuid4())
        calls = []

        def ssm(region, operation, **params):
            calls.append(operation)
            self.assertEqual(region, "us-west-2")
            if operation == "describe-document":
                self.assertEqual(params, {"Name": document, "DocumentVersion": "2"})
                return {"Document": {"Name": document, "Owner": account, "DocumentVersion": "2",
                                     "DocumentType": "Automation", "Status": "Active",
                                     "HashType": "Sha256", "Hash": entry["document_sha256"]}}
            if operation == "start-automation-execution":
                self.assertEqual(params["DocumentName"], document)
                self.assertEqual(params["DocumentVersion"], "2")
                self.assertEqual(params["Parameters"]["JumpServeAssessment"], [assessment])
                self.assertEqual(params["Parameters"]["JumpServeRequest"], [request_id])
                self.assertEqual(params["Parameters"]["InputBytes"], ["4096"])
                self.assertNotIn("AutomationAssumeRole", params["Parameters"])
                self.assertTrue((self.directory / "lease" / "state.json").is_file())
                return {"AutomationExecutionId": execution}
            self.assertEqual(operation, "get-automation-execution")
            self.assertEqual(params, {"AutomationExecutionId": execution})
            return {"AutomationExecution": {
                "AutomationExecutionId": execution, "DocumentName": document, "DocumentVersion": "2",
                "Parameters": {"JumpServeRequest": [request_id]}, "AutomationExecutionStatus": "Success",
                "Outputs": {"Observe.PutMilliseconds": ["0.000000"], "Cleanup.Verified": ["true"], "Internal": ["omit"]},
            }}

        with patch.object(runbooks, "load_catalog", return_value=(account, [entry])), \
                patch.object(runbooks, "configure_profile"), patch.object(runbooks, "ssm", side_effect=ssm):
            broker.execute(self.directory, assessment, self.paper, time.time() + 650, recover=False)
            broker.execute(self.directory, assessment, self.paper, time.time() + 650, recover=True)

        receipt = json.loads((self.directory / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "completed")
        self.assertEqual(receipt["cleanup"], "verified")
        self.assertEqual(receipt["workloads"][0]["observations"], {"Observe.PutMilliseconds": ["0.000000"]})
        self.assertEqual(calls, ["describe-document", "start-automation-execution",
                                 "get-automation-execution", "get-automation-execution"])

    def test_managed_experiments_cannot_choose_a_role_or_change_the_registered_revision(self):
        account, entry, _ = self.managed_fixture()
        self.plan["inputs"]["AutomationAssumeRole"] = "arbitrary"
        with self.assertRaisesRegex(ValueError, "bounded string inputs"):
            self.frozen_request()
        with patch.object(broker.runbooks, "load_catalog", return_value=(account, [{**entry, "revision": "3"}])), \
                patch.object(broker.runbooks, "configure_profile") as profile:
            broker.execute(self.directory, str(uuid4()), self.paper, time.time() + 650, recover=False)
            profile.assert_not_called()
        receipt = json.loads((self.directory / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "blocked")
        self.assertEqual(receipt["cleanup"], "no_lease")

    def test_managed_requests_verify_a_fresh_named_role_session(self):
        runbooks = broker.runbooks
        account = "123456789012"
        sessions = []

        def identity(profile, region, service, operation):
            self.assertEqual((profile, region, service, operation), (runbooks.PROFILE, "us-west-2", "sts", "get-caller-identity"))
            options = ConfigParser()
            options.read(os.environ["AWS_CONFIG_FILE"])
            session = options[f"profile {profile}"]["role_session_name"]
            sessions.append(session)
            return {"Account": account, "Arn": f"arn:aws:sts::{account}:assumed-role/{runbooks.ROLE}/{session}"}

        with patch.dict(os.environ), patch.object(broker.aws, "aws", side_effect=identity):
            runbooks.configure_profile(self.directory, account, "us-west-2")
            runbooks.configure_profile(self.directory, account, "us-west-2")
        self.assertEqual(len(set(sessions)), 2)

    def test_managed_recovery_cancels_a_running_execution_without_replaying_it(self):
        account, entry, request_id = self.managed_fixture()
        document = broker.runbooks.DOCUMENT_PREFIX + entry["capability"]
        execution = str(uuid4())
        lease = self.directory / "lease"
        lease.mkdir()
        (lease / "state.json").write_bytes(contract.json_bytes({
            "account": account, "request": request_id, "region": "us-west-2", "document": document,
            "revision": "2", "execution": execution,
        }))
        result = {"AutomationExecution": {
            "AutomationExecutionId": execution, "DocumentName": document, "DocumentVersion": "2",
            "Parameters": {"JumpServeRequest": [request_id]}, "AutomationExecutionStatus": "InProgress",
        }}
        with patch.object(broker.runbooks, "load_catalog", return_value=(account, [entry])), \
                patch.object(broker.runbooks, "configure_profile"), \
                patch.object(broker.runbooks, "ssm", return_value=result) as ssm:
            broker.execute(self.directory, str(uuid4()), self.paper, time.time() + 650, recover=True)
        self.assertEqual([call.args[1] for call in ssm.call_args_list],
                         ["get-automation-execution", "stop-automation-execution"])
        receipt = json.loads((self.directory / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "incomplete")
        self.assertEqual(receipt["cleanup"], "pending")

    def test_raw_streams_keep_their_bytes_and_an_overrun_is_explicit(self):
        code = "import sys; sys.stdout.buffer.write(b'hello\\x00'); sys.stderr.buffer.write(b'info')"
        outcome = broker.capture([sys.executable, "-c", code], b"", 5)
        self.assertEqual(outcome["exit_code"], 0)
        self.assertEqual(outcome["stdout"]["sha256"], contract.digest(b"hello\x00"))
        self.assertEqual(outcome["stderr"]["sha256"], contract.digest(b"info"))
        with patch.object(broker, "CAPTURE_LIMIT", 1):
            self.assertEqual(broker.capture([sys.executable, "-c", code], b"", 5)["reason"], "output_limit")

    def test_worker_exchange_reuses_the_private_coordinator_receipt_without_another_launch(self):
        request, protocol = self.frozen_request()
        request_id = contract.digest(request)
        stage = self.directory / "ec2-generator"
        stage.mkdir()
        exchange = launcher.HostedAwsExchange([], stage, {"assessment": str(uuid4()),
                                                           "paper_sha256": self.paper,
                                                           "assessment_deadline": int(time.time() * 1000) + 600_000},
                                               lambda: 60)
        offered = contract.json_bytes({"request": base64.b64encode(request).decode(),
                                       "protocol": base64.b64encode(protocol).decode()})
        writes = []

        def transfer(operation, requested=None, data=None):
            if operation == "list":
                return contract.json_bytes([request_id])
            self.assertEqual(requested, request_id)
            if operation == "read":
                return offered
            writes.append(json.loads(data))

        process = Mock()
        process.poll.side_effect = [None, 0]
        directory = exchange.journal / request_id
        with patch.object(exchange, "transfer", side_effect=transfer), patch.object(launcher.subprocess, "Popen", return_value=process) as start:
            exchange.poll()
            exchange.poll()
            self.assertEqual(start.call_count, 1)
            self.assertEqual((directory / "request.json").read_bytes(), request)
            receipt = {"request_id": request_id, "status": "completed", "cleanup": "verified"}
            contract.atomic_write(directory / "receipt.json", contract.json_bytes(receipt))
            exchange.poll()
            exchange.poll()
            self.assertEqual(writes, [receipt, receipt])
            self.assertEqual(start.call_count, 1)

    def test_approved_extension_reopens_only_requests_that_never_leased_resources(self):
        request, protocol = self.frozen_request()
        request_id = contract.digest(request)
        stage = self.directory / "ec2-generator"
        stage.mkdir()
        old_deadline = int(time.time() * 1000)
        config = {"assessment": str(uuid4()), "paper_sha256": self.paper,
                  "assessment_deadline": old_deadline + 600_000, "extension_budget": 70}
        exchange = launcher.HostedAwsExchange([], stage, config, lambda: 60)
        directory = exchange.journal / request_id
        directory.mkdir()
        (directory / "request.json").write_bytes(request)
        (directory / "protocol.json").write_bytes(protocol)
        receipt = {"request_id": request_id, "assessment_id": config["assessment"], "status": "blocked", "cleanup": "no_lease",
                   "deferred_deadline_ms": old_deadline}
        contract.atomic_write(directory / "receipt.json", contract.json_bytes(receipt))

        with patch.object(exchange, "transfer") as transfer, patch.object(launcher.subprocess, "Popen") as start:
            config.pop("extension_budget")
            exchange.reopen_deferred_requests()
            exchange.start(request_id)
            transfer.assert_called_once_with("write", request_id, contract.json_bytes(receipt))
            start.assert_not_called()
            transfer.reset_mock()

            config["extension_budget"] = 70
            lease = directory / "lease"
            lease.mkdir()
            exchange.reopen_deferred_requests()
            exchange.start(request_id)
            transfer.assert_called_once_with("write", request_id, contract.json_bytes(receipt))
            start.assert_not_called()
            transfer.reset_mock()
            lease.rmdir()

            exchange.reopen_deferred_requests()
            transfer.assert_called_once_with("reopen", request_id, request)
            exchange.start(request_id)
            self.assertEqual(start.call_args.args[0][3], "execute")
            self.assertEqual((directory / f"deferred-{old_deadline}.json").read_bytes(), contract.json_bytes(receipt))


if __name__ == "__main__":
    unittest.main()
