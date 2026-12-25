#!/usr/bin/env python3
"""Submit a frozen AWS experiment to the hosted coordinator."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
from tempfile import NamedTemporaryFile
import time

EXCHANGE = Path("/aws-testbed")
VERSION = "jumpserve-hosted-aws-v1"
RUNBOOK_VERSION = "jumpserve-hosted-aws-runbook-v1"
IDENTIFIER = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,39}")
DIGEST = re.compile(r"[a-f0-9]{64}")
REGION = re.compile(r"[a-z]{2}(?:-[a-z]+)+-[0-9]+")
RUNBOOK_REVISION = re.compile(r"[1-9][0-9]{0,8}")
RUNBOOK_INPUT = re.compile(r"Input[A-Za-z0-9]{1,40}")
INSTANCE_AMIS = {
    "t3.small": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    "t3.medium": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    "t4g.small": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
    "t4g.medium": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
}
MAX_PLAN = 96 * 1024
MAX_REQUEST = 140 * 1024
MAX_RESULT = 6 * 1024 * 1024
MAX_PROTOCOL = 2_000_000
MAX_CAPABILITIES = 64 * 1024


def file_bytes(path, maximum):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError("Expected a regular AWS testbed file.")
        data = source.read(maximum + 1)
    if len(data) > maximum:
        raise ValueError("The AWS testbed file exceeds the transfer limit.")
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def identifier(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None


def json_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def atomic_write(path, data):
    with NamedTemporaryFile(dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(data)
            file.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def read_plan(data):
    plan = json.loads(data)
    if not isinstance(plan, dict):
        raise ValueError("Use a versioned hosted AWS experiment plan.")
    minutes = plan.get("lease_minutes")
    if type(minutes) is not int or not 5 <= minutes <= 45:
        raise ValueError("A hosted AWS lease must last between 5 and 45 minutes.")
    if plan.get("version") == RUNBOOK_VERSION:
        fields = {"version", "lease_minutes", "region", "capability", "revision", "document_sha256", "inputs"}
        if (set(plan) != fields or not identifier(plan["capability"]) or
                not isinstance(plan["region"], str) or not REGION.fullmatch(plan["region"]) or
                not isinstance(plan["revision"], str) or not RUNBOOK_REVISION.fullmatch(plan["revision"]) or
                not isinstance(plan["document_sha256"], str) or not DIGEST.fullmatch(plan["document_sha256"])):
            raise ValueError("Select a published AWS capability, exact revision, document hash, and Region.")
        inputs = plan["inputs"]
        if (not isinstance(inputs, dict) or len(inputs) > 16 or any(
                not RUNBOOK_INPUT.fullmatch(name) or not isinstance(value, str) or
                not 1 <= len(value.encode("utf-8")) <= 1024 or any(ord(char) < 32 for char in value)
                for name, value in inputs.items())):
            raise ValueError("Supply bounded string inputs declared by the AWS capability.")
        return plan
    if set(plan) != {"version", "lease_minutes", "nodes", "links"} or plan["version"] != VERSION:
        raise ValueError("Use a versioned hosted AWS plan with nodes, links, and a lease duration.")
    nodes = plan["nodes"]
    if not isinstance(nodes, list) or not 1 <= len(nodes) <= 4:
        raise ValueError("Request one to four EC2 endpoints per experiment lease.")
    names = set()
    for node in nodes:
        required = {"name", "region", "instance_type", "script"}
        if (not isinstance(node, dict) or not required <= set(node) <= required | {"availability_zone"} or
                not identifier(node["name"]) or node["name"] in names or not isinstance(node["region"], str) or
                not REGION.fullmatch(node["region"]) or not isinstance(node["instance_type"], str) or
                node["instance_type"] not in INSTANCE_AMIS or not isinstance(node["script"], str) or
                not node["script"].strip() or "\x00" in node["script"]):
            raise ValueError("Each endpoint needs a unique name, AWS Region, supported instance type and shell script.")
        zone = node.get("availability_zone")
        if "availability_zone" in node and (not isinstance(zone, str) or not identifier(zone) or not zone.startswith(node["region"])):
            raise ValueError("The requested Availability Zone must belong to the endpoint's Region.")
        node["script"].encode("utf-8")
        names.add(node["name"])
    links = plan["links"]
    if not isinstance(links, list) or len(links) > 32:
        raise ValueError("Specify up to 32 directed links between leased endpoints.")
    unique = set()
    for link in links:
        if (not isinstance(link, dict) or set(link) != {"source", "target", "protocol", "port"} or
                not identifier(link["source"]) or not identifier(link["target"]) or
                not {link["source"], link["target"]} <= names or link["source"] == link["target"] or
                link["protocol"] not in ("tcp", "udp") or type(link["port"]) is not int or not 1024 <= link["port"] <= 65535):
            raise ValueError("Links need distinct leased peers and a TCP or UDP port between 1024 and 65535.")
        key = (link["source"], link["target"], link["protocol"], link["port"])
        if key in unique:
            raise ValueError("Duplicate testbed link.")
        unique.add(key)
    return plan


def request_bytes(protocol, experiment, plan):
    if not identifier(experiment) or len(plan) > MAX_PLAN:
        raise ValueError("Use a protocol experiment ID and a bounded AWS plan.")
    read_plan(plan)
    return json_bytes({
        "version": VERSION, "experiment_id": experiment, "protocol_sha256": digest(protocol),
        "plan": base64.b64encode(plan).decode("ascii"),
    })


def read_request(data, protocol, paper_sha):
    request = json.loads(data)
    if (not isinstance(request, dict) or set(request) != {"version", "experiment_id", "protocol_sha256", "plan"} or
            request["version"] != VERSION or not identifier(request["experiment_id"]) or
            request["protocol_sha256"] != digest(protocol) or not isinstance(request["plan"], str) or
            data != json_bytes(request)):
        raise ValueError("The AWS request must match the exact checkpointed protocol.")
    plan = base64.b64decode(request["plan"], validate=True)
    if len(plan) > MAX_PLAN or request["plan"] != base64.b64encode(plan).decode("ascii"):
        raise ValueError("The AWS experiment plan exceeds the transfer limit or has an invalid encoding.")
    frozen = json.loads(protocol)
    if frozen["version"] != "jumpserve-experiment-protocol-v1" or frozen["paper_sha256"] != paper_sha:
        raise ValueError("The checkpointed AWS protocol belongs to another paper.")
    experiment = next((item for item in frozen["experiments"] if item["id"] == request["experiment_id"]), None)
    if not experiment or experiment.get("mode") not in ("reproduction", "adaptation") or experiment.get("aws_testbed") != digest(plan):
        raise ValueError("Freeze the exact AWS plan digest in the selected experiment before requesting a lease.")
    return request, read_plan(plan)


def submit(protocol_path, experiment, plan_path, output, wait_seconds):
    protocol = file_bytes(protocol_path, MAX_PROTOCOL)
    data = request_bytes(protocol, experiment, file_bytes(plan_path, MAX_PLAN))
    request_id = digest(data)
    paper_sha = json.loads(protocol)["paper_sha256"]
    read_request(data, protocol, paper_sha)
    if not (EXCHANGE / "requests").is_dir() or not (EXCHANGE / "responses").is_dir():
        raise ValueError("This worker has no hosted AWS experiment exchange.")
    request = EXCHANGE / "requests" / f"{request_id}.json"
    response = EXCHANGE / "responses" / request.name
    atomic_write(request, data)
    expires = time.monotonic() + wait_seconds
    while True:
        try:
            raw = file_bytes(response, MAX_RESULT)
            break
        except FileNotFoundError:
            if time.monotonic() >= expires:
                raise ValueError(f"AWS request {request_id} is still pending. Check the same request to retrieve its result.")
            time.sleep(2)
    result = json.loads(raw)
    if result.get("request_id") != request_id or result.get("version") != VERSION:
        raise ValueError("The hosted AWS receipt does not match the request.")
    output.mkdir(parents=True, exist_ok=True)
    atomic_write(output / "receipt.json", raw)
    print(f"{result['status']}: {output / 'receipt.json'}")
    return 0 if result["status"] == "completed" else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list-managed", action="store_true", help="List managed AWS experiment capabilities.")
    parser.add_argument("--protocol", type=Path, default=Path("experiment-protocol.json"))
    parser.add_argument("--experiment")
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--wait-seconds", type=int, default=2700)
    args = parser.parse_args()
    try:
        if args.list_managed:
            path = EXCHANGE / "responses" / "capabilities.json"
            try:
                sys.stdout.buffer.write(file_bytes(path, MAX_CAPABILITIES))
            except FileNotFoundError:
                print("[]")
            return 0
        if not all((args.experiment, args.plan, args.output)):
            parser.error("--experiment, --plan, and --output are required to submit a plan")
        if not 0 <= args.wait_seconds <= 3600:
            raise ValueError("Use a bounded wait in seconds.")
        return submit(args.protocol, args.experiment, args.plan, args.output, args.wait_seconds)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
