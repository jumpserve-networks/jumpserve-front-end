"""Check the EC2 batch template and transfer boundaries without AWS calls."""

import importlib.util
import json
import os
import socket
import subprocess
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("ec2_batch", ROOT / "scripts/jumpserve-synthetic-ec2.py")
batch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(batch)
TRAINING_SPEC = importlib.util.spec_from_file_location("training_batch", ROOT / "scripts/run-jumpserve-training-batch.py")
training = importlib.util.module_from_spec(TRAINING_SPEC)
TRAINING_SPEC.loader.exec_module(training)


def archive_stream(name, data=b"sample", kind=tarfile.REGTYPE):
    stream = BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as archive:
        entry = tarfile.TarInfo(name)
        entry.type = kind
        if kind == tarfile.REGTYPE:
            entry.size = len(data)
            archive.addfile(entry, BytesIO(data))
        else:
            entry.linkname = "/etc/passwd"
            archive.addfile(entry)
    stream.seek(0)
    return stream


class Ec2BatchTest(unittest.TestCase):
    def test_only_uploaded_evidence_survives_worker_termination(self):
        session = "vol-" + "a" * 17
        previous = "vol-" + "b" * 17
        assessment = "ea25695e-54cd-4939-9fb2-74b47c5966f3"
        settings = ("ssh-ed25519 public-fixture", "JumpServeExperimentWorkload-SSM", "t3.medium", session, "us-east-1a")
        worker = batch.template(*settings, checkpoint_assessment=assessment)["Resources"]["Worker"]["Properties"]
        root, evidence = worker["BlockDeviceMappings"]
        self.assertTrue(root["Ebs"]["DeleteOnTermination"])
        self.assertTrue(evidence["Ebs"]["Encrypted"])
        self.assertFalse(evidence["Ebs"]["DeleteOnTermination"])
        # The deployed worker role allows encrypted launch volumes up to 20 GiB.
        self.assertEqual(evidence["Ebs"]["VolumeSize"], 20)
        self.assertEqual(worker["Volumes"], [{"Device": "/dev/sdf", "VolumeId": session}])
        resumed = batch.template(*settings, checkpoint_assessment=assessment, retained_volume=previous)
        resumed = resumed["Resources"]["Worker"]["Properties"]
        self.assertEqual(resumed["BlockDeviceMappings"], [root])
        self.assertEqual(resumed["Volumes"][1], {"Device": batch.EVIDENCE_DEVICE, "VolumeId": previous})

    def test_worker_progress_probe_reads_new_bytes_only_and_keeps_the_exit_status(self):
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            (stage / "worker.activity").write_bytes(b"old\nnew\n")
            (stage / "worker.status").write_text("0\n")
            with patch.object(batch, "REMOTE", directory):
                self.assertEqual(batch.capture_worker_activity(["/bin/sh", "-c"], 4, 5), (0, False, b"new\n"))

    def test_detached_worker_keeps_its_offset_across_short_ssh_failures(self):
        activity = BytesIO()
        with patch.object(batch, "ssh_command", return_value=0) as start, \
                patch.object(batch, "capture_worker_activity", side_effect=[
                    (None, False, b"first\n"), subprocess.TimeoutExpired("ssh", 25),
                    (0, True, b"second\n"), (0, False, b"last\n"),
                ]) as read, patch.object(batch.time, "sleep"):
            self.assertEqual(batch.run_detached_worker(["ssh", "worker"], "fixture-command", activity, lambda: 172800), 0)
        start.assert_called_once()
        self.assertIn("RuntimeMaxSec=172800", start.call_args.args[1])
        self.assertEqual([call.args[1:] for call in read.call_args_list], [(0, 25), (6, 25), (6, 25), (13, 25)])
        self.assertEqual(activity.getvalue(), b"first\nsecond\nlast\n")

    def test_ssh_terminal_frames_bypass_the_activity_log(self):
        activity = BytesIO()
        coordinator = BytesIO()
        frame = b'JUMPSERVE_TERMINAL\t{"stream":"stderr","text":"fixture stderr"}\n'
        milestone = b'{"kind":"codex_started"}\n'
        # Use a local subprocess to exercise the streamed stdout reader.
        with patch.object(batch.sys, "stdout") as output:
            output.buffer = coordinator
            command = f"import sys; sys.stdout.buffer.write({(frame + milestone)!r})"
            self.assertEqual(batch.ssh_stream_terminal([batch.sys.executable, "-c"], command, 5, activity), 0)
        self.assertEqual(coordinator.getvalue(), frame)
        self.assertEqual(activity.getvalue(), milestone)

    def test_one_worker_with_no_ingress_and_a_disposable_disk(self):
        template = batch.template("ssh-ed25519 public-fixture", "JumpServeExperimentWorkload-SSM", "t3.medium")
        resources = template["Resources"]
        instances = [resource for resource in resources.values() if resource["Type"] == "AWS::EC2::Instance"]
        worker, = instances
        self.assertNotIn("SecurityGroupIngress", resources["WorkerSecurity"]["Properties"])
        props = worker["Properties"]
        self.assertEqual(props["MetadataOptions"]["HttpTokens"], "required")
        self.assertEqual(props["MetadataOptions"]["HttpPutResponseHopLimit"], 1)
        volume = props["BlockDeviceMappings"][0]["Ebs"]
        self.assertTrue(volume["Encrypted"])
        self.assertTrue(volume["DeleteOnTermination"])
        self.assertNotIn("WorkerKey", resources)
        self.assertIn("ssh-ed25519 public-fixture", props["UserData"]["Fn::Base64"])
        self.assertIn({"Key": "JumpServeBatchWorker", "Value": "true"}, props["Tags"])

    def test_worker_uses_existing_volume_only_in_its_availability_zone(self):
        resources = batch.template("ssh-ed25519 fixture", "JumpServeExperimentWorkload-SSM", "t3.medium",
                                   "vol-0123456789abcdef0", "us-east-1a")["Resources"]
        self.assertEqual(resources["Subnet"]["Properties"]["AvailabilityZone"], "us-east-1a")
        self.assertEqual(resources["Worker"]["Properties"]["Volumes"], [
            {"Device": "/dev/sdf", "VolumeId": "vol-0123456789abcdef0"},
        ])
        self.assertFalse(any(resource["Type"] == "AWS::EC2::Volume" for resource in resources.values()))

    def test_parallel_worker_uses_the_dedicated_subnet_and_deletes_only_its_own_resources(self):
        subnet = "subnet-0123456789abcdef0"
        group = "sg-0123456789abcdef0"
        volume = "vol-0123456789abcdef0"
        resources = batch.template("ssh-ed25519 fixture", "JumpServeExperimentWorkload-SSM", "t3.medium",
                                   volume, "us-east-1a", subnet, group)["Resources"]
        self.assertEqual(list(resources), ["Worker"])
        worker = resources["Worker"]
        self.assertNotIn("DependsOn", worker)
        interface, = worker["Properties"]["NetworkInterfaces"]
        self.assertEqual(interface["SubnetId"], subnet)
        self.assertEqual(interface["GroupSet"], [group])
        self.assertEqual(worker["Properties"]["Volumes"], [{"Device": "/dev/sdf", "VolumeId": volume}])

    def test_accelerated_testbed_uses_a_tagged_launch_template_and_private_device(self):
        resources = batch.template("ssh-ed25519 fixture", "JumpServeExperimentWorkload-SSM", "c8i.large",
                                   "vol-0123456789abcdef0", "us-east-1a",
                                   "subnet-0123456789abcdef0", "sg-0123456789abcdef0")["Resources"]
        launch = resources["AcceleratedWorker"]["Properties"]
        self.assertEqual(launch["LaunchTemplateData"]["CpuOptions"], {"NestedVirtualization": "enabled"})
        self.assertIn({"Key": "JumpServeBatchWorker", "Value": "true"}, launch["TagSpecifications"][0]["Tags"])
        worker = resources["Worker"]["Properties"]
        self.assertEqual(worker["LaunchTemplate"]["LaunchTemplateId"], {"Ref": "AcceleratedWorker"})
        self.assertIn("chmod 660 /dev/kvm", worker["UserData"]["Fn::Base64"])
        self.assertEqual(worker["MetadataOptions"]["HttpPutResponseHopLimit"], 1)

    def test_transfer_accepts_only_regular_files_in_the_requested_stage(self):
        with tempfile.TemporaryDirectory() as directory:
            staging = Path(directory)
            path = "case/generator/evidence/trace.csv"
            batch.extract_outputs(archive_stream(path), staging, "generator")
            self.assertEqual((staging / path).read_bytes(), b"sample")
            for name, kind in (("../outside", tarfile.REGTYPE), ("case/answer-key.json", tarfile.REGTYPE),
                               ("case/verifier/scorecard.json", tarfile.REGTYPE),
                               ("case/generator/link", tarfile.SYMTYPE), ("case/generator/link", tarfile.LNKTYPE)):
                with self.subTest(name=name, kind=kind), self.assertRaisesRegex(ValueError, "unsafe stage artifact"):
                    batch.extract_outputs(archive_stream(name, kind=kind), staging, "generator")

    def test_output_collection_preserves_evidence_alongside_runtime_files(self):
        with tempfile.TemporaryDirectory() as directory:
            staging = Path(directory)
            generator = staging / "case" / "generator"
            generator.mkdir(parents=True)
            (generator / "trace.csv").write_bytes(b"observed data")
            os.link(generator / "trace.csv", generator / "trace-copy.csv")
            (generator / "link").symlink_to(staging / "private.txt")
            os.mkfifo(generator / "control-pipe")
            (staging / "private.txt").write_bytes(b"outside requested outputs")
            (staging / "case" / "preflight.json").write_bytes(b"{}")
            with socket.socket(socket.AF_UNIX) as control:
                control.bind(str(generator / "socket"))
                result = subprocess.run([batch.sys.executable, "-B", str(ROOT / "scripts/jumpserve-collect-worker-output.py"),
                                         "generator", "1024", "20"], cwd=staging, check=True, capture_output=True)
            output = staging / "returned"
            output.mkdir()
            batch.extract_outputs(BytesIO(result.stdout), output, "generator")
            transferred = output / "case" / "generator"
            self.assertEqual(sorted(path.name for path in transferred.iterdir()), ["trace-copy.csv", "trace.csv"])
            self.assertEqual((transferred / "trace.csv").read_bytes(), b"observed data")
            self.assertEqual((transferred / "trace-copy.csv").read_bytes(), b"observed data")
            self.assertFalse((output / "case" / "preflight.json").exists())

    def test_chatgpt_runs_codex_on_the_controller_and_sends_no_auth_to_ssh(self):
        launches = []
        endpoint = {"name": "jumpserve-batch-00000000-0000-4000-8000-000000000000-executor", "port": 30123}

        @contextmanager
        def capture(argv, **options):
            launches.append((argv, options))

            class Child:
                returncode = 0

                def communicate(child, input=None, timeout=None):
                    if argv[0] == "ssh":
                        self.assertIsNone(input)
                        return json.dumps(endpoint).encode(), None
                    self.assertEqual(input, b"fixture prompt")
                    return None, None

            yield Child()

        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            (stage / "session.json").write_text(json.dumps({"command": ["codex", "exec"],
                "prompt": "fixture prompt", "timeoutMs": 1000}))
            with patch.object(batch, "process_group", capture), patch.object(batch, "wait_for_forward"), \
                    patch.object(batch.socket, "socket") as socket, \
                    patch.object(batch, "ssh_command", return_value=0) as stop, \
                    patch.dict(os.environ, {"CODEX_HOME": "/fixture/local-codex", "CODEX_API_KEY": "fixture-key",
                                            "CODEX_ACCESS_TOKEN": "fixture-access-token"}):
                socket.return_value.__enter__.return_value.getsockname.return_value = ("127.0.0.1", 40123)
                self.assertEqual(batch.run_chatgpt_stage(["ssh", "lease"], "docker build", stage, "verifier", lambda: 30), 0)
        setup, tunnel, codex = launches
        self.assertEqual(setup[1]["stdin"], subprocess.DEVNULL)
        self.assertEqual(tunnel[1]["stdin"], subprocess.DEVNULL)
        self.assertIn("--serve", setup[0][-1])
        self.assertIn("-L", tunnel[0])
        self.assertRegex(tunnel[0][tunnel[0].index("-L") + 1], r"^127\.0\.0\.1:\d+:127\.0\.0\.1:30123$")
        self.assertIn('forced_login_method="chatgpt"', codex[0])
        self.assertIn("--output-last-message", codex[0])
        self.assertEqual(codex[1]["env"]["CODEX_HOME"], "/fixture/local-codex")
        self.assertNotIn("CODEX_API_KEY", codex[1]["env"])
        self.assertNotIn("CODEX_ACCESS_TOKEN", codex[1]["env"])
        stop.assert_called_once_with(["ssh", "lease"], f'docker rm -f {endpoint["name"]}', 20)

    def test_chatgpt_generator_prompt_reports_the_effective_session_deadline(self):
        now = batch.datetime(2026, 11, 28, 22, 0, tzinfo=batch.timezone.utc)
        endpoint = {"name": "jumpserve-batch-00000000-0000-4000-8000-000000000000-executor", "port": 30123}
        messages = []

        @contextmanager
        def capture(argv, **_options):
            class Child:
                returncode = 0

                def communicate(child, input=None, timeout=None):
                    if argv[0] == "ssh":
                        return json.dumps(endpoint).encode(), None
                    messages.append((input.decode(), timeout))
                    return None, None

            yield Child()

        for lease_seconds, expected_timeout in ((30, 30), (100, 60)):
            with self.subTest(lease_seconds=lease_seconds), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory)
                (stage / "session.json").write_text(json.dumps({
                    "command": ["codex", "exec"], "prompt": "fixture prompt", "timeoutMs": 60_000,
                }))
                with patch.object(batch, "process_group", capture), patch.object(batch, "wait_for_forward"), \
                        patch.object(batch.socket, "socket") as socket, \
                        patch.object(batch, "ssh_command", return_value=0), patch.object(batch, "datetime") as clock:
                    socket.return_value.__enter__.return_value.getsockname.return_value = ("127.0.0.1", 40123)
                    clock.now.return_value = now
                    result = batch.run_chatgpt_stage(["ssh", "lease"], "docker build", stage, "generator",
                                                     lambda: lease_seconds)
                prompt, timeout = messages[-1]
                deadline = now + batch.timedelta(seconds=expected_timeout)
                self.assertEqual(result, 0)
                self.assertEqual(timeout, expected_timeout)
                self.assertTrue(prompt.startswith("fixture prompt\n"))
                self.assertIn(deadline.isoformat(timespec="seconds"), prompt)


class TrainingBatchTest(unittest.TestCase):
    batch_id = "12"
    assessment_id = "91169871-14c2-4bde-a0a5-50bf78403d86"

    def test_activity_publication_reads_bounded_safe_events_without_rewriting_unchanged_activity(self):
        at = "2026-11-01T00:00:00Z"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stage = root / "JSB-E01" / "ec2-generator"
            stage.mkdir(parents=True)
            data = stage / "activity.jsonl"
            data.write_text("\n".join(
                [json.dumps({"at": at, "kind": "turn_started"})] * 65 + [
                    json.dumps({"at": at, "kind": "command_completed", "program": "curl",
                                "exitCode": 0, "output": "fixture-private"}),
                    json.dumps({"at": at, "kind": "agent_message", "text": "fixture-private"}),
                    '{"kind":"partial"',
                ]
            ))
            state = {"cases": [{"paper_id": "JSB-E01"}]}
            previous = {}
            with patch.object(training, "publish", return_value=True) as publish:
                training.publish_activity("fixture", self.batch_id, root, root, state, previous)
                training.publish_activity("fixture", self.batch_id, root, root, state, previous)
            publish.assert_called_once()
            self.assertEqual(publish.call_args.kwargs["paper_id"], "JSB-E01")
            captured = publish.call_args.args[3]["generator"]
            self.assertEqual(len(captured), training.ACTIVITY_SCHEMA["maxEvents"])
            self.assertEqual(captured[-1], {"at": at, "kind": "command_completed", "program": "curl", "exitCode": 0})
            self.assertNotIn("fixture-private", json.dumps(captured))

    def test_supervisor_reports_a_stopped_journal_without_private_artifacts(self):
        state = {
            "status": "stopped",
            "runtime": {"skill_snapshot": "/private/fixture", "training_set": "training-set-2"},
            "started_at": "2026-11-01T00:00:00Z",
            "finished_at": "2026-11-01T01:00:00Z",
            "guidance": {"generator": {"version_number": 4, "sha256": "private"}, "verifier": {"version_number": 2}},
            "stop": {"phase": "verifying", "reason": "private error"},
            "cases": [{"paper_id": "paper-1", "pdf": "paper.pdf", "status": "stopped", "answer_key_sha256": "private",
                       "score": {"earned": 9, "rubric_maximum": 10},
                       "steps": {"generator": {"status": "completed", "durationMs": 1234,
                                               "startedAt": "2026-11-01T00:00:01.234Z", "internal": "private"},
                                 "verifier": {"status": "completed", "durationMs": 100, "startedAt": "private"}},
                       "database": {"assessment_id": self.assessment_id, "generator_result_id": "private"}},
                      {"paper_id": "paper-2", "pdf": "other.pdf", "status": "interrupted"},
                      {"paper_id": "paper-3", "pdf": "invalid.pdf", "status": "generation_error", "generation_error": "private"}],
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "batch.json").write_text(json.dumps(state))
            def download(command, **_kwargs):
                self.assertIn("get-object", command)
                self.assertIn(f"requests/{self.batch_id}.json", command)
                Path(command[-1]).write_text('{"trainingSet":"training-set-2"}')

            with patch.object(training, "publish") as publish, patch.object(training.signal, "signal"), \
                    patch.object(training.subprocess, "run", side_effect=download), \
                    patch.object(training.subprocess, "Popen") as popen, patch.dict(os.environ, {
                        "JUMPSERVE_WORKER_AUTH_VOLUMES": "fixture-volume-1,fixture-volume-2",
                        "JUMPSERVE_WORKER_ZONE": "us-east-1a",
                        "JUMPSERVE_WORKER_SUBNET_ID": "fixture-subnet", "JUMPSERVE_WORKER_SECURITY_GROUP_ID": "fixture-group",
                    }):
                popen.return_value.poll.return_value = 1
                popen.return_value.returncode = 1
                self.assertEqual(training.supervise("fixture-bucket", self.batch_id, path, path), 1)
                self.assertEqual(popen.call_args.args[0][0], "node")
                self.assertTrue(popen.call_args.args[0][4].endswith("/run-jumpserve-synthetic-batch.mjs"))
                self.assertEqual(popen.call_args.args[0][5:9], [
                    "--worker-auth-volume", "fixture-volume-1", "--worker-auth-volume", "fixture-volume-2",
                ])
                self.assertIn("fixture-subnet", popen.call_args.args[0])
                self.assertIn("--parallel", popen.call_args.args[0])
                self.assertEqual(popen.call_args.args[0][-4:], ["--training-set", "training-set-2", "--output", str(path)])
        snapshots = [call.args[3] for call in publish.call_args_list]
        self.assertEqual([value["status"] for value in snapshots], ["preparing", "stopped"])
        self.assertEqual(snapshots[-1]["trainingSet"], "training-set-2")
        self.assertEqual(snapshots[-1]["stopPhase"], "verifying")
        self.assertEqual(snapshots[-1]["papers"][0]["score"], {"earned": 9, "maximum": 10})
        self.assertEqual(snapshots[-1]["papers"][0]["assessmentId"], self.assessment_id)
        self.assertEqual(snapshots[-1]["papers"][0]["steps"], {
            "generator": {"status": "completed", "durationMs": 1234, "startedAt": "2026-11-01T00:00:01.234Z"},
            "verifier": {"status": "completed", "durationMs": 100},
        })
        self.assertEqual(snapshots[-1]["papers"][1]["status"], "interrupted")
        self.assertEqual(snapshots[-1]["papers"][2]["status"], "generation_error")
        self.assertNotIn("private", json.dumps(snapshots))

    def test_training_set_request_defaults_only_when_the_field_is_absent(self):
        with tempfile.TemporaryDirectory() as directory:
            def download(command, **_kwargs):
                Path(command[-1]).write_text(body)

            with patch.object(training.subprocess, "run", side_effect=download):
                body = '{"dispatch":"requested"}'
                self.assertEqual(training.requested_training_set("fixture-bucket", self.batch_id, directory), "training-set-1")
                for training_set in ("training-set-2", "training-set-3", "training-set-4"):
                    body = json.dumps({"trainingSet": training_set})
                    with self.subTest(training_set=training_set):
                        self.assertEqual(
                            training.requested_training_set("fixture-bucket", self.batch_id, directory),
                            training_set,
                        )
                for body in ('null', '{"trainingSet":null}', '{"trainingSet":"../other"}', ' ' * 4097):
                    with self.subTest(request=body[:80]), self.assertRaises(ValueError):
                        training.requested_training_set("fixture-bucket", self.batch_id, directory)

    def test_active_run_and_redelivery_cannot_start_another_batch(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "JUMPSERVE_RUNS_DIRECTORY": directory, "JUMPSERVE_TRAINING_BATCH_BUCKET": "fixture-bucket",
        }), patch.object(training.sys, "argv", ["training", self.batch_id]), \
                patch.object(training, "supervise") as supervise, patch.object(training, "publish") as publish:
            with (Path(directory) / "batch.lock").open("ab") as lock:
                training.fcntl.flock(lock, training.fcntl.LOCK_EX | training.fcntl.LOCK_NB)
                self.assertEqual(training.main(), 0)
            self.assertEqual(training.main(), 0)
            supervise.assert_not_called()
            self.assertEqual(publish.call_count, 1)
            self.assertEqual(publish.call_args.args[3]["status"], "busy")

    def test_completed_batch_with_lower_scores_is_terminal(self):
        result = training.snapshot({
            "status": "completed",
            "cases": [{"paper_id": "paper-1", "pdf": "paper.pdf", "status": "completed",
                       "score": {"earned": 9, "rubric_maximum": 10}}],
        }, "failed")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["papers"][0]["status"], "completed")
        self.assertEqual(result["papers"][0]["score"], {"earned": 9, "maximum": 10})


if __name__ == "__main__":
    unittest.main()
