import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHostedAssessmentHandoff } from '../scripts/lib/jumpserve-hosted-assessment-handoff.mjs';

const evidenceChecker = fileURLToPath(new URL('../skills/jumpserve-paper-assessment/scripts/check_experiment_evidence.py', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async (directory, name) => JSON.parse(await readFile(join(directory, name), 'utf8'));
const writeJson = (directory, name, value) => writeFile(join(directory, name), JSON.stringify(value));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-upload-handoff-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paper = join(directory, 'paper.pdf');
  const output = join(directory, 'generator');
  const bytes = '%PDF-1.7\n';
  await writeFile(paper, bytes);
  const paperSha256 = sha256(bytes);
  const guidance = { source: 'supabase', sha256: sha256('Fixture guidance'), version_id: '10000000-0000-4000-8000-000000000001' };
  const input = { paper, paperSha256, output, guidance };
  const claim = { id: 'delay', page: 2, claim: 'Delay changes throughput for both workloads.',
    criterion: 'Both workload comparisons meet the published bound.', scope: 'Interactive and bulk traffic.' };
  const draft = { version: 'jumpserve-assessment-v1', skill_instructions: guidance,
    paper: { sha256: paperSha256, byte_count: bytes.length, title: 'Fixture', authors: [], domain: 'Networking' },
    summary: 'One workload was measured.', methods: [{ title: 'Replay the comparison', procedure: 'Record paired throughput.' }],
    wizard: { breakdown: [{ section: 'experiment', description: 'Measure both workloads in matched conditions.', pages: [2] }],
      experiments: [{ id: 'bulk', title: 'Bulk workload', claim_ids: [claim.id],
      prerequisites: [], steps: [{ title: 'Measure throughput', instructions: 'Record paired throughput.' }] }] },
    claims: [{ id: claim.id, outcome: 'inconclusive', finding: 'Only the bulk workload was available.' }],
    runs: [{ id: 'trial', experiment_id: 'bulk', started_at: '2026-12-12T20:00:00Z', configuration: 'One bulk workload.',
      measurements: [{ claim_id: claim.id, metric: 'throughput', units: 'Mbps', observed_value: 20, paper_value: 21 }] }],
    limitations: ['Interactive workload could not be run.'] };
  const coverage = [{ id: claim.id, design: 'Compare both workloads under matched conditions.',
    attempts: [{ mode: 'scoped', status: 'partial', detail: 'Only bulk traffic was measured.', run_ids: ['trial'] }],
    blocker: 'The interactive workload was unavailable.' }];
  const evidence = 'bulk,20\n';
  const protocol = JSON.stringify({ version: 'jumpserve-experiment-protocol-v1', paper_sha256: paperSha256,
    frozen_at: '2026-12-12T19:59:00Z', experiments: [{ id: 'bulk', mode: 'adaptation', claim_ids: [claim.id],
      sources: ['Page 2'], conditions: [{ name: 'workload', value: 'bulk', basis: 'Paper', policy: 'fixed' }],
      procedure: 'Record throughput.', measurements: 'Mbps', eligibility: 'Matched conditions.', minimum_coverage: 'Both workloads.',
      decision_rule: claim.criterion, stopping_rule: 'Stop when the observations are recorded.', scope: 'Bulk only.' }] });
  const receipt = JSON.stringify({ run_id: 'trial', origin: 'testbed', status: 'partial', experiment_id: 'bulk',
    started_at: '2026-12-12T20:00:00Z', finished_at: '2026-12-12T20:00:05Z', command: 'Measure throughput.',
    testbed: 'Isolated fixture.', observations: [{ path: 'evidence/observations.csv', sha256: sha256(evidence) }],
    comparable_claim_ids: [], protocol_sha256: sha256(protocol) });
  draft.runs[0].artifact_sha256 = sha256(receipt);
  await mkdir(join(output, 'evidence', 'runs'), { recursive: true });
  const checkpoint = Promise.withResolvers();
  const onActivity = event => {
    assert.deepEqual(event, { kind: 'primary_claim_inventory', inventory: [claim] });
    checkpoint.resolve();
  };
  async function generate({ checkpointDirectory }, report = draft) {
    await writeJson(output, 'primary-claims.json', [claim]);
    await checkpoint.promise;
    assert.deepEqual(await readJson(checkpointDirectory, 'primary-claims.json'), [claim]);
    // Emulate a draft scope being rewritten after the pre-measurement checkpoint.
    await writeJson(output, 'primary-claims.json', [{ ...claim, scope: 'Bulk traffic.' }]);
    await writeFile(join(output, 'evidence', 'observations.csv'), evidence);
    await writeFile(join(output, 'evidence', 'runs', 'trial.json'), receipt);
    await writeFile(join(output, 'experiment-protocol.json'), protocol);
    await writeJson(output, 'jumpserve-assessment.json', report);
    await writeJson(output, 'primary-claim-coverage.json', coverage);
  }
  return { input, output, draft, claim, coverage, generate, onActivity, evidence };
}

test('hosted handoff reuses the checkpoint and retains scoped coverage without rewriting the claim', async t => {
  const { input, output, draft, claim, coverage, generate, onActivity } = await fixture(t);
  await runHostedAssessmentHandoff({ input, evidenceChecker, timeoutMs: 60_000, onActivity,
    workers: { generate, repairGeneratorReport: () => assert.fail('A valid report should not require repair.') } });
  const saved = await readJson(output, 'jumpserve-assessment.json');
  assert.deepEqual(saved.claims, [{ ...draft.claims[0], page: claim.page, claim: claim.claim, criterion: claim.criterion }]);
  assert.deepEqual(saved.runs, draft.runs);
  assert.deepEqual(await readJson(output, 'primary-claims.json'), [claim]);
  assert.deepEqual(await readJson(output, 'primary-claim-coverage.json'), coverage);
});

test('hosted handoff repairs once and rejects changes to the frozen decision rule or existing measurements', async t => {
  for (const change of ['none', 'criterion', 'measurement']) {
    await t.test(change, async t => {
      const { input, output, draft, claim, coverage, generate, onActivity, evidence } = await fixture(t);
      const changedRule = structuredClone(draft);
      changedRule.claims[0].criterion = 'One workload is sufficient.';
      const workers = {
        generate: args => generate(args, changedRule),
        repairGeneratorReport: t.mock.fn(async args => {
          assert.match(args.problem, /Claim delay changed its checkpointed criterion/);
          assert.equal(args.retainedOutput, output);
          assert.notEqual(args.output, output);
          assert.deepEqual(await readJson(args.checkpointDirectory, 'primary-claims.json'), [claim]);
          const repaired = structuredClone(change === 'criterion' ? changedRule : draft);
          if (change === 'measurement') repaired.runs[0].measurements[0].observed_value = 21;
          await writeJson(args.output, 'jumpserve-assessment.json', repaired);
          await writeJson(args.output, 'primary-claim-coverage.json', coverage);
        }),
      };
      const run = runHostedAssessmentHandoff({ input, workers, evidenceChecker, timeoutMs: 120_000, onActivity });
      if (change === 'none') {
        await run;
        assert.equal((await readJson(output, 'jumpserve-assessment.json')).claims[0].criterion, claim.criterion);
      } else {
        await assert.rejects(run, change === 'criterion' ? /checkpointed criterion/ : /preserve all original runs and measurements/);
        assert.deepEqual(await readJson(output, 'jumpserve-assessment.json'), changedRule);
      }
      assert.equal(workers.repairGeneratorReport.mock.callCount(), 1);
      assert.equal(await readFile(join(output, 'evidence', 'observations.csv'), 'utf8'), evidence);
    });
  }
});
