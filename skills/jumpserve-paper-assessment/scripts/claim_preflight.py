"""Check frozen acquisition prerequisites and retain reusable evidence identities."""

import argparse
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from check_experiment_evidence import DIGEST, IDENTIFIER, assessment_file, check_protocol, file_digest


def read_json(path):
    return json.loads(path.read_bytes())


def valid_id(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None


def valid_digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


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
    if isinstance(value, dict) and value.get("kind") == "artifact":
        if ({"kind", "file", "source", "revision"} <= set(value) <=
                {"kind", "file", "source", "revision", "sha256"} and
                all(isinstance(value[key], str) and value[key].strip() for key in ("file", "source", "revision")) and
                value["file"] == Path(value["file"]).name and value["file"] not in {".", "..", "manifest.json"} and
                ("sha256" not in value or valid_digest(value["sha256"]))):
            return "artifact", value["file"]
    raise ValueError("Use an approved artifact, a named check or a worker capability as a prerequisite.")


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


def check_identity(root, checks, protocol_digest, requirement, environment, capabilities):
    if checks is None:
        raise ValueError("Supply the preflight receipts for the current testbed.")
    name = requirement["id"]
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
    return {"kind": "check", "id": name, "sha256": file_digest(path)}


def readiness(root, plan, directory, files, checks, protocol_digest, capabilities):
    bindings = []
    blockers = []
    needed = [item["id"] for item in plan["requires"] if item["kind"] == "capability"]
    environment = next((name for name in ("executor", "linux-guest")
                        if needed and all(capabilities.get("profiles", {}).get(name, {}).get(key) for key in needed)), None)
    if needed:
        if environment is None:
            blockers.append({"kind": "capability", "id": "worker-profile",
                             "reason": "No single probed worker environment supplies the required capabilities.",
                             "requires": needed})
        else:
            bindings.append({"kind": "capabilities", "profile": environment, "image": capabilities["image"],
                             "checks": {key: capabilities["profiles"][environment][key] for key in needed}})
    for requirement in plan["requires"]:
        kind, key = validate_requirement(requirement)
        if kind == "capability":
            continue
        try:
            if kind == "artifact":
                identity = artifact_identity(directory, files, requirement)
            else:
                identity = check_identity(root, checks, protocol_digest, requirement, environment, capabilities)
        except (OSError, KeyError, TypeError, ValueError) as error:
            message = str(error) if type(error) is ValueError else "Missing or invalid prerequisite evidence."
            blockers.append({"kind": kind, "id": key, "reason": message, "requirement": requirement})
        else:
            bindings.append(identity)
    return bindings, blockers, environment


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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--protocol", type=Path, default=Path("experiment-protocol.json"))
    parser.add_argument("--expected-sha256", help="Verify the exact frozen protocol digest before proceeding.")
    parser.add_argument("--artifacts", type=Path)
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
        checks = args.checks.resolve() if args.checks else None
        if checks is not None and not checks.is_relative_to(root / "evidence" / "preflight"):
            raise ValueError("Preflight receipts must come from a directory under evidence/preflight.")
        capabilities = read_json(args.capabilities) if args.capabilities else {}
        if args.capabilities and (not isinstance(capabilities, dict) or capabilities.get("version") != 1 or
                                  not isinstance(capabilities.get("image"), str) or
                                  not capabilities["image"].startswith("sha256:") or
                                  not valid_digest(capabilities["image"][7:]) or
                                  not isinstance(capabilities.get("profiles"), dict) or
                                  not all(isinstance(profile, dict) for profile in capabilities["profiles"].values())):
            raise ValueError("The hosted worker capability receipt is invalid.")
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
                bindings, blockers, _ = readiness(root, plan, directory, files, checks, digest, capabilities)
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
            try:
                item = checkpoint(root, path, digest, plan)
                _, blockers, environment = (readiness(root, plan, directory, files, checks, digest, capabilities)
                                            if item is None else ([], [], None))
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
                "blockers": blockers, "observations": item["observations"] if item else [],
            })
        print(json.dumps(report, indent=2))
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
