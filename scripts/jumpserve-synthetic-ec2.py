"""Provision and transfer one synthetic batch stage through an AWS testbed lease."""

import argparse
import base64
from contextlib import contextmanager, nullcontext, suppress
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import selectors
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time


LEASE = Path(__file__).resolve().parents[1] / "skills/jumpserve-paper-assessment/scripts/aws_testbed.py"
HOSTED_AWS = Path(__file__).with_name("jumpserve-hosted-aws.py")
AMI = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
ACCELERATED_INSTANCE_TYPE = "c8i.large"
INSTANCE_TYPES = ("t3.small", "t3.medium", "t3.large", ACCELERATED_INSTANCE_TYPE)
REMOTE = "/home/ec2-user/jumpserve-batch"
ARCHIVE_LIMIT = 512 * 1024 * 1024
MAX_FILES = 10_000
UPLOADED_WORKER_SERVICE = "jumpserve-uploaded-worker"
ACTIVITY_CHUNK = 512 * 1024
EVIDENCE_DEVICE = "/dev/sdg"
EVIDENCE_DISK_GIB = 20
CHECKPOINT_HELPER = Path(__file__).with_name("jumpserve-assessment-checkpoint.py")
CHECKPOINT_SPEC = importlib.util.spec_from_file_location("assessment_checkpoint", CHECKPOINT_HELPER)
checkpoint = importlib.util.module_from_spec(CHECKPOINT_SPEC)
CHECKPOINT_SPEC.loader.exec_module(checkpoint)
LEASE_SPEC = importlib.util.spec_from_file_location("assessment_aws_lease", LEASE)
lease_tool = importlib.util.module_from_spec(LEASE_SPEC)
LEASE_SPEC.loader.exec_module(lease_tool)
BOOTSTRAP = """#!/bin/bash
set -eu
install -d -m 700 -o ec2-user -g ec2-user /home/ec2-user/.ssh
printf '%s\\n' @PUBLIC_KEY@ > /home/ec2-user/.ssh/authorized_keys
chown ec2-user:ec2-user /home/ec2-user/.ssh/authorized_keys
chmod 600 /home/ec2-user/.ssh/authorized_keys
systemctl enable --now amazon-ssm-agent
dnf -qy install docker nodejs24 iptables-nft
systemctl enable --now docker
usermod -aG docker ec2-user
iptables -I INPUT 1 -i docker0 -j DROP
iptables -I INPUT 1 -i js-assessment -j DROP
iptables -I DOCKER-USER 1 -i js-assessment ! -o js-assessment -j DROP
iptables -I INPUT 1 -i docker0 -m conntrack --ctstate ESTABLISHED -j ACCEPT
iptables -I DOCKER-USER 1 -i docker0 -d 169.254.0.0/16 -j DROP
iptables -I DOCKER-USER 1 -i docker0 -d 10.233.0.0/24 -j DROP
for resolver in 10.233.0.2 169.254.169.253; do
    iptables -I DOCKER-USER 1 -i docker0 -d "$resolver" -p udp --dport 53 -j ACCEPT
    iptables -I DOCKER-USER 1 -i docker0 -d "$resolver" -p tcp --dport 53 -j ACCEPT
done
touch /run/jumpserve-batch-ready
"""


def template(public_key, instance_profile, instance_type, volume=None, zone=None, subnet=None, security_group=None,
             checkpoint_assessment=None, retained_volume=None):
    """Build a leased SSM worker in its own VPC or the configured training subnet."""
    ref = lambda name: {"Ref": name}
    resources = {
        "Vpc": {"Type": "AWS::EC2::VPC", "Properties": {
            "CidrBlock": "10.233.0.0/24", "EnableDnsSupport": True, "EnableDnsHostnames": True,
        }},
        "Gateway": {"Type": "AWS::EC2::InternetGateway"},
        "AttachGateway": {"Type": "AWS::EC2::VPCGatewayAttachment", "Properties": {
            "VpcId": ref("Vpc"), "InternetGatewayId": ref("Gateway"),
        }},
        "Subnet": {"Type": "AWS::EC2::Subnet", "Properties": {
            "VpcId": ref("Vpc"), "CidrBlock": "10.233.0.0/28",
        }},
        "Routes": {"Type": "AWS::EC2::RouteTable", "Properties": {"VpcId": ref("Vpc")}},
        "PublicRoute": {"Type": "AWS::EC2::Route", "DependsOn": "AttachGateway", "Properties": {
            "RouteTableId": ref("Routes"), "DestinationCidrBlock": "0.0.0.0/0", "GatewayId": ref("Gateway"),
        }},
        "SubnetRoutes": {"Type": "AWS::EC2::SubnetRouteTableAssociation", "Properties": {
            "RouteTableId": ref("Routes"), "SubnetId": ref("Subnet"),
        }},
        "WorkerSecurity": {"Type": "AWS::EC2::SecurityGroup", "Properties": {
            "VpcId": ref("Vpc"), "GroupDescription": "JumpServe batch worker package, model and SSM access",
            "SecurityGroupEgress": [{"IpProtocol": "tcp", "FromPort": port, "ToPort": port, "CidrIp": "0.0.0.0/0"}
                                    for port in (80, 443)],
        }},
        "Worker": {"Type": "AWS::EC2::Instance", "DependsOn": ["PublicRoute", "SubnetRoutes", "AttachGateway"],
                   "Properties": {
            "ImageId": ref("WorkerAmi"), "InstanceType": instance_type,
            "IamInstanceProfile": instance_profile,
            "MetadataOptions": {"HttpTokens": "required", "HttpPutResponseHopLimit": 1, "HttpProtocolIpv6": "disabled"},
            "NetworkInterfaces": [{"DeviceIndex": "0", "AssociatePublicIpAddress": True,
                                   "DeleteOnTermination": True, "GroupSet": [ref("WorkerSecurity")], "SubnetId": ref("Subnet")}],
            "BlockDeviceMappings": [{"DeviceName": "/dev/xvda", "Ebs": {
                "Encrypted": True, "VolumeType": "gp3", "VolumeSize": 20, "DeleteOnTermination": True,
            }}],
            "PropagateTagsToVolumeOnCreation": True,
            "UserData": {"Fn::Base64": BOOTSTRAP.replace("@PUBLIC_KEY@", shlex.quote(public_key))},
        }},
    }
    for name in ("Vpc", "Gateway", "Subnet", "Routes", "WorkerSecurity", "Worker"):
        resources[name].setdefault("Properties", {})["Tags"] = [{"Key": "JumpServeBatchWorker", "Value": "true"}]
    if volume:
        resources["Subnet"]["Properties"]["AvailabilityZone"] = zone
        resources["Worker"]["Properties"]["Volumes"] = [{"Device": "/dev/sdf", "VolumeId": volume}]
    if checkpoint_assessment:
        worker = resources["Worker"]["Properties"]
        worker["Tags"].extend([{"Key": "JumpServeCheckpointWorker", "Value": "true"},
                               {"Key": "JumpServeAssessment", "Value": checkpoint_assessment}])
        if retained_volume:
            worker["Volumes"].append({"Device": EVIDENCE_DEVICE, "VolumeId": retained_volume})
        else:
            worker["BlockDeviceMappings"].append({"DeviceName": EVIDENCE_DEVICE, "Ebs": {
                "Encrypted": True, "VolumeType": "gp3", "VolumeSize": EVIDENCE_DISK_GIB, "DeleteOnTermination": False,
            }})
    if subnet:
        worker = resources["Worker"]
        worker.pop("DependsOn")
        interface, = worker["Properties"]["NetworkInterfaces"]
        interface["SubnetId"] = subnet
        interface["GroupSet"] = [security_group]
        resources = {"Worker": worker}
    if instance_type == ACCELERATED_INSTANCE_TYPE:
        worker = resources["Worker"]["Properties"]
        bootstrap = BOOTSTRAP.replace(
            "touch /run/jumpserve-batch-ready",
            "modprobe kvm_intel\ntest -c /dev/kvm\nchgrp docker /dev/kvm\nchmod 660 /dev/kvm\ntouch /run/jumpserve-batch-ready",
        )
        worker["UserData"]["Fn::Base64"] = bootstrap.replace("@PUBLIC_KEY@", shlex.quote(public_key))
        resources["AcceleratedWorker"] = {
            "Type": "AWS::EC2::LaunchTemplate",
            "Properties": {
                "LaunchTemplateData": {"CpuOptions": {"NestedVirtualization": "enabled"}},
                "TagSpecifications": [{"ResourceType": "launch-template", "Tags": worker["Tags"]}],
            },
        }
        worker["LaunchTemplate"] = {
            "LaunchTemplateId": ref("AcceleratedWorker"),
            "Version": {"Fn::GetAtt": ["AcceleratedWorker", "LatestVersionNumber"]},
        }
    return {"AWSTemplateFormatVersion": "2010-09-09", "Resources": resources,
            "Parameters": {"WorkerAmi": {"Type": "AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>", "Default": AMI}},
            "Outputs": {"InstanceId": {"Value": ref("Worker")}}}


def input_archive(payload, destination):
    size = 0
    with tarfile.open(destination, "x:gz") as archive:
        for count, path in enumerate(sorted(payload.rglob("*")), start=1):
            if path.is_symlink() or not (path.is_file() or path.is_dir()):
                raise ValueError("EC2 stage inputs must be regular files or directories.")
            size += path.stat().st_size if path.is_file() else 0
            if size > ARCHIVE_LIMIT or count > MAX_FILES:
                raise ValueError("EC2 stage inputs exceed the transfer limit.")
            archive.add(path, arcname=path.relative_to(payload), recursive=False)


def extract_outputs(stream, destination, role):
    if role not in ("generator", "verifier"):
        raise ValueError("Invalid EC2 stage role.")
    output = f"case/{role}"
    files = {f"case/{role}.log", "build.log", "worker.log"}
    if role == "verifier":
        files.update(("case/preflight.log", "case/preflight.json"))
    else:
        files.update(("case/generator-repair.log", "case/generator-continuation.log",
                      "case/hosted-capabilities.json", "case/hosted-claim-recovery.json",
                      "case/hosted-finalization.json"))
    seen = set()
    size = 0
    with tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or str(path) in seen or not (
                str(path) in files or str(path) == output or str(path).startswith(output + "/")
            ) or not (member.isfile() or member.isdir()):
                raise ValueError("EC2 returned an unsafe stage artifact.")
            seen.add(str(path))
            size += member.size
            if size > ARCHIVE_LIMIT or len(seen) > MAX_FILES:
                raise ValueError("EC2 stage output exceeds the transfer limit.")
            target = destination.joinpath(*path.parts)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, target.open("xb") as sink:
                    shutil.copyfileobj(source, sink)


def interrupt(signum, _frame):
    raise RuntimeError(f"EC2 stage interrupted by signal {signum}.")


@contextmanager
def process_group(argv, **streams):
    process = subprocess.Popen(argv, start_new_session=True, **streams)
    try:
        yield process
    finally:
        if process.poll() is None:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def ssh_command(argv, command, timeout, *, data=None, source=None, stdout=subprocess.DEVNULL):
    with process_group([*argv, command], stdin=source if source is not None else subprocess.PIPE,
                       stdout=stdout, stderr=subprocess.DEVNULL) as process:
        process.communicate(input=data, timeout=timeout)
        return process.returncode


def capture_worker_activity(argv, offset, timeout):
    probe = """import json, sys
from pathlib import Path
status_file = Path('worker.status')
status = int(status_file.read_text()) if status_file.exists() else None
log = Path('worker.activity')
chunk = b''
limit = int(sys.argv[2])
if log.exists():
    with log.open('rb') as source:
        source.seek(int(sys.argv[1]))
        chunk = source.read(limit + 1)
sys.stdout.buffer.write(json.dumps({'status': status, 'more': len(chunk) > limit}).encode() + b'\\n' + chunk[:limit])
"""
    command = f"cd {REMOTE} && " + shlex.join(["python3", "-c", probe, str(offset), str(ACTIVITY_CHUNK)])
    with process_group([*argv, command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        output, _ = process.communicate(timeout=timeout)
        if process.returncode:
            return None
    header, _, chunk = output.partition(b"\n")
    state = json.loads(header)
    status, more = state["status"], state["more"]
    if (status is not None and (type(status) is not int or not 0 <= status <= 255)) or type(more) is not bool or len(chunk) > ACTIVITY_CHUNK:
        raise ValueError("Invalid detached worker progress frame.")
    return status, more, chunk


def run_detached_worker(argv, command, activity, remaining, save_checkpoint=None):
    """Run on the worker independently of SSH and resume the activity read after disconnects."""
    worker = ("umask 077; touch worker.started || exit 1; "
              f"( {command} ) > worker.activity 2>> worker.log; result=$?; "
              "printf '%s\\n' \"$result\" > worker.status.tmp && mv worker.status.tmp worker.status")
    launch = shlex.join([
        "sudo", "systemd-run", "--quiet", f"--unit={UPLOADED_WORKER_SERVICE}", "--uid=ec2-user",
        f"--property=WorkingDirectory={REMOTE}", f"--property=RuntimeMaxSec={int(remaining())}",
        "--property=TimeoutStopSec=15", "--property=Type=exec", "/bin/bash", "-c", worker,
    ])
    launch = f"test -f {REMOTE}/worker.started || {launch} || systemctl is-active --quiet {UPLOADED_WORKER_SERVICE}"
    for _ in range(3):
        try:
            if ssh_command(argv, launch, min(remaining(), 25)) == 0:
                break
        except subprocess.TimeoutExpired:
            pass
        if remaining() <= 1:
            raise RuntimeError("The leased worker expired before the assessment could start.")
        time.sleep(min(remaining(), 5))
    else:
        raise RuntimeError("Could not start the detached assessment worker.")

    offset = 0
    last_contact = time.monotonic()
    while remaining() > 1:
        try:
            result = capture_worker_activity(argv, offset, min(remaining(), 25))
        except subprocess.TimeoutExpired:
            result = None
        if result is not None:
            last_contact = time.monotonic()
            status, more, chunk = result
            activity.write(chunk)
            activity.flush()
            offset += len(chunk)
            if more:
                continue
            if status is not None:
                return status
        elif save_checkpoint and time.monotonic() - last_contact > 120:
            raise checkpoint.CheckpointError("Lost contact with the checkpointed worker.")
        if save_checkpoint:
            save_checkpoint()
        time.sleep(min(remaining(), 15))
    raise RuntimeError("The leased worker expired before the assessment could be collected.")


def ssh_stream_terminal(argv, command, timeout, activity):
    """Forward terminal frames to the coordinator without writing them to the activity file."""
    deadline = time.monotonic() + timeout
    prefix = b"JUMPSERVE_TERMINAL\t"
    with process_group([*argv, command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL) as process, process.stdout as source, selectors.DefaultSelector() as selector:
        selector.register(source, selectors.EVENT_READ)
        pending = bytearray()
        discarding = False
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                raise subprocess.TimeoutExpired("worker terminal stream", timeout)
            chunk = source.read1(65536)
            if not chunk:
                return process.wait(timeout=max(0, deadline - time.monotonic()))
            lines = chunk.split(b"\n")
            for line in lines[:-1]:
                pending.extend(line)
                if not discarding and len(pending) <= 24000:
                    if pending.startswith(prefix):
                        sys.stdout.buffer.write(pending + b"\n")
                        sys.stdout.buffer.flush()
                    elif activity is not None:
                        activity.write(pending + b"\n")
                        activity.flush()
                pending.clear()
                discarding = False
            if len(pending) + len(lines[-1]) > 24000:
                discarding = True
                pending.clear()
            if not discarding:
                pending.extend(lines[-1])


def report_activity(stage, kind, **fields):
    try:
        with (stage / "activity.jsonl").open("a", encoding="utf-8") as log:
            log.write(json.dumps({"kind": kind, "at": datetime.now(timezone.utc).isoformat(), **fields}) + "\n")
    except OSError:
        print("Could not record worker activity.", file=sys.stderr)


def coordinator_ec2(region, operation, *arguments):
    env = {key: value for key, value in os.environ.items()
           if key not in {"AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID",
                          "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"}}
    env["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] = "true"
    result = subprocess.run(["aws", "--region", region, "--no-cli-pager", "--output", "json", "ec2",
                             operation, *arguments], capture_output=True, timeout=40, env=env)
    if result.returncode:
        raise checkpoint.CheckpointError(f"Evidence disk operation {operation} failed.")
    return json.loads(result.stdout or "{}")


def retire_evidence(region, assessment=None):
    filters = ["Name=tag:JumpServeCheckpointWorker,Values=true", "Name=status,Values=available"]
    if assessment:
        if not checkpoint.UUID.fullmatch(assessment):
            raise ValueError("A valid assessment ID is required to retire its evidence disk.")
        filters.append(f"Name=tag:JumpServeAssessment,Values={assessment}")
    disks = coordinator_ec2(region, "describe-volumes", "--filters", *filters)["Volumes"]
    for disk in disks:
        created = datetime.fromisoformat(disk["CreateTime"].replace("Z", "+00:00"))
        if disk["Encrypted"] and disk["Size"] == EVIDENCE_DISK_GIB and (
            assessment or datetime.now(timezone.utc) - created > timedelta(days=7)
        ):
            coordinator_ec2(region, "delete-volume", "--volume-id", disk["VolumeId"])


def previous_evidence_disk(args):
    filters = ["Name=tag:JumpServeCheckpointWorker,Values=true",
               f"Name=tag:JumpServeAssessment,Values={args.assessment_id}"]
    instances = coordinator_ec2(args.region, "describe-instances", "--filters", *filters,
                               "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down")
    for reservation in instances["Reservations"]:
        for worker in reservation["Instances"]:
            tags = {tag["Key"]: tag["Value"] for tag in worker["Tags"]}
            arn = tags.get("aws:cloudformation:stack-id", "")
            stack_id = re.fullmatch(
                rf"arn:aws:cloudformation:{re.escape(args.region)}:{lease_tool.ACCOUNT}:stack/(JumpServeExperiment-[a-f0-9]{{32}})/[a-f0-9-]{{36}}",
                arn,
            )
            if not stack_id:
                raise checkpoint.CheckpointError("The previous worker lease could not be verified.")
            record, = lease_tool.aws(args.profile, args.region, "cloudformation", "describe-stacks", StackName=arn)["Stacks"]
            lease_tags = {tag["Key"]: tag["Value"] for tag in record["Tags"]}
            if lease_tags.get("JumpServeAssessment") != args.assessment_id or lease_tags.get("JumpServeLease") != stack_id[1]:
                raise checkpoint.CheckpointError("The previous worker lease does not belong to this assessment.")
            stack = {"region": args.region, "name": stack_id[1], "id": arn, "create_attempted": True,
                     "schedule_attempted": True}
            lease = {"profile": args.profile, "assessment_id": args.assessment_id, "account": lease_tool.ACCOUNT,
                     "expires_at": lease_tags["JumpServeExpiresAt"].removesuffix("Z"), "stacks": [stack]}
            lease_tool.validate_lease(lease)
            lease_tool.clean_stack(lease, stack)
    disks = coordinator_ec2(args.region, "describe-volumes", "--filters", *filters,
                             "Name=status,Values=available", "Name=tag:JumpServeEvidenceReady,Values=true")
    matching = [disk for disk in disks["Volumes"]
                if disk["AvailabilityZone"] == args.worker_zone and disk["Encrypted"] and disk["Size"] == EVIDENCE_DISK_GIB]
    if len(matching) > 1:
        raise checkpoint.CheckpointError("The previous assessment has multiple recovery disks.")
    return matching[0]["VolumeId"] if matching else None


def mount_evidence(argv, instance, region, retained, stage, remaining):
    devices = coordinator_ec2(region, "describe-instances", "--instance-ids", instance,
                             "--query", "Reservations[].Instances[].BlockDeviceMappings[]")
    disk, = [device["Ebs"]["VolumeId"] for device in devices if device["DeviceName"] == EVIDENCE_DEVICE]
    if not re.fullmatch(r"vol-[0-9a-f]{17}", disk) or (retained and retained != disk):
        raise checkpoint.CheckpointError("The worker did not attach the expected evidence disk.")
    (stage / "evidence-volume").write_text(disk)
    serial = disk.replace("-", "")
    device = f"/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_{serial}"
    format_disk = "" if retained else f"sudo mkfs.ext4 -q {device} && "
    commands = (
        f"cd {REMOTE} && "
        f"for n in {shlex.join([str(n) for n in range(20)])}; do test -b {device} && break; sleep 1; done && "
        f"test -b {device} && {format_disk}"
        "mv case case-input && mkdir case && "
        f"sudo mount -o nodev,nosuid {device} case && sudo chown ec2-user:ec2-user case && "
        "mkdir -p case/generator case/hosted-checkpoint case/checkpoint-control && "
        "touch case/paper.pdf && sudo mount --bind case-input/paper.pdf case/paper.pdf && "
        "sudo mount -o remount,bind,ro case/paper.pdf && "
        "for name in author-artifacts assessment-materials; do "
        'if test -d "case-input/$name"; then mkdir -p "case/$name" && '
        'sudo mount --bind "case-input/$name" "case/$name" && '
        'sudo mount -o remount,bind,ro "case/$name" || exit 1; fi; done'
    )
    if ssh_command(argv, commands, min(50, remaining())):
        raise checkpoint.CheckpointError("Could not mount the encrypted assessment evidence disk.")
    if not retained:
        coordinator_ec2(region, "create-tags", "--resources", disk, "--tags", "Key=JumpServeEvidenceReady,Value=true")


class WorkerCheckpoints:
    def __init__(self, argv, stage, case_dir, config, scratch, remaining):
        self.argv, self.stage, self.scratch, self.remaining = argv, stage, scratch, remaining
        self.case = case_dir
        self.store = checkpoint.Checkpoints(checkpoint.S3(config["bucket"], config["assessment"], config["region"]))
        self.store.load(scratch)
        self.baseline = self.store.index["files"]
        self.next_sync = 0
        self.paused = False

    def seed(self):
        if not self.baseline:
            return
        self.store.restore(self.case, self.scratch)
        with process_group(["tar", "-cf", "-", "-C", str(self.case), "."], stdout=subprocess.PIPE) as source:
            if ssh_command(self.argv, f"cd {REMOTE}/case && tar --skip-old-files -xf -",
                           min(600, self.remaining()), source=source.stdout):
                raise checkpoint.CheckpointError("Could not restore verified files to the worker.")
            if source.wait(timeout=10):
                raise checkpoint.CheckpointError("Could not read the verified checkpoint for the worker.")
        shutil.rmtree(self.case)

    def save(self, *, final=False, force=False):
        now = time.monotonic()
        if not force and now < self.next_sync:
            return
        self.next_sync = now + 20
        baseline = json.dumps(self.baseline, separators=(",", ":")).encode()
        try:
            command = f"cd {REMOTE} && python3 -B assessment-checkpoint.py pack case"
            with process_group([*self.argv, command], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL) as child:
                def interrupt_transfer():
                    with suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                timer = threading.Timer(min(300, self.remaining()), interrupt_transfer)
                timer.start()
                try:
                    child.stdin.write(baseline)
                    child.stdin.close()
                    transfer = checkpoint.CheckpointParts(child.stdout, self.store.store, self.scratch)
                    files, requests = checkpoint.verify_transfer(transfer, self.baseline)
                    if child.wait(timeout=10):
                        raise checkpoint.CheckpointError("The worker could not export a stable checkpoint.")
                finally:
                    timer.cancel()
                    timer.join()
            if final and "generator/jumpserve-assessment.json" not in files:
                raise checkpoint.CheckpointError("The final checkpoint has no assessment report.")
            changed = self.baseline != files
            at = self.store.commit(transfer.finish() if changed else [], files, self.scratch, final=final)
            self.baseline = files
            if changed or final:
                report_activity(self.stage, "checkpoint_saved", saved_at=at)
            if requests and at:
                for offset in range(0, len(requests), 100):
                    tokens = shlex.join(requests[offset:offset + 100])
                    if ssh_command(self.argv, f"cd {REMOTE}/case/checkpoint-control && touch -- {tokens}",
                                   min(25, self.remaining())):
                        raise checkpoint.CheckpointError("The worker could not acknowledge its saved checkpoint.")
            if self.paused:
                report_activity(self.stage, "checkpoint_saved", saved_at=at)
                self.paused = False
        except checkpoint.CheckpointConflict:
            raise
        except (checkpoint.CheckpointError, OSError, ValueError, KeyError, tarfile.TarError,
                subprocess.SubprocessError) as error:
            bounded = str(error) if isinstance(error, checkpoint.CheckpointError) else "Checkpoint transfer or verification failed."
            print(bounded, file=sys.stderr)
            if not self.paused:
                report_activity(self.stage, "checkpoint_paused")
                self.paused = True
            if force:
                raise checkpoint.CheckpointError(bounded) from None


class HostedAwsExchange:
    """Route untrusted plans and private receipts over the worker's existing SSH session."""

    def __init__(self, argv, stage, config, remaining):
        self.argv, self.stage, self.config, self.remaining = argv, stage, config, remaining
        self.journal = stage.parent / "hosted-aws"
        self.journal.mkdir(mode=0o700, exist_ok=True)
        self.active = None

    def transfer(self, operation, request_id=None, data=None):
        command = f"cd {REMOTE} && python3 -B hosted-aws-exchange.py {operation}"
        if request_id is not None:
            if not re.fullmatch(r"[a-f0-9]{64}", request_id):
                raise ValueError("Invalid hosted AWS request ID.")
            command += " " + request_id
        result = subprocess.run([*self.argv, command], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=min(25, self.remaining()))
        if result.returncode:
            raise OSError("Hosted AWS exchange is temporarily unavailable.")
        return result.stdout

    def receipt(self, directory, reason):
        result = {"version": "jumpserve-hosted-aws-v1", "request_id": directory.name, "status": "blocked",
                  "cleanup": "pending" if (directory / "lease" / "state.json").is_file() else "no_lease",
                  "reason": reason}
        lease_tool.write_json(directory / "receipt.json", result)

    def deferred_deadline(self, directory, receipt):
        deadline = receipt.get("deferred_deadline_ms")
        if (self.config.get("extension_budget") and type(deadline) is int
                and deadline < self.config["assessment_deadline"]
                and receipt.get("status") == "blocked" and receipt.get("cleanup") == "no_lease"
                and receipt.get("assessment_id") == self.config["assessment"] and receipt.get("request_id") == directory.name
                and not (directory / "lease").exists()):
            return deadline
        return None

    def publish_catalog(self):
        if not os.environ.get("JUMPSERVE_AWS_RUNBOOK_CATALOG"):
            return
        try:
            result = subprocess.run([sys.executable, "-B", str(HOSTED_AWS), "catalog"],
                                    capture_output=True, check=True, timeout=min(10, self.remaining()))
            self.transfer("catalog", data=result.stdout)
        except (OSError, subprocess.SubprocessError):
            print("The managed AWS capability catalog could not be published.", file=sys.stderr)

    def reopen_deferred_requests(self):
        if not self.config.get("extension_budget"):
            return
        for directory in self.journal.iterdir():
            receipt = directory / "receipt.json"
            if re.fullmatch(r"[a-f0-9]{64}", directory.name) and receipt.is_file():
                if self.deferred_deadline(directory, json.loads(receipt.read_bytes())) is not None:
                    self.transfer("reopen", directory.name, (directory / "request.json").read_bytes())

    def start(self, request_id):
        directory = self.journal / request_id
        receipt = directory / "receipt.json"
        deferred = None
        if receipt.is_file():
            raw = receipt.read_bytes()
            deferred = self.deferred_deadline(directory, json.loads(raw))
            if deferred is None:
                self.transfer("write", request_id, raw)
                return
            receipt.rename(directory / f"deferred-{deferred}.json")
        recover = deferred is None and directory.is_dir()
        if not directory.is_dir():
            offered = json.loads(self.transfer("read", request_id))
            request = base64.b64decode(offered["request"], validate=True)
            protocol = base64.b64decode(offered["protocol"], validate=True)
            if sha256(request).hexdigest() != request_id or len(request) > 140 * 1024 or len(protocol) > 2_000_000:
                raise ValueError("The transferred AWS plan does not match its request ID or size limit.")
            directory.mkdir(mode=0o700)
            (directory / "request.json").write_bytes(request)
            (directory / "protocol.json").write_bytes(protocol)
        report_activity(self.stage, "aws_testbed_started")
        with (directory / "coordinator.log").open("ab") as log:
            process = subprocess.Popen([sys.executable, "-B", str(HOSTED_AWS), "recover" if recover else "execute",
                                        str(directory), self.config["assessment"], self.config["paper_sha256"],
                                        str(self.config["assessment_deadline"])], stdin=subprocess.DEVNULL,
                                       stdout=log, stderr=log, start_new_session=True)
        self.active = (process, directory, recover)

    def poll(self):
        try:
            if self.active:
                process, directory, recovered = self.active
                if process.poll() is None:
                    return
                if not (directory / "receipt.json").is_file():
                    if (directory / "lease" / "state.json").is_file() and not recovered:
                        self.active = None
                        self.start(directory.name)
                        return
                    self.receipt(directory, "The coordinator could not complete the AWS request. See the private lease journal.")
                outcome = json.loads((directory / "receipt.json").read_bytes())["status"]
                self.active = None
                report_activity(self.stage, "aws_testbed_completed" if outcome == "completed" else "aws_testbed_incomplete")
            for request_id in json.loads(self.transfer("list")):
                try:
                    self.start(request_id)
                except ValueError:
                    if isinstance(request_id, str) and re.fullmatch(r"[a-f0-9]{64}", request_id):
                        directory = self.journal / request_id
                        directory.mkdir(mode=0o700, exist_ok=True)
                        self.receipt(directory, "The AWS request failed transfer validation.")
                    continue
                if self.active:
                    break
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            # The regular worker and its checkpoint stream can continue during a transfer interruption.
            return

    def close(self):
        if self.active:
            process, _, _ = self.active
            if process.poll() is None:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=25)
                except subprocess.TimeoutExpired:
                    # The lease retains its AWS-side expiration and the recovery journal.
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


def run_checkpointed_worker(argv, command, stage, instance, remaining):
    config = json.loads((stage / "checkpoint-config.json").read_bytes())
    with tempfile.TemporaryDirectory(prefix=".checkpoint-", dir=stage) as directory:
        scratch = Path(directory)
        mount_evidence(argv, instance, config["region"], config.get("retained_volume"), stage, remaining)
        sync = WorkerCheckpoints(argv, stage, scratch / "case", config, scratch, remaining)
        if not config.get("retained_volume"):
            sync.seed()
        exchange = None
        preparing = config.get("wizard_step") in (2, 3)
        if config.get("assessment_deadline") and not preparing:
            folders = f"cd {REMOTE}/case && umask 077 && mkdir -p hosted-aws/requests hosted-aws/responses"
            if ssh_command(argv, folders, min(25, remaining())):
                raise checkpoint.CheckpointError("Could not open the hosted AWS experiment exchange.")
            exchange = HostedAwsExchange(argv, stage, config, remaining)
            exchange.publish_catalog()
            exchange.reopen_deferred_requests()

        wizard_version = None

        def publish_wizard_answers():
            nonlocal wizard_version
            wizard = stage / "assessment-wizard-answers.json"
            with suppress(OSError, subprocess.TimeoutExpired):
                with wizard.open("rb") as stream:
                    answers = stream.read(1_400_001)
                if 0 < len(answers) <= 1_400_000:
                    version = sha256(answers).digest()
                    if version != wizard_version:
                        install = (f"cd {REMOTE}/case/checkpoint-control && umask 077 && "
                                   "cat > .assessment-wizard-answers.tmp && "
                                   "mv -f .assessment-wizard-answers.tmp assessment-wizard-answers.json")
                        if ssh_command(argv, install, min(5, remaining()), data=answers) == 0:
                            wizard_version = version

        def service():
            if exchange:
                exchange.poll()
            publish_wizard_answers()
            sync.save()

        try:
            publish_wizard_answers()
            with (stage / "activity.jsonl").open("ab") as activity:
                status = run_detached_worker(argv, command, activity, remaining, service)
        except (checkpoint.CheckpointError, RuntimeError, OSError):
            with suppress(checkpoint.CheckpointError):
                sync.save(force=True)
            raise
        finally:
            if exchange:
                exchange.close()
        report_activity(stage, "results_collecting")
        if ssh_command(argv, f"cd {REMOTE} && "
                       "for log in worker build; do if test -f \"$log.log\"; then "
                       'tail -c 65536 -- "$log.log" > "case/hosted-$log.log"; fi; done',
                       min(20, remaining())):
            print("Could not retain the private worker diagnostic logs.", file=sys.stderr)
        sync.save(final=status == 0 and not preparing, force=True)
        if status:
            raise checkpoint.CheckpointError("The assessment worker stopped before producing a final result.")
        retained = stage / "retrieved"
        retained.mkdir(mode=0o700)
        sync.store.restore(sync.case, scratch)
        sync.case.rename(retained / "case")


def wait_for_forward(tunnel, port, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and tunnel.poll() is None:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("Could not open the loopback SSH forward to the EC2 executor.")


def run_chatgpt_stage(argv, build, stage, role, remaining):
    session = json.loads((stage / "session.json").read_bytes())
    with tempfile.TemporaryDirectory(prefix="jumpserve-codex-", dir="/tmp") as directory:
        cwd = str(Path(directory).resolve())
        serve = f"cd {REMOTE} && {build} > build.log 2>&1 && node-24 worker.mjs --serve {shlex.quote(cwd)} 2> worker.log"
        with process_group([*argv, serve], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL) as process:
            endpoint, _ = process.communicate(timeout=remaining())
            if process.returncode:
                return process.returncode
        endpoint = json.loads(endpoint)
        name, remote_port = endpoint["name"], endpoint["port"]
        if (not isinstance(name, str) or not re.fullmatch(r"jumpserve-batch-[a-f0-9-]{36}-executor", name)
                or type(remote_port) is not int or not 1 <= remote_port <= 65535):
            raise ValueError("The EC2 stage returned an invalid executor endpoint.")

        try:
            with socket.socket() as address:
                address.bind(("127.0.0.1", 0))
                port = address.getsockname()[1]
            forward = [*argv[:-1], "-o", "ExitOnForwardFailure=yes", "-L",
                       f"127.0.0.1:{port}:127.0.0.1:{remote_port}", "-N", argv[-1]]
            env = {key: os.environ[key] for key in ("HOME", "CODEX_HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "PATH", "SHELL", "TMPDIR")
                   if key in os.environ}
            env["CODEX_EXEC_SERVER_URL"] = f"ws://127.0.0.1:{port}"
            command = [*session["command"], "-c", 'forced_login_method="chatgpt"',
                       "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--cd", cwd]
            if role == "verifier":
                command.extend(("--output-last-message", str(stage / ".controller-scorecard.json")))
            with (stage / "controller-codex.log").open("xb") as log:
                with process_group(forward, stdin=subprocess.DEVNULL, stdout=log, stderr=log) as tunnel:
                    wait_for_forward(tunnel, port, min(20, remaining()))
                    with process_group([*command, "-"], cwd=cwd, env=env, stdin=subprocess.PIPE,
                                       stdout=log, stderr=log) as codex:
                        timeout = min(remaining(), session["timeoutMs"] / 1000)
                        prompt = session["prompt"]
                        if role == "generator":
                            deadline = datetime.now(timezone.utc) + timedelta(seconds=timeout)
                            prompt += (
                                f"\nThe worker ends the Codex session at {deadline.isoformat(timespec='seconds')}. "
                                "Check the UTC clock before starting long work. Reserve time to validate and hand off "
                                "the bundle, and preserve available evidence if acquisition cannot finish."
                            )
                        try:
                            codex.communicate(input=prompt.encode(), timeout=timeout)
                        except subprocess.TimeoutExpired:
                            log.write(b"\nThe controller Codex session timed out.\n")
                            return 124
                        return codex.returncode
        finally:
            if ssh_command(argv, f"docker rm -f {name}", min(20, remaining())):
                raise RuntimeError("Could not stop the EC2 executor before retrieving its artifacts.")


def worker_driver(stage, role, auth, volume, terminal=False, detached=False):
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, interrupt)
    if auth == "api-key":
        key_path = stage / ".model-key"
        key = key_path.read_bytes()
        key_path.unlink()
    output, = json.loads(Path(os.environ["JUMPSERVE_AWS_OUTPUTS"]).read_bytes())
    instance_id = output["outputs"]["InstanceId"]
    if not re.fullmatch(r"i-[a-f0-9]{8,17}", instance_id):
        raise ValueError("AWS did not return the leased EC2 instance ID.")
    proxy = shlex.join(["aws", "--profile", os.environ["AWS_PROFILE"], "--region", output["region"],
                        "--no-cli-pager", "ssm", "start-session", "--target", instance_id,
                        "--document-name", "AWS-StartSSHSession", "--parameters", "portNumber=22"])
    argv = ["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
            "-o", "StrictHostKeyChecking=accept-new", "-o", f"UserKnownHostsFile={shlex.quote(str(stage / 'known_hosts'))}",
            "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
            "-o", "ConnectTimeout=10", "-o", f"ProxyCommand={proxy}", "-i", str(stage / "identity"), f"ec2-user@{instance_id}"]
    deadline = datetime.fromisoformat(os.environ["JUMPSERVE_AWS_EXPIRES_AT"].replace("Z", "+00:00"))
    if auth == "worker-chatgpt":
        report_activity(stage, "worker_connecting")

    def remaining():
        return max(1, (deadline - datetime.now(timezone.utc)).total_seconds() - 5)

    ready_until = time.monotonic() + min(remaining(), 600)
    while time.monotonic() < ready_until:
        try:
            if ssh_command(argv, "test -f /run/jumpserve-batch-ready && docker info >/dev/null", min(remaining(), 25)) == 0:
                break
        except subprocess.TimeoutExpired:
            pass
        time.sleep(5)
    else:
        (stage / "worker-readiness-failure").write_text("ssm_not_ready")
        raise RuntimeError(f"EC2 {role} worker {instance_id} did not become ready over Session Manager.")

    if auth == "worker-chatgpt":
        report_activity(stage, "inputs_transferring")
    with (stage / "input.tar.gz").open("rb") as source:
        if ssh_command(argv, f"umask 077; mkdir {REMOTE} && tar -xzf - -C {REMOTE}", remaining(), source=source):
            raise RuntimeError(f"Could not transfer the {role} inputs to the leased EC2 instance.")

    build = ("docker build --build-arg BATCH_UID=$(id -u) --build-arg BATCH_GID=$(id -g) "
             f"--target {shlex.quote(role)} -t jumpserve-batch worker-image")
    if auth == "chatgpt":
        status = run_chatgpt_stage(argv, build, stage, role, remaining)
    elif auth == "worker-chatgpt":
        serial = volume.replace("-", "")
        device = f"/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_{serial}"
        mount_command = f"sudo mkdir -p /mnt/jumpserve-codex && sudo mount -t ext4 -o nosuid,nodev,noexec {device} /mnt/jumpserve-codex"
        mounted = ssh_command(argv, mount_command, min(30, remaining())) == 0
        if not mounted:
            raise RuntimeError("Could not mount the dedicated Codex credential volume on the worker.")
        try:
            report_activity(stage, "environment_building")
            command = f"cd {REMOTE} && {build} > build.log 2>&1 && node-24 worker.mjs --chatgpt-volume 2> worker.log"
            durable = (stage / "checkpoint-config.json").is_file()
            if durable:
                try:
                    run_checkpointed_worker(argv, command, stage, instance_id, remaining)
                except (checkpoint.CheckpointError, OSError, ValueError, RuntimeError, subprocess.SubprocessError,
                        tarfile.TarError) as error:
                    reason = str(error) if isinstance(error, checkpoint.CheckpointError) else "The checkpointed worker was interrupted."
                    (stage / "checkpoint-failure").write_text(reason)
                    raise checkpoint.CheckpointError(reason) from None
            if detached:
                if not durable:
                    with (stage / "activity.jsonl").open("ab") as activity:
                        status = run_detached_worker(argv, command, activity, remaining)
            else:
                try:
                    activity = (stage / "activity.jsonl").open("ab")
                except OSError:
                    activity = None
                if terminal:
                    with (activity if activity is not None else nullcontext()) as stdout:
                        status = ssh_stream_terminal(argv, command, remaining(), stdout)
                else:
                    with (activity if activity is not None else nullcontext(subprocess.DEVNULL)) as stdout:
                        status = ssh_command(argv, command, remaining(), stdout=stdout)
        finally:
            if detached:
                stop = f"if systemctl is-active --quiet {UPLOADED_WORKER_SERVICE}; then sudo systemctl stop {UPLOADED_WORKER_SERVICE}; fi"
                with suppress(subprocess.TimeoutExpired):
                    ssh_command(argv, stop, min(25, remaining()))
            if ssh_command(argv, "sudo umount /mnt/jumpserve-codex", min(30, remaining())):
                raise RuntimeError("Could not unmount the Codex credential volume before worker teardown.")
        if durable:
            report_activity(stage, "worker_completed")
            return
    else:
        status = ssh_command(argv, f"cd {REMOTE} && {build} > build.log 2>&1 && node-24 worker.mjs > worker.log 2>&1",
                             remaining(), data=key + b"\n")
    if auth == "worker-chatgpt":
        report_activity(stage, "results_collecting")
    collect = shlex.join(["python3", "-B", "collect-worker-output.py", role, str(ARCHIVE_LIMIT), str(MAX_FILES)])
    archive_cmd = f"cd {REMOTE} && {collect}"
    retrieved = stage / "retrieved"
    with tempfile.TemporaryDirectory(prefix=".collecting-", dir=stage) as scratch:
        complete = Path(scratch) / "output"
        complete.mkdir(mode=0o700)
        with process_group([*argv, archive_cmd], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL) as process:
            extract_outputs(process.stdout, complete, role)
            if process.wait(timeout=remaining()):
                raise RuntimeError(f"Could not retrieve the {role} artifacts from the EC2 instance.")
        # Publish the complete private copy before returning, including when worker validation failed.
        complete.rename(retrieved)
    if status:
        raise RuntimeError(f"EC2 {role} worker stopped. See its retrieved logs in {stage}.")
    if auth == "worker-chatgpt":
        report_activity(stage, "worker_completed")
    if auth == "chatgpt" and role == "verifier":
        # Only the authenticated local CLI supplies the final scorecard in ChatGPT mode.
        scorecard = retrieved / "case" / "verifier" / "scorecard.json"
        scorecard.parent.mkdir(parents=True, exist_ok=True)
        os.replace(stage / ".controller-scorecard.json", scorecard)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="action", required=True)
    driver = subcommands.add_parser("driver")
    driver.add_argument("stage", type=Path)
    driver.add_argument("role", choices=("generator", "verifier"))
    auth_modes = ("api-key", "chatgpt", "worker-chatgpt")
    driver.add_argument("auth", choices=auth_modes)
    driver.add_argument("volume", nargs="?")
    driver.add_argument("--terminal", action="store_true")
    driver.add_argument("--detached", action="store_true")
    retire = subcommands.add_parser("retire-checkpoint-disks")
    retire.add_argument("region", choices=("us-east-1",))
    retire.add_argument("--assessment")
    for action in ("check", "run"):
        command = subcommands.add_parser(action)
        command.add_argument("--profile", required=True)
        command.add_argument("--region", required=True)
        command.add_argument("--instance-profile", required=True)
        command.add_argument("--instance-type", choices=INSTANCE_TYPES, required=True)
        if action == "run":
            command.add_argument("--role", choices=("generator", "verifier"), required=True)
            command.add_argument("--stage", type=Path, required=True)
            command.add_argument("--assessment-id", required=True)
            command.add_argument("--ttl-minutes", type=int, required=True)
            command.add_argument("--codex-auth", choices=auth_modes, default="api-key")
            command.add_argument("--worker-auth-volume")
            command.add_argument("--worker-zone")
            command.add_argument("--worker-subnet")
            command.add_argument("--worker-security-group")
            command.add_argument("--terminal", action="store_true")
            command.add_argument("--detached", action="store_true")
            command.add_argument("--checkpoint-bucket")
            command.add_argument("--assessment-deadline", type=int)
    args = parser.parse_args()
    os.umask(0o077)
    if args.action == "retire-checkpoint-disks":
        retire_evidence(args.region, args.assessment)
        return
    if getattr(args, "detached", False) and (args.role != "generator" or args.terminal or
            (args.auth if args.action == "driver" else args.codex_auth) != "worker-chatgpt"):
        raise ValueError("Detached stages require a worker-hosted Generator without a terminal stream.")
    if args.action == "driver":
        if args.auth == "worker-chatgpt" and not re.fullmatch(r"vol-[0-9a-f]{17}", args.volume or ""):
            raise ValueError("The EC2 worker requires a valid Codex volume ID.")
        worker_driver(args.stage.resolve(), args.role, args.auth, args.volume, args.terminal, args.detached)
        return
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", args.profile) or not re.fullmatch(r"[a-z]{2}(?:-[a-z]+)+-\d+", args.region):
        raise ValueError("Use a named AWS CLI profile and AWS Region for the EC2 batch.")
    if not re.fullmatch(r"JumpServeExperimentWorkload-[A-Za-z0-9_+=.@-]+", args.instance_profile):
        raise ValueError("Use a dedicated JumpServeExperimentWorkload instance profile with only SSM access.")
    if args.action == "check":
        for executable in ("aws", "session-manager-plugin", "ssh", "ssh-keygen"):
            if not shutil.which(executable):
                raise RuntimeError(f"Install {executable} to run the EC2 batch.")
        spec = importlib.util.spec_from_file_location("jumpserve_aws_testbed", LEASE)
        lease = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lease)
        lease.verify_account(args.profile, args.region)
        print(json.dumps({"engine": "ec2", "account": lease.ACCOUNT, "region": args.region,
                          "profile": args.profile, "instance_profile": args.instance_profile, "instance_type": args.instance_type}))
        return
    stage = args.stage.resolve()
    if args.instance_type == ACCELERATED_INSTANCE_TYPE and not args.detached:
        raise ValueError("Accelerated workers are reserved for isolated uploaded assessments.")
    if args.codex_auth == "worker-chatgpt":
        if not re.fullmatch(r"vol-[0-9a-f]{17}", args.worker_auth_volume or "") or not re.fullmatch(
            re.escape(args.region) + r"[a-z]", args.worker_zone or ""
        ):
            raise ValueError("Provide the encrypted Codex volume ID and its Availability Zone.")
        if (args.worker_subnet or args.worker_security_group) and (
            not re.fullmatch(r"subnet-[0-9a-f]{17}", args.worker_subnet or "")
            or not re.fullmatch(r"sg-[0-9a-f]{17}", args.worker_security_group or "")
        ):
            raise ValueError("Provide the dedicated training worker subnet and security group.")
    elif args.worker_auth_volume or args.worker_zone or args.worker_subnet or args.worker_security_group or args.terminal:
        raise ValueError("Worker volume and terminal settings require worker-hosted ChatGPT authentication.")
    if args.codex_auth == "api-key":
        key = sys.stdin.buffer.read(4097).strip()
        if not key or len(key) > 4096 or any(byte <= 32 for byte in key):
            raise ValueError("Supply a scoped Codex API key for the EC2 stage.")
        # Keep the key out of the AWS CLI's stdin, environment and stage archive.
        with (stage / ".model-key").open("xb") as stream:
            stream.write(key)
    with open(os.devnull, "rb") as empty:
        os.dup2(empty.fileno(), sys.stdin.fileno())
    identity = stage / "identity"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(identity)], check=True, timeout=15)
    public_key = identity.with_suffix(".pub").read_text().strip()
    retained = None
    if args.checkpoint_bucket:
        if not args.detached or not re.fullmatch(r"[a-z0-9-]{3,63}", args.checkpoint_bucket):
            raise ValueError("Durable checkpoints require a detached uploaded assessment and a private bucket.")
        retained = previous_evidence_disk(args)
        config = {"bucket": args.checkpoint_bucket, "assessment": args.assessment_id, "region": args.region,
                  "retained_volume": retained}
        if args.assessment_deadline is not None:
            job = json.loads((stage / "payload" / "job.json").read_bytes())
            if (job.get("assessmentDeadline") != args.assessment_deadline or
                    not re.fullmatch(r"[a-f0-9]{64}", job.get("paperSha256", ""))):
                raise ValueError("Hosted AWS requests require the original assessment deadline and paper identity.")
            config.update(assessment_deadline=args.assessment_deadline, paper_sha256=job["paperSha256"],
                          wizard_step=job.get("wizardStep"))
            if job.get("extensionBudget") is not None:
                config["extension_budget"] = job["extensionBudget"]
        (stage / "checkpoint-config.json").write_text(json.dumps(config))
    (stage / "testbed.json").write_text(json.dumps(template(public_key, args.instance_profile, args.instance_type,
                                                          args.worker_auth_volume, args.worker_zone,
                                                          args.worker_subnet, args.worker_security_group,
                                                          args.assessment_id if args.checkpoint_bucket else None, retained)))
    input_archive(stage / "payload", stage / "input.tar.gz")
    if args.codex_auth == "worker-chatgpt":
        report_activity(stage, "worker_provisioning")
    os.environ["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] = "true"
    os.execv(sys.executable, [sys.executable, "-B", str(LEASE), "run", "--assessment-id", args.assessment_id,
                             "--lease", str(stage / "aws-lease"), "--profile", args.profile,
                             "--ttl-minutes", str(args.ttl_minutes), "--stack", f"{args.region}={stage / 'testbed.json'}",
                             "--", sys.executable, "-B", str(Path(__file__).resolve()), "driver", str(stage), args.role, args.codex_auth,
                             *([args.worker_auth_volume] if args.worker_auth_volume else []),
                             *(["--terminal"] if args.terminal else []), *(["--detached"] if args.detached else [])])


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError, tarfile.TarError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
