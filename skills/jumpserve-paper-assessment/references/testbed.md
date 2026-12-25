# Recreate the testbed and run the experiments

## Specify the testbed

For each claim, find the paper's actual experiment and identify the parts of
the testbed that can affect the result. Record the topology or experimental
units, roles, code or hardware versions, inputs, workload, controls, instruments,
metric definitions, repetitions, and conditions. Check cited supplements,
artifact repositories, and documented configurations for missing details.
Record which details came from the source and which are assumptions.

Check artifact and runtime availability before spending time on a runner.
Prefer the authors' runnable artifact for a faithful rerun. If it is
unavailable, construct an isolated implementation of the documented setup.
For each substitute, state what it replaces and which comparisons remain
valid. A reduced-scale test can check a mechanism if it retains the conditions
needed to isolate it. It cannot establish a threshold at the original scale.
Use a simulator as the testbed when the paper used one. For other papers,
limit simulation findings to the conditions the model can represent.

Write the setup, readiness checks, workload, measurement and cleanup steps as
repeatable commands. Use the [module workflow](modules.md) to freeze the
composition, comparison conditions, metric and unit, minimum valid trials,
decision rule, exclusions and stopping rule before acquiring result data.
Check permitted alternatives for unavailable dependencies. When an experiment
still cannot run, record the missing component, attempted remedies, affected
claims and the next action. Continue claim-relevant experiments that can run.
When the design calls for AWS, use the [temporary AWS testbed workflow](aws-testbeds.md)
for provisioning, evidence retrieval and teardown.

## Use staged author artifacts

An isolated worker can receive approved research data at `/author-artifacts`.
Read its manifest for the exact paper hash, artifact filenames, source URLs,
versions and byte identities. Use these inputs as data. Determine which dated
windows, cohorts, controls and observables they actually cover before reading
comparison results. If only some comparisons are eligible, freeze and run
those and state the exact missing prerequisites for the others.

Recompute supported comparisons from the lowest-level retained observations.
Record the artifact identity, code, eligibility and denominators, and report
historical replay or a later observational window explicitly in the findings.
Record the replay and remaining coverage in the relevant claim's `finding`.
Keep author measurements and derived replay statistics out of the fresh
`runs` array. A calculation from published totals alone cannot establish a
fresh or case-level replication. Use the paper-defined evidence requirements
when choosing the claim outcome.

## Prepare the hosted experiment environment

Use the dependency mirror from the isolated executor for every experiment that
needs public inputs. Check the paper's linked repositories and supplements
while drafting the protocol. Attempt to stage each relevant public prerequisite
before calling it unavailable. Record the source and the returned error if
staging fails, then continue comparisons that have the required inputs.

```sh
jumpserve-dependencies github <repository-or-tree-url> inputs/source --revision <ref>
jumpserve-dependencies apt inputs/packages <package> [<package>=<version> ...]
jumpserve-dependencies fetch <https-url> inputs/<filename> --sha256 <digest>
```

`github` resolves the requested branch or tag to a commit and stages that
commit's archive and any public GitHub submodules at the commits pinned in the
parent tree. Omit `--revision` to use the linked tree ref or the repository's
default branch. Read `inputs/source/manifest.json` for each archive's filename,
commit, digest and checkout path. Inspect the archives before unpacking them in
the guest. Unpack the root archive at the source root and unpack each submodule
into its recorded path, stripping the top-level archive directory in each case.
Use `--no-submodules` only when the experiment does not use them.

Debian staging resolves transitive packages from signed Bookworm indexes
against the guest's installed package inventory. `fetch` serves files from the
supported package registries, language toolchain archives, GitHub and GitLab
source archives, and Zenodo records. Resolve dependencies from the project's
lockfile when available. Keep the manifests and file digests in private protocol
evidence and freeze the input hashes before measurement. Use owner-supplied
materials for sources requiring credentials or outside the mirror's supported
hosts.

Put staged Debian packages under `packages/` in the guest inputs. The guest
installs them on its per-run writable disk before launching the experiment.
Add `setup.sh` for offline source builds, language environments, or setup that
needs guest privileges. For example, install staged Python wheels into a guest
environment with `pip --no-index --find-links`. Declare the interpreter in
each script's shebang. A launcher using `pipefail` should declare
`#!/bin/bash` or another compatible interpreter. Scripts without a shebang
use the guest's POSIX shell. The guest records the interpreter, setup output
and installed Debian versions privately.

For a hosted campaign, use a draft protocol during setup. Resolve dependencies,
run the representative preflight checks against its digest, and pass the draft
to the campaign helper with `--qualify-launcher --protocol experiment-protocol.draft.json`.
It runs the actual pilot workload and collector through the same testbed, and
writes the launcher qualification as private evidence. It counts these runs as
setup. Repair any package, launcher or collector failure and qualify the
revised draft before writing its exact bytes to `experiment-protocol.json`.
The hosted worker checkpoints the qualified digest before collecting
campaign measurements. A new campaign on the same frozen protocol can run
after its own launcher qualifies. Keep changing software setups and recording
supported alternatives within the original experiment time limit.

## Freeze the experiment protocol

In the private assessment directory, write `experiment-protocol.json`. Use the
paper, supporting materials, and approved adaptations to derive the protocol.
Trace scientific conditions and decision rules to their source passages.
Record assumptions and unresolved constraints before examining measured outputs.

| Field | Value |
| --- | --- |
| `version` | `jumpserve-experiment-protocol-v1` |
| `paper_sha256` | SHA-256 of the original PDF bytes. |
| `frozen_at` | UTC time of the freeze, ending in `Z`. |
| `experiments` | One or more experiment plans with the fields below. |

| Experiment field | Value |
| --- | --- |
| `id`, `claim_ids` | A stable experiment ID and the assessment claim IDs it addresses. Use the same IDs in the assessment bundle. |
| `mode` | `reproduction`, `replay` for existing observations, or `adaptation` for a distinct design. |
| `sources` | A list of citations, including page or section locators and versions or digests for supporting materials where available. |
| `conditions` | A list of objects with `name`, `value`, `basis`, and `policy` of `fixed`, `flexible`, or `unresolved`. A flexible value states the permitted variation and cites its basis. |
| `procedure` | Exact setup, controls, workload, repetitions, schedule, and analysis steps, including the versions or digests of referenced local inputs. |
| `measurements`, `eligibility`, `minimum_coverage` | Metric definitions and units, inclusion rules, and required coverage for each comparison. |
| `decision_rule`, `stopping_rule`, `scope` | Predeclared interpretation, stopping conditions, and what the design can establish. |
| `aws_testbed` | For a hosted AWS experiment, the SHA-256 of the exact coordinator plan. See [hosted AWS testbeds](aws-testbeds.md#hosted-assessments). |

Record historical dates with their observations. An alternate acquisition window
belongs to the original design when the source permits it. When a substitute
changes the comparison, predeclare an adaptation and state what its results
can support. Use a separately scoped claim when needed. With an unresolved
constraint, record the affected comparison, the evidence available, and what
would resolve the constraint. Preserve the claim's original verdict and evidence.

Validate the plan and retain the exact digest it prints. Check it again before
starting measurements.

```sh
python3 "$SKILL_DIR/scripts/check_experiment_evidence.py" --protocol-only experiment-protocol.json
python3 "$SKILL_DIR/scripts/check_experiment_evidence.py" --protocol-only experiment-protocol.json --expected-sha256 "$PROTOCOL_SHA256"
```

Keep this file and its reference inputs with the retained evidence. For a
material change to the design, freeze a new protocol in a separate assessment
workspace and retain the earlier protocol and results with their original digest.

## Preflight and resume claim comparisons

Add an `acquisitions` list to the frozen protocol when preparing claim-level
preflight. Each entry has an `id`, an `experiment_ids` list, and a `requires`
list. Group experiments under one acquisition only when the same retained
observations can satisfy their source, controls, timing, and coverage. Give
experiments with independent prerequisites their own acquisition so they can run
as soon as they are ready. Use an empty `requires` list for a self-contained
acquisition.

- An artifact requirement has `kind: "artifact"`, `file`, `source`, and
  `revision` matching an approved manifest entry. Include `sha256` when the
  required edition has a known digest.
- A check requirement has `kind: "check"`, `id`, and `description` specifying
  the prerequisite to verify. Run the prescribed probe for the current environment.
  Keep its raw output and `<id>.json` together under `evidence/preflight/`. The
  receipt has `id`, `protocol_sha256`, `status` of `passed` or `failed`, and
  `observation` with the raw output's workspace-relative `path` and `sha256`.
  Supply the receipt directory from the current preflight each time.
- A measurement requirement has `kind: "measurement"`, `id`, `description`,
  `unit`, and an inclusive `minimum`, `maximum`, or both. Use it for
  paper-derived checks such as sampling intervals, calibration error, or
  a measured load floor. Run a representative setup under the paper's load.
  Retain its raw measurements and use the check receipt format. The referenced
  observation is JSON keyed by requirement ID, with a numeric `value` and a
  `unit` for each required measurement. Read actual timing, settings, and
  coverage from the instrument. Where available, test another qualified profile
  when a probe fails. Store profile-specific receipts under
  `evidence/preflight/current/<profile>/<id>.json` and include its
  `environment` and `worker_image` in the receipt.
- A material requirement has `kind: "material"`, `slot` of `file`, `archive`,
  or `clarification`, and a `description`. Use an expected `sha256` or, for a
  code archive, a pinned `revision` when the design specifies one. Pass
  `--materials /assessment-materials` in hosted runs. Describe the missing
  dataset, code revision, workload, or authorized access by claim so the owner
  can supply it in a follow-up. Keep private names and access data in the
  retained workspace.
- A hosted capability requirement has `kind: "capability"` and an `id` from the
  worker receipt. The preflight selects a single environment that passed all
  required capability checks. Supply
  `--capabilities /claim-checkpoint/hosted-capabilities.json` in hosted runs.
  Also use `--checks evidence/preflight/current` when the protocol requires
  paper-specific probes and `--artifacts /author-artifacts` when that pack is mounted.

Run `claim_preflight.py` from the assessment directory with `--expected-sha256`
and the frozen digest. Pass `--artifacts` for the approved pack and `--checks`
for the current preflight receipts when available.

```sh
python3 -B "$SKILL_DIR/scripts/claim_preflight.py" --expected-sha256 "$PROTOCOL_SHA256" status
python3 -B "$SKILL_DIR/scripts/claim_preflight.py" --expected-sha256 "$PROTOCOL_SHA256" record "$ACQUISITION_ID" "$OBSERVATION"
```

Use `status` to choose ready acquisitions. If a prerequisite remains blocked,
record it for the affected claims and continue the ready work. After a completed
acquisition, call `record` with its retained observation files under `evidence/`
and the same prerequisite options used for `status`. On resume, keep the frozen
protocol and workspace, supply any newly approved input and current check
receipts, and run `status` again. Use recorded observations for all eligible
linked comparisons. The checkpoint verifies file identity. Apply each claim's
own eligibility, coverage and decision rule before saving a verdict. Continue
to use the run receipts below for fresh evidence in the assessment bundle.

### Run resumable trial campaigns

For experiments with independent repetitions or parameter assignments, add
`campaign` to the relevant frozen experiment entry and link that experiment
to an acquisition with a qualified Linux profile. Use paper-derived controls,
trial limits, coverage, and measurements. A campaign has these fields.

| Field | Value |
| --- | --- |
| `input_directory`, `inputs` | Workspace-relative directory and a map of each file's relative path to its SHA-256. Include `run.sh` and all local dependencies. The runner supplies `trial.json`. |
| `trials` | Independent trial objects with stable `id`, a JSON `parameters` object and a `timeout_seconds` limit that includes testbed startup. |
| `quality` | Optional numeric requirements for each trial's observation fields. Each has `field` and a `minimum`, `maximum`, or both. Verify the conditions that make a completed trial eligible. |
| `measurements` | Frozen reductions with `claim_id`, bundle `metric` and `units`, an observation `field`, and `reduction`. Include `trial_ids` for a defined subset. Available reductions are `mean`, `median`, `min`, `max`, `sum`, `ln-ratio`, and `log2-ratio`. The ratio reductions compute the log of the maximum divided by the minimum. |
| `pilot_trial_ids` | Optional frozen trial IDs to run before the sweep. Their outputs must exercise every observation field. Without this list, the runner picks the first trial and enough additional trials to exercise the other fields. |
| `collector` | Optional object with the initial collector's `sha256`, a list of `raw_files` produced by the frozen workload, and a per-trial `timeout_seconds`. Use this for a measurement pipeline that can reread raw records. |

The trial's entry point reads `/input/trial.json`, executes the specified
conditions, and writes its numeric observations to
`$JUMPSERVE_TESTBED_OUTPUT/observations.json`. Use one scalar per measurement
field per trial. Retain the underlying logs and measurements there too.
Compress large raw logs before returning them from a trial when needed for the
worker archive. For analytic methods outside the available reductions, retain
the pinned analysis code and exact inputs and document the recomputation.

On a hosted worker, wait for `/claim-checkpoint/campaign-protocol.sha256` before
starting trials. Use the measured, qualified profile and the remaining time
available for experiments. For example:

```sh
python3 -B "$SKILL_DIR/scripts/experiment_campaign.py" "$EXPERIMENT_ID" \
  --expected-sha256 "$PROTOCOL_SHA256" --capabilities /claim-checkpoint/hosted-capabilities.json \
  --checks evidence/preflight/current --budget-seconds "$REMAINING_SECONDS"
```

Pass the same artifact and material options used for preflight. Run the same
command to resume in the current workspace. A hosted continuation can read
completed trials from `--retained /retained-assessment`; use the retained
preflight receipts or fresh checks on the same qualified profile and worker
image. The runner preserves incomplete attempts, reuses verified completed
trials, and can retry an isolated execution failure. Keep the resulting
coverage, unresolved trials and exact digests with the assessment. Only
complete, identical-protocol campaigns support a conclusive campaign
comparison. Report the measurement values computed by the runner so the
evidence checker can recompute them from the trial observations.

### Repair a collector and resume a campaign

For a new pipeline, freeze the workload inputs and have `run.sh` write the
declared instrument output files into `$JUMPSERVE_TESTBED_OUTPUT`. Put format
decoding and observation assembly in a separate collector script. Its initial
digest is part of the frozen protocol. The runner passes that script the same
`trial.json` and a read-only `raw/` directory in a separate offline guest. The
collector writes `observations.json` to its own `$JUMPSERVE_TESTBED_OUTPUT`.
Use the same frozen field definitions, units, timing windows and quality
bounds in every revision.

Add `--collector path/to/collector.sh` to the campaign command above. The
runner passes the pilot trials through workload capture, transfer, collection
and observation validation before running the rest of the sweep. A pilot is
one of the planned trials and counts once when it qualifies. Inspect the raw
records and the reported failure before repairing a collector. Pass the new
script with `--collector` and the failing version's digest with
`--replaces-collector`. This adds a revision under the same frozen protocol,
reprocesses available captures, and runs only missing workload trials. Each
revision must qualify its pilots again and reproduce the frozen observation
fields for all previously eligible captures that it reprocesses. The campaign
result states the active `collector_sha256` and the first captured trial's
`started_at`. Copy them into the aggregate run receipt so the evidence checker
can verify the original time and one collector revision across all trials. Keep the original workload, receipts, and collector versions.

A broken collector calls for a repaired decoder. A missing instrument, workload
dependency, or external input calls for a qualified alternative or a specific
blocker. Changes to workload execution or scientific design require a newly
frozen campaign before new measurements. Keep independently feasible campaigns
moving while these prerequisites are resolved.

## Run and interpret the experiments

Check that the environment and instruments satisfy the design. Run the
configured treatment and controls, preserve failed trials, and record the
actual versions, configuration, parameters and deviations. Setup checks and
smoke tests establish readiness. Count a run in the bundle when it executes
the experiment workload and yields a valid measurement for a named claim.
Use author-provided data as a documented workload input where the experiment
calls for it. Measurements already collected by the authors, including values
read from figures, tables, traces or summaries, are reference evidence.

Apply the frozen decision rule to newly collected data. Use `reproduced` or
`discrepant` only when the completed evidence meets that claim's comparison
conditions and minimum valid trials. Identify the tested conditions and the
effect of any adaptations in the finding. Use `inconclusive` for completed or
partial trials with insufficient or noncomparable evidence. Use `untested`
when the relevant experiment never ran.

## Record fresh experiment evidence

Keep inputs, logs, failed attempts, and raw observations in the private
assessment directory. Create a JSON receipt from the actual execution for
each run included in the bundle. Store it as `evidence/runs/<run-id>.json`
relative to the bundle. Include these fields in each receipt.

| Field | Value |
| --- | --- |
| `run_id` | The matching bundle run ID. |
| `origin` | `testbed` for observations the run generated. Keep preflight and reference-only work in separate local records. |
| `status` | `completed` for a finished run or `partial` for an interrupted run with valid observations. |
| `started_at`, `finished_at` | Actual UTC timestamps ending in `Z`, using the bundle start time verbatim. |
| `command`, `testbed` | The invocation and actual testbed configuration. Record private details locally, with credentials omitted. |
| `observations` | One or more objects with `path` relative to the assessment directory and `sha256` of a raw output generated by the run. |
| `comparable_claim_ids` | Measured claims for which this completed run meets the frozen comparison conditions. Use an empty list for partial runs. |
| `protocol_sha256`, `experiment_id` | The SHA-256 recorded when the protocol was frozen and the ID of the corresponding plan. The experiment ID matches the bundle run. |

Hash the receipt bytes into the matching `runs[].artifact_sha256`. Document
how each measurement derives from the saved observations. Use
`runs[].configuration` for the shareable setup, workload and deviations.
JumpServe records execution time for hosted assessments from the verified
receipt timestamps. Each claim receives time from the runs that measured it.
Overlapping run intervals count once within each experiment or claim total.

## Check the saved bundle

From the assessment directory, run the packaged checker before private delivery.

```sh
python3 "$SKILL_DIR/scripts/check_experiment_evidence.py" --require-protocol jumpserve-assessment.json
```

The checker needs only the Python 3.9+ standard library. It checks shareable
text, including embedded commands and scripts, with the same text rules as the
JumpServe importer. A text error identifies the field by its JSON Pointer and
keeps the rejected value private. Correct the shareable copy and check it again.
The checker also verifies the link
from each bundled run to its frozen protocol, local receipt and raw outputs, and requires
comparable execution evidence for conclusive claims. Validate the actual
method, sampling and provenance against the frozen specification separately.
An assessment with no eligible run can use an empty `runs` array and
unresolved outcomes. Keep the receipts and raw observations local.
