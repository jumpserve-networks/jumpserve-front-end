"""Check run receipts and raw observation hashes before saving an assessment."""

import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import math
from pathlib import Path
import re
from statistics import fmean, median
from sys import float_info

PROTOCOL_FILE = "experiment-protocol.json"
PROTOCOL_VERSION = "jumpserve-experiment-protocol-v1"
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,39}")
DIGEST = re.compile(r"[a-f0-9]{64}")
REFERENCES = Path(__file__).resolve().parents[1] / "references"
RUN_TIMESTAMP = re.compile(json.loads((REFERENCES / "assessment.schema.json").read_bytes())
                           ["properties"]["runs"]["items"]["properties"]["started_at"]["pattern"], re.ASCII)
MAX_RAW_BYTES = 128 * 1024 * 1024
MAX_OBSERVATION_BYTES = 256_000
MAX_COLLECTOR_BYTES = 1_000_000
TRIAL_ENVIRONMENTS = ("linux-guest", "linux-accelerated")
REDUCERS = {"mean": fmean, "median": median, "min": min, "max": max, "sum": math.fsum,
            "ln-ratio": lambda values: math.log(max(values)) - math.log(min(values)),
            "log2-ratio": lambda values: math.log2(max(values)) - math.log2(min(values))}


def utc_timestamp(value):
    if not isinstance(value, str) or not RUN_TIMESTAMP.fullmatch(value):
        raise ValueError("Run timestamps must be in UTC and end with Z.")
    timestamp = datetime.fromisoformat(value[:-1] + "+00:00")
    if timestamp.tzinfo != timezone.utc:
        raise ValueError("Run timestamps must be in UTC.")
    return timestamp


def assessment_file(root, name):
    path = Path(name)
    if path.is_absolute():
        raise ValueError("Use paths relative to the assessment directory.")
    path = (root / path).resolve(strict=True)
    path.relative_to(root)
    if not path.is_file() or path.stat().st_size == 0:
        raise ValueError("Evidence paths must name nonempty files.")
    return path


def file_digest(path):
    digest = sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def has_text(value):
    return isinstance(value, str) and bool(value.strip())


def numeric(value):
    return type(value) in (float, int) and -float_info.max <= value <= float_info.max


def relative_path(value):
    return (isinstance(value, str) and value != "." and not Path(value).is_absolute() and
            Path(value).as_posix() == value and ".." not in Path(value).parts)


def check_campaign_plan(campaign, claims):
    required = {"input_directory", "inputs", "trials", "measurements"}
    if not isinstance(campaign, dict) or not required <= set(campaign) <= required | {"quality", "collector", "pilot_trial_ids"}:
        raise ValueError("A campaign needs frozen inputs, trials and measurement definitions.")
    directory, inputs, trials = (campaign[name] for name in ("input_directory", "inputs", "trials"))
    if (not relative_path(directory) or Path(directory).parts[0] == "evidence" or
            not isinstance(inputs, dict) or not 1 <= len(inputs) <= 512 or "run.sh" not in inputs or "trial.json" in inputs or
            any(not relative_path(path) or not isinstance(digest, str) or not DIGEST.fullmatch(digest)
                for path, digest in inputs.items())):
        raise ValueError("Freeze every input file digest, including run.sh. Reserve trial.json for the runner.")
    if not isinstance(trials, list) or not 1 <= len(trials) <= 4096:
        raise ValueError("A campaign needs between 1 and 4096 independent trials.")
    ids = set()
    for trial in trials:
        if (not isinstance(trial, dict) or set(trial) != {"id", "parameters", "timeout_seconds"} or
                not isinstance(trial["id"], str) or not IDENTIFIER.fullmatch(trial["id"]) or trial["id"] in ids or
                not isinstance(trial["parameters"], dict) or
                len(json.dumps(trial["parameters"], allow_nan=False).encode()) > 16_384 or
                type(trial["timeout_seconds"]) is not int or not 1 <= trial["timeout_seconds"] <= 172800):
            raise ValueError("Campaign trials need unique IDs, bounded parameters and timeouts in seconds.")
        ids.add(trial["id"])
    if "collector" in campaign:
        collector = campaign["collector"]
        if (not isinstance(collector, dict) or set(collector) != {"sha256", "raw_files", "timeout_seconds"} or
                not isinstance(collector["sha256"], str) or not DIGEST.fullmatch(collector["sha256"]) or
                type(collector["timeout_seconds"]) is not int or not 1 <= collector["timeout_seconds"] <= 172800):
            raise ValueError("Freeze the initial collector digest and its per-trial time limit.")
        files = collector["raw_files"]
        if (not isinstance(files, list) or not 1 <= len(files) <= 64 or not all(map(relative_path, files)) or
                len(files) != len(set(files)) or any(other.startswith(path + "/") for path in files for other in files)):
            raise ValueError("Declare distinct raw workload output files for the collector.")
    pilots = campaign.get("pilot_trial_ids")
    if "pilot_trial_ids" in campaign and (not isinstance(pilots, list) or not pilots or
            not all(isinstance(trial, str) and trial in ids for trial in pilots) or len(set(pilots)) != len(pilots)):
        raise ValueError("Pilot IDs must identify distinct trials in the frozen campaign.")
    quality = campaign.get("quality", [])
    if not isinstance(quality, list) or any(
            not isinstance(rule, dict) or not {"field"} < set(rule) <= {"field", "minimum", "maximum"} or
            not has_text(rule["field"]) or any(not numeric(rule[k]) for k in set(rule) - {"field"}) or
            rule.get("minimum", -math.inf) > rule.get("maximum", math.inf) for rule in quality):
        raise ValueError("Campaign quality checks need a numeric bound on a retained observation field.")
    definitions = campaign["measurements"]
    if not isinstance(definitions, list) or not definitions:
        raise ValueError("A campaign needs one or more reproducible measurement definitions.")
    measurement_keys = set()
    for measure in definitions:
        fields = {"claim_id", "metric", "units", "field", "reduction"}
        if (not isinstance(measure, dict) or not fields <= set(measure) <= fields | {"trial_ids"} or
                not all(has_text(measure[k]) for k in fields) or
                measure["claim_id"] not in claims or measure["reduction"] not in REDUCERS):
            raise ValueError("Use a supported reduction and name the claim, metric, units and observation field.")
        key = (measure["claim_id"], measure["metric"], measure["units"])
        if key in measurement_keys:
            raise ValueError("Campaign measurement definitions must be unique.")
        measurement_keys.add(key)
        selected = measure.get("trial_ids")
        if "trial_ids" in measure and (not isinstance(selected, list) or not selected or
                not all(isinstance(item, str) and item in ids for item in selected) or len(set(selected)) != len(selected)):
            raise ValueError("A measurement subset must identify distinct trials in the frozen campaign.")
        if measure["reduction"].endswith("-ratio") and len(selected or ids) < 2:
            raise ValueError("A range ratio requires at least two distinct trials.")

    if pilots and any(not any(item["field"] == measure["field"] and
            set(pilots).intersection(item.get("trial_ids", ids)) for item in definitions) for measure in definitions):
        raise ValueError("The pilot trials must exercise every frozen observation field.")


def campaign_pilots(campaign):
    if "pilot_trial_ids" in campaign:
        return campaign["pilot_trial_ids"]
    ids = [trial["id"] for trial in campaign["trials"]]
    chosen = {ids[0]}
    by_field = {}
    for measure in campaign["measurements"]:
        by_field.setdefault(measure["field"], set()).update(measure.get("trial_ids", ids))
    for usable in by_field.values():
        if not usable.intersection(chosen):
            chosen.add(next(trial for trial in ids if trial in usable))
    return [trial for trial in ids if trial in chosen]


def campaign_trial_values(campaign, trial_id, observation):
    if not isinstance(observation, dict):
        raise ValueError("The trial must produce an observations.json object.")
    for measure in campaign["measurements"]:
        if "trial_ids" in measure and trial_id not in measure["trial_ids"]:
            continue
        value = observation.get(measure["field"])
        if not numeric(value) or (measure["reduction"].endswith("-ratio") and value <= 0):
            raise ValueError("The trial lacks a valid value required by a campaign measurement.")
    for condition in campaign.get("quality", []):
        value = observation.get(condition["field"])
        if not numeric(value) or not condition.get("minimum", -math.inf) <= value <= condition.get("maximum", math.inf):
            raise ValueError("The trial did not meet its frozen measurement quality bounds.")
    return observation


def campaign_path(experiment, trial=None):
    directory = Path("evidence/campaigns") / experiment["id"]
    return directory if trial is None else directory / trial["id"]


def retained_file(root, relative, retained=None):
    candidates = [base / relative for base in (root, retained) if base is not None and
                  ((base / relative).exists() or (base / relative).is_symlink())]
    if not candidates:
        return None
    if len(candidates) != 1:
        raise ValueError("The same evidence file appears in the active and retained workspaces.")
    path = candidates[0]
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("Campaign evidence must be regular files inside the assessment workspace.")
    return path


def campaign_collector_failure(root, experiment, version, retained=None):
    relative = campaign_path(experiment) / "collectors" / version / "failure.json"
    path = retained_file(root, relative, retained)
    if path is None:
        return None
    failure = json.loads(path.read_bytes())
    if (not isinstance(failure, dict) or set(failure) != {"trial_id", "reason"} or
            failure.get("trial_id") not in {trial["id"] for trial in experiment["campaign"]["trials"]} or
            failure.get("reason") not in ("collector-execution", "collector-output", "collector-changed-observation")):
        raise ValueError("Invalid collector failure receipt.")
    return failure


def collector_revision(root, experiment, digest, collector, retained=None):
    if not isinstance(collector, str) or not DIGEST.fullmatch(collector):
        raise ValueError("A collected campaign comparison needs a collector digest.")
    path = campaign_path(experiment) / "collectors"
    original = experiment["campaign"]["collector"]["sha256"]
    current = collector
    seen = set()
    while current is not None:
        if current in seen or not DIGEST.fullmatch(current):
            raise ValueError("The campaign collector revision history is invalid.")
        seen.add(current)
        receipt = retained_file(root, path / current / "revision.json", retained)
        program = retained_file(root, path / current / "run.sh", retained)
        revision = json.loads(receipt.read_bytes()) if receipt is not None else {}
        if (program is None or not 1 <= program.stat().st_size <= MAX_COLLECTOR_BYTES or
                not isinstance(revision, dict) or file_digest(program) != current or
                revision.get("protocol_sha256") != digest or
                revision.get("collector_sha256") != current or
                (revision.get("replaces") is None) != (current == original)):
            raise ValueError("The campaign collector does not match its versioned implementation receipt.")
        utc_timestamp(revision.get("registered_at"))
        current = revision["replaces"]
        if current is not None and (not isinstance(current, str) or not DIGEST.fullmatch(current) or
                not campaign_collector_failure(root, experiment, current, retained)):
            raise ValueError("The previous campaign collector needs a retained failure receipt.")
    return seen


def check_trial_identity(receipt, trial, protocol_digest):
    attempt = receipt["attempt"]
    if (receipt["protocol_sha256"] != protocol_digest or receipt["trial_id"] != trial["id"] or
            receipt["parameters"] != trial["parameters"] or receipt["environment"] not in TRIAL_ENVIRONMENTS or
            not re.fullmatch(r"sha256:[a-f0-9]{64}", receipt["worker_image"]) or
            not isinstance(attempt, str) or not re.fullmatch(r"attempt-[a-z0-9_]+", attempt) or
            utc_timestamp(receipt["finished_at"]) < utc_timestamp(receipt["started_at"])):
        raise ValueError("The completed trial receipt does not match the frozen campaign.")
    return attempt


def campaign_raw_receipt(root, experiment, trial, digest, retained=None):
    relative = campaign_path(experiment, trial)
    path = retained_file(root, relative / "raw.json", retained)
    if path is None:
        return None
    record = json.loads(path.read_bytes())
    attempt = check_trial_identity(record, trial, digest)
    files = record.get("raw_sha256")
    if not isinstance(files, dict) or set(files) != set(experiment["campaign"]["collector"]["raw_files"]):
        raise ValueError("The raw capture does not contain the frozen collector input files.")
    sources = {name: retained_file(root, relative / attempt / "output" / name, retained) for name in files}
    if (any(source is None or not source.stat().st_size for source in sources.values()) or
            sum(source.stat().st_size for source in sources.values()) > MAX_RAW_BYTES or
            any(file_digest(source) != files[name] for name, source in sources.items())):
        raise ValueError("A raw workload capture differs from its saved digest or size limit.")
    return record, sources


def campaign_trial_receipt(root, experiment, trial, protocol_digest, collector=None, retained=None):
    relative = campaign_path(experiment, trial)
    if "collector" in experiment["campaign"]:
        if collector is None:
            raise ValueError("A campaign collection needs one versioned collector for all its trials.")
        relative = relative / "collections" / collector
    receipt_path = retained_file(root, relative / "completed.json", retained)
    if receipt_path is None:
        raise ValueError("The campaign is missing a completed trial receipt.")
    receipt = json.loads(receipt_path.read_bytes())
    return verify_campaign_trial_receipt(root, experiment, trial, protocol_digest, receipt, collector, retained)


def verify_campaign_trial_receipt(root, experiment, trial, protocol_digest, receipt, collector=None, retained=None):
    relative = campaign_path(experiment, trial)
    attempt = check_trial_identity(receipt, trial, protocol_digest)
    if collector is not None:
        raw_record = campaign_raw_receipt(root, experiment, trial, protocol_digest, retained)
        if (raw_record is None or {key: receipt.get(key) for key in raw_record[0] if key != "attempt"} != {
                key: value for key, value in raw_record[0].items() if key != "attempt"} or
                receipt.get("collector_sha256") != collector or
                utc_timestamp(receipt.get("collected_at")) < utc_timestamp(receipt["finished_at"])):
            raise ValueError("The collected trial does not match its raw workload capture and collector.")
        relative = relative / "collections" / collector
    raw = retained_file(root, relative / attempt / "output/observations.json", retained)
    if raw is None or not 1 <= raw.stat().st_size <= MAX_OBSERVATION_BYTES or file_digest(raw) != receipt["sha256"]:
        raise ValueError("The completed trial observation differs from the saved bytes.")
    return receipt, campaign_trial_values(experiment["campaign"], trial["id"], json.loads(raw.read_bytes()))


def campaign_results(experiment, values):
    results = []
    for measure in experiment["campaign"]["measurements"]:
        samples = [values[trial][measure["field"]] for trial in measure.get("trial_ids", values)]
        try:
            result = REDUCERS[measure["reduction"]](samples)
        except OverflowError:
            raise ValueError("A campaign reduction exceeded its numeric range.") from None
        if not numeric(result):
            raise ValueError("A campaign reduction did not produce a finite value.")
        results.append({**{key: measure[key] for key in ("claim_id", "metric", "units")}, "observed_value": result})
    return results


def preserves_collected_values(root, experiment, trial, digest, values, ancestors, retained=None):
    fields = {measure["field"] for measure in experiment["campaign"]["measurements"]
              if trial["id"] in measure.get("trial_ids", [trial["id"]])}
    fields.update(condition["field"] for condition in experiment["campaign"].get("quality", []))
    for ancestor in sorted(ancestors):
        path = campaign_path(experiment, trial) / "collections" / ancestor / "completed.json"
        if retained_file(root, path, retained):
            _, previous = campaign_trial_receipt(root, experiment, trial, digest, ancestor, retained)
            if any(previous[field] != values[field] for field in fields):
                return False
    return True


def check_campaign_comparison(root, experiment, digest, run, comparable, frozen_at, collector=None):
    ancestors = set()
    if "collector" in experiment["campaign"]:
        ancestors = collector_revision(root, experiment, digest, collector) - {collector}
    elif collector is not None:
        raise ValueError("Only a campaign with a frozen collector can report a collector revision.")
    recorded = {trial["id"]: campaign_trial_receipt(root, experiment, trial, digest, collector)
                for trial in experiment["campaign"]["trials"]}
    if (len({(receipt["environment"], receipt["worker_image"]) for receipt, _ in recorded.values()}) != 1 or
            any(utc_timestamp(receipt["started_at"]) < utc_timestamp(frozen_at) for receipt, _ in recorded.values())):
        raise ValueError("Comparable campaign trials need a consistent testbed and a frozen protocol.")
    if collector is not None and utc_timestamp(run["started_at"]) != min(
            utc_timestamp(receipt["started_at"]) for receipt, _ in recorded.values()):
        raise ValueError("The collected run start must match its first raw workload capture.")
    if ancestors and any(not preserves_collected_values(root, experiment, trial, digest,
            recorded[trial["id"]][1], ancestors) for trial in experiment["campaign"]["trials"]):
        raise ValueError("The repaired collector changes previously eligible observations.")
    expected = {(m["claim_id"], m["metric"], m["units"]): m["observed_value"]
                for m in campaign_results(experiment, {key: row[1] for key, row in recorded.items()})}
    selected = [m for m in run["measurements"] if m["claim_id"] in comparable]
    measured = {(m["claim_id"], m["metric"], m["units"]): m["observed_value"] for m in selected}
    if not measured or len(measured) != len(selected) or measured.keys() != {key for key in expected if key[0] in comparable} or any(
            not numeric(value) or not math.isclose(value, expected[key], rel_tol=1e-6, abs_tol=1e-9)
            for key, value in measured.items()):
        raise ValueError("Comparable campaign measurements differ from the frozen reductions of the raw observations.")


def check_protocol(path, expected_sha256=None):
    contents = path.read_bytes()
    digest = sha256(contents).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError("The protocol differs from its frozen SHA-256.")
    protocol = json.loads(contents)
    if not isinstance(protocol, dict) or protocol.get("version") != PROTOCOL_VERSION:
        raise ValueError(f"Expected a {PROTOCOL_VERSION} protocol.")
    paper_digest = protocol.get("paper_sha256")
    if not isinstance(paper_digest, str) or not DIGEST.fullmatch(paper_digest):
        raise ValueError("The protocol needs the source PDF SHA-256.")
    utc_timestamp(protocol.get("frozen_at"))
    experiments = protocol.get("experiments")
    if not isinstance(experiments, list) or not experiments:
        raise ValueError("The protocol needs at least one experiment.")
    ids = set()
    for experiment in experiments:
        if not isinstance(experiment, dict):
            raise ValueError("Each protocol experiment must be an object.")
        experiment_id = experiment.get("id")
        if not isinstance(experiment_id, str) or not IDENTIFIER.fullmatch(experiment_id) or experiment_id in ids:
            raise ValueError("Protocol experiment IDs must be valid and unique.")
        ids.add(experiment_id)
        if experiment.get("mode") not in ("reproduction", "replay", "adaptation"):
            raise ValueError(f"Protocol experiment {experiment_id} needs a supported mode.")
        claims = experiment.get("claim_ids")
        if (not isinstance(claims, list) or not claims or
                any(not isinstance(value, str) or not IDENTIFIER.fullmatch(value) for value in claims) or
                len(set(claims)) != len(claims)):
            raise ValueError(f"Protocol experiment {experiment_id} needs unique claim IDs.")
        sources = experiment.get("sources")
        if not isinstance(sources, list) or not sources or not all(map(has_text, sources)):
            raise ValueError(f"Protocol experiment {experiment_id} needs source citations.")
        conditions = experiment.get("conditions")
        if not isinstance(conditions, list) or not conditions:
            raise ValueError(f"Protocol experiment {experiment_id} needs comparison conditions.")
        for condition in conditions:
            if (not isinstance(condition, dict) or condition.get("policy") not in ("fixed", "flexible", "unresolved") or
                    not all(has_text(condition.get(field)) for field in ("name", "value", "basis"))):
                raise ValueError(f"Protocol experiment {experiment_id} has an invalid condition.")
        for field in ("procedure", "measurements", "eligibility", "minimum_coverage", "decision_rule", "stopping_rule", "scope"):
            if not has_text(experiment.get(field)):
                raise ValueError(f"Protocol experiment {experiment_id} needs {field}.")
        if "aws_testbed" in experiment and (experiment["mode"] == "replay" or
                not isinstance(experiment["aws_testbed"], str) or not DIGEST.fullmatch(experiment["aws_testbed"])):
            raise ValueError("A hosted AWS experiment needs the frozen plan SHA-256 and fresh execution.")
        if "campaign" in experiment:
            if experiment["mode"] == "replay":
                raise ValueError("An archive replay cannot schedule fresh experiment trials.")
            check_campaign_plan(experiment["campaign"], claims)
            acquisitions = protocol.get("acquisitions") or []
            if not isinstance(acquisitions, list) or not any(
                    isinstance(plan, dict) and isinstance(plan.get("experiment_ids"), list) and
                    experiment_id in plan["experiment_ids"] and isinstance(plan.get("requires"), list) and
                    any(isinstance(check, dict) and check.get("kind") in ("check", "measurement") for check in plan["requires"])
                    for plan in acquisitions):
                raise ValueError("A campaign needs an acquisition with a representative testbed check.")
    return protocol, digest


def check_run(bundle_path, run, paper_digest, protocol=None):
    run_id = run["id"]
    if not IDENTIFIER.fullmatch(run_id):
        raise ValueError("Invalid run ID.")
    root = bundle_path.parent
    receipt_path = assessment_file(root, f"evidence/runs/{run_id}.json")
    contents = receipt_path.read_bytes()
    if sha256(contents).hexdigest() != run["artifact_sha256"]:
        raise ValueError("Run receipt hash differs from the bundle.")
    receipt = json.loads(contents)
    if receipt["run_id"] != run_id or receipt["origin"] != "testbed":
        raise ValueError("Expected a matching testbed execution receipt.")
    status = receipt["status"]
    if status not in ("completed", "partial"):
        raise ValueError("Expected a completed or partial experiment run.")
    start = receipt["started_at"]
    finish = receipt["finished_at"]
    if start != run["started_at"] or utc_timestamp(finish) < utc_timestamp(start):
        raise ValueError("Run timestamps do not match the bundle and execution order.")
    if "finished_at" in run and utc_timestamp(run["finished_at"]) != utc_timestamp(finish):
        raise ValueError("The bundle finish time differs from the run receipt.")
    for field in ("command", "testbed"):
        if not isinstance(receipt[field], str) or not receipt[field].strip():
            raise ValueError(f"The run receipt needs a {field}.")

    observations = receipt["observations"]
    if not isinstance(observations, list) or not observations:
        raise ValueError("The run needs fresh raw observation files.")
    for observation in observations:
        path = assessment_file(root, observation["path"])
        digest = file_digest(path)
        if path in (bundle_path, receipt_path) or digest == paper_digest:
            raise ValueError("The bundle, receipt and paper are not raw observations.")
        if protocol is not None and digest == protocol[1]:
            raise ValueError("The frozen protocol is not a raw observation.")
        if digest != observation["sha256"]:
            raise ValueError("Raw observation hash differs from the receipt.")

    measured = {measurement["claim_id"] for measurement in run["measurements"]}
    comparable = receipt["comparable_claim_ids"]
    if not isinstance(comparable, list) or (comparable and status != "completed"):
        raise ValueError("Comparable claims must be listed for a completed run.")
    if not measured or not set(comparable) <= measured:
        raise ValueError("Comparable claims need measurements in the matching run.")
    if protocol is not None:
        frozen, digest = protocol
        if receipt.get("protocol_sha256") != digest:
            raise ValueError("Run receipt does not match the frozen protocol SHA-256.")
        if utc_timestamp(frozen["frozen_at"]) > utc_timestamp(start):
            raise ValueError("The protocol must be frozen before the experiment starts.")
        experiment_id = run.get("experiment_id")
        if receipt.get("experiment_id") != experiment_id:
            raise ValueError("Run receipt and bundle must identify the same protocol experiment.")
        experiment = next((entry for entry in frozen["experiments"] if entry["id"] == experiment_id), None)
        if experiment is None or not measured <= set(experiment["claim_ids"]):
            raise ValueError("Run measurements must match an experiment and its claims in the frozen protocol.")
        if experiment["mode"] == "replay":
            raise ValueError("Archive replay cannot be recorded as a fresh run.")
        if "aws_testbed" in experiment:
            relative = receipt.get("aws_testbed_receipt")
            if not any(observation["path"] == relative for observation in observations):
                raise ValueError("An AWS run needs the coordinator receipt among its original observations.")
            aws_receipt = json.loads(assessment_file(root, relative).read_bytes())
            if (aws_receipt.get("version") != "jumpserve-hosted-aws-v1" or
                    aws_receipt.get("experiment_id") != experiment_id or aws_receipt.get("protocol_sha256") != digest or
                    aws_receipt.get("plan_sha256") != experiment["aws_testbed"] or not aws_receipt.get("workloads") or
                    (status == "completed" and (aws_receipt.get("status") != "completed" or aws_receipt.get("cleanup") != "verified"))):
                raise ValueError("The AWS receipt does not support the recorded run or verified cleanup.")
        campaign = experiment.get("campaign", {})
        if "collector" in campaign:
            check_campaign_comparison(root, experiment, digest, run, measured, frozen["frozen_at"], receipt.get("collector_sha256"))
        elif comparable and campaign:
            check_campaign_comparison(root, experiment, digest, run, comparable, frozen["frozen_at"])
    elif "protocol_sha256" in receipt:
        raise ValueError("The linked frozen protocol file is missing.")
    return comparable, finish


def schema_fields(schema):
    if isinstance(schema, dict):
        yield from schema.get("properties", {})
        for child in schema.values():
            yield from schema_fields(child)
    elif isinstance(schema, list):
        for child in schema:
            yield from schema_fields(child)


def check_shareable_text(bundle):
    policy = json.loads((REFERENCES / "shareable-text.json").read_text(encoding="utf-8"))
    fields = set(schema_fields(json.loads((REFERENCES / "assessment.schema.json").read_text(encoding="utf-8"))))
    whitespace = policy["whitespaceClass"]
    # Match JavaScript's word boundaries and whitespace in the shared pattern.
    private = policy["privatePattern"].replace(r"\s", f"[{whitespace}]").replace(r"\S", f"[^{whitespace}]")
    private_text = re.compile(private, re.IGNORECASE | re.ASCII)
    blank_text = re.compile(f"[{whitespace}]*")
    invalid_control = re.compile(policy["controlPattern"])

    def visit(value, path):
        if isinstance(value, str):
            if blank_text.fullmatch(value) or private_text.search(value) or invalid_control.search(value):
                raise ValueError(f"{policy['message']} at {path or '/'}.")
        elif isinstance(value, dict):
            for key, child in value.items():
                visit(child, f"{path}/{key if key in fields else '<field>'}")
        elif isinstance(value, list):
            for index, child in enumerate(value):
                visit(child, f"{path}/{index}")

    visit(bundle, "")


def check_bundle(bundle_path, *, shareable=False, require_protocol=False, draft_path=None, finish_times=None):
    bundle_path = bundle_path.resolve(strict=True)
    bundle = json.loads((draft_path or bundle_path).read_bytes())
    if shareable:
        check_shareable_text(bundle)
    protocol_path = bundle_path.parent / PROTOCOL_FILE
    protocol = None
    if require_protocol or protocol_path.exists() or protocol_path.is_symlink():
        protocol = check_protocol(assessment_file(bundle_path.parent, PROTOCOL_FILE))
        if protocol[0]["paper_sha256"] != bundle["paper"]["sha256"]:
            raise ValueError("The frozen protocol belongs to a different paper.")
        claim_ids = {claim["id"] for claim in bundle["claims"]}
        if any(not set(experiment["claim_ids"]) <= claim_ids for experiment in protocol[0]["experiments"]):
            raise ValueError("The frozen protocol refers to unknown assessment claims.")
    ids = set()
    supported_claims = set()
    compared_claims = set()
    for run in bundle["runs"]:
        if not isinstance(run, dict):
            raise ValueError("Each bundled run must be an object.")
        try:
            if run["id"] in ids:
                raise ValueError("Duplicate run ID.")
            supported, finished_at = check_run(bundle_path, run, bundle["paper"]["sha256"], protocol)
            supported_claims.update(supported)
            if finish_times is not None:
                finish_times[run["id"]] = finished_at
            if shareable:
                compared_claims.update(measurement["claim_id"] for measurement in run["measurements"]
                                       if measurement.get("paper_value") is not None)
            ids.add(run["id"])
        except (OSError, ValueError, TypeError, KeyError) as error:
            raise ValueError(f"Run {run.get('id', '(missing ID)')}: {error}") from error
    for claim in bundle["claims"]:
        if claim["outcome"] not in ("reproduced", "discrepant"):
            continue
        if claim["id"] not in supported_claims:
            raise ValueError(f"Claim {claim['id']} needs a comparable completed experiment.")
        if shareable and claim["id"] not in compared_claims:
            raise ValueError(f"Claim {claim['id']} needs a measurement with a non-null paper_value.")
    return len(ids)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--protocol-only", action="store_true", help="Validate a planned experiment protocol and print its SHA-256.")
    mode.add_argument("--require-protocol", action="store_true", help="Require a frozen protocol beside the assessment bundle.")
    parser.add_argument("--expected-sha256", help="Check the exact frozen bytes in protocol-only mode.")
    parser.add_argument("--draft", type=Path, help="Validate draft report bytes against evidence beside the assessment path.")
    parser.add_argument("--run-finish-times", action="store_true", help="Print the verified run IDs and finish timestamps as JSON.")
    args = parser.parse_args()
    if args.expected_sha256 is not None and not args.protocol_only:
        parser.error("--expected-sha256 requires --protocol-only.")
    if args.draft is not None and not args.require_protocol:
        parser.error("--draft requires --require-protocol.")
    try:
        if args.protocol_only:
            _, digest = check_protocol(args.artifact, args.expected_sha256)
            print(digest)
            return
        finish_times = {} if args.run_finish_times else None
        count = check_bundle(args.artifact, shareable=True, require_protocol=args.require_protocol,
                             draft_path=args.draft, finish_times=finish_times)
    except (OSError, ValueError, TypeError, KeyError) as error:
        parser.exit(1, f"{error}\n")
    if finish_times is not None:
        print(json.dumps(finish_times))
    else:
        print(f"Checked shareable bundle text and verified evidence for {count} experiment runs.")


if __name__ == "__main__":
    main()
