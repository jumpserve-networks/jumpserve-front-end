"""Capture immutable workload outputs and run versioned collectors in the offline guest."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import stat
from tempfile import NamedTemporaryFile, TemporaryDirectory, mkdtemp

from check_experiment_evidence import (
    DIGEST, MAX_COLLECTOR_BYTES, MAX_OBSERVATION_BYTES, MAX_RAW_BYTES, campaign_collector_failure, campaign_path, campaign_raw_receipt,
    collector_revision, file_digest, preserves_collected_values, retained_file, verify_campaign_trial_receipt,
)
from claim_preflight import save_checkpoint


def register_collector(root, experiment, digest, program, replaces, retained):
    plan = experiment["campaign"]["collector"]
    if not program or not stat.S_ISREG(program.lstat().st_mode) or not 1 <= program.stat().st_size <= MAX_COLLECTOR_BYTES:
        raise ValueError("Use a regular collector script with --collector.")
    version = file_digest(program)
    relative = campaign_path(experiment) / "collectors" / version
    previous = retained_file(root, relative / "revision.json", retained)
    if previous:
        if replaces is not None and json.loads(previous.read_bytes()).get("replaces") != replaces:
            raise ValueError("The collector already has a different revision predecessor.")
    else:
        if version != plan["sha256"]:
            if replaces is None or not DIGEST.fullmatch(replaces):
                raise ValueError("Use --replaces-collector with the digest of the failed collector.")
            collector_revision(root, experiment, digest, replaces, retained)
            if campaign_collector_failure(root, experiment, replaces, retained) is None:
                raise ValueError("A collector repair needs a retained failure from that version.")
        elif replaces is not None:
            raise ValueError("The frozen initial collector has no predecessor.")
        directory = root / relative
        if directory.resolve() != directory:
            raise ValueError("Collector revisions must be inside the assessment workspace.")
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        archived = directory / "run.sh"
        # If the process stopped between writing the script and the receipt, resume that same revision.
        if not archived.exists():
            with NamedTemporaryFile(dir=directory) as candidate:
                candidate.write(program.read_bytes())
                candidate.flush()
                if file_digest(Path(candidate.name)) != version:
                    raise ValueError("The staged collector changed while its revision was recorded.")
                os.link(candidate.name, archived)
        if archived.is_symlink() or file_digest(archived) != version:
            raise ValueError("The staged collector changed while its revision was recorded.")
        save_checkpoint(directory / "revision.json", {
            "protocol_sha256": digest, "collector_sha256": version, "replaces": replaces,
            "registered_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        })
    ancestry = collector_revision(root, experiment, digest, version, retained)
    return version, ancestry, retained_file(root, relative / "run.sh", retained)


def save_capture(root, experiment, trial, receipt, output):
    files = {}
    size = 0
    for name in experiment["campaign"]["collector"]["raw_files"]:
        path = output / name
        if path.resolve(strict=True) != path or not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError("Capture each declared workload output as a regular file.")
        size += path.stat().st_size
        if not path.stat().st_size or size > MAX_RAW_BYTES:
            raise ValueError("The trial raw output exceeds the private evidence bounds or is empty.")
        files[name] = file_digest(path)
    save_checkpoint(root / campaign_path(experiment, trial) / "raw.json", {**receipt, "raw_sha256": files})


def collect_trial(root, experiment, trial, digest, collector, retained, trial_process):
    version, ancestry, program = collector
    raw = campaign_raw_receipt(root, experiment, trial, digest, retained)
    record, sources = raw
    relative = campaign_path(experiment, trial) / "collections" / version
    directory = root / relative
    if directory.resolve() != directory:
        raise ValueError("Collector evidence must be inside the assessment workspace.")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    attempt = Path(mkdtemp(prefix="attempt-", dir=directory))
    with TemporaryDirectory(prefix=".collector-input-", dir=root) as inputs:
        snapshot = Path(inputs)
        shutil.copyfile(program, snapshot / "run.sh")
        if file_digest(snapshot / "run.sh") != version:
            raise ValueError("The staged collector differs from its revision digest.")
        (snapshot / "trial.json").write_text(json.dumps(trial, allow_nan=False), encoding="utf-8")
        for name, source in sources.items():
            target = snapshot / "raw" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
            if file_digest(target) != record["raw_sha256"][name]:
                raise ValueError("The retained raw capture changed while staging the collector.")
        accelerator = "kvm" if record["environment"] == "linux-accelerated" else "tcg"
        status = trial_process(snapshot, attempt / "output", experiment["campaign"]["collector"]["timeout_seconds"], accelerator)

    failure = "collector-execution" if status else None
    if not failure:
        try:
            output = retained_file(root, relative / attempt.name / "output/observations.json")
            if output is None or not 1 <= output.stat().st_size <= MAX_OBSERVATION_BYTES:
                raise ValueError("The collector did not produce a bounded observation file.")
            receipt = {**record, "attempt": attempt.name, "collector_sha256": version, "sha256": file_digest(output),
                       "collected_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
            completed = verify_campaign_trial_receipt(root, experiment, trial, digest, receipt, version, retained)
        except (OSError, TypeError, ValueError):
            failure = "collector-output"
    if not failure and not preserves_collected_values(root, experiment, trial, digest, completed[1],
                                                       ancestry - {version}, retained):
        failure = "collector-changed-observation"
    if failure:
        save_checkpoint(attempt / "failure.json", {"reason": failure})
        marker = root / campaign_path(experiment) / "collectors" / version / "failure.json"
        marker.parent.mkdir(parents=True, exist_ok=True)
        save_checkpoint(marker, {"trial_id": trial["id"], "reason": failure})
        return None, failure
    save_checkpoint(directory / "completed.json", receipt)
    return completed, None
