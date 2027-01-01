# Synthetic training batches

The configured owner starts a batch from **Training Batches** at
`/research-verification/training-batches` by clicking **Start synthetic batch**
and choosing a training set. Training Set 4 has 15 papers with five claims each. The
site assigns the next positive integer ID, records the request and dispatches a fixed AWS Systems Manager
command. The selected set appears in batch history and details. The browser opens
`/research-verification/training-batch/<id>` after
the request is recorded. Concurrent launches reserve distinct IDs using a
conditional update of the batch sequence in the private S3 bucket. A failed
request can leave a gap in the sequence.
[S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

The AWS coordinator reports its first progress update once it starts handling
the request. If the response from AWS is uncertain, the same progress page can
pick up a later report. The service lock allows one batch at a time and
redelivery of a request leaves that batch's outcome in place.

Signed-in Google users can browse the full batch history, view progress and open
the completed assessments linked from each paper. Select any batch row to see its
details. The outcome squares show each paper's status.
The configured owner can use **Stop Batch** on a batch they started once the
coordinator reports preparation or execution. The request stops the numbered
service gracefully and the page shows the outcome from the normal progress feed.
The batch page refreshes automatically while a run is active. Click the
Generator or Verifier under a paper to open that step's details and recent
worker activity. With the live terminal enabled, any signed-in viewer can also
read the running worker's stdout, stderr and PTY output. The browser has no input
channel to the worker. The coordinator keeps a short in-memory replay for
viewers who join during the stage. Terminal output expires with the stage.

The separate activity history records worker milestones, allowlisted command
names and exit codes. Prompts, command arguments and raw Codex logs remain
with the private evidence. The WebSocket registry stores only expiring
connection metadata. The live relay sends terminal output directly to viewers.

## Start and monitor batches from Codex

Use the JumpServe MCP connection. Any signed-in viewer can call
`get_training_batch` with the integer `batch_id` to read the training set, paper status, scores,
assessment IDs, pinned skill versions and step timings.

The configured owner grants the connector `training-batches:start` permission
on the JumpServe consent screen. For an existing Codex CLI connection, request
that permission with:

```sh
codex mcp login jumpserve --no-browser --scopes assessments:share,assessments:read-source,training-batches:start
```

Open the printed link yourself and approve the connection. When the owner requests a run, call
`start_training_batch` with a freshly generated `request_id` UUID. Pass
`training_set: "training-set-4"` to select Training Set 4. An omitted set uses
Training Set 1. The tool returns the numeric ID,
selected set, and detail URL.
Reuse the same UUID and set if the response is lost or the start is unconfirmed.
The UUID maps to the same batch, and the coordinator guards
against running that batch twice. Use the numeric ID for subsequent progress
checks. Both tools run without a browser session.

## What a batch runs

The coordinator reads the selected set from the private request. It reads
`pdfs/synthetic_papers/<set>` in filename order and binds each PDF to exactly
one key under `answer-keys/<set>` by SHA-256. Older requests and legacy
coordinator inputs map to Training Set 1. It uses the same Generator and Verifier
skills as the JumpServe plugin. The coordinator fetches both published
workflows before starting workers, verifies their checksums, and pins their
versions for the batch. If a workflow is unavailable, the batch reports the
blocker during startup.

The parallel coordinator can run one paper per enrolled session, up to 20.
Each paper starts on a fresh Generator EC2 instance and moves to a
fresh Verifier EC2 instance after its private Generator bundle has been
validated and saved in Supabase. When a paper's Verifier result is saved and
both workers have been cleaned up, the same session takes the next queued
paper. A coordinator with one signed-in volume runs papers in sequence. The
Verifier receives that paper's matching answer key and read-only Generator
evidence. The coordinator saves each validated scorecard and continues
processing the other papers regardless of the points earned. Invalid or missing
output, a pinned evidence or rubric mismatch, a blocked Verifier, or a failed
EC2 stage with verified cleanup marks only that paper with a generation or
verification error. The coordinator retains available raw artifacts and valid
saved results, then reuses the session for the next paper. An explicit stop,
failure to save results or record batch progress, a shared runtime failure,
or unverified EC2 cleanup stops the batch. The coordinator waits for the
remaining workers to exit before publishing the final batch status.
The paper list updates the elapsed time of each running Generator or Verifier
step once a second from its recorded start time. Finished steps show their
recorded duration. Step timing includes worker setup, execution, validation
and result saving. Historical batches without time records show time as
unavailable.

Each session uses its own encrypted Codex sign-in volume for both stages. The
worker attaches it in the same Availability Zone and mounts the sign-in
directory only in its authenticated Codex container. The execution container
and evidence transfer are separate from those credentials. The workers share
a training-only subnet with no inbound security group rules. The coordinator
retains `batch.json`, logs, and artifacts under `/home/ec2-user/jumpserve-runs/<id>`.
The site reads the allowlisted progress summary in its private bucket.

Generator workers provide `jumpserve-linux-testbed` for experiments that need
kernel capabilities such as network namespaces and traffic control. The helper
boots a disposable Debian guest with no network adapter. It mounts staged inputs
read-only and writes the workload exit code and raw logs to a new evidence
directory. The guest itself can create internal network links. Credentials stay
in the separate Codex client container.

## Coordinator setup

Deploy the coordinator stack with `EnableWebBatchStart=true` and install the
matching coordinator package. Apply the coordinator request-object read policy
and install the registered corpora privately before releasing the website and
MCP selectors. The coordinator package builder includes all registered sets
when run in a checkout containing the private inputs. Install `jumpserve-training-batch@.service`
under `/etc/systemd/system/`, then run `sudo systemctl daemon-reload`. The
coordinator's SSM Agent must support command-document environment variable
interpolation (version 3.3.2746.0 or later).
[AWS Systems Manager document parameters](https://docs.aws.amazon.com/systems-manager/latest/userguide/documents-syntax-data-elements-parameters.html)

Set these production Amplify branch values before releasing the website:

- `JUMPSERVE_SYNTHETIC_BATCH_OWNER_ID` uses the Supabase Auth UUID for the
  Google account that authorized the coordinator's private results connection.
- `JUMPSERVE_SYNTHETIC_BATCH_INSTANCE_ID` uses the stack's `CoordinatorInstance` output.
- `JUMPSERVE_TRAINING_BATCH_BUCKET` uses the `TrainingBatchBucketName` output.
  Put the same bucket name in `/etc/jumpserve-synthetic-batch.env`.

The app build hook carries these settings into its server runtime. After
cutover, retire the previous unnumbered coordinator unit after any run it holds
finishes. Keep its evidence directories.

Release the coordinator and web access policies for the private `activity/`
prefix alongside the matching coordinator package and website. Deploy the
`JumpServeTrainingBatchStopAccess` stack with the coordinator stack's
`CoordinatorInstance` output before releasing the Stop Batch control.
[Stop-access template](https://github.com/jumpserve-networks/jumpserve-infra/blob/main/assessment-batch-stop-access.json)

Enable live terminal output by setting `EnableTrainingBatchTerminal=true` and
using the site's Supabase project URL and public key for `TerminalSupabaseUrl`
and `TerminalSupabaseAnonKey`. In the coordinator's
`/etc/jumpserve-synthetic-batch.env`, set `JUMPSERVE_TRAINING_TERMINAL_ENDPOINT`
to `TrainingTerminalPublisherUrl` and `JUMPSERVE_TRAINING_TERMINAL_TABLE`
to `TrainingTerminalConnectionsTable`. Set
`NEXT_PUBLIC_JUMPSERVE_TRAINING_TERMINAL_URL` to `TrainingTerminalViewerUrl`
before building the site. The same setting in `.env.local` enables viewing on
`http://localhost:6001`.

### Parallel session pool

Deploy the coordinator stack with `EnableParallelTraining=true` and an empty
`AdditionalWorkerAuthVolumeArns` when using only stack-managed volumes.
The `TrainingWorkerSessionVolumeIds` output lists the 20 encrypted gp3 session
volumes in the worker Availability Zone. Twenty concurrent `t3.medium` workers
and the `t3.medium` coordinator need at least 42 vCPUs under the regional EC2
Standard On-Demand quota, plus capacity for any other workloads using it.

The coordinator uses its instance role and the scoped experiment-client role
for leases. Prepare or renew the JumpServe results session on the coordinator
with `npm run assessment -- login --results --callback-port 54457` using a
loopback-only SSH forward.

Enroll each new ChatGPT session once. Reuse the existing signed-in sessions.
Use the idle coordinator or an enrollment instance in the
worker zone and attach one detached volume at a time. Verify the device's EBS
volume ID and initialize ext4 only on a confirmed new, blank volume. Mount it at
`/mnt/jumpserve-codex` and create the `session` directory with mode `0700` and
ownership matching `ec2-user` on the workers. Enable device code login in
ChatGPT security settings or workspace permissions. Run the following as
`ec2-user` with the volume mounted and complete the device sign-in in your
browser. [Codex headless sign-in](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)

```sh
CODEX_HOME=/mnt/jumpserve-codex/session codex \
  -c 'cli_auth_credentials_store="file"' -c 'forced_login_method="chatgpt"' login --device-auth
CODEX_HOME=/mnt/jumpserve-codex/session codex \
  -c 'cli_auth_credentials_store="file"' login status
```

Confirm status reports a ChatGPT login, then unmount and detach the volume.
Repeat for each new volume. After the intended sessions are enrolled and the
coordinator has no active batch, set these in its
`/etc/jumpserve-synthetic-batch.env` for the next batch:

- `JUMPSERVE_WORKER_AUTH_VOLUMES` uses `TrainingWorkerSessionVolumeIds`.
- `JUMPSERVE_WORKER_SUBNET_ID` uses `TrainingWorkerSubnetId`.
- `JUMPSERVE_WORKER_SECURITY_GROUP_ID` uses `TrainingWorkerSecurityGroupId`.

### Operations

The coordinator runner accepts `--training-set training-set-4` to select Training
Set 4. An omitted flag uses Training Set 1.

Inspect a numbered unit with `sudo journalctl -u jumpserve-training-batch@<id>.service`.
Cancel it with `sudo systemctl stop jumpserve-training-batch@<id>.service`.
Reconcile uncertain worker cleanup using the stage's recorded AWS lease and
the existing `aws_testbed.py cleanup --lease` command. Scheduled deletion backs
up normal worker teardown.

## Uploaded paper assessments

Any signed-in Google user can queue their own verified PDF through
**Assess a Paper** when hosted assessments are enabled. Each upload ID queues
one assessment. The coordinator verifies the PDF digest and pins published
Generator guidance. For supported text-based PDFs it runs Step 2 on the
existing coordinator. The sandbox extracts numbered pages and exits. A signed
request to the website uses its existing model credentials for a single
structured breakdown call. The sandbox has read-only input mounts, no
network access, and no inherited credentials.

The coordinator validates the cited source blocks and saves the same
private checkpoint used by the isolated workers. Scans, oversized PDFs,
figure-dependent claims, and assessments with staged supporting materials use
the EC2 path. A missing sandbox or unusable text also falls back to EC2.
Continue on Step 2 queues a fresh planning worker. Continue on Step 3 queues
execution against the approved protocol. Step 5 reads the saved results.

Install the Amazon Linux `bubblewrap` package on the coordinator before
enabling the fast path. The runtime uses `/usr/bin/bwrap`. Publish the
website before releasing the updated coordinator so the signed breakdown
action is available. The model request uses the website's configured
credentials. [Amazon Linux package list](https://docs.aws.amazon.com/linux/al2023/release-notes/all-packages-AL2023.12.html)

If a preparation worker needs an answer, it saves its questions and shuts
down. Replying to the last open question queues a worker for that same stage.
The paper breakdown has an eight-minute preparation budget per session and
experiment planning has fifteen minutes. Apply the stage approval migration,
deploy the website, then release the stage-aware coordinator. Earlier
coordinators leave staged uploads queued for the new runtime. Existing runs
retain their original workflow.

**Maximum experiment time** is set in minutes under **Advanced options** when
starting a new upload or a follow-up. It defaults to 60 minutes and accepts
up to 2,880 minutes (48 hours). For staged assessments, the saved limit starts
with Step 4, after the owner approves the experiment plan. The leases include
extra time for provisioning, collecting results
and cleanup. Hosted uploads run in a worker-side service, so the coordinator can
reconnect over short SSH sessions while keeping the worker and its activity log.

The default network testbed is a software-emulated offline Linux guest.
`JUMPSERVE_UPLOADED_ASSESSMENT_TESTBED=accelerated` in the uploaded-assessment
coordinator environment selects tagged `c8i.large` upload workers with nested
virtualization. Release the scoped launch-template and instance permissions in
`assessment-ec2-workload-access.json` before enabling the setting and verify
instance availability in the worker subnet's zone. The KVM device is mapped
only into the isolated experiment executor and its capability probe. Guest
workloads have no network interface and receive only their staged trial files.
Each hosted Generator can stage public dependencies through its own read-only
dependency mirror. The mirror has no case mounts or model credentials, and
its upstream sources are restricted to supported registries and public archive
hosts. `jumpserve-dependencies github` stages public repositories and their
pinned GitHub submodule archives with a commit and checksum manifest. Generators
use the mirror during setup for both emulated and AWS experiments. The executor
and guest retain isolated experiment networking. A
writable guest disk is discarded after a run requiring package installation
or a setup script. Qualify the launcher and collection pipeline before
publishing the exact campaign protocol bytes.

For changes to dependency staging, run the smoke check as the worker account
on a disposable EC2 worker using the candidate Generator image and production
bootstrap. Supply a public GitHub repository and a full commit SHA. The check
starts the isolated executor and mirror, probes readiness, and verifies the
archive size and SHA-256 for the repository and each staged submodule.

```sh
node-24 scripts/verify-jumpserve-worker-dependencies.mjs jumpserve-batch REPOSITORY COMMIT_SHA
```

When staging fails, Worker Activity History shows that public dependency
staging is unavailable. The private checkpoint retains the first failure's
probe result, mirror container state, and any startup error identifiers.

Compare measured instrument behavior under load before selecting a testbed
for a campaign. A worker's capability receipt records which profiles booted.

The Generator checkpoints a page-cited primary claim inventory before
measurements. The coordinator saves the inventory while the worker runs and
checks the frozen protocol and evidence at handoff. Each primary claim needs an
eligible fresh test or a documented blocker with an alternative considered.
Supabase saves the per-claim evaluations and the completed assessment in one
transaction. A follow-up retains the selected claim IDs and decision rules, with
the originating assessment recorded on the follow-up run.

The Generator can freeze a campaign of independent trials in its experiment
protocol. The hosted worker checkpoints that protocol before scheduling any
trial. The campaign runner retains the raw observations and resumes completed
trials in the retained workspace, including during a hosted continuation.
Before accepting a conclusive campaign comparison, the evidence checker
requires every planned trial, checks its observation digest and eligibility,
and recomputes the declared reduction. An unfinished comparison retains its
coverage and the remaining blockers. See the
[experiment contract](../skills/jumpserve-paper-assessment/references/testbed.md#run-resumable-trial-campaigns).

For comparisons across runs, summarize the validated claim coverage from one or
more retained Generator directories. Use matching paper digests and frozen
claims when comparing reruns. The counts distinguish full-scope comparisons,
scoped measurements, qualification-only attempts and blocked claims.

```sh
node --import ./scripts/lib/register-typescript.mjs \
  scripts/summarize-assessment-coverage.mjs path/to/first/generator path/to/second/generator
```


The status page is visible to the uploader. Completion commits the validated
assessment and Generator result together in Supabase under the original
assessment ID. Public is selected when the uploader starts an assessment.
Public results appear in the public assessment catalogue after completion.
Private results are visible to the uploader. The uploaded PDF requires separate
owner approval for public sharing. Repeating a start with the same assessment
ID preserves its original visibility. Raw evidence and worker logs are private.
The coordinator stores retained output under `uploaded-assessments/` in its runs directory.
`View progress` shows elapsed time and timestamped milestones recorded through
the active coordinator lease. During Generator execution, the worker sends a
heartbeat every 30 seconds. A heartbeat is delayed after 90 seconds. Step 1
and `get_uploaded_assessment` show worker reachability and the latest recorded
activity separately. The owner sees a Worker summary on Step 1 and through
`get_uploaded_assessment`. It shows the current task, the frozen claim inventory
and experiment protocol milestones, and recent per-experiment trial counts.
Completed trials count after observation checks and checkpoint acknowledgement.
A replacement worker reports verified retained trial counts without rerunning
those trials. A failed run retains the last recorded activity. The summary uses
fixed statuses, protocol ordinals, counts and timestamps.

Apply `202612200001_jumpserve_uploaded_worker_summary.sql` to enable summary
writes before releasing the updated coordinator and site.

Step 1 also shows timestamped worker activity to the uploader. It pages through
the stored run transitions, worker tasks, experiment trial states, checkpoints,
and allowlisted command and file activity. Heartbeats still report reachability.
Apply `202612210001_jumpserve_uploaded_worker_history.sql` before releasing the
site and coordinator that write and read the history. Earlier runs retain
their existing milestones and summaries.

### Hosted assessment steps and owner questions

After the PDF is verified, the upload opens Step 2. Its PDF annotations use the
page-cited primary claim inventory. Step 3 shows the validated experiment
protocol and the claims it tests. Step 4 shows worker activity, trial progress,
and time extension decisions. The owner can remain on a step while the worker
advances. Step 5 shows the saved results.

Apply `202612310001_jumpserve_hosted_assessment_wizard.sql` before releasing the
site and coordinator for these steps. The coordinator publishes bounded stage
updates under the active assessment lease. Signed-in owners answer each
question separately. Replies are saved to the same assessment and delivered to
the isolated worker through its read-only checkpoint control directory. Workers
reuse replies across restarts, continue independent tests, and record the
limits of any comparison still missing inputs when the authorized time ends.

### Live AWS experiments for uploaded assessments

Install `assessment-hosted-aws-access.json` from the infrastructure repository
as a standalone named-IAM stack in the JumpServe experiment account, then
release the matching coordinator runtime. The IAM stack grants the existing
coordinator access to a separate hosted experiment role. EC2 and lease
permissions span the account's enabled commercial Regions. The existing
Generator hosts and sign-in volumes use their existing Region and placement.

The worker submits a plan bound to the frozen protocol via its private
filesystem exchange. The coordinator validates the account, Region and instance
availability, provisions tagged endpoints in temporary stacks, and verifies
teardown. Expiration schedules back up interrupted cleanup. Workloads run on
unprivileged endpoints with no AWS instance profile and security group rules
bound to the leased peer addresses. The coordinator retains the request and
receipt in its private assessment workspace. The Generator can use live
observations to calibrate a separate Linux emulation run.

Managed AWS service experiments use versioned Systems Manager Automation
documents in a separate member account. The same exchange exposes the
coordinator's configured capability catalog and returns private receipts. See
[managed AWS account setup](https://github.com/jumpserve-networks/jumpserve-infra/blob/main/docs/assessment-managed-aws.md).

### Resume uploaded assessments

The uploaded-assessment coordinator copies changed workspace files to a private
S3 checkpoint bucket as the worker runs. The campaign runner waits for a
verified checkpoint between trials. The coordinator commits the index after
the corresponding objects pass checksum verification. Step 1 shows when the
last checkpoint was saved and when uploads are paused or recovery is underway.

A replacement worker uses the original assessment ID, Generator guidance,
frozen conditions, and experiment deadline. It verifies existing trial receipts
before reusing observations and runs the remaining trials. If the final report
was checkpointed, the coordinator can retry validation and saving without a
replacement worker. It makes up to three attempts under the same deadline.

If available time prevents an eligible experiment from finishing, the
coordinator can pause a checkpointed run after verifying teardown. Step 4 asks
the uploader to grant additional minutes or finish with saved evidence. The
approved time starts with the next lease and adds to the total maximum of 48
hours. The same assessment, frozen protocol, and retained observations carry
forward. Declining queues finalization of any verified saved report.

Apply `202612240001_jumpserve_assessment_time_extensions.sql` before releasing
the website and coordinator support for this decision.

The encrypted evidence disk is separate from the Codex session volume.
It stays available after an interrupted run and can be reattached in its
original Availability Zone. The coordinator removes successfully finalized
disks and sweeps unused recovery disks after seven days. The private S3
checkpoint objects expire after 30 days.

Before releasing the coordinator, apply
`202612180001_jumpserve_assessment_checkpoints.sql` and deploy the
`JumpServeUploadedAssessmentCheckpoints` CloudFormation stack from
`assessment-checkpoints.json` in `jumpserve-infra`. Set `JUMPSERVE_UPLOADED_ASSESSMENT_CHECKPOINT_BUCKET` in
`/etc/jumpserve-uploaded-assessment.env` to the
`UploadedAssessmentCheckpointBucketName` output. Keep this bucket available
only to the coordinator and authorized operators.

### Retry validation and saving

The coordinator collects a private copy of the report, protocol, claim
checkpoint, and trial evidence before releasing the worker. UTC timestamps
retain up to six fractional digits and match the original run receipts.

Run the recovery command on the coordinator under the uploaded-assessment
service account. Set `ASSESSMENT_ID` to the original ID. This check needs the
retained runs directory and no session credentials.

```sh
cd /home/ec2-user/jumpserve-batch/current
sudo -u ec2-user /usr/bin/env JUMPSERVE_RUNS_DIRECTORY=/home/ec2-user/jumpserve-runs \
  node --import ./scripts/lib/register-typescript.mjs \
  scripts/run-jumpserve-uploaded-assessment.mjs --recover "$ASSESSMENT_ID" --check
```

After applying `202612140001_jumpserve_uploaded_assessment_finalization.sql` and
releasing the website and coordinator, run the same command without `--check`
under the coordinator service's environment and lock:

```sh
sudo systemd-run --wait --collect --uid=ec2-user \
  --working-directory=/home/ec2-user/jumpserve-batch/current \
  --property=EnvironmentFile=/etc/jumpserve-synthetic-batch.env \
  --property=EnvironmentFile=/etc/jumpserve-uploaded-assessment.env \
  /usr/bin/flock --nonblock --conflict-exit-code 75 --no-fork /home/ec2-user/jumpserve-runs/batch.lock \
  /usr/bin/env node --import ./scripts/lib/register-typescript.mjs \
  scripts/run-jumpserve-uploaded-assessment.mjs --recover "$ASSESSMENT_ID"
```

Use `--legacy` for retained runs created before the worker stored its
finalization checkpoint. Recovery still verifies the PDF, pinned guidance,
frozen claim inventory, run receipts and raw evidence, then uses the existing
atomic save under the original assessment ID. It launches no experiment workers.

To stage approved author data, point `JUMPSERVE_AUTHOR_ARTIFACT_DIRECTORY` at
an operator-curated catalog in the coordinator environment. Each pack is a
directory named for the exact PDF SHA-256. Its `manifest.json` contains
`version: 1`, `paper_sha256` and a `files` array. Each entry records `file`,
`sha256`, `byte_count`, a credential-free HTTPS `source` and its `revision`
such as a dated snapshot or commit. Supported inputs are JSON, JSON Lines,
CSV and TSV, optionally gzip-compressed. Each pack can hold up to 512 files
and 64 MiB of stored data. The coordinator and worker both validate the bytes.
The isolated Generator executor mounts the pack read-only at
`/author-artifacts`. Uploads without a matching pack continue with the PDF.

Signed-in assessment owners can supply a file, a pinned code snapshot, or a
setup clarification when uploading a paper. New assessments default to Public
and retain the owner's visibility choice when using supporting materials. On
Step 5, **Provide missing inputs** starts a follow-up for selected untested or
inconclusive claims. The follow-up defaults to Public and retains the original
PDF and decision rules. Supporting materials stay in private storage for either
visibility. JumpServe fetches private GitHub snapshots using the submitted token
for that request. The coordinator receives verified file identities and private
download tickets, then mounts the inputs read-only in the isolated executor.

Apply `202611290002_jumpserve_uploaded_assessment_runs.sql` after the private
assessment and Generator result migrations. Apply
`202611300002_jumpserve_uploaded_assessment_progress.sql` before deploying
progress readers and coordinator writers. Apply
`202612020001_jumpserve_assessment_visibility.sql` before deploying the
visibility picker and result access checks. Apply
`202612090001_jumpserve_assessment_materials.sql` before releasing the materials
form and coordinator. Release the updated site before the coordinator version
that claims materials-aware jobs. Older coordinators can still claim ordinary
uploads. Apply `202612090002_jumpserve_materials_assessment_visibility.sql` and
release the updated worker instructions before enabling public assessments with
materials on the site. Apply `202612120001_jumpserve_uploaded_primary_claims.sql`
and `202612120002_jumpserve_uploaded_assessment_telemetry.sql`. Apply
`202612120003_jumpserve_assessment_experiment_time.sql` before releasing the site and
coordinator that support per-assessment limits. During rollout, the previous
coordinator claims only jobs without a recorded limit. Install the matching coordinator
package and copy `scripts/jumpserve-uploaded-assessment.service` and
`scripts/jumpserve-uploaded-assessment.timer` to `/etc/systemd/system/`.
The service uses the coordinator's existing private results session and the
same `JUMPSERVE_WORKER_AUTH_VOLUMES` as training batches. Each signed-in volume
can run one uploaded assessment at a time. When a slot is free, the coordinator
checks for new uploads while other assessments run. When it finishes the queue,
the timer resumes checking every 15 seconds. The service uses the existing
single volume setting if no pool is configured. Each EC2 worker has its own
execution deadline and cleanup lease.

For a one-assessment Persistent mode pilot, set
`JUMPSERVE_UPLOADED_ASSESSMENT_PERSISTENT_ID` to its UUID in the uploaded
assessment service environment before starting the upload through the MCP
smoke-test flow below. Use the same UUID for the upload. The Generator and
claim continuation use GPT-6.3 Astra with Persistent mode, bounded by the
assessment's selected execution deadline.

The service takes the training batch lock to protect the shared session pool.
Uploaded assessments wait during an active training batch, and training start
reports the coordinator busy while uploaded assessments are running.

#### Coordinator authentication and queue alarms

Deploy `assessment-coordinator-api.yaml` from `jumpserve-infra` with the
website's HTTPS origin, the coordinator's EC2 role name, and a confirmed operator
SNS topic. The IAM route accepts just the coordinator's role. Its Lambda bridge
uses a dedicated KMS signing key to sign requests to the site's existing
assessment results API. The site verifies the signature and limits this identity
to hosted claim, progress, result and evidence operations and queue health.
Supabase still enforces the existing claim and lease rules.

1. After creating the API stack, retrieve the KMS public key for the
   `CoordinatorSigningKeyId` output with
   `aws kms get-public-key --key-id <key-id> --query PublicKey --output text`.
   Set the base64 result as `JUMPSERVE_COORDINATOR_SIGNING_PUBLIC_KEY` on the
   matching Amplify branch and release the site.
2. Install the matching coordinator package and set
   `JUMPSERVE_COORDINATOR_API_URL` to the stack's `AssessmentCoordinatorApiUrl`
   in `/etc/jumpserve-uploaded-assessment.env`. The worker launcher uses the EC2
   instance profile through instance metadata. Allow any active upload service
   invocation to finish before letting the timer pick up the new configuration.
   On a fresh installation enable the timer with `sudo systemctl daemon-reload`
   and `sudo systemctl enable --now jumpserve-uploaded-assessment.timer`.
3. In staging, queue a smoke-test PDF with no private-results session available
   to the uploaded-assessment service. Check that the lease, progress, final
   save and evidence use the original assessment ID. Repeat after EC2 role
   credentials rotate and after restarting the coordinator. Verify the
   successful queue activity metric and confirm that another IAM role is denied.
4. Set the stack's `EnableQueueMonitoring` parameter to `true` after verifying
   the website's signing configuration and the coordinator's IAM requests.
   Check the CloudWatch alarms and operator subscription. The scheduled
   measurement reports the oldest queued upload that is still waiting for its
   first worker. Successful queue polls and active worker telemetry count as
   activity. A prolonged initial wait can alert during a busy pool or a training
   batch, and a quiet queue does not trigger the inactivity alarm.

An existing installation without `JUMPSERVE_COORDINATOR_API_URL` continues to use
the Google CLI results session and the existing
`JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY` during rollout. A configured IAM
endpoint determines the transport for the entire upload run. For browser testing
at `localhost:6001`, set `JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED=true` in
`.env.local` and use the Supabase project served by the hosted coordinator.

To smoke-test the live upload flow through MCP, set
`JUMPSERVE_UPLOAD_SMOKE_SHA256` to the SHA-256 of a synthetic test PDF in the
website's server environment. The configured owner uses their existing
`training-batches:start` connector permission. Call
`prepare_uploaded_assessment` with a UUID, SHA-256 and byte count. If pending,
PUT the PDF to the returned signed upload URL with `Content-Type: application/pdf`
and `x-upsert: false`. Call `start_uploaded_assessment` with the same UUID,
then use `get_uploaded_assessment` to follow it through the database save.
Each call reuses the same assessment ID.

### Start private hosted assessment steps from a terminal

Apply `202701010001_jumpserve_mcp_hosted_assessment_access.sql` before releasing
the website. Authorize the new permission once on the JumpServe consent page.
The existing connector can then run each command without a browser session.

```sh
codex mcp login jumpserve --no-browser --scopes assessments:share,assessments:read-source,assessments:run-hosted
```

Use the JumpServe MCP tools from a Codex CLI session in this order.

| Step | Tool and inputs |
| --- | --- |
| 1. Prepare the PDF | Call `prepare_hosted_assessment` with a new `assessment_id`, `sha256`, and `byte_count`. If pending, PUT the PDF to the returned `upload_url` with `Content-Type: application/pdf` and `x-upsert: false`. To retry a paper already in your account, pass its `source_assessment_id` in place of the hash and byte count. |
| 2. Break down the paper | Call `start_hosted_assessment` with the new `assessment_id`. You can specify `max_experiment_minutes`. The default is 60 minutes. |
| 3. Plan experiments | Review the paper breakdown in `get_hosted_assessment`. After the owner approves it, call `continue_hosted_assessment` with `from_step: 2`. |
| 4. Run experiments | Review the plan in `get_hosted_assessment`. After the owner approves it, call `continue_hosted_assessment` with `from_step: 3`. |
| 5. Read the results | Once the status is `completed`, call `get_hosted_assessment_results` with the same `assessment_id`. |

Call `get_hosted_assessment` after each start to see the current step, saved
work, worker events and outstanding questions. Submit the owner’s replies with
`answer_hosted_assessment_question`. If the run requests more experiment time,
use `answer_hosted_assessment_extension` with the recorded request timestamp and
the owner’s decision. Pass zero additional minutes to finish with saved evidence.
On an uncertain response, check progress and retry with the same assessment ID
and arguments. Keep signed upload URLs out of user-facing messages and logs.

After the assessment result is saved, the coordinator archives the commands,
testbed descriptions, and verified text observations referenced by its run
receipts. The archive uses the private assessment materials bucket. Chat reads
the archived data in pages for the assessment owner, who can ask about a run by
its ID. A public assessment gives signed-in chat users access to its saved
experiment code and measurements. Binary observations have digest entries.
Common credential patterns and private paths are redacted in archived text.

To index a completed assessment from retained receipts, use
`node --import ./scripts/lib/register-typescript.mjs scripts/run-jumpserve-uploaded-assessment.mjs --recover <assessment-id> --archive-evidence`
from the authorized coordinator. The archive validates the original report and
uses the same assessment ID and recorded run hashes.

To retry a private result save, use the original evidence and
`database.assessment_id` from `batch.json`. For a Verifier save, use the recorded
`runtime.verifier_skill_version` and `scorecard.validated.json` when available.
A retained Coach report can be saved through `npm run assessment -- save-coach <report.json>`.

## Local history

To show the same history on localhost as in production, set
`JUMPSERVE_TRAINING_BATCH_BUCKET` in `.env.local` to the production
`TrainingBatchBucketName`. Set `JUMPSERVE_TRAINING_BATCH_AWS_PROFILE` to a
local AWS profile that can list the bucket and read its request and progress
objects. This profile applies to the development training-batch S3 client.
On machines with the `jumpserve-training-automation` profile, use it for local
history. It renews its AWS credentials through the configured credential process.

With no S3 bucket configured, Next.js development can display archived CLI
journals. Set `JUMPSERVE_LOCAL_TRAINING_BATCH_DIRECTORY` to the journal parent
directory. Its `training-batch-index.json` is a JSON array of directory names
in ID order, starting with ID 1. Keep that order stable. Each entry reads its
original `batch.json` and only exposes the batch progress fields.
