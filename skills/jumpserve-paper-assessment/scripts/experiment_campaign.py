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
from tempfile import NamedTemporaryFile, TemporaryDirectory, mkdtemp
import time
from uuid import uuid4

from check_experiment_evidence import (
    MAX_OBSERVATION_BYTES, TRIAL_ENVIRONMENTS, campaign_collector_failure, campaign_path, campaign_pilots, campaign_raw_receipt,
    campaign_results, campaign_trial_receipt, check_protocol, file_digest, retained_file, utc_timestamp, verify_campaign_trial_receipt,
)
from campaign_collection import collect_trial, register_collector, save_capture
from claim_preflight import approved_files, planned_acquisitions, read_capabilities, readiness, save_checkpoint

MAX_INPUT_BYTES = 128 * 1024 * 1024
CHECKPOINT_CONTROL = Path("/checkpoint-control")
CHECKPOINT_WORKSPACE = Path("/work")


def wait_for_durable_checkpoint(deadline, *, request=False):
    """The isolated executor can request a save, while only the coordinator can acknowledge it."""
    if not CHECKPOINT_CONTROL.is_dir():
        return True
    requests = CHECKPOINT_WORKSPACE / ".checkpoint-requests"
    requests.mkdir(mode=0o700, exist_ok=True)
    if request:
        (requests / uuid4().hex).touch(exist_ok=False)
    for pending in requests.iterdir():
        if len(pending.name) != 32 or any(char not in "0123456789abcdef" for char in pending.name):
            continue
        while not (CHECKPOINT_CONTROL / pending.name).is_file():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.5)
        pending.unlink(missing_ok=True)
    return True


def timestamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def campaign_progress(root, experiment, digest):
    trials = {trial["id"]: index for index, trial in enumerate(experiment["campaign"]["trials"], 1)}
    filename = root / f".campaign-progress-{experiment['id']}.json"
    activity = root / f".campaign-activity-{experiment['id']}.jsonl"
    last_completed_at = None

    def record(state, completed, trial=None, *, completed_at=None):
        nonlocal last_completed_at
        last_completed_at = completed_at or last_completed_at
        if root != CHECKPOINT_WORKSPACE or not CHECKPOINT_CONTROL.is_dir():
            return
        document = {"protocol_sha256": digest, "at": timestamp(), "state": state,
                    "trial": trials.get(trial), "completed": completed, "last_completed_at": last_completed_at}
        # The snapshot is for current progress. Keep short-lived transitions in order too.
        with suppress(OSError):
            flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
            descriptor = os.open(activity, flags, 0o600)
            try:
                if stat.S_ISREG(os.fstat(descriptor).st_mode):
                    os.write(descriptor, (json.dumps(document, allow_nan=False) + "\n").encode("utf-8"))
            finally:
                os.close(descriptor)
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".campaign-progress-tmp-",
                                    dir=root, delete=False) as temporary:
                scratch = Path(temporary.name)
                try:
                    json.dump(document, temporary, allow_nan=False)
                    temporary.flush()
                    scratch.replace(filename)
                finally:
                    scratch.unlink(missing_ok=True)
        except OSError:
            # Observability must not interrupt measurement or checkpointing.
            pass

    return record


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


def saved_trial(root, experiment, trial, digest, collector, retained):
    relative = campaign_path(experiment, trial)
    if collector:
        relative = relative / "collections" / collector
    if retained_file(root, relative / "completed.json", retained):
        return campaign_trial_receipt(root, experiment, trial, digest, collector, retained)
    return None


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
    if utc_timestamp(finished) < utc_timestamp(start):
        raise ValueError("The trial start and finish timestamps are out of order.")
    record = {"trial_id": trial["id"], "parameters": trial["parameters"], "protocol_sha256": digest,
              "started_at": start, "finished_at": finished, "environment": environment, "worker_image": image,
              "attempt": attempt.name}
    if "collector" in experiment["campaign"]:
        try:
            save_capture(root, experiment, trial, record, attempt / "output")
        except (OSError, ValueError):
            save_checkpoint(attempt / "failure.json", {"reason": "raw-capture", "started_at": start, "finished_at": finished})
            return None, "raw-capture"
        return record, None

    raw = attempt / "output/observations.json"
    try:
        info = raw.lstat()
        if (not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= MAX_OBSERVATION_BYTES or
                not raw.resolve(strict=True).is_relative_to(attempt)):
            raise ValueError("The raw observation file is outside the trial or exceeds the size limit.")
        record["sha256"] = file_digest(raw)
        checked = verify_campaign_trial_receipt(root, experiment, trial, digest, record)
    except (OSError, TypeError, ValueError):
        save_checkpoint(attempt / "failure.json", {"reason": "observation-check", "started_at": start, "finished_at": finished})
        return None, "observation-check"
    save_checkpoint(directory / "completed.json", record)
    return checked, None


def run_campaign(root, experiment, digest, environment, image, seconds, retained=None, program=None, replaces=None,
                 *, workload_root=None, pilot_only=False):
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
        collector = (register_collector(root, experiment, digest, program, replaces, retained)
                     if "collector" in experiment["campaign"] else None)
        return run_locked(root, output, experiment, digest, environment, image, seconds, retained, collector,
                          workload_root, pilot_only)


def check_environment(receipt, environment, image):
    if (receipt["environment"], receipt["worker_image"]) != (environment, image):
        raise ValueError("Resume on the same qualified testbed and worker image.")


def run_locked(root, output, experiment, digest, environment, image, seconds, retained, collector, workload_root,
               pilot_only):
    deadline = time.monotonic() + seconds
    campaign = experiment["campaign"]
    version = collector[0] if collector else None
    results = {}
    observed_starts = []
    pending = []
    progress = campaign_progress(root, experiment, digest)
    retained_finishes = []
    pilots = set(campaign_pilots(campaign))
    trials = [trial for trial in campaign["trials"] if not pilot_only or trial["id"] in pilots]
    for trial in trials:
        existing = saved_trial(root, experiment, trial, digest, version, retained)
        if existing is None:
            pending.append(trial)
        else:
            receipt, values = existing
            check_environment(receipt, environment, image)
            results[trial["id"]] = values
            observed_starts.append(receipt["started_at"])
            retained_finishes.append(receipt["finished_at"])

    errors = {}
    pending.sort(key=lambda trial: trial["id"] not in pilots)
    stopped = "collector-repair-required" if collector and campaign_collector_failure(root, experiment, version, retained) else None
    progress("preparing", len(results), completed_at=max(retained_finishes, key=utc_timestamp, default=None))
    checkpoint_trial = None
    if pending and not stopped:
        progress("waiting", len(results), pending[0]["id"])
        if not wait_for_durable_checkpoint(deadline, request=True):
            stopped = "checkpoint-unavailable"
            checkpoint_trial = pending[0]["id"]
    with TemporaryDirectory(prefix=".campaign-input-", dir=root) as temporary:
        snapshot = Path(temporary)
        staged = False
        for trial in pending:
            trial_id = trial["id"]
            if stopped:
                errors[trial_id] = stopped
                continue
            progress("waiting", len(results), trial_id)
            if not wait_for_durable_checkpoint(deadline):
                stopped = errors[trial_id] = "checkpoint-unavailable"
                checkpoint_trial = trial_id
                continue
            relative = output / trial_id
            captured = campaign_raw_receipt(root, experiment, trial, digest, retained) if collector else None
            collector_time = campaign["collector"]["timeout_seconds"] + 2 if collector else 0
            trial_time = 0 if captured else trial["timeout_seconds"] + 2
            completed = None
            failure = "insufficient-time"
            if time.monotonic() + collector_time + trial_time <= deadline:
                if captured:
                    check_environment(captured[0], environment, image)
                    completed = captured[0]
                else:
                    if not staged:
                        source = workload_root or (root if (root / campaign["input_directory"]).exists() else retained)
                        if source is None:
                            raise ValueError("Stage the campaign's frozen inputs before running it.")
                        stage_inputs(source, experiment, snapshot)
                        staged = True
                    progress("running", len(results), trial_id)
                    completed, failure = run_trial(root, snapshot, relative, experiment, trial, digest, environment, image)
                    if completed and collector:
                        progress("saving", len(results), trial_id)
                        if not wait_for_durable_checkpoint(deadline, request=True):
                            stopped = errors[trial_id] = "checkpoint-unavailable"
                            checkpoint_trial = trial_id
                            continue
                if completed and collector:
                    if time.monotonic() + collector_time <= deadline:
                        progress("collecting", len(results), trial_id)
                        completed, failure = collect_trial(root, experiment, trial, digest, collector, retained, trial_process)
                    else:
                        completed, failure = None, "insufficient-time"
            if completed:
                progress("saving", len(results), trial_id)
                if not wait_for_durable_checkpoint(deadline, request=True):
                    stopped = errors[trial_id] = "checkpoint-unavailable"
                    checkpoint_trial = trial_id
                    continue
                results[trial_id] = completed[1]
                observed_starts.append(completed[0]["started_at"])
                progress("preparing", len(results), completed_at=timestamp())
            else:
                errors[trial_id] = failure
                if failure.startswith("collector-"):
                    stopped = "collector-repair-required"
                elif trial_id in pilots:
                    stopped = "awaiting-pilot"

    if stopped == "checkpoint-unavailable":
        progress("waiting", len(results), checkpoint_trial)
    elif stopped == "collector-repair-required":
        progress("collector_repair", len(results))
    elif "insufficient-time" in errors.values():
        progress("out_of_time", len(results))
    else:
        progress("failed" if errors else "finished", len(results))

    return {"experiment_id": experiment["id"], "environment": environment,
            **({"collector_sha256": version,
                "started_at": min(observed_starts, key=utc_timestamp) if observed_starts else None} if collector else {}),
            "pilot_trial_ids": [trial["id"] for trial in campaign["trials"] if trial["id"] in pilots],
            "completed_trial_ids": list(results), "unresolved": errors,
            "measurements": campaign_results(experiment, results) if not errors and not pilot_only else []}


def qualify_launcher(root, experiment, digest, environment, image, budget, program, replaces):
    work = root / "evidence/launcher-checks" / experiment["id"]
    if work.resolve() != work:
        raise ValueError("Launcher qualification must stay inside the assessment workspace.")
    work.mkdir(mode=0o700, parents=True, exist_ok=True)
    attempt = Path(mkdtemp(prefix="attempt-", dir=work))
    result = run_campaign(attempt, experiment, digest, environment, image, budget, program=program, replaces=replaces,
                          workload_root=root, pilot_only=True)
    if not result["unresolved"]:
        # Preserve one qualification per input digest and guest, independently of earlier drafts.
        receipt = work / f"{digest}.json"
        document = {"experiment_id": experiment["id"], "protocol_sha256": digest, "environment": environment,
                    "worker_image": image, "pilot_trial_ids": result["pilot_trial_ids"]}
        if not receipt.exists():
            save_checkpoint(receipt, document)
        if json.loads(receipt.read_bytes()) != document:
            raise ValueError("The campaign already qualified with a different guest or pilot plan.")
        result["qualified"] = True
    else:
        result["qualified"] = False
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("experiment_id")
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--protocol", type=Path, help="Draft protocol path inside the assessment workspace.")
    parser.add_argument("--qualify-launcher", action="store_true", help="Exercise the pilot pipeline without producing claim evidence.")
    parser.add_argument("--capabilities", type=Path, required=True)
    parser.add_argument("--checks", type=Path, default=Path("evidence/preflight/current"))
    parser.add_argument("--materials", type=Path)
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--retained", type=Path, help="Read-only directory containing verified partial campaign outputs.")
    parser.add_argument("--collector", type=Path, help="Isolated postprocessor script for a campaign with a frozen collector.")
    parser.add_argument("--replaces-collector", help="Failed collector SHA-256 that this parser revision replaces.")
    parser.add_argument("--budget-seconds", type=int, required=True)
    args = parser.parse_args()
    try:
        if not 1 <= args.budget_seconds <= 172800:
            raise ValueError("Use an approved budget of 1 to 172800 seconds.")
        root = Path.cwd().resolve()
        retained = args.retained.resolve(strict=True) if args.retained else None
        if retained and (root.is_relative_to(retained) or retained.is_relative_to(root)):
            raise ValueError("Retained and active campaign workspaces must be separate.")
        protocol_path = (args.protocol or root / "experiment-protocol.json").resolve()
        if args.protocol and (not args.qualify_launcher or not protocol_path.is_relative_to(root)):
            raise ValueError("Use a draft protocol inside the workspace for launcher qualification.")
        if args.qualify_launcher and (retained or args.replaces_collector):
            raise ValueError("Qualify the initial pipeline using staged inputs and the initial collector.")
        if retained and not protocol_path.exists():
            protocol_path = retained / protocol_path.name
        protocol, digest = check_protocol(protocol_path, args.expected_sha256)
        hosted = Path("/claim-checkpoint/experiment-deadline.json")
        if hosted.is_file() and not args.qualify_launcher:
            checkpoint = hosted.with_name("campaign-protocol.sha256")
            if not checkpoint.is_file() or checkpoint.read_text().strip() != digest:
                raise ValueError("Wait for the hosted worker to checkpoint the exact campaign protocol.")
        experiment = next((item for item in protocol["experiments"] if item["id"] == args.experiment_id), None)
        if not experiment or "campaign" not in experiment:
            raise ValueError("The frozen protocol has no campaign for this experiment.")
        collected = "collector" in experiment["campaign"]
        if collected != bool(args.collector) or (args.replaces_collector and not collected):
            raise ValueError("Provide --collector only for a campaign with a frozen collector.")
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
        if args.qualify_launcher:
            result = qualify_launcher(root, experiment, digest, environment, capabilities["image"], budget,
                                      args.collector, args.replaces_collector)
        else:
            if hosted.with_name("launcher-qualification-required").is_file():
                qualification = Path("evidence/launcher-checks") / experiment["id"] / f"{digest}.json"
                receipt = retained_file(root, qualification, retained)
                if receipt is None:
                    raise ValueError("Qualify the launcher and measurement pipeline before collecting campaign evidence.")
                record = json.loads(receipt.read_bytes())
                if (record.get("protocol_sha256") != digest or record.get("experiment_id") != experiment["id"] or
                        record.get("environment") != environment or record.get("worker_image") != capabilities["image"] or
                        record.get("pilot_trial_ids") != campaign_pilots(experiment["campaign"])):
                    raise ValueError("The launcher qualification differs from the frozen protocol or selected guest.")
            result = run_campaign(root, experiment, digest, environment, capabilities["image"], budget, retained,
                                  args.collector, args.replaces_collector)
        print(json.dumps(result))
    except (OSError, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda _signum, _frame: signal.raise_signal(signal.SIGINT))
    main()
