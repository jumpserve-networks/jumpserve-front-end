"""Exercise durable recovery with an interrupted campaign and private storage fixtures."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("assessment_checkpoint", ROOT / "scripts/jumpserve-assessment-checkpoint.py")
checkpoint = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checkpoint)
sys.path.insert(0, str(ROOT / "skills/jumpserve-paper-assessment/scripts"))
import experiment_campaign as campaign  # noqa: E402


class StorageFixture:
    def __init__(self, root):
        self.root = root
        self.available = True

    def download(self, name, target, *, missing=False):
        source = self.root / name
        if missing and not source.is_file():
            return None
        shutil.copyfile(source, target)
        return {"ETag": checkpoint.digest(source.read_bytes())}

    def write(self, name, path, checksum, *, etag=None):
        if not self.available:
            raise checkpoint.CheckpointError("Injected checkpoint storage outage.")
        source = self.root / name
        previous = checkpoint.digest(source.read_bytes()) if source.exists() else None
        if previous != etag:
            return False
        source.parent.mkdir(parents=True, exist_ok=True)
        assert checkpoint.digest(path.read_bytes()) == checksum
        shutil.copyfile(path, source)
        return {"ETag": checksum}


def pack(case, transport, baseline):
    delta = transport / "delta.tar.gz"
    with delta.open("wb") as stream:
        checkpoint.emit_delta(case, baseline, stream)
    with tempfile.TemporaryDirectory(dir=transport) as directory:
        files, requests = checkpoint.apply_delta(delta, Path(directory), baseline)
    return delta, files, requests


def commit(durable, delta, scratch, baseline, *, final=False):
    with delta.open("rb") as stream:
        transfer = checkpoint.CheckpointParts(stream, durable.store, scratch)
        files, _ = checkpoint.verify_transfer(transfer, baseline)
    durable.commit(transfer.finish() if files != baseline else [], files, scratch, final=final)


def wait_for(predicate, process):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if predicate():
            return
        if process.poll() is not None:
            raise AssertionError(f"Campaign fixture exited early: {process.communicate()}")
        time.sleep(0.03)
    raise AssertionError("Campaign fixture did not reach its checkpoint.")


class AssessmentCheckpointTest(unittest.TestCase):
    def test_coordinator_breakdown_restores_the_worker_inventory_and_fences_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            durable = checkpoint.Checkpoints(StorageFixture(base / "private-store"))
            scratch = base / "scratch"
            scratch.mkdir()
            case = base / "case"
            (case / "generator").mkdir(parents=True)
            (case / "hosted-checkpoint").mkdir()
            receipt = case / checkpoint.BREAKDOWN_RESULT
            receipt.write_text(json.dumps({"producer": "coordinator-text-v1", "step": 2, "ready": False}))
            self.assertEqual(checkpoint.read_coordinator_breakdown(durable, base / "unused", scratch),
                             {"status": "empty", "etag": None})
            checkpoint.save_coordinator_breakdown(durable, case, None, scratch)
            saved = checkpoint.read_coordinator_breakdown(durable, base / "waiting", scratch)
            self.assertEqual(saved["status"], "saved")
            receipt.write_text(json.dumps({"producer": "coordinator-text-v1", "step": 2, "ready": True}))
            paths = {name for name in checkpoint.BREAKDOWN_FILES if name != checkpoint.BREAKDOWN_RESULT}
            for name in paths:
                (case / name).write_text('[{"id":"H1"}]')
            with self.assertRaises(checkpoint.CheckpointConflict):
                checkpoint.save_coordinator_breakdown(durable, case, None, scratch)
            checkpoint.save_coordinator_breakdown(durable, case, saved["etag"], scratch)
            worker = base / "worker"
            restored = checkpoint.Checkpoints(durable.store)
            restored.load(scratch)
            restored.restore(worker, scratch)
            for name in paths:
                self.assertEqual(json.loads((worker / name).read_text()), [{"id": "H1"}])
            self.assertFalse(restored.index["final"])

    def test_kill_worker_after_acknowledged_trial_then_resume_only_interrupted_trial(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary).resolve()
            first = base / "worker" / "generator"
            control = base / "control"
            scratch = base / "coordinator"
            trace = base / "trial-invocations"
            (first / "inputs").mkdir(parents=True)
            control.mkdir()
            scratch.mkdir()
            workload = "#!/bin/sh\n"
            (first / "inputs/run.sh").write_text(workload)
            definition = {
                "id": "paired",
                "campaign": {
                    "input_directory": "inputs", "inputs": {"run.sh": hashlib.sha256(workload.encode()).hexdigest()},
                    "trials": [{"id": f"trial-{n}", "timeout_seconds": 2, "parameters": {"value": n}}
                               for n in (1, 2)],
                    "quality": [{"field": "coverage", "minimum": 1}],
                    "measurements": [{"claim_id": "delay", "metric": "Delay", "units": "ms",
                                      "field": "delay", "reduction": "median"}],
                },
            }
            (first / "experiment-protocol.json").write_text(json.dumps(definition))
            program = r"""
import json, os, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import experiment_campaign as campaign
root, control, trace = map(Path, sys.argv[2:5])
campaign.CHECKPOINT_CONTROL = control
campaign.CHECKPOINT_WORKSPACE = root
def execute(source, output, *args):
    trial = json.loads((source / 'trial.json').read_text())
    with trace.open('a') as stream:
        stream.write(trial['id'] + '\n')
    if trial['id'] == 'trial-2' and sys.argv[5] == 'interrupt':
        time.sleep(40)
    output.mkdir()
    (output / 'observations.json').write_text(json.dumps({'delay': trial['parameters']['value'], 'coverage': 1}))
    return 0
campaign.trial_process = execute
definition = json.loads((root / 'experiment-protocol.json').read_text())
result = campaign.run_campaign(root, definition, 'b' * 64, 'linux-guest', 'sha256:' + 'c' * 64, 40)
print(json.dumps(result))
"""
            skill = str(ROOT / "skills/jumpserve-paper-assessment/scripts")
            command = [sys.executable, "-B", "-c", program, skill]
            store = StorageFixture(base / "private-store")
            durable = checkpoint.Checkpoints(store)
            baseline = {}
            handled = set()
            progress_path = first / ".campaign-progress-paired.json"
            with subprocess.Popen([*command, str(first), str(control), str(trace), "interrupt"],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as worker:
                try:
                    # The frozen plan must be committed first. The completed trial is a second commit.
                    for index in range(2):
                        def pending():
                            return {(first / checkpoint.REQUESTS / name).name
                                    for name in os.listdir(first / checkpoint.REQUESTS)} - handled
                        wait_for(lambda: (first / checkpoint.REQUESTS).exists() and pending(), worker)
                        delta, files, requests = pack(first.parent, scratch, baseline)
                        if index == 1:
                            progress = json.loads(progress_path.read_text())
                            self.assertEqual((progress["state"], progress["trial"], progress["completed"]), ("saving", 1, 0))
                            store.available = False
                            with self.assertRaisesRegex(checkpoint.CheckpointError, "Injected"):
                                commit(durable, delta, scratch, baseline)
                            self.assertEqual(trace.read_text().splitlines(), ["trial-1"])
                            self.assertFalse(any((control / token).exists() for token in requests if token not in handled))
                            store.available = True
                        commit(durable, delta, scratch, baseline)
                        baseline = files
                        for token in requests:
                            (control / token).touch()
                        handled.update(requests)
                    wait_for(lambda: trace.read_text().splitlines() == ["trial-1", "trial-2"], worker)
                    progress = json.loads(progress_path.read_text())
                    self.assertEqual((progress["state"], progress["trial"], progress["completed"]), ("running", 2, 1))
                    self.assertIsNotNone(progress["last_completed_at"])
                finally:
                    worker.kill()
                    worker.wait(timeout=5)

            # Simulate losing both machines. Recovery reads only the committed object store.
            shutil.rmtree(first.parent)
            shutil.rmtree(scratch)
            scratch.mkdir()
            recovery = checkpoint.Checkpoints(store)
            recovery.load(scratch)
            second = base / "replacement"
            recovery.restore(second, scratch)
            complete = second / "generator/evidence/campaigns/paired/trial-1/completed.json"
            self.assertTrue(complete.is_file())
            self.assertFalse((second / "generator/evidence/campaigns/paired/trial-2/completed.json").exists())
            run = subprocess.run([*command, str(second / "generator"), str(base / "no-gate"), str(trace), "resume"],
                                 text=True, capture_output=True, timeout=12)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(json.loads(run.stdout)["completed_trial_ids"], ["trial-1", "trial-2"])
            self.assertEqual(trace.read_text().splitlines(), ["trial-1", "trial-2", "trial-2"])
            self.assertTrue(complete.is_file())

    def test_final_checkpoint_is_reusable_and_rejects_corruption_and_stale_writers(self):
        with tempfile.TemporaryDirectory() as temporary, patch.object(checkpoint, "PART_SIZE", 256):
            base = Path(temporary)
            source = base / "case"
            generator = source / "generator"
            scratch = base / "scratch"
            generator.mkdir(parents=True)
            scratch.mkdir()
            (source / "paper.pdf").write_bytes(b"Original upload stays outside the checkpoint")
            diagnostic = "Readiness probe failed (ECONNREFUSED). Mirror exited exit=1."
            (source / "hosted-dependency-staging.log").write_text(diagnostic)
            (generator / "escape").symlink_to(source / "paper.pdf")
            (generator / "jumpserve-assessment.json").write_bytes(os.urandom(1024))
            store = StorageFixture(base / "private-store")
            durable = checkpoint.Checkpoints(store)
            stale = checkpoint.Checkpoints(store)
            archive, files, _ = pack(source, scratch, {})
            commit(durable, archive, scratch, {}, final=True)
            self.assertTrue(durable.index["final"])
            self.assertEqual(set(files), {"generator/jumpserve-assessment.json", "hosted-dependency-staging.log"})
            (generator / "jumpserve-assessment.json").write_text("The stale writer must not replace this report.")
            archive, _, _ = pack(source, scratch, {})
            with self.assertRaisesRegex(checkpoint.CheckpointError, "different coordinator"):
                commit(stale, archive, scratch, {})
            restored = base / "recovered"
            reader = checkpoint.Checkpoints(store)
            reader.load(scratch)
            reader.restore(restored, scratch)
            self.assertEqual((restored / "generator/jumpserve-assessment.json").stat().st_size, 1024)
            self.assertEqual((restored / "hosted-dependency-staging.log").read_text(), diagnostic)
            part = reader.index["deltas"][0][0]
            (base / "private-store/parts" / part).write_bytes(b"corrupted")
            with self.assertRaisesRegex(checkpoint.CheckpointError, "checksum"):
                reader.restore(base / "corrupt", scratch)


if __name__ == "__main__":
    unittest.main()
