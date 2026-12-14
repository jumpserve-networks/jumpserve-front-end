"""Check frozen acquisition prerequisites and retain reusable evidence identities."""

import argparse
from hashlib import sha256
import json
import math
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from check_experiment_evidence import (
    DIGEST, IDENTIFIER, TRIAL_ENVIRONMENTS, assessment_file, campaign_collector_failure, campaign_path, campaign_pilots,
    campaign_raw_receipt, campaign_trial_receipt, check_protocol, collector_revision, file_digest, numeric, retained_file,
)


def read_json(path):
    return json.loads(path.read_bytes())


def valid_id(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None


def valid_digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


def read_capabilities(path):
    if path is None:
        return {}
    value = read_json(path)
    if (not isinstance(value, dict) or value.get("version") != 1 or
            not isinstance(value.get("image"), str) or not value["image"].startswith("sha256:") or
            not valid_digest(value["image"][7:]) or not isinstance(value.get("profiles"), dict) or
            not all(isinstance(profile, dict) for profile in value["profiles"].values())):
        raise ValueError("The hosted worker capability receipt is invalid.")
    return value


def planned_acquisitions(protocol):
    plans = protocol.get("acquisitions", [])
    if not isinstance(plans, list):
        raise ValueError("The frozen acquisitions must be a list.")
    experiment_ids = {experiment["id"] for experiment in protocol["experiments"]}
    scheduled = set()
    seen = set()
    for plan in plans:
        required = {"id", "experiment_ids", "requires"}
        if not isinstance(plan, dict) or not required <= set(plan) <= required | {"estimated_seconds"}:
            raise ValueError("Each acquisition needs an ID, experiment IDs and requirements.")
        estimate = plan.get("estimated_seconds")
        if "estimated_seconds" in plan and (type(estimate) is not int or not 1 <= estimate <= 172800):
            raise ValueError("An acquisition estimate must be a positive number of seconds within 48 hours.")
        name, experiments, requirements = plan["id"], plan["experiment_ids"], plan["requires"]
        if not valid_id(name) or name in seen:
            raise ValueError("Acquisition IDs must be valid and unique.")
        if (not isinstance(experiments, list) or not experiments or
                any(not valid_id(value) or value not in experiment_ids for value in experiments) or
                len(set(experiments)) != len(experiments) or scheduled.intersection(experiments)):
            raise ValueError(f"Acquisition {name} must identify distinct, unscheduled experiments.")
        if not isinstance(requirements, list):
            raise ValueError(f"Acquisition {name} needs a list of requirements.")
        requirement_ids = set()
        for requirement in requirements:
            kind, key = validate_requirement(requirement)
            if (kind, key) in requirement_ids:
                raise ValueError(f"Acquisition {name} repeats a requirement.")
            requirement_ids.add((kind, key))
        seen.add(name)
        scheduled.update(experiments)
    return plans, experiment_ids - scheduled


def validate_requirement(value):
    if (isinstance(value, dict) and set(value) == {"kind", "id"} and
            value["kind"] == "capability" and valid_id(value["id"])):
        return "capability", value["id"]
    if isinstance(value, dict) and value.get("kind") == "check":
        if (set(value) == {"kind", "id", "description"} and valid_id(value["id"]) and
                isinstance(value["description"], str) and value["description"].strip()):
            return "check", value["id"]
    if isinstance(value, dict) and value.get("kind") == "measurement":
        required = {"kind", "id", "description", "unit"}
        if (required <= set(value) <= required | {"minimum", "maximum"} and valid_id(value["id"]) and
                all(isinstance(value[key], str) and value[key].strip() for key in ("description", "unit")) and
                any(key in value for key in ("minimum", "maximum")) and
                all(numeric(value[key]) for key in ("minimum", "maximum") if key in value) and
                value.get("minimum", -math.inf) <= value.get("maximum", math.inf)):
            return "measurement", value["id"]
    if isinstance(value, dict) and value.get("kind") == "material":
        required = {"kind", "slot", "description"}
        if (required <= set(value) <= required | {"sha256", "revision"} and
                value["slot"] in ("file", "archive", "clarification") and
                isinstance(value["description"], str) and value["description"].strip() and
                ("sha256" not in value or valid_digest(value["sha256"])) and
                ("revision" not in value or (value["slot"] == "archive" and
                 isinstance(value["revision"], str) and value["revision"].strip()))):
            return "material", value["slot"]
    if isinstance(value, dict) and value.get("kind") == "artifact":
        if ({"kind", "file", "source", "revision"} <= set(value) <=
                {"kind", "file", "source", "revision", "sha256"} and
                all(isinstance(value[key], str) and value[key].strip() for key in ("file", "source", "revision")) and
                value["file"] == Path(value["file"]).name and value["file"] not in {".", "..", "manifest.json"} and
                ("sha256" not in value or valid_digest(value["sha256"]))):
            return "artifact", value["file"]
    raise ValueError("Use an approved artifact, supporting material, check, measurement or worker capability as a prerequisite.")


def evidence_file(root, name):
    if not isinstance(name, str) or not name:
        raise ValueError("An observation needs a relative evidence path.")
    path = assessment_file(root, name)
    relative = path.relative_to(root)
    if (len(relative.parts) < 2 or relative.parts[0] != "evidence" or
            relative.parts[1] in {"acquisitions", "preflight"}):
        raise ValueError("An observation must be retained under evidence outside the checkpoint and preflight directories.")
    return path


def observation(root, name):
    path = evidence_file(root, name)
    return {"path": path.relative_to(root).as_posix(), "sha256": file_digest(path)}


def approved_files(directory, paper_digest):
    if directory is None:
        return {}
    try:
        manifest = read_json(assessment_file(directory, "manifest.json"))
        if manifest["version"] != 1 or manifest["paper_sha256"] != paper_digest:
            return {}
        files = {entry["file"]: entry for entry in manifest["files"]}
        if len(files) != len(manifest["files"]):
            return {}
        return files
    except (OSError, KeyError, TypeError, ValueError):
        return {}


def artifact_identity(directory, files, requirement):
    name = requirement["file"]
    entry = files.get(name)
    if not entry:
        raise ValueError("Missing from the approved artifact manifest for this paper.")
    if any(entry.get(key) != requirement[key] for key in ("source", "revision")):
        raise ValueError("The approved artifact has a different source or revision.")
    digest = entry.get("sha256")
    if not valid_digest(digest) or requirement.get("sha256", digest) != digest:
        raise ValueError("The approved artifact has a different digest.")
    path = assessment_file(directory, name)
    if path.stat().st_size != entry.get("byte_count") or file_digest(path) != digest:
        raise ValueError("The staged bytes differ from the approved artifact.")
    return {"kind": "artifact", "file": name, "sha256": digest}


def material_identity(directory, requirement):
    if directory is None:
        raise ValueError("Supply the required supporting material.")
    manifest = read_json(assessment_file(directory, "manifest.json"))
    slot = requirement["slot"]
    if slot == "clarification":
        text = manifest.get("clarification")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Supply the requested setup clarification.")
        digest = sha256(text.encode()).hexdigest()
    else:
        entry = next((entry for entry in manifest["files"] if Path(entry["path"]).parts[:1] == (slot,)), None)
        if entry is None:
            raise ValueError("Supply the requested file or pinned code archive.")
        if "revision" in requirement and (manifest.get("repository") or {}).get("revision") != requirement["revision"]:
            raise ValueError("Supply the requested code revision.")
        path = assessment_file(directory, entry["path"])
        digest = file_digest(path)
        if digest != entry["sha256"] or path.stat().st_size != entry["byte_count"]:
            raise ValueError("The staged material differs from its recorded identity.")
    if requirement.get("sha256", digest) != digest:
        raise ValueError("The staged material has a different digest.")
    return {"kind": "material", "slot": slot, "sha256": digest}


def check_identity(root, checks, protocol_digest, requirement, environment, capabilities):
    if checks is None:
        raise ValueError("Supply the preflight receipts for the current testbed.")
    name = requirement["id"]
    try:
        path = assessment_file(checks, Path(environment) / f"{name}.json" if environment else f"{name}.json")
    except FileNotFoundError:
        path = assessment_file(checks, f"{name}.json")
    receipt = read_json(path)
    if (receipt["id"] != name or receipt["protocol_sha256"] != protocol_digest or
            receipt["status"] != "passed"):
        raise ValueError("The current testbed check has not passed for the frozen protocol.")
    if environment and (receipt.get("environment") != environment or receipt.get("worker_image") != capabilities["image"]):
        raise ValueError("The check was not recorded on the selected worker environment and image.")
    item = receipt["observation"]
    raw = assessment_file(root, item["path"])
    if not raw.is_relative_to(checks) or raw == path or file_digest(raw) != item["sha256"]:
        raise ValueError("The current testbed check lacks matching retained probe output.")
    identity = {"kind": requirement["kind"], "id": name, "sha256": file_digest(path)}
    if requirement["kind"] == "measurement":
        if raw.stat().st_size > 256_000:
            raise ValueError("Retain the compact numeric probe separately from its supporting logs.")
        item = read_json(raw)[name]
        value = item["value"]
        if (item["unit"] != requirement["unit"] or not numeric(value) or
                not requirement.get("minimum", -math.inf) <= value <= requirement.get("maximum", math.inf)):
            raise ValueError("The measured value or unit does not meet the frozen bounds.")
        identity.update(value=value, unit=item["unit"])
    return identity


def readiness(root, plan, directory, files, checks, protocol_digest, capabilities, materials=None, *, for_campaign=False):
    bindings = []
    blockers = []
    needed = [item["id"] for item in plan["requires"] if item["kind"] == "capability"]
    measured = any(item["kind"] == "measurement" for item in plan["requires"])
    profiles = capabilities.get("profiles", {})
    environments = [None]
    if needed or (measured and capabilities) or for_campaign:
        environments = [name for name in ("executor", "linux-accelerated", "linux-guest")
                        if (not for_campaign or name in TRIAL_ENVIRONMENTS) and
                        profiles.get(name) and all(profiles[name].get(key) is True for key in needed)]
        if not environments:
            blockers.append({"kind": "capability", "id": "worker-profile",
                             "reason": "No single probed worker environment supplies the required capabilities.",
                             "requires": needed})
    for requirement in plan["requires"]:
        kind, key = validate_requirement(requirement)
        if kind not in ("artifact", "material"):
            continue
        try:
            identity = (artifact_identity(directory, files, requirement) if kind == "artifact" else
                        material_identity(materials, requirement))
        except (OSError, KeyError, TypeError, ValueError) as error:
            message = str(error) if type(error) is ValueError else "Missing or invalid prerequisite evidence."
            blockers.append({"kind": kind, "id": key, "reason": message, "requirement": requirement})
        else:
            bindings.append(identity)
    tested = []
    for environment in environments:
        qualified = []
        unresolved = []
        for requirement in plan["requires"]:
            kind, key = validate_requirement(requirement)
            if kind not in ("check", "measurement"):
                continue
            try:
                qualified.append(check_identity(root, checks, protocol_digest, requirement, environment, capabilities))
            except (OSError, KeyError, TypeError, ValueError) as error:
                message = str(error) if type(error) is ValueError else "Missing or invalid prerequisite evidence."
                unresolved.append({"kind": kind, "id": key, "reason": message, "requirement": requirement,
                                   **({"environment": environment} if environment else {})})
        if not unresolved:
            if environment:
                bindings.append({"kind": "capabilities", "profile": environment, "image": capabilities["image"],
                                 "checks": {key: profiles[environment][key] for key in needed}})
            return bindings + qualified, blockers, environment
        tested.extend(unresolved)
    return bindings, blockers + tested, None


def checkpoint(root, path, protocol_digest, plan):
    try:
        item = read_json(assessment_file(root, path.relative_to(root)))
    except FileNotFoundError:
        return None
    if (not isinstance(item, dict) or item.get("version") != 1 or
            item.get("protocol_sha256") != protocol_digest or item.get("acquisition_id") != plan["id"] or
            not isinstance(item.get("observations"), list) or not item["observations"]):
        raise ValueError(f"Acquisition {plan['id']} has a checkpoint for different inputs.")
    if [observation(root, row["path"]) for row in item["observations"]] != item["observations"]:
        raise ValueError(f"Acquisition {plan['id']} has different retained evidence bytes.")
    return item


def save_checkpoint(path, item):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temporary:
        scratch = Path(temporary.name)
        try:
            json.dump(item, temporary, indent=2)
            temporary.write("\n")
            temporary.flush()
            os.fsync(temporary.fileno())
            os.link(scratch, path)
        finally:
            scratch.unlink(missing_ok=True)


def active_collector(root, experiment, digest):
    collectors = root / campaign_path(experiment) / "collectors"
    if not collectors.exists():
        return experiment["campaign"]["collector"]["sha256"]
    leaves = {}
    for directory in sorted(collectors.iterdir()):
        revision = directory / "revision.json"
        if revision.is_file():
            version = directory.name
            history = collector_revision(root, experiment, digest, version)
            leaves[version] = (history - {version}, read_json(revision)["registered_at"])
    revisions = [version for version in leaves if not any(version in history for history, _ in leaves.values())]
    return max(revisions, key=lambda version: (leaves[version][1], version)) if revisions else experiment["campaign"]["collector"]["sha256"]


def campaign_progress(root, plan, experiments, digest):
    selected = [experiments[exp] for exp in plan["experiment_ids"]]
    if any("campaign" not in experiment for experiment in selected):
        return {}
    pending = []
    next_seconds = []
    repairs = []
    collectors = []
    completed_count = 0
    for experiment in selected:
        campaign = experiment["campaign"]
        collected = "collector" in campaign
        collector = active_collector(root, experiment, digest) if collected else None
        failure = campaign_collector_failure(root, experiment, collector) if collected else None
        pilots = set(campaign_pilots(campaign))
        trials = sorted(campaign["trials"], key=lambda trial: trial["id"] not in pilots)
        experiment_pending = []
        captures = 0
        for trial in trials:
            relative = campaign_path(experiment, trial)
            receipt = relative / "collections" / collector / "completed.json" if collected else relative / "completed.json"
            captured = campaign_raw_receipt(root, experiment, trial, digest) if collected else None
            captures += int(captured is not None)
            if not failure and retained_file(root, receipt):
                campaign_trial_receipt(root, experiment, trial, digest, collector)
                completed_count += 1
            else:
                acquisition = 0 if captured else trial["timeout_seconds"] + 3
                collection = campaign["collector"]["timeout_seconds"] + 3 if collected else 0
                experiment_pending.append(acquisition + collection)
        if collected and not failure and captures:
            collectors.append({"experiment_id": experiment["id"], "collector_sha256": collector, "retained_captures": captures})
        if failure:
            repairs.append({"experiment_id": experiment["id"], "collector_sha256": collector,
                            "retained_captures": captures, **failure})
        if experiment_pending:
            next_seconds.append(experiment_pending[0])
            pending.extend(experiment_pending)
    launch_seconds = 10 if pending else 0
    return {"campaign": {"completed_trials": completed_count, "pending_trials": len(pending),
                         "shortest_trial_seconds": min(next_seconds, default=0) + launch_seconds,
                         **({"collector_repairs": repairs} if repairs else {}),
                         **({"collectors": collectors} if collectors else {})},
            "estimated_seconds": max(1, sum(pending) + launch_seconds)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--protocol", type=Path, default=Path("experiment-protocol.json"))
    parser.add_argument("--expected-sha256", help="Verify the exact frozen protocol digest before proceeding.")
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--materials", type=Path, help="Read-only staged supporting materials.")
    parser.add_argument("--checks", type=Path, help="Current receipt directory under evidence/preflight.")
    parser.add_argument("--capabilities", type=Path, help="Read-only hosted worker capability receipt.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="Print a claim-linked readiness and evidence report.")
    record = commands.add_parser("record", help="Checkpoint retained observations from one completed acquisition.")
    record.add_argument("acquisition_id")
    record.add_argument("observations", nargs="+")
    args = parser.parse_args()

    try:
        protocol_path = args.protocol.resolve(strict=True)
        root = protocol_path.parent
        protocol, digest = check_protocol(protocol_path, args.expected_sha256)
        plans, unplanned = planned_acquisitions(protocol)
        experiments = {experiment["id"]: experiment for experiment in protocol["experiments"]}
        directory = args.artifacts.resolve() if args.artifacts else None
        files = approved_files(directory, protocol["paper_sha256"])
        materials = args.materials.resolve() if args.materials else None
        checks = args.checks.resolve() if args.checks else None
        if checks is not None and not checks.is_relative_to(root / "evidence" / "preflight"):
            raise ValueError("Preflight receipts must come from a directory under evidence/preflight.")
        capabilities = read_capabilities(args.capabilities)
        checkpoints = root / "evidence" / "acquisitions"
        if checkpoints.resolve() != checkpoints:
            raise ValueError("The acquisition checkpoint directory must be inside the assessment workspace.")

        if args.command == "record":
            plan = next((plan for plan in plans if plan["id"] == args.acquisition_id), None)
            if plan is None:
                raise ValueError("Unknown acquisition ID in the frozen protocol.")
            path = checkpoints / f"{plan['id']}.json"
            entries = [observation(root, name) for name in args.observations]
            if len({entry["path"] for entry in entries}) != len(entries):
                raise ValueError("An acquisition must record distinct observation files.")
            existing = checkpoint(root, path, digest, plan)
            if existing is None:
                for_campaign = any("campaign" in experiments[exp] for exp in plan["experiment_ids"])
                bindings, blockers, _ = readiness(root, plan, directory, files, checks, digest, capabilities, materials,
                                                  for_campaign=for_campaign)
                if blockers:
                    raise ValueError("The acquisition has unmet prerequisites. Check status before recording it.")
                item = {"version": 1, "protocol_sha256": digest, "acquisition_id": plan["id"],
                        "inputs": bindings, "observations": entries}
                checkpoints.mkdir(mode=0o700, parents=True, exist_ok=True)
                try:
                    save_checkpoint(path, item)
                except FileExistsError:
                    existing = checkpoint(root, path, digest, plan)
                    if existing != item:
                        raise ValueError("A concurrent acquisition recorded different evidence.") from None
                existing = item
            if existing["observations"] != entries:
                raise ValueError("This acquisition already has different retained evidence.")
            print(json.dumps(existing))
            return

        report = {"protocol_sha256": digest, "acquisitions": [], "unplanned_experiments": sorted(unplanned)}
        for plan in plans:
            path = checkpoints / f"{plan['id']}.json"
            progress = {}
            try:
                item = checkpoint(root, path, digest, plan)
                for_campaign = any("campaign" in experiments[exp] for exp in plan["experiment_ids"])
                _, blockers, environment = (readiness(root, plan, directory, files, checks, digest, capabilities, materials,
                                                      for_campaign=for_campaign)
                                            if item is None else ([], [], None))
                if not item:
                    progress = campaign_progress(root, plan, experiments, digest)
            except (OSError, KeyError, TypeError, ValueError):
                item = None
                environment = None
                blockers = [{"kind": "checkpoint", "id": plan["id"],
                             "reason": "Recover the retained checkpoint and its exact observations before resuming this acquisition."}]
            report["acquisitions"].append({
                "id": plan["id"], "experiment_ids": plan["experiment_ids"],
                "claim_ids": list(dict.fromkeys(claim for exp in plan["experiment_ids"]
                                               for claim in experiments[exp]["claim_ids"])),
                "state": "recorded" if item else "blocked" if blockers else "ready",
                "fresh": all(experiments[exp]["mode"] != "replay" for exp in plan["experiment_ids"]),
                "environment": environment,
                "estimated_seconds": plan.get("estimated_seconds"),
                "blockers": blockers, "observations": item["observations"] if item else [], **progress,
            })
        print(json.dumps(report, indent=2))
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
