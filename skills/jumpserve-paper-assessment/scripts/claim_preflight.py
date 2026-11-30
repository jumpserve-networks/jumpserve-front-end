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
        if not isinstance(plan, dict) or set(plan) != {"id", "experiment_ids", "requires"}:
            raise ValueError("Each acquisition needs an ID, experiment IDs and requirements.")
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
    raise ValueError("Use an approved artifact identity or a named preflight check as a prerequisite.")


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


def check_identity(root, checks, protocol_digest, requirement):
    if checks is None:
        raise ValueError("Supply the preflight receipts for the current testbed.")
    name = requirement["id"]
    path = assessment_file(checks, f"{name}.json")
    receipt = read_json(path)
    if (receipt["id"] != name or receipt["protocol_sha256"] != protocol_digest or
            receipt["status"] != "passed"):
        raise ValueError("The current testbed check has not passed for the frozen protocol.")
    item = receipt["observation"]
    raw = assessment_file(root, item["path"])
    if not raw.is_relative_to(checks) or raw == path or file_digest(raw) != item["sha256"]:
        raise ValueError("The current testbed check lacks matching retained probe output.")
    return {"kind": "check", "id": name, "sha256": file_digest(path)}


def readiness(root, plan, directory, files, checks, protocol_digest):
    bindings = []
    blockers = []
    for requirement in plan["requires"]:
        kind, key = validate_requirement(requirement)
        try:
            if kind == "artifact":
                identity = artifact_identity(directory, files, requirement)
            else:
                identity = check_identity(root, checks, protocol_digest, requirement)
        except (OSError, KeyError, TypeError, ValueError) as error:
            message = str(error) if type(error) is ValueError else "Missing or invalid prerequisite evidence."
            blockers.append({"kind": kind, "id": key, "reason": message, "requirement": requirement})
        else:
            bindings.append(identity)
    return bindings, blockers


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
                bindings, blockers = readiness(root, plan, directory, files, checks, digest)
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
                _, blockers = readiness(root, plan, directory, files, checks, digest) if item is None else ([], [])
            except (OSError, KeyError, TypeError, ValueError):
                item = None
                blockers = [{"kind": "checkpoint", "id": plan["id"],
                             "reason": "Recover the retained checkpoint and its exact observations before resuming this acquisition."}]
            report["acquisitions"].append({
                "id": plan["id"], "experiment_ids": plan["experiment_ids"],
                "claim_ids": list(dict.fromkeys(claim for exp in plan["experiment_ids"]
                                               for claim in experiments[exp]["claim_ids"])),
                "state": "recorded" if item else "blocked" if blockers else "ready",
                "blockers": blockers, "observations": item["observations"] if item else [],
            })
        print(json.dumps(report, indent=2))
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
