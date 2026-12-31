import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hostedFinalizationFile, prepareTimedHostedAssessment, readHostedPreparation, runHostedAssessmentHandoff, runHostedPreparation } from '../scripts/lib/jumpserve-hosted-assessment-handoff.mjs';

import { finalizeRetainedUploadedAssessment, validateRetainedUploadedAssessment } from '../scripts/lib/jumpserve-uploaded-assessment-recovery.mjs';

import { checkContinuation } from '../scripts/lib/jumpserve-hosted-claim-continuation.mjs';
import { archiveAssessmentChatEvidence } from '../scripts/lib/jumpserve-chat-evidence.mjs';
import { parseRunEvidenceWrite } from '../lib/assessment-chat-evidence.ts';

const evidenceChecker = fileURLToPath(new URL('../skills/jumpserve-paper-assessment/scripts/check_experiment_evidence.py', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async (directory, name) => JSON.parse(await readFile(join(directory, name), 'utf8'));
const writeJson = (directory, name, value) => writeFile(join(directory, name), JSON.stringify(value));

async function fixture(t, acquisition, campaign) {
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
    runs: [{ id: 'trial', experiment_id: 'bulk', started_at: '2026-12-12T20:00:00.192031Z', configuration: 'One bulk workload.',
      measurements: [{ claim_id: claim.id, metric: 'throughput', units: 'Mbps', observed_value: 20, paper_value: 21 }] }],
    limitations: ['Interactive workload could not be run.'] };
  const coverage = [{ id: claim.id, design: 'Compare both workloads under matched conditions.',
    attempts: [{ mode: 'scoped', status: 'partial', detail: 'Only bulk traffic was measured.', run_ids: ['trial'] }],
    blocker: 'The interactive workload was unavailable.' }];
  const evidence = 'bulk,20\n';
  const bulk = { id: 'bulk', mode: 'adaptation', claim_ids: [claim.id],
    sources: ['Page 2'], conditions: [{ name: 'workload', value: 'bulk', basis: 'Paper', policy: 'fixed' }],
    procedure: 'Record throughput.', measurements: 'Mbps', eligibility: 'Matched conditions.', minimum_coverage: 'Both workloads.',
    decision_rule: claim.criterion, stopping_rule: 'Stop when the observations are recorded.', scope: 'Bulk only.' };
  const interactive = { ...bulk, id: 'interactive', scope: 'Interactive only.',
    conditions: [{ name: 'workload', value: 'interactive', basis: 'Paper', policy: 'fixed' }],
    ...(campaign ? { campaign } : {}) };
  if (acquisition) {
    input.primaryClaimTracking = true;
    draft.wizard.experiments.push({ ...draft.wizard.experiments[0], id: 'interactive', title: 'Interactive workload' });
  }
  const protocol = JSON.stringify({ version: 'jumpserve-experiment-protocol-v1', paper_sha256: paperSha256,
    frozen_at: '2026-12-12T19:59:00Z', experiments: acquisition ? [bulk, interactive] : [bulk],
    ...(acquisition && { acquisitions: [{ id: 'interactive', experiment_ids: ['interactive'], ...acquisition }] }) });
  const receipt = JSON.stringify({ run_id: 'trial', origin: 'testbed', status: 'partial', experiment_id: 'bulk',
    started_at: '2026-12-12T20:00:00.192031Z', finished_at: '2026-12-12T20:00:05Z', command: 'Measure throughput.',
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
  return { input, output, draft, claim, coverage, generate, onActivity, evidence, protocol, receipt };
}

test('preparation hands off questions, approved claims, and the exact experiment protocol without running tests', async t => {
  const { input, output, claim, protocol, generate, onActivity } = await fixture(t);
  const root = dirname(output);
  const durableCheckpoint = join(root, 'hosted-checkpoint');
  const checkpointControl = join(root, 'checkpoint-control');
  await mkdir(durableCheckpoint);
  await mkdir(checkpointControl);
  const answersFile = 'assessment-wizard-answers.json';
  const draftFile = 'assessment-wizard-draft.json';
  const question = { id: 'version', step: 2, prompt: 'Which artifact was used?', why: 'The versions use different workloads.',
    claim_ids: [claim.id], experiment_ids: [] };
  const preparation = { ...input, durableCheckpoint, checkpointControl, assessmentDeadline: Date.now() + 60_000, wizardStep: 2 };
  let sessions = 0;
  const workers = { async generate(args) {
    sessions++;
    assert.equal(args.reportOnly, true);
    if (sessions === 1) return writeJson(output, draftFile, { questions: [question] });
    if (sessions === 2) {
      await writeJson(output, draftFile, { overview: { text: 'The paper compares two workloads.', pages: [2] }, questions: [question] });
      return writeJson(output, 'primary-claims.json', [claim]);
    }
    assert.equal(args.wizardStep, 3);
    assert.deepEqual(await readJson(args.checkpointDirectory, 'primary-claims.json'), [claim]);
    await writeJson(output, draftFile, { questions: [] });
    await writeFile(join(output, 'experiment-protocol.json'), protocol);
  } };
  await writeJson(checkpointControl, answersFile, { answers: {} });
  await runHostedPreparation({ input: preparation, workers, evidenceChecker });
  assert.deepEqual(await readHostedPreparation(durableCheckpoint, 2), {
    ready: false, snapshot: { questions: { version: question } },
  });
  await writeJson(checkpointControl, answersFile, { questions: { version: question },
    answers: { version: { text: 'Use version two.', answered_at: new Date().toISOString() } } });
  await runHostedPreparation({ input: preparation, workers, evidenceChecker });
  assert.equal((await readHostedPreparation(durableCheckpoint, 2)).ready, true);
  await runHostedPreparation({ input: preparation, workers, evidenceChecker });
  assert.equal(sessions, 2);
  await runHostedPreparation({ input: { ...preparation, wizardStep: 3 }, workers, evidenceChecker });
  assert.equal((await readHostedPreparation(durableCheckpoint, 3)).snapshot.experiments[0].id, 'bulk');
  assert.equal(await readFile(join(durableCheckpoint, 'experiment-protocol.json'), 'utf8'), protocol);
  await writeJson(output, 'experiment-protocol.json', {});
  await assert.rejects(runHostedAssessmentHandoff({
    input: { ...preparation, wizardStep: 4 }, evidenceChecker, timeoutMs: 60_000,
    workers: { generate: () => assert.fail('Execution must not start with a modified protocol.') },
  }), /differs from the approved experiment protocol/);
  await writeFile(join(output, 'experiment-protocol.json'), protocol);
  await runHostedAssessmentHandoff({
    input: { ...preparation, wizardStep: 4, primaryClaimTracking: true, requireLauncherQualification: true, wizardEnabled: true },
    evidenceChecker, timeoutMs: 60_000,
    onActivity: event => { if (event.kind === 'primary_claim_inventory') onActivity(event); },
    workers: { probeHostedCapabilities: async () => ({ version: 1, completed: true, profiles: {} }), generate },
  });
  const finalization = await readJson(root, hostedFinalizationFile);
  assert.equal(finalization.frozenProtocolSha256, sha256(protocol));
  assert.deepEqual(finalization.inventory, [claim]);
});

test('hosted handoff reuses the checkpoint and retains scoped coverage without rewriting the claim', async t => {
  const { input, output, draft, claim, coverage, generate, onActivity } = await fixture(t);
  await runHostedAssessmentHandoff({ input, evidenceChecker, timeoutMs: 60_000, onActivity,
    workers: { generate, repairGeneratorReport: () => assert.fail('A valid report should not require repair.') } });
  const saved = await readJson(output, 'jumpserve-assessment.json');
  assert.deepEqual(saved.claims, [{ ...draft.claims[0], page: claim.page, claim: claim.claim, criterion: claim.criterion }]);
  assert.deepEqual(saved.runs, draft.runs);
  assert.deepEqual(await readJson(output, 'primary-claims.json'), [claim]);
  assert.deepEqual(await readJson(output, 'primary-claim-coverage.json'), coverage);
  const timed = await prepareTimedHostedAssessment(saved, { evidenceChecker, report: join(output, 'jumpserve-assessment.json') });
  assert.equal(timed.claims[0].execution_time_ms, 4808);
  assert.equal(timed.wizard.experiments[0].execution_time_ms, 4808);
  assert.deepEqual(await readJson(output, 'jumpserve-assessment.json'), saved);
});

test('a live AWS plan freezes without a Linux campaign and finalization checks the original coordinator receipt', async t => {
  const { input, output, draft, generate, onActivity, protocol, receipt } = await fixture(t);
  input.primaryClaimTracking = true;
  input.requireLauncherQualification = true;
  input.durableCheckpoint = join(dirname(output), 'hosted-checkpoint');
  await mkdir(input.durableCheckpoint);
  const frozen = JSON.parse(protocol);
  const planDigest = sha256('frozen EC2 plan');
  frozen.experiments[0].aws_testbed = planDigest;
  const protocolBytes = JSON.stringify(frozen);
  const assessmentId = '87630549-78a8-4e63-a1c5-22af4239b57e';
  const requestId = sha256('coordinator request');
  const awsReceipt = JSON.stringify({
    version: 'jumpserve-hosted-aws-v1', request_id: requestId, assessment_id: assessmentId,
    experiment_id: 'bulk', protocol_sha256: sha256(protocolBytes), plan_sha256: planDigest,
    status: 'completed', cleanup: 'verified', workloads: [{ exit_code: 0 }],
  });
  const relative = 'evidence/aws-receipt.json';
  const runReceipt = JSON.stringify({ ...JSON.parse(receipt), protocol_sha256: sha256(protocolBytes),
    aws_testbed_receipt: relative, observations: [{ path: relative, sha256: sha256(awsReceipt) }] });
  const workers = {
    probeHostedCapabilities: async () => ({ version: 1, image: 'fixture', profiles: {} }),
    async generate(args) {
      await generate(args);
      await writeFile(join(output, 'experiment-protocol.json'), protocolBytes);
      const file = join(input.durableCheckpoint, 'experiment-protocol.json');
      let checkpoint;
      for (let tryCount = 0; !checkpoint && tryCount < 40; tryCount++) {
        await delay(50);
        checkpoint = await readFile(file, 'utf8').catch(() => null);
      }
      assert.equal(checkpoint, protocolBytes);
      await writeFile(join(output, relative), awsReceipt);
      await writeFile(join(output, 'evidence/runs/trial.json'), runReceipt);
      await writeJson(output, 'jumpserve-assessment.json', {
        ...draft, runs: [{ ...draft.runs[0], artifact_sha256: sha256(runReceipt) }],
      });
    },
  };
  await runHostedAssessmentHandoff({ input, workers, evidenceChecker, timeoutMs: 60_000,
    onActivity: event => { if (event.kind === 'primary_claim_inventory') onActivity(event); } });
  const bundle = await readJson(output, 'jumpserve-assessment.json');
  const journal = join(dirname(output), 'hosted-aws');
  const recorded = join(journal, requestId, 'receipt.json');
  await mkdir(dirname(recorded), { recursive: true });
  await writeFile(recorded, awsReceipt);
  const options = { evidenceChecker, report: join(output, 'jumpserve-assessment.json'), awsJournal: { path: journal, assessmentId } };
  const timed = await prepareTimedHostedAssessment(bundle, options);
  assert.equal(timed.claims[0].execution_time_ms, 4808);
  await writeFile(recorded, awsReceipt + '\n');
  await assert.rejects(prepareTimedHostedAssessment(bundle, options), /differs from the original coordinator evidence/);
});

test('hosted campaigns freeze the exact protocol and can save a blocked preflight', async t => {
  for (const scenario of ['blocked', 'changed']) await t.test(scenario, async t => {
    const campaign = { input_directory: 'fixture-input', inputs: { 'run.sh': sha256('workload') },
      trials: [{ id: 'one', parameters: {}, timeout_seconds: 30 }],
      measurements: [{ claim_id: 'delay', metric: 'throughput', units: 'Mbps', field: 'rate', reduction: 'mean' }] };
    const { input, output, generate, onActivity, protocol } = await fixture(t, {
      requires: [{ kind: 'check', id: 'calibration', description: 'Calibrate the sampler.' }],
    }, campaign);
    const workers = {
      probeHostedCapabilities: async () => ({ version: 1, image: `sha256:${'a'.repeat(64)}`,
        profiles: { 'linux-guest': { python3: true } } }),
      async generate(args) {
        await generate(args);
        if (scenario === 'blocked') return;
        const digestFile = join(args.checkpointDirectory, 'campaign-protocol.sha256');
        let digest;
        for (let attempt = 0; !digest && attempt < 40; attempt++) {
          await delay(50);
          digest = await readFile(digestFile, 'utf8').catch(() => null);
        }
        assert.equal(digest, sha256(protocol));
        await writeFile(join(output, 'experiment-protocol.json'), protocol + '\n');
      },
      repairGeneratorReport: () => assert.fail('The original report passes validation.'),
      resumeHostedClaims: () => assert.fail('The probe never qualified.'),
    };
    const handoff = runHostedAssessmentHandoff({ input, evidenceChecker, workers, onActivity, timeoutMs: 120_000 });
    if (scenario === 'changed') {
      await assert.rejects(handoff, /does not match its checkpointed protocol/);
    } else {
      await handoff;
      assert.equal((await readJson(output, 'jumpserve-assessment.json')).claims[0].outcome, 'inconclusive');
    }
  });
});

test('hosted campaign drafts stay editable until the matching launcher qualification is recorded', async t => {
  const campaign = { input_directory: 'fixture-input', inputs: { 'run.sh': sha256('workload') },
    trials: [{ id: 'one', parameters: {}, timeout_seconds: 30 }],
    measurements: [{ claim_id: 'delay', metric: 'throughput', units: 'Mbps', field: 'rate', reduction: 'mean' }] };
  const { input, output, generate, onActivity, protocol } = await fixture(t, {
    requires: [{ kind: 'check', id: 'calibration', description: 'Calibrate the sampler.' }],
  }, campaign);
  input.requireLauncherQualification = true;
  const workers = {
    probeHostedCapabilities: async () => ({ version: 1, image: `sha256:${'a'.repeat(64)}`, profiles: { 'linux-guest': { python3: true } } }),
    async generate(args) {
      await generate(args);
      const checkpoint = join(args.checkpointDirectory, 'campaign-protocol.sha256');
      const path = join(output, 'experiment-protocol.json');
      const draft = protocol + '\n';
      await writeFile(path, draft);
      const checks = join(output, 'evidence', 'launcher-checks', 'interactive');
      await mkdir(checks, { recursive: true });
      await delay(350);
      await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
      await writeFile(path, protocol);
      const digest = sha256(protocol);
      await writeJson(checks, sha256(draft) + '.json', { protocol_sha256: sha256(draft), experiment_id: 'interactive', pilot_trial_ids: ['one'] });
      await delay(350);
      await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
      await writeJson(checks, digest + '.json', { protocol_sha256: digest, experiment_id: 'interactive', pilot_trial_ids: ['one'] });
      let frozen;
      for (let retry = 0; !frozen && retry < 40; retry++) {
        await delay(50);
        frozen = await readFile(checkpoint, 'utf8').catch(() => null);
      }
      assert.equal(frozen, digest);
    },
    repairGeneratorReport: () => assert.fail('The draft is valid.'),
    resumeHostedClaims: () => assert.fail('Input prerequisites are unresolved.'),
  };
  await runHostedAssessmentHandoff({ input, evidenceChecker, workers, timeoutMs: 60_000, onActivity });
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

test('hosted continuation uses a qualified fallback, retains evidence and records why other acquisitions stop', async t => {
  for (const scenario of ['available', 'owner-input', 'insufficient-time', 'overwrite', 'stale-measurement']) {
    await t.test(scenario, async t => {
      const artifact = { kind: 'artifact', file: 'owner-data.json', source: 'https://example.test/data', revision: 'v1' };
      const requirement = scenario === 'owner-input' ? artifact : { kind: 'capability', id: 'traffic-control' };
      const acquisition = { estimated_seconds: scenario === 'insufficient-time' ? 3_600 : 20, requires: [requirement] };
      const { input, output, draft, coverage, generate, onActivity, evidence, protocol, receipt } = await fixture(t, acquisition);
      const capabilities = { version: 1, image: `sha256:${'a'.repeat(64)}`,
        profiles: { executor: { python3: true }, 'linux-guest': { 'traffic-control': true } } };
      const probe = t.mock.fn(async () => capabilities);
      const workers = {
        probeHostedCapabilities: probe,
        async generate(args) {
          assert.equal(probe.mock.callCount(), 1);
          assert.deepEqual(await readJson(args.checkpointDirectory, 'hosted-capabilities.json'), capabilities);
          await generate(args);
        },
        repairGeneratorReport: () => assert.fail('The initial report already passes validation.'),
        resumeHostedClaims: t.mock.fn(async args => {
          const plan = await readJson(args.checkpointDirectory, 'continuation.json');
          assert.deepEqual(plan, [{ id: 'interactive', claim_ids: ['delay'], experiment_ids: ['interactive'],
            environment: 'linux-guest', estimated_seconds: 20 }]);
          assert.equal(args.retainedOutput, output);
          assert.ok(args.deadline > Date.now());
          const observation = 'interactive,19\n';
          const originalReceipt = JSON.parse(receipt);
          const started_at = scenario === 'stale-measurement' ? originalReceipt.started_at : new Date().toISOString();
          const recoveredReceipt = { ...originalReceipt, run_id: 'trial-2', experiment_id: 'interactive',
            started_at, finished_at: started_at,
            observations: [{ path: 'evidence/interactive.csv', sha256: sha256(observation) }] };
          const resumed = structuredClone(draft);
          resumed.runs.push({ ...draft.runs[0], id: 'trial-2', experiment_id: 'interactive', configuration: 'Interactive workload.', started_at,
            artifact_sha256: sha256(JSON.stringify(recoveredReceipt)), measurements: [{ ...draft.runs[0].measurements[0], observed_value: 19 }] });
          resumed.claims[0].finding = 'Retained partial comparisons for both workloads.';
          const continuedCoverage = structuredClone(coverage);
          continuedCoverage[0].attempts.push({ ...coverage[0].attempts[0], detail: 'Interactive workload measured.', run_ids: ['trial-2'] });
          await mkdir(join(args.output, 'evidence', 'runs'), { recursive: true });
          await writeFile(join(args.output, 'evidence', 'interactive.csv'), observation);
          await writeJson(join(args.output, 'evidence', 'runs'), 'trial-2.json', recoveredReceipt);
          if (scenario === 'overwrite') await writeFile(join(args.output, 'evidence', 'observations.csv'), 'altered\n');
          await writeJson(args.output, 'jumpserve-assessment.json', resumed);
          await writeJson(args.output, 'primary-claim-coverage.json', continuedCoverage);
        }),
      };
      await runHostedAssessmentHandoff({ input, evidenceChecker, timeoutMs: 120_000, onActivity, workers });
      assert.equal(workers.resumeHostedClaims.mock.callCount(), Number(['available', 'overwrite', 'stale-measurement'].includes(scenario)));
      const saved = await readJson(output, 'jumpserve-assessment.json');
      assert.deepEqual(saved.runs[0], draft.runs[0]);
      assert.equal(saved.runs.length, scenario === 'available' ? 2 : 1);
      assert.equal(await readFile(join(output, 'experiment-protocol.json'), 'utf8'), protocol);
      assert.equal(await readFile(join(output, 'evidence', 'observations.csv'), 'utf8'), evidence);
      const decision = await readJson(join(output, '..'), 'hosted-claim-recovery.json');
      if (scenario === 'available') assert.equal(decision.status, 'added-verified-runs');
      if (scenario === 'overwrite' || scenario === 'stale-measurement') {
        assert.equal(decision.status, 'retained-original');
        assert.equal(decision.partial_evidence_retained, true);
      }
      if (scenario === 'owner-input') {
        assert.equal(decision.decisions[0].decision, 'prerequisite-unavailable');
        assert.deepEqual(decision.decisions[0].blockers[0].requirement, artifact);
      }
      if (scenario === 'insufficient-time') {
        assert.equal(decision.decisions[0].decision, 'insufficient-time');
        assert.match(saved.claims[0].finding, /required an estimated 3600 seconds/);
      }
    });
  }
});

test('retained evidence finalizes the same assessment with identical microsecond timestamps and raw records', async t => {
  const { input, output, draft, claim, generate, onActivity, protocol } = await fixture(t);
  await runHostedAssessmentHandoff({ input, evidenceChecker, timeoutMs: 60_000, onActivity,
    workers: { generate, repairGeneratorReport: () => assert.fail('A valid timestamp should not need repair.') } });
  const assessmentId = '10000000-0000-4000-8000-000000000002';
  const lease = '10000000-0000-4000-8000-000000000003';
  const runs = join(dirname(output), 'uploaded-assessments');
  const run = join(runs, assessmentId + '-fixture');
  const retained = join(run, 'ec2-generator', 'retrieved', 'case');
  const skills = join(run, 'skills', 'jumpserve-paper-assessment');
  await mkdir(retained, { recursive: true });
  await mkdir(skills, { recursive: true });
  await cp(input.paper, join(run, 'paper.pdf'));
  await cp(output, join(retained, 'generator'), { recursive: true });
  await writeFile(join(skills, 'published-workflow.md'), 'Fixture guidance');
  const options = { runs, assessmentId, evidenceChecker };
  await assert.rejects(validateRetainedUploadedAssessment(options), { code: 'ENOENT' });
  await writeJson(retained, hostedFinalizationFile, { inventory: [claim], frozenProtocolSha256: sha256(protocol) });
  const validated = await validateRetainedUploadedAssessment(options);
  assert.deepEqual(validated.bundle.runs, [{ ...draft.runs[0], finished_at: '2026-12-12T20:00:05Z' }]);
  assert.equal(validated.bundle.claims[0].execution_time_ms, 4808);
  assert.equal(validated.bundle.wizard.experiments[0].execution_time_ms, 4808);
  const results = {
    claimUploadedFinalization: t.mock.fn(async () => true),
    recordUploadedPrimaryClaims: t.mock.fn(async () => true),
    recordUploadedAssessmentMilestone: t.mock.fn(async () => {}),
    finishUploadedAssessment: t.mock.fn(async () => 'saved-result'),
    failUploadedAssessment: () => assert.fail('The checked report should save.'),
  };
  const key = 'test-key';
  assert.equal(await finalizeRetainedUploadedAssessment({ results, key, assessmentId, lease, ...validated }), 'saved-result');
  assert.deepEqual(results.recordUploadedPrimaryClaims.mock.calls[0].arguments, [assessmentId, lease, [claim], key]);
  assert.deepEqual(results.finishUploadedAssessment.mock.calls[0].arguments, [assessmentId, lease, validated.bundle, key, validated.coverage]);
  const archive = join(retained, 'generator');
  const parts = [];
  const archiver = { async archiveUploadedRunEvidence(id, run, part, access) {
    assert.equal(id, assessmentId);
    assert.equal(access, key);
    parts.push(parseRunEvidenceWrite(run.id, run.artifact_sha256, part));
  } };
  assert.equal(await archiveAssessmentChatEvidence({ results: archiver, assessmentId, bundle: validated.bundle, key,
    directory: archive }), 1);
  assert.deepEqual(parts.map(part => [part.part, part.data]), [
    ['observation-0-0', { text: 'bulk,20\n' }],
    ['index', { status: 'partial', command: 'Measure throughput.', testbed: 'Isolated fixture.',
      observations: [{ sha256: sha256('bulk,20\n'), pages: 1 }] }],
  ]);
  assert.equal(parseRunEvidenceWrite(draft.runs[0].id, draft.runs[0].artifact_sha256, {
    receipt: JSON.stringify({ command: 'Changed receipt' }), pages: [],
  }), null);
  assert.deepEqual(parseRunEvidenceWrite(draft.runs[0].id, draft.runs[0].artifact_sha256, {
    observation: 0, page: 0, text: 'auth Bearer synthetic-token\nbulk,20\n',
  }).data, { text: 'auth [redacted]\nbulk,20\n' });
  await writeFile(join(archive, 'experiment-protocol.json'), protocol + '\n');
  await assert.rejects(validateRetainedUploadedAssessment(options), /protocol differs from the worker checkpoint/);
  await writeFile(join(archive, 'experiment-protocol.json'), protocol);
  await writeFile(join(archive, 'evidence', 'observations.csv'), 'changed raw result');
  await assert.rejects(validateRetainedUploadedAssessment(options), /observation hash differs/i);
});

test('continuation accepts reprocessed raw captures only for a selected collector repair', async t => {
  const candidate = await mkdtemp(join(tmpdir(), 'jumpserve-reprocessed-'));
  t.after(() => rm(candidate, { recursive: true, force: true }));
  const before = '2026-12-10T10:00:00Z';
  const after = '2026-12-10T10:05:00Z';
  const previous = 'a'.repeat(64);
  const intermediate = 'b'.repeat(64);
  const repaired = 'c'.repeat(64);
  const run = { id: 'bulk', experiment_id: 'bulk', started_at: before, measurements: [{ claim_id: 'delay' }] };
  const original = { claims: [{ id: 'delay', outcome: 'untested' }], runs: [] };
  const bundle = { ...original, runs: [run] };
  const reports = join(candidate, 'evidence', 'runs');
  await mkdir(reports, { recursive: true });
  await writeJson(reports, 'bulk.json', { experiment_id: 'bulk', collector_sha256: repaired });
  for (const [digest, parent] of [[repaired, intermediate], [intermediate, previous]]) {
    const revision = join(candidate, 'evidence', 'campaigns', 'bulk', 'collectors', digest);
    await mkdir(revision, { recursive: true });
    await writeJson(revision, 'revision.json', { collector_sha256: digest, replaces: parent, registered_at: after });
  }
  const selected = { claim_ids: ['delay'], experiment_ids: ['bulk'] };
  const repair = { ...selected, campaign: { collector_repairs: [
    { experiment_id: 'bulk', collector_sha256: previous, retained_captures: 2 },
  ] } };
  const start = Date.parse(after);
  await assert.rejects(checkContinuation(original, [], bundle, [], [selected], start, candidate), /fresh or reprocessed/);
  await checkContinuation(original, [], bundle, [], [repair], start, candidate);
  const revision = join(candidate, 'evidence', 'campaigns', 'bulk', 'collectors', repaired);
  await writeJson(revision, 'revision.json', { collector_sha256: repaired, replaces: intermediate, registered_at: before });
  await assert.rejects(checkContinuation(original, [], bundle, [], [repair], start, candidate), /fresh or reprocessed/);

  const resumed = { ...selected, campaign: { collectors: [
    { experiment_id: 'bulk', collector_sha256: repaired, retained_captures: 2 },
  ] } };
  await assert.rejects(checkContinuation(original, [], bundle, [], [resumed], start, candidate), /fresh or reprocessed/);
  const receipt = join(candidate, 'evidence', 'campaigns', 'bulk', 'two', 'collections', repaired);
  await mkdir(receipt, { recursive: true });
  await writeJson(receipt, 'completed.json', { collector_sha256: repaired, collected_at: after });
  await checkContinuation(original, [], bundle, [], [resumed], start, candidate);
});
