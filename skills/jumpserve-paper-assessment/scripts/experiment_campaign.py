"""Run and resume frozen trials in the offline Linux testbed."""

import argparse
from contextlib import suppress
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
from tempfile import TemporaryDirectory, mkdtemp
import time

from check_experiment_evidence import (
    TRIAL_ENVIRONMENTS, campaign_results, campaign_trial_receipt, check_protocol,
    file_digest, utc_timestamp, verify_campaign_trial_receipt,
)
from claim_preflight import approved_files, planned_acquisitions, read_capabilities, readiness, save_checkpoint

MAX_INPUT_BYTES = 128 * 1024 * 1024
MAX_OBSERVATION_BYTES = 256_000


def timestamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def trial_process(inputs, output, timeout, accelerator):
    command = ["jumpserve-linux-testbed", str(inputs), str(output), "--timeout", str(timeout),
               "--accelerator", accelerator]
    with (output.parent / "testbed.log").open("xb") as log:
        process = subprocess.Popen(command, start_new_session=True, stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=subprocess.STDOUT)
        try:
            return process.wait(timeout=timeout + 2)
        except subprocess.TimeoutExpired:
            return 124
        finally:
            if process.poll() is None:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()


def stage_inputs(root, experiment, snapshot):
    campaign = experiment["campaign"]
    directory = root / campaign["input_directory"]
    if directory.resolve(strict=True) != directory or not directory.is_dir():
        raise ValueError("Campaign inputs must be staged in a regular directory under the assessment.")
    files = set()
    size = 0
    for path in directory.rglob("*"):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        relative = path.relative_to(directory)
        expected = campaign["inputs"].get(relative.as_posix())
        size += info.st_size
        if not expected or not stat.S_ISREG(info.st_mode) or size > MAX_INPUT_BYTES:
            raise ValueError("Campaign inputs differ from the bounded, frozen manifest.")
        copy = snapshot / relative
        copy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, copy)
        copy.chmod(info.st_mode & 0o755)
        if file_digest(copy) != expected:
            raise ValueError("A staged campaign input differs from its frozen digest.")
        files.add(relative.as_posix())
    if files != campaign["inputs"].keys():
        raise ValueError("A frozen campaign input is missing.")


def saved_trial(root, experiment, trial, digest):
    receipt = root / "evidence/campaigns" / experiment["id"] / trial["id"] / "completed.json"
    if not receipt.exists() and not receipt.is_symlink():
        return None
    return campaign_trial_receipt(root, experiment, trial, digest)


def run_trial(root, snapshot, directory, experiment, trial, digest, environment, image):
    if directory.resolve() != directory:
        raise ValueError("Campaign evidence directories must be inside the assessment workspace.")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    attempt = Path(mkdtemp(prefix="attempt-", dir=directory))
    (snapshot / "trial.json").write_text(json.dumps(trial, allow_nan=False), encoding="utf-8")
    start = timestamp()
    accelerator = "kvm" if environment == "linux-accelerated" else "tcg"
    status = trial_process(snapshot, attempt / "output", trial["timeout_seconds"], accelerator)
    finished = timestamp()
    if status:
        save_checkpoint(attempt / "failure.json", {"exit_code": status, "started_at": start, "finished_at": finished})
        return None, "timeout" if status == 124 else "execution"
    raw = attempt / "output/observations.json"
    if utc_timestamp(finished) < utc_timestamp(start):
        raise ValueError("The trial start and finish timestamps are out of order.")
    try:
        info = raw.lstat()
        if (not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= MAX_OBSERVATION_BYTES or
                not raw.resolve(strict=True).is_relative_to(attempt)):
            raise ValueError("The raw observation file is outside the trial or exceeds the size limit.")
        record = {"trial_id": trial["id"], "parameters": trial["parameters"], "protocol_sha256": digest,
                  "started_at": start, "finished_at": finished, "environment": environment, "worker_image": image,
                  "attempt": attempt.name, "sha256": file_digest(raw)}
        # Check the actual receipt and raw observation before advancing the campaign.
        checked = verify_campaign_trial_receipt(root, experiment, trial, digest, record)
    except (OSError, TypeError, ValueError):
        save_checkpoint(attempt / "failure.json", {"reason": "observation-check", "started_at": start, "finished_at": finished})
        return None, "observation-check"
    save_checkpoint(directory / "completed.json", record)
    return checked, None


def run_campaign(root, experiment, digest, environment, image, seconds, retained=None):
    output = root / "evidence/campaigns" / experiment["id"]
    if output.resolve() != output:
        raise ValueError("Campaign evidence directories must be inside the assessment workspace.")
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = os.open(root / f".campaign-{experiment['id']}.lock",
                   os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(lock, "wb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("The campaign lock must be a regular file.")
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("This campaign is already running.") from None
        return run_locked(root, output, experiment, digest, environment, image, seconds, retained)


def run_locked(root, output, experiment, digest, environment, image, seconds, retained):
    deadline = time.monotonic() + seconds
    results = {}
    pending = []
    for trial in experiment["campaign"]["trials"]:
        existing = saved_trial(root, experiment, trial, digest)
        if retained:
            earlier = saved_trial(retained, experiment, trial, digest)
            if existing and earlier:
                raise ValueError("A trial is present in both the retained and active campaign.")
            existing = existing or earlier
        if existing:
            receipt, values = existing
            if (receipt["environment"], receipt["worker_image"]) != (environment, image):
                raise ValueError("Resume on the same qualified testbed and worker image.")
            results[trial["id"]] = values
        else:
            pending.append(trial)
    errors = {}
    if pending:
        with TemporaryDirectory(prefix=".campaign-input-", dir=root) as temporary:
            snapshot = Path(temporary)
            source = root if (root / experiment["campaign"]["input_directory"]).exists() else retained
            if source is None:
                raise ValueError("Stage the campaign's frozen inputs before running it.")
            stage_inputs(source, experiment, snapshot)
            for trial in pending:
                failure = "insufficient-time"
                for _ in range(2):
                    if time.monotonic() + trial["timeout_seconds"] + 2 > deadline:
                        break
                    completed, failure = run_trial(root, snapshot, output / trial["id"], experiment, trial, digest, environment, image)
                    if completed:
                        results[trial["id"]] = completed[1]
                        break
                    if failure == "observation-check":
                        break
                if trial["id"] not in results:
                    errors[trial["id"]] = failure
    return {"experiment_id": experiment["id"], "environment": environment,
            "completed_trial_ids": list(results), "unresolved": errors,
            "measurements": campaign_results(experiment, results) if not errors else []}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("experiment_id")
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--capabilities", type=Path, required=True)
    parser.add_argument("--checks", type=Path, default=Path("evidence/preflight/current"))
    parser.add_argument("--materials", type=Path)
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--retained", type=Path, help="Read-only directory containing verified partial campaign outputs.")
    parser.add_argument("--budget-seconds", type=int, required=True)
    args = parser.parse_args()
    try:
        if not 1 <= args.budget_seconds <= 172800:
            raise ValueError("Use an approved budget of 1 to 172800 seconds.")
        root = Path.cwd().resolve()
        retained = args.retained.resolve(strict=True) if args.retained else None
        if retained and (root.is_relative_to(retained) or retained.is_relative_to(root)):
            raise ValueError("Retained and active campaign workspaces must be separate.")
        protocol_path = root / "experiment-protocol.json"
        if retained and not protocol_path.exists():
            protocol_path = retained / protocol_path.name
        protocol, digest = check_protocol(protocol_path, args.expected_sha256)
        hosted = Path("/claim-checkpoint/experiment-deadline.json")
        if hosted.is_file():
            checkpoint = hosted.with_name("campaign-protocol.sha256")
            if not checkpoint.is_file() or checkpoint.read_text().strip() != digest:
                raise ValueError("Wait for the hosted worker to checkpoint the exact campaign protocol.")
        experiment = next((item for item in protocol["experiments"] if item["id"] == args.experiment_id), None)
        if not experiment or "campaign" not in experiment:
            raise ValueError("The frozen protocol has no campaign for this experiment.")
        plans, _ = planned_acquisitions(protocol)
        plan = next((item for item in plans if experiment["id"] in item["experiment_ids"]), None)
        if not plan or not any(requirement["kind"] in ("check", "measurement") for requirement in plan["requires"]):
            raise ValueError("Freeze a representative testbed check or measurement prerequisite for the campaign.")
        checks = args.checks.resolve()
        if not any(checks.is_relative_to(base / "evidence/preflight") for base in (root, retained) if base):
            raise ValueError("Use private preflight evidence in the active or retained workspace.")
        evidence_root = retained if retained and checks.is_relative_to(retained) else root
        capabilities = read_capabilities(args.capabilities)
        artifacts = args.artifacts.resolve(strict=True) if args.artifacts else None
        _, blockers, environment = readiness(evidence_root, plan, artifacts, approved_files(artifacts, protocol["paper_sha256"]),
                                             checks, digest, capabilities, args.materials, for_campaign=True)
        if blockers or environment not in TRIAL_ENVIRONMENTS:
            raise ValueError("Qualify a Linux testbed for this campaign before running trials.")
        budget = args.budget_seconds
        if hosted.is_file():
            budget = min(budget, int(utc_timestamp(json.loads(hosted.read_bytes())["deadline"]).timestamp() - time.time()))
        print(json.dumps(run_campaign(root, experiment, digest, environment, capabilities["image"], budget, retained)))
    except (OSError, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda _signum, _frame: signal.raise_signal(signal.SIGINT))
    main()
