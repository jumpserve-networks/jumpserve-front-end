# Temporary AWS testbeds

Use this workflow when an assessment needs AWS infrastructure. The assessment
client still owns experiment execution and evidence. Local assessments use
the `JumpServeExperimentClient` role in account `395567831870`. Hosted
assessments can use coordinator-leased EC2 endpoints and the managed
capabilities installed in the separate experiment account.

## Hosted assessments

On the website's Generator, use `jumpserve-aws-testbed`. The coordinator leases
EC2 Linux endpoints in the commercial Regions enabled for the JumpServe
account. Choose the Region and instance type separately for each endpoint.
Use the paper's locations and retain unavailable Region or capacity outcomes
as acquisition blockers. Account administrators manage Region opt-ins.

Write a JSON plan with `version: "jumpserve-hosted-aws-v1"`, `lease_minutes`,
`nodes`, and `links`. A node has `name`, `region`, `instance_type`, and a
`script` string executed with Bash as an unprivileged user. Supported types are
`t3.small`, `t3.medium`, `t4g.small`, and `t4g.medium`. The coordinator selects
the matching Amazon Linux 2023 image in the requested Region. Set a node's
optional `availability_zone` only when the experimental design calls for
specific placement. A link has
`source`, `target`, `protocol` (`tcp` or `udp`), and `port` (1024 through 65535).
Use one to four leased endpoints and a lease of up to 45 minutes, bounded
further by the remaining assessment time.

Each script receives `JUMPSERVE_AWS_NODE` and `JUMPSERVE_AWS_PEERS`. The latter
maps the selected endpoint names to their public IPv4 addresses. The
coordinator starts the scripts after every endpoint and link is ready.
Include the application-level readiness probe in the client script and a
bounded exit condition in each script. Print raw observations to standard
output. Use the installed Linux tools or reviewed code supplied in the plan.
The endpoint has no instance profile. Its network admits measurement traffic
only from leased peers on the declared links and accepts management SSH from
the coordinator.

Freeze the SHA-256 of the exact plan bytes as `aws_testbed` on the relevant
experiment entry in `experiment-protocol.json`. Include topology, eligibility,
measurements, and analysis in the protocol entry. If the same protocol has
an offline campaign, qualify its launcher before freezing. Wait for the matching
digest at `/claim-checkpoint/campaign-protocol.sha256`.

```sh
jumpserve-aws-testbed --protocol experiment-protocol.json \
  --experiment live-ec2 --plan aws-plan.json --output evidence/aws/live-ec2
```

Keep the returned `receipt.json` and the submitted plan in private evidence.
The receipt identifies the protocol and plan, actual Regions and endpoint
placement, bounded standard streams as base64 with SHA-256 identities, exit
statuses, and cleanup status. Use the receipt as an observation in each live
run and set the run receipt's `aws_testbed_receipt` to its relative path. Keep
stack identifiers and raw output out of the shared assessment. Record the
actual acquisition blocker if a plan cannot run.

Collect live calibration probes before scoring when the paper calls for that
order. Preserve the live probe bytes and apply the frozen calibration rule to
a separate emulated condition. Repeating a request with the same protocol and
plan retrieves the same receipt. The coordinator reconciles interrupted
leases and retains their cleanup status.

### Managed AWS services

Run `jumpserve-aws-testbed --list-managed` to see the managed experiments
available to this worker. Each capability lists its AWS services, Regions,
exact Automation document revision and SHA-256, and accepted input names.
Choose a capability that implements the paper's protocol and supply only its
documented string inputs. An empty catalog or a missing capability means that
this hosted testbed cannot acquire the required measurements.

Use the same submission command and protocol digest as for EC2. The managed
plan has `version: "jumpserve-hosted-aws-runbook-v1"`, `lease_minutes` (5–45),
`region`, `capability`, `revision`, `document_sha256`, and `inputs`. For the
`S3RoundTrip` capability, `inputs` is an object with `InputBytes` as a decimal
string from 1 to 1,048,576. The runbook uploads and downloads one object and
records both timings in milliseconds and the verified byte count. Repeat
only as specified by the frozen protocol.

Keep the managed receipt alongside the run observations. Its `workloads`
records the pinned capability, Region, and the runbook's measurement outputs.
Use a completed receipt with verified cleanup for a completed run. Record
provider failures, incomplete cleanup, and missing capabilities as observed.

## Prepare the experiment

For a local assessment, obtain the approved AWS profile before constructing a lease.

- Verify the role is available with AWS CLI v2 and the `jumpserve-experiment`
  profile or an explicitly configured profile for the same role. The helper
  checks the account and role through STS before any write. If credentials
  expire or the role is missing, use the client's approval workflow and
  continue independent work while access is restored.
- Include resource sizes, Regions, network access, expected cost and maximum
  lifetime in the frozen design. Use the available scope and spending limits.
  Provision one CloudFormation stack for each needed Region or independent
  resource group. Use isolated networks and resources owned by this lease.
- Write JSON templates using native CloudFormation resources authorized by
  the account's experiment execution policy. Review external code, AMIs,
  service side effects and deletion settings. Use existing approved workload
  roles if needed. The helper supports inline templates up to 51,200 bytes
  each. Declare dependencies and outputs directly, and use deletion settings
  that remove resources, disks and backups. Include explicit cleanup for
  service-side data that can prevent deletion, such as nonempty buckets.
- Keep secrets out of templates, stack outputs and command arguments. Run
  downloaded experiment code in isolated testbed resources without access to
  the operator's credentials. The local driver should be reviewed code.

## Provision, run and destroy

Run from the private assessment directory on macOS or Linux with Python 3.9+
and AWS CLI v2. Use a new lease directory for each run. Set the duration from
the experiment's resource plan and include enough time to provision and collect
evidence. A single-stack example follows.

```sh
python3 "$SKILL_DIR/scripts/aws_testbed.py" run \
  --assessment-id "$ASSESSMENT_ID" --lease aws-attempt-01 --ttl-minutes 45 \
  --stack us-east-1=testbed.json -- python3 run_experiment.py
```

Repeat `--stack REGION=TEMPLATE.json` for multiple stacks. The helper creates
a one-time AWS-side expiration schedule for each stack before submitting its
creation, then waits for all stacks to become ready. The trusted local driver
receives `JUMPSERVE_AWS_OUTPUTS`, a path to a JSON array of stack IDs, Regions
and output maps in stack argument order. It also receives
`JUMPSERVE_AWS_EXPIRES_AT` and the assessment AWS profile.

Use the driver to check readiness, run the workload and retrieve raw
measurements before it returns. Remove any data or dependencies that block
stack deletion during driver cleanup. The helper then destroys the tagged
stacks in reverse order, checks CloudFormation for unresolved resources, and
removes the expiration schedules. It attempts teardown on driver failure and
interrupts. A lost client can leave cleanup to the expiration schedule, which
requests deletion at the deadline. AWS can still report deletion failures.

## Recover an interrupted lease

Keep `state.json` within the lease directory. With the original account and
role, run the recovery command after the previous helper has stopped.

```sh
python3 "$SKILL_DIR/scripts/aws_testbed.py" cleanup --lease aws-attempt-01
```

Reconcile the existing lease before provisioning a replacement. If deletion
fails, use the saved stack ARN and AWS events to address the owned resource's
failure, then rerun cleanup. If a launch outcome is unknown and the stack is
temporarily absent, the helper retains the expiration schedule until the
lease expires. Preserve per-stack IDs, final cleanup status and the evidence
you retrieved. Keep the lease state, cloud identifiers and raw output private.

The account operator installs the dedicated IAM access stack once. The
JumpServe infrastructure repository documents that setup in
`docs/assessment-aws-access.md`.
