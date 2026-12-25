"""Broker registered AWS Systems Manager experiments in a separate account."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import time
from uuid import NAMESPACE_OID, UUID, uuid4, uuid5

import aws_testbed as aws
import hosted_aws_testbed as contract


CATALOG_ENV = "JUMPSERVE_AWS_RUNBOOK_CATALOG"
PROFILE = "jumpserve-managed-experiment"
ROLE = "JumpServeManagedExperimentClient"
DOCUMENT_PREFIX = "JumpServeExperiment-"
TERMINAL = {"Success", "Failed", "TimedOut", "Cancelled", "Rejected", "CompletedWithSuccess", "CompletedWithFailure", "Exited"}
DEADLINE_REASON = "The remaining assessment time cannot accommodate a new AWS lease."
MANAGED_TAG = {"Key": "JumpServeManagedExperiment", "Value": "true"}


def load_catalog():
    path = os.environ.get(CATALOG_ENV)
    if not path:
        return None, []
    config = json.loads(contract.file_bytes(Path(path), contract.MAX_CAPABILITIES))
    account = config["account"]
    if not isinstance(account, str) or not re.fullmatch(r"[0-9]{12}", account) or account == aws.ACCOUNT:
        raise ValueError("Managed AWS experiments require a separate commercial AWS account.")
    entries = config["capabilities"]
    placements = set()
    for entry in entries:
        if set(entry) != {"capability", "revision", "document_sha256", "regions", "inputs", "services"}:
            raise ValueError("The managed AWS capability catalog contains an invalid entry.")
        name = entry["capability"]
        if not contract.identifier(name):
            raise ValueError("Managed AWS capability names must be identifiers.")
        if (not isinstance(entry["revision"], str) or not contract.RUNBOOK_REVISION.fullmatch(entry["revision"]) or
                not isinstance(entry["document_sha256"], str) or not contract.DIGEST.fullmatch(entry["document_sha256"])):
            raise ValueError("Each managed AWS capability needs an exact document revision and SHA-256.")
        for field, pattern in (("regions", contract.REGION), ("inputs", contract.RUNBOOK_INPUT)):
            values = entry[field]
            if (not isinstance(values, list) or any(not isinstance(value, str) or not pattern.fullmatch(value)
                                                    for value in values) or len(values) != len(set(values))):
                raise ValueError(f"The managed AWS capability has invalid {field}.")
        if not entry["regions"] or not isinstance(entry["services"], list) or not entry["services"] or any(
                not isinstance(service, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,49}", service)
                for service in entry["services"]):
            raise ValueError("Each managed AWS capability needs Regions and AWS service names.")
        available = {(name, region) for region in entry["regions"]}
        if placements & available:
            raise ValueError("List each managed AWS capability once per Region.")
        placements.update(available)
    return account, entries


def configure_profile(directory, account, region):
    config = directory / "managed-aws-config"
    session = f"JumpServeManaged-{uuid4().hex}"
    contract.atomic_write(config, (
        f"[profile {PROFILE}]\nrole_arn = arn:aws:iam::{account}:role/{ROLE}\n"
        f"credential_source = Ec2InstanceMetadata\nregion = {region}\nrole_session_name = {session}\n"
    ).encode())
    os.environ["AWS_CONFIG_FILE"] = str(config)
    os.environ["AWS_SHARED_CREDENTIALS_FILE"] = os.devnull
    identity = aws.aws(PROFILE, region, "sts", "get-caller-identity")
    expected = f"arn:aws:sts::{account}:assumed-role/{ROLE}/{session}"
    if identity.get("Account") != account or identity.get("Arn") != expected:
        raise ValueError("The AWS credentials do not belong to the configured experiment account and role.")


def ssm(region, operation, **inputs):
    return aws.aws(PROFILE, region, "ssm", operation, **inputs)


def check_capability(plan, catalog):
    entry = next((entry for entry in catalog if entry["capability"] == plan["capability"] and plan["region"] in entry["regions"]), None)
    if (entry is None or entry["revision"] != plan["revision"] or entry["document_sha256"] != plan["document_sha256"] or
            not set(plan["inputs"]) <= set(entry["inputs"])):
        raise ValueError("The frozen AWS plan does not match an enabled managed capability.")


def begin(journal, plan, assessment, request_id, deadline, account):
    region = plan["region"]
    document = DOCUMENT_PREFIX + plan["capability"]
    version = plan["revision"]
    verified = ssm(region, "describe-document", Name=document, DocumentVersion=version)["Document"]
    if (verified.get("Owner") != account or verified.get("Name") != document or
            verified.get("DocumentVersion") != version or verified.get("DocumentType") != "Automation" or
            verified.get("Status") != "Active" or verified.get("HashType") != "Sha256" or
            verified.get("Hash") != plan["document_sha256"]):
        raise ValueError("The AWS Automation document differs from the frozen capability.")
    if time.time() >= deadline:
        raise ValueError(DEADLINE_REASON)
    expires = datetime.fromtimestamp(deadline, timezone.utc).isoformat()
    state = {"account": account, "document": document, "revision": version, "region": region,
             "request": request_id, "expires_at": expires}
    journal.parent.mkdir(mode=0o700)
    aws.write_json(journal, state)
    params = {name: [value] for name, value in plan["inputs"].items()}
    params.update(JumpServeAssessment=[assessment], JumpServeRequest=[request_id], JumpServeExpiresAt=[expires])
    started = ssm(region, "start-automation-execution", DocumentName=document, DocumentVersion=version,
                  ClientToken=str(uuid5(NAMESPACE_OID, assessment + ":" + request_id)), Parameters=params,
                  Tags=[MANAGED_TAG])
    state["execution"] = str(UUID(started["AutomationExecutionId"]))
    aws.write_json(journal, state)
    return state


def observe(state, deadline, recover):
    region = state["region"]
    execution_id = str(UUID(state["execution"]))
    visibility_deadline = min(deadline, time.time() + 20)
    cancel = True
    try:
        while True:
            try:
                result = ssm(region, "get-automation-execution", AutomationExecutionId=execution_id)["AutomationExecution"]
            except aws.AwsError as error:
                remaining = visibility_deadline - time.time()
                if error.code == "AutomationExecutionNotFoundException" and remaining > 0 and not recover:
                    time.sleep(min(2, remaining))
                    continue
                raise
            if (result.get("AutomationExecutionId") != execution_id or result.get("DocumentName") != state["document"] or
                    result.get("DocumentVersion") != state["revision"] or
                    result.get("Parameters", {}).get("JumpServeRequest") != [state["request"]]):
                cancel = False
                raise ValueError("AWS returned Automation results for a different runbook or request.")
            status = result["AutomationExecutionStatus"]
            if status in TERMINAL:
                cancel = False
                return result
            cancel = result.get("CurrentStepName") != "Cleanup"
            remaining = deadline - time.time()
            if recover or remaining <= 0:
                if cancel:
                    raise RuntimeError("AWS Automation has not stopped. Cleanup is pending.")
                raise RuntimeError("AWS Automation is still cleaning up this experiment.")
            time.sleep(min(5, remaining))
    finally:
        if cancel:
            try:
                ssm(region, "stop-automation-execution", AutomationExecutionId=execution_id, Type="Cancel")
            except (aws.AwsError, OSError):
                # Keep the execution ID for reconciliation when the provider is reachable.
                pass


def execute(directory, plan, assessment, request_id, assessment_deadline, recover):
    journal = directory / "lease" / "state.json"
    account, catalog = load_catalog()
    deadline = min(assessment_deadline, time.time() + plan["lease_minutes"] * 60)
    if recover and journal.is_file():
        state = json.loads(journal.read_bytes())
        if (state.get("account") != account or state.get("region") != plan["region"] or
                state.get("document") != DOCUMENT_PREFIX + plan["capability"] or
                state.get("revision") != plan["revision"] or state.get("request") != request_id):
            raise ValueError("The saved Automation execution differs from the frozen capability.")
        if not state.get("execution"):
            raise ValueError("AWS Automation start is uncertain. The coordinator retained the request for reconciliation.")
        configure_profile(directory, account, plan["region"])
    elif recover:
        raise ValueError("The previous managed AWS request stopped before an execution was recorded.")
    else:
        check_capability(plan, catalog)
        if assessment_deadline - time.time() < 300:
            raise ValueError(DEADLINE_REASON)
        configure_profile(directory, account, plan["region"])
        state = begin(journal, plan, assessment, request_id, deadline, account)
    result = observe(state, deadline, recover)
    outputs = result.get("Outputs") or {}
    cleanup = "verified" if outputs.get("Cleanup.Verified") == ["true"] else "pending"
    observations = {name: values for name, values in outputs.items() if name.startswith("Observe.")}
    if observations and len(contract.json_bytes(observations)) <= 128 * 1024:
        contract.atomic_write(directory / "workloads.json", contract.json_bytes([{
            "capability": plan["capability"], "region": plan["region"], "revision": plan["revision"],
            "document_sha256": plan["document_sha256"], "observations": observations,
            "automation_status": result["AutomationExecutionStatus"],
        }]))
    else:
        observations = {}
    if result["AutomationExecutionStatus"] == "Success" and cleanup == "verified" and observations:
        return "completed", None, cleanup
    return "incomplete", "AWS Automation did not return successful measurements and confirmed cleanup.", cleanup
