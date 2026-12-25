"""Coordinator-side provisioning for frozen AWS experiments."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from datetime import datetime, timezone
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import signal
import subprocess
import sys
from tempfile import TemporaryFile
import time
import urllib.request

SKILL = Path(__file__).resolve().parents[1] / "skills/jumpserve-paper-assessment/scripts"
sys.path.insert(0, str(SKILL))
import aws_testbed as aws  # noqa: E402
import hosted_aws_testbed as contract  # noqa: E402
import jumpserve_hosted_aws_runbooks as runbooks  # noqa: E402

PROFILE = "jumpserve-hosted-experiment"
CONTROL_REGION = "us-east-1"
NODE_TAG = "JumpServeHostedTestbed"
SSH_PORT = 443
CAPTURE_LIMIT = 1024 * 1024


def call(region, service, operation, **inputs):
    return aws.aws(PROFILE, region, service, operation, **inputs)


def coordinator_ipv4():
    # Only the trusted EC2 coordinator queries its own recorded public address.
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = "http://169.254.169.254/latest/"
    token = urllib.request.Request(base + "api/token", method="PUT",
                                   headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
    with client.open(token, timeout=3) as response:
        identity = response.read(4096).decode("ascii")
    address = urllib.request.Request(base + "meta-data/public-ipv4",
                                     headers={"X-aws-ec2-metadata-token": identity})
    with client.open(address, timeout=3) as response:
        return public_ipv4(response.read(64).decode("ascii"))


def public_ipv4(value):
    address = IPv4Address(value)
    if not address.is_global:
        raise ValueError("The AWS lease did not provide a public IPv4 address.")
    return str(address)


def check_regions(nodes):
    aws.verify_account(PROFILE, CONTROL_REGION, aws.HOSTED_SCOPE)
    regions = call(CONTROL_REGION, "ec2", "describe-regions", AllRegions=True)
    enabled = {item["RegionName"] for item in regions["Regions"]
               if item["OptInStatus"] in ("opt-in-not-required", "opted-in")}
    available_zones = {}
    offerings = {}
    for region, instance in sorted({(node["region"], node["instance_type"]) for node in nodes}):
        if region not in enabled:
            raise ValueError(f"EC2 Region {region} is unavailable to the JumpServe account.")
        if region not in available_zones:
            zones = call(region, "ec2", "describe-availability-zones", Filters=[
                {"Name": "state", "Values": ["available"]}, {"Name": "zone-type", "Values": ["availability-zone"]},
            ])
            available_zones[region] = {item["ZoneName"] for item in zones["AvailabilityZones"]}
        offers = call(region, "ec2", "describe-instance-type-offerings", LocationType="availability-zone",
                      Filters=[{"Name": "instance-type", "Values": [instance]}])
        offerings[region, instance] = {item["Location"] for item in offers["InstanceTypeOfferings"]
                                       if item["InstanceType"] == instance and item["Location"] in available_zones[region]}
    placement = {}
    for node in nodes:
        zones = offerings[node["region"], node["instance_type"]]
        zone = node.get("availability_zone") or min(zones, default=None)
        if zone not in zones:
            location = node.get("availability_zone", node["region"])
            raise ValueError(f"{node['instance_type']} is unavailable in {location}.")
        placement[node["name"]] = zone
    return placement


def node_template(node, availability_zone, coordinator_ip, public_key):
    ref = lambda name: {"Ref": name}
    tags = [{"Key": NODE_TAG, "Value": "true"}]
    # Public address routing is used for measurements. Keep DNS resolution and all
    # outbound paths off except for the explicit, leased peer rules added later.
    bootstrap = """#!/bin/bash
set -eu
useradd --create-home --shell /bin/bash --password NP jumpserve
install -d -m 700 -o jumpserve -g jumpserve /home/jumpserve/.ssh
printf '%s\\n' @KEY@ > /home/jumpserve/.ssh/authorized_keys
chown jumpserve:jumpserve /home/jumpserve/.ssh/authorized_keys
chmod 600 /home/jumpserve/.ssh/authorized_keys
restorecon -RF /home/jumpserve/.ssh
cat > /etc/ssh/sshd_config.d/00-jumpserve.conf <<'SSH'
Port 443
AllowUsers jumpserve
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
DisableForwarding yes
SSH
sshd -t
systemctl restart sshd
touch /run/jumpserve-testbed-ready
""".replace("@KEY@", shlex.quote("restrict " + public_key))
    resources = {
        "Vpc": {"Type": "AWS::EC2::VPC", "Properties": {
            "CidrBlock": "10.254.0.0/24", "EnableDnsSupport": False, "EnableDnsHostnames": False, "Tags": tags}},
        "Gateway": {"Type": "AWS::EC2::InternetGateway", "Properties": {"Tags": tags}},
        "Attach": {"Type": "AWS::EC2::VPCGatewayAttachment", "Properties": {
            "VpcId": ref("Vpc"), "InternetGatewayId": ref("Gateway")}},
        "Subnet": {"Type": "AWS::EC2::Subnet", "Properties": {
            "VpcId": ref("Vpc"), "CidrBlock": "10.254.0.0/28", "AvailabilityZone": ref("Zone"), "Tags": tags}},
        "Routes": {"Type": "AWS::EC2::RouteTable", "Properties": {"VpcId": ref("Vpc"), "Tags": tags}},
        "Route": {"Type": "AWS::EC2::Route", "DependsOn": "Attach", "Properties": {
            "RouteTableId": ref("Routes"), "DestinationCidrBlock": "0.0.0.0/0", "GatewayId": ref("Gateway")}},
        "Associate": {"Type": "AWS::EC2::SubnetRouteTableAssociation", "Properties": {
            "SubnetId": ref("Subnet"), "RouteTableId": ref("Routes")}},
        "PeerSecurity": {"Type": "AWS::EC2::SecurityGroup", "Properties": {
            "VpcId": ref("Vpc"), "GroupDescription": "JumpServe hosted leased peers", "Tags": tags,
            "SecurityGroupIngress": [{"IpProtocol": "tcp", "FromPort": SSH_PORT, "ToPort": SSH_PORT,
                                      "CidrIp": f"{coordinator_ip}/32"}],
            # An explicit inert rule suppresses CloudFormation's default allow-all egress.
            "SecurityGroupEgress": [{"IpProtocol": "tcp", "FromPort": 1, "ToPort": 1, "CidrIp": "10.254.0.1/32"}]}},
        "Node": {"Type": "AWS::EC2::Instance", "DependsOn": ["Route", "Associate"], "Properties": {
            "ImageId": ref("Ami"), "InstanceType": node["instance_type"], "Tags": tags,
            "CreditSpecification": {"CPUCredits": "standard"},
            "MetadataOptions": {"HttpTokens": "required", "HttpPutResponseHopLimit": 1, "HttpProtocolIpv6": "disabled"},
            "NetworkInterfaces": [{"DeviceIndex": "0", "AssociatePublicIpAddress": True,
                                   "DeleteOnTermination": True, "GroupSet": [ref("PeerSecurity")], "SubnetId": ref("Subnet")}],
            "BlockDeviceMappings": [{"DeviceName": "/dev/xvda", "Ebs": {
                "Encrypted": True, "VolumeType": "gp3", "VolumeSize": 8, "DeleteOnTermination": True}}],
            "PropagateTagsToVolumeOnCreation": True, "UserData": {"Fn::Base64": bootstrap},
        }},
    }
    return {"Parameters": {"Ami": {"Type": "AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>",
                                  "Default": contract.INSTANCE_AMIS[node["instance_type"]]},
                           "Zone": {"Type": "AWS::EC2::AvailabilityZone::Name", "Default": availability_zone}},
            "Resources": resources, "Outputs": {
                "InstanceId": {"Value": ref("Node")}, "SecurityGroup": {"Value": {"Fn::GetAtt": ["PeerSecurity", "GroupId"]}},
                "PublicIp": {"Value": {"Fn::GetAtt": ["Node", "PublicIp"]}},
                "ImageId": {"Value": ref("Ami")},
                "AvailabilityZone": {"Value": {"Fn::GetAtt": ["Node", "AvailabilityZone"]}},
            }}


def configure_links(nodes, links):
    for link in links:
        source, target = nodes[link["source"]], nodes[link["target"]]
        for endpoint, peer, direction in ((source, target, "egress"), (target, source, "ingress")):
            try:
                call(endpoint["region"], "ec2", f"authorize-security-group-{direction}", GroupId=endpoint["security_group"],
                     IpPermissions=[{"IpProtocol": link["protocol"], "FromPort": link["port"], "ToPort": link["port"],
                                     "IpRanges": [{"CidrIp": f"{peer['address']}/32"}]}])
            except aws.AwsError as error:
                if error.code != "InvalidPermission.Duplicate":
                    raise


def ssh_args(directory, node):
    return ["ssh", "-F", "/dev/null", "-T", "-p", str(SSH_PORT), "-i", str(directory / "identity"),
            "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
            "-o", "ClearAllForwardings=yes", "-o", "StrictHostKeyChecking=accept-new",
            "-o", f"UserKnownHostsFile={directory / 'known_hosts'}", "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2",
            f"jumpserve@{node['address']}"]


def capture(command, script, timeout):
    """Read binary stdout and stderr up to a fixed per-endpoint limit."""
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    deadline = time.monotonic() + timeout
    reason = None
    with TemporaryFile() as source:
        source.write(script)
        source.seek(0)
        with subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            try:
                with selectors.DefaultSelector() as streams:
                    streams.register(process.stdout, selectors.EVENT_READ, "stdout")
                    streams.register(process.stderr, selectors.EVENT_READ, "stderr")
                    while streams.get_map():
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            reason = "workload_timeout"
                            break
                        for key, _ in streams.select(min(remaining, 1)):
                            block = os.read(key.fd, 65536)
                            room = CAPTURE_LIMIT - sum(map(len, buffers.values()))
                            buffers[key.data].extend(block[:room])
                            if not block:
                                streams.unregister(key.fileobj)
                            if len(block) > room:
                                reason = "output_limit"
                                break
                        if reason:
                            break
                if reason is None:
                    try:
                        process.wait(timeout=max(0, deadline - time.monotonic()))
                    except subprocess.TimeoutExpired:
                        reason = "workload_timeout"
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
    return {
        "exit_code": process.returncode, "reason": reason,
        **{name: {"base64": base64.b64encode(data).decode("ascii"), "sha256": contract.digest(data)}
           for name, data in buffers.items()},
    }


def run_workloads(directory, plan):
    outputs = json.loads(Path(os.environ["JUMPSERVE_AWS_OUTPUTS"]).read_bytes())
    expires = datetime.fromisoformat(os.environ["JUMPSERVE_AWS_EXPIRES_AT"].replace("Z", "+00:00"))
    nodes = {}
    if len(outputs) != len(plan["nodes"]):
        raise RuntimeError("The lease returned a different number of endpoints than requested.")
    for requested, deployed in zip(plan["nodes"], outputs):
        identity = deployed["outputs"]
        if (requested["region"] != deployed["region"] or
                identity["AvailabilityZone"] != requested.get("availability_zone", identity["AvailabilityZone"]) or
                not re.fullmatch(r"sg-[0-9a-f]+", identity["SecurityGroup"]) or
                not re.fullmatch(r"i-[0-9a-f]+", identity["InstanceId"]) or
                not re.fullmatch(r"ami-[0-9a-f]+", identity["ImageId"])):
            raise RuntimeError("The leased endpoint identity differs from the frozen request.")
        nodes[requested["name"]] = {
            "region": deployed["region"], "availability_zone": identity["AvailabilityZone"],
            "instance_id": identity["InstanceId"], "instance_type": requested["instance_type"], "image_id": identity["ImageId"],
            "stack_id": deployed["stack_id"], "address": public_ipv4(identity["PublicIp"]),
            "security_group": identity["SecurityGroup"],
        }
    configure_links(nodes, plan["links"])
    peers = json.dumps({name: node["address"] for name, node in nodes.items()}, sort_keys=True)

    def remaining():
        return (expires - datetime.now(timezone.utc)).total_seconds() - 5

    def ready(node):
        before = time.monotonic() + min(180, max(0, remaining()))
        while time.monotonic() < before and remaining() > 0:
            with suppress(subprocess.TimeoutExpired):
                result = subprocess.run([*ssh_args(directory, node), "test -f /run/jumpserve-testbed-ready"],
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, timeout=min(10, max(1, remaining())))
                if result.returncode == 0:
                    return True
            time.sleep(3)
        return False

    def run_node(request):
        name = request["name"]
        node = nodes[name]
        script = request["script"].encode()
        timeout = max(1, int(remaining()))
        command = f"env JUMPSERVE_AWS_NODE={shlex.quote(name)} JUMPSERVE_AWS_PEERS={shlex.quote(peers)} timeout -k 2 {timeout} /bin/bash -s"
        started = aws.now().isoformat()
        result = capture([*ssh_args(directory, node), command], script, timeout)
        return {"name": name, **node, "script_sha256": contract.digest(script), "started_at": started,
                "finished_at": aws.now().isoformat(), **result}

    with ThreadPoolExecutor(max_workers=len(nodes)) as pool:
        if not all(pool.map(ready, nodes.values())):
            raise RuntimeError("At least one leased EC2 endpoint did not become ready.")
        qualification = {"nodes": [{"name": name, **node} for name, node in nodes.items()], "ready_at": aws.now().isoformat()}
        contract.atomic_write(directory / "ready.json", contract.json_bytes(qualification))
        completed = list(pool.map(run_node, plan["nodes"]))
    contract.atomic_write(directory / "workloads.json", contract.json_bytes(completed))
    return 0 if all(node["exit_code"] == 0 and node["reason"] is None for node in completed) else 1


def configure_profile(directory):
    config = directory / "aws-config"
    contract.atomic_write(config, (
        f"[profile {PROFILE}]\nrole_arn = arn:aws:iam::{aws.ACCOUNT}:role/{aws.HOSTED_CLIENT_ROLE}\n"
        f"credential_source = Ec2InstanceMetadata\nregion = {CONTROL_REGION}\n"
    ).encode())
    os.environ["AWS_CONFIG_FILE"] = str(config)
    os.environ["AWS_SHARED_CREDENTIALS_FILE"] = os.devnull
    os.environ["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] = "true"


def cleanup_state(directory):
    journal = directory / "lease" / "state.json"
    if not journal.is_file():
        return "no_lease"
    state = json.loads(journal.read_bytes())
    if all(stack.get("cleaned") is True for stack in state["stacks"]):
        return "verified"
    return "pending"


def failure_reason(error):
    if isinstance(error, aws.AwsError):
        return f"AWS returned {error.code or 'an unconfirmed response'} during the requested testbed operation."
    return str(error)[:350]


def execute(directory, assessment, paper_sha, deadline, recover):
    envelope = contract.file_bytes(directory / "request.json", contract.MAX_REQUEST)
    protocol = contract.file_bytes(directory / "protocol.json", contract.MAX_PROTOCOL)
    request, plan = contract.read_request(envelope, protocol, paper_sha)
    request_id = contract.digest(envelope)
    status, reason, cleanup = "blocked", None, None
    managed = plan["version"] == contract.RUNBOOK_VERSION
    try:
        if managed:
            status, reason, cleanup = runbooks.execute(directory, plan, assessment, request_id, deadline, recover)
        elif recover:
            configure_profile(directory)
            if cleanup_state(directory) == "pending":
                with aws.lock(directory / "lease"):
                    state = json.loads((directory / "lease" / "state.json").read_bytes())
                    aws.validate_lease(state)
                    aws.verify_account(PROFILE, CONTROL_REGION, aws.HOSTED_SCOPE)
                    aws.cleanup(directory / "lease", state)
            reason = "The previous AWS attempt was interrupted. Its lease was reconciled without replaying the workload."
        else:
            configure_profile(directory)
            placement = check_regions(plan["nodes"])
            coordinator = coordinator_ipv4()
            key = directory / "identity"
            if not key.is_file():
                subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True, timeout=15)
            public_key = key.with_suffix(".pub").read_text().strip()
            stacks = []
            for node in plan["nodes"]:
                path = directory / (node["name"] + ".template.json")
                contract.atomic_write(path, contract.json_bytes(node_template(node, placement[node["name"]], coordinator, public_key)))
                stacks.append(node["region"] + "=" + str(path))
            minutes = min(plan["lease_minutes"], int((deadline - time.time()) // 60))
            if minutes < 5:
                raise ValueError(runbooks.DEADLINE_REASON)
            args = argparse.Namespace(assessment_id=assessment, stack=stacks, ttl_minutes=minutes, profile=PROFILE,
                                      scope=aws.HOSTED_SCOPE, driver=[sys.executable, "-B", str(Path(__file__).resolve()),
                                                                     "workloads", str(directory)])
            code = aws.run(args, directory / "lease")
            status = "completed" if code == 0 else "incomplete"
            if code:
                failure = directory / "workload-failure.json"
                reason = (json.loads(failure.read_bytes())["reason"] if failure.is_file() else
                          "At least one endpoint workload failed. Consult the retained observations and exit statuses.")
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        reason = failure_reason(error)
        status = "incomplete" if (directory / "ready.json").is_file() else "blocked"
        print(reason, file=sys.stderr)
    if cleanup is None:
        if managed:
            cleanup = "pending" if (directory / "lease" / "state.json").is_file() else "no_lease"
        else:
            cleanup = cleanup_state(directory)
    if cleanup == "pending":
        status = "incomplete"
    result = {"version": contract.VERSION, "request_id": request_id, "experiment_id": request["experiment_id"],
              "protocol_sha256": request["protocol_sha256"], "assessment_id": assessment, "status": status,
              "plan_sha256": contract.digest(base64.b64decode(request["plan"])), "reason": reason, "cleanup": cleanup}
    if status == "blocked" and cleanup == "no_lease" and reason == runbooks.DEADLINE_REASON:
        result["deferred_deadline_ms"] = round(deadline * 1000)
    for field in ("ready", "workloads"):
        path = directory / f"{field}.json"
        if path.is_file():
            result[field] = json.loads(path.read_bytes())
    contract.atomic_write(directory / "receipt.json", contract.json_bytes(result))


def main():
    os.umask(0o077)
    action, *arguments = sys.argv[1:]
    if action == "catalog":
        try:
            _, entries = runbooks.load_catalog()
            sys.stdout.buffer.write(contract.json_bytes(entries))
            return 0
        except (OSError, ValueError, KeyError, TypeError) as error:
            print(str(error), file=sys.stderr)
            return 1
    name, *args = arguments
    directory = Path(name)
    if action == "workloads":
        plan = contract.read_plan(base64.b64decode(json.loads((directory / "request.json").read_bytes())["plan"]))
        try:
            return run_workloads(directory, plan)
        except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
            contract.atomic_write(directory / "workload-failure.json", contract.json_bytes({"reason": failure_reason(error)}))
            return 1
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, aws.interrupt)
    execute(directory, args[0], args[1], int(args[2]) / 1000, action == "recover")
    return 0


if __name__ == "__main__":
    sys.exit(main())
