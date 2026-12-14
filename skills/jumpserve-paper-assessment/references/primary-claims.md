# Hosted primary claim records

Read the whole paper, including its evaluation, before choosing the primary
claims. Include each central claim even if it appears difficult to test. Keep
the paper's conditions, population, time window, and strength of assertion with
each claim. Use one record for each distinct primary claim and keep narrower
diagnostic findings under the claim they inform. For a follow-up, read the
whole paper for context and inventory only the claims selected in the materials
manifest, preserving their exact IDs, pages, text, and criteria.

## Checkpoint before measurements

Write `primary-claims.json` in the assessment output directory as a JSON array.
Write a temporary file in that directory and rename it into place when complete.
Before experiments, wait for the worker to publish
`/claim-checkpoint/primary-claims.json`. This read-only snapshot is the authoritative
inventory for the protocol and final report. The coordinator records it while the
worker continues. Use these five fields in each inventory record.

| Field | Value |
| --- | --- |
| `id` | Claim ID used throughout the protocol and assessment bundle |
| `page` | PDF page containing the claim or its primary support |
| `claim` | Faithful statement of the paper's claim |
| `scope` | Source-defined conditions and limits that constrain the inference |
| `criterion` | The evidence and decision rule needed to test this claim |

Design the strongest feasible fresh test for each claim and freeze the
[experiment protocol](testbed.md#freeze-the-experiment-protocol). Check the
original testbed and artifact requirements. If the original setup is blocked,
assess whether an independent implementation, equivalent workload, isolated
testbed, or separately selected observation window can test the same claim
within its conditions. A narrower adaptation can add scoped evidence. Describe
the narrower conditions in the attempt detail and the remaining limitations in the
finding and blocker. Keep the original scope and decision rule in the checkpoint.
Share an acquisition only when it meets the requirements of every linked claim.
Continue independent work when a different claim is blocked.

### Probe and resume hosted acquisitions

The worker publishes `/claim-checkpoint/hosted-capabilities.json` before
generation. It identifies the exact worker image and which checks passed in the
isolated executor and offline Linux guest. Use the
[claim preflight](testbed.md#preflight-and-resume-claim-comparisons) to check the
remaining paper-specific prerequisites and select an environment before running
a comparison. Use the selected Linux guest if the executor lacks the required
capability and the guest passes the same check.

Plan independent acquisitions in the frozen protocol. Give each a realistic
`estimated_seconds` covering setup, a usable comparison, and evidence retention.
List any worker capability as `{ "kind": "capability", "id": "traffic-control" }`.
Use the worker receipt's capability names. Record other prerequisite checks in
`evidence/preflight/current/` with the selected `environment` and
`worker_image` fields from the worker receipt. Use pinned author artifacts
where supplied.
Keep replay acquisitions separate from fresh comparisons. Record a completed
acquisition as soon as it has enough data to satisfy its frozen plan.

At handoff the worker can send one additional pass for still-ready acquisitions
whose associated claims remain unresolved and whose estimated durations fit.
If the acquisition reports a collector failure and retains its workload captures,
repair the collector and reprocess those captures within the assigned time.
Try another ready comparison if an input or capability remains unavailable.
That pass reads the frozen protocol, prior report, and retained evidence. It adds
new measurements under unique paths and retains earlier runs and attempts. Give
each unresolved claim a concrete blocker. Include the exact missing input for an
owner-supplied prerequisite, or a realistic duration for a feasible attempt.

## Record coverage at handoff

Write `primary-claim-coverage.json` as an array with exactly one object per
inventoried ID. Keep both JSON files under 256,000 bytes. Use these fields.

| Field | Value |
| --- | --- |
| `id` | The checkpointed claim ID |
| `design` | The strongest applicable test, its controls and measurements, and the related frozen experiment IDs when available |
| `attempts` | Up to twelve attempts or evaluated alternatives in the format below |
| `blocker` | The specific unmet prerequisite or evidence requirement for an unresolved claim. Use JSON `null` for a reproduced or discrepant claim. |

An attempt has `mode`, `status`, `detail`, and `run_ids`.

- Use `original` for a fresh execution of the paper's method, `independent`
  for a fresh design that directly tests the same claim, `scoped` for a
  narrower comparison, and `replay` for analysis of existing observations.
- Use `eligible` for an original or independent attempt with qualifying fresh
  evidence, `partial` for a comparison with limited observations,
  `qualification` for a fresh testbed or pipeline check that did not compare
  the claim, `blocked`
  for a missing prerequisite, or `ruled_out` for a scientifically unsuitable
  or infeasible option. Use `detail` for the measured evidence, the check that
  failed, or the concrete reason for ruling out the option.
- Use `run_ids` to cite fresh runs in the assessment bundle that measured this
  claim. An eligible attempt needs at least one run ID. Use an empty array
  for qualification runs, replays, infeasible alternatives, and attempts without eligible saved
  observations. Keep raw inputs, receipts and calculations with private evidence.

In the hosted `jumpserve-assessment.json` report, write each primary claim as
`{ "id": "...", "outcome": "...", "finding": "..." }` using its checkpointed ID.
The worker assembles the final result with the checkpointed page, claim text,
and decision rule. A reproduced or discrepant outcome requires eligible fresh
evidence. An unresolved claim needs a blocker and a documented independent or
scoped alternative that was attempted or assessed for feasibility. Leave outcomes
unresolved when acquisition, access, or valid comparison requirements remain
unmet. Run the bundle checker with `--require-protocol` and retain the protocol
and receipts at handoff.
