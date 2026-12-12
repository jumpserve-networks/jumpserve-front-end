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
  evidence, `partial` for a comparison with limited observations, `blocked`
  for a missing prerequisite, or `ruled_out` for a scientifically unsuitable
  or infeasible option. Use `detail` for the measured evidence, the check that
  failed, or the concrete reason for ruling out the option.
- Use `run_ids` to cite fresh runs in the assessment bundle that measured this
  claim. An eligible attempt needs at least one run ID. Use an empty array
  for replays, infeasible alternatives, and attempts without eligible saved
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
