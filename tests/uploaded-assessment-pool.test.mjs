import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { readWorkerHistory, readWorkerProgress, readWorkerPrimaryClaims, runUploadedAssessmentPool, workerSettings } from '../scripts/run-jumpserve-uploaded-assessment.mjs';
import { publishCampaignHistory, readCampaignProgress } from '../scripts/lib/jumpserve-hosted-assessment-handoff.mjs';

const volumes = Array.from({ length: 20 }, (_, index) => `vol-${index.toString(16).padStart(17, '0')}`);
const network = {
  JUMPSERVE_WORKER_ZONE: 'us-east-1a',
  JUMPSERVE_WORKER_SUBNET_ID: 'subnet-0123456789abcdef0',
  JUMPSERVE_WORKER_SECURITY_GROUP_ID: 'sg-0123456789abcdef0',
};

test('the uploaded assessment reads only fixed stages and the newest safe telemetry from complete worker frames', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-upload-progress-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'activity.jsonl');
  const earlier = '2026-12-12T18:00:00.000Z';
  const later = '2026-12-12T18:00:30.000Z';
  await writeFile(file, [
    'x'.repeat(33_000),
    '{"kind":"environment_building","secret":"discarded"}',
    JSON.stringify({ kind: 'command_started', at: later, program: 'python', raw: 'discarded' }),
    JSON.stringify({ kind: 'command_completed', at: earlier }),
    JSON.stringify({ kind: 'worker_heartbeat', at: later }),
    JSON.stringify({ kind: 'worker_heartbeat', at: earlier }),
    '{"kind":"worker_heartbeat","at":"invalid"}',
    '{"kind":"codex_started"}',
    '{"kind":"codex_started"}',
    '{"kind":"constructor"}',
    '{"kind":"results_collecting"}',
  ].join('\n'));
  assert.deepEqual(await readWorkerProgress(file), { stages: ['preparing_worker', 'generating'],
    worker_heartbeat_at: later, latest_activity: { kind: 'command_started', at: later } });
  await writeFile(file, '\n', { flag: 'a' });
  assert.deepEqual((await readWorkerProgress(file)).stages, ['preparing_worker', 'generating', 'collecting']);
});

test('the coordinator reads the private checkpoint only after receiving its full worker frame', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-claim-checkpoint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'activity.jsonl');
  const inventory = [{ id: 'delay', page: 7, claim: 'Delay increases RTT.',
    criterion: 'Measure the effect of a configured delay on round trip time.', scope: 'An isolated link.' }];
  const event = JSON.stringify({ kind: 'primary_claim_inventory', inventory });
  await writeFile(file, '{"kind":"codex_started"}\n' + event);
  assert.equal(await readWorkerPrimaryClaims(file), null);
  await writeFile(file, '\n', { flag: 'a' });
  assert.deepEqual(await readWorkerPrimaryClaims(file), inventory);
  assert.deepEqual((await readWorkerProgress(file)).stages, ['generating']);
});

test('campaign and command transitions survive the interval between status polls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-status-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const at = '2026-12-12T18:00:30.000Z';
  const digest = 'b'.repeat(64);
  const experiment = { id: 'active', campaign: { trials: [{}] } };
  const journal = join(directory, '.campaign-activity-active.jsonl');
  const running = { at, state: 'running', trial: 1, completed: 0, last_completed_at: null, protocol_sha256: digest, private: 'discard' };
  await writeFile(journal, [running, { ...running, state: 'collecting' }, { ...running, state: 'saving' }]
    .map(item => JSON.stringify(item)).join('\n'));
  const activity = join(directory, 'activity.jsonl');
  const frames = [{ kind: 'command_started', at, program: 'private command' }, { kind: 'command_completed', at },
    { kind: 'worker_heartbeat', at }, { kind: 'completed', at },
    { kind: 'dependency_staging_unavailable', at, detail: 'private startup diagnostic' }];
  const cursors = new Map();
  const frozen = { digest, experiments: [experiment] };
  const collect = event => frames.push({ at, ...event });
  await publishCampaignHistory(directory, frozen, cursors, Date.parse(at), collect);
  await writeFile(journal, '\n', { flag: 'a' });
  await publishCampaignHistory(directory, frozen, cursors, Date.parse(at), collect);
  await writeFile(activity, frames.map(item => JSON.stringify(item)).join('\n'));
  const first = await readWorkerHistory(activity);
  assert.deepEqual(first.events.map(({ event }) => event.status),
    ['command_started', 'command_completed', 'dependency_staging_unavailable', 'campaign', 'campaign']);
  assert.deepEqual(first.events.slice(3).map(({ event }) => event.campaign.state), ['running', 'collecting']);
  assert.equal(first.events[0].event.program, undefined);
  assert.deepEqual(first.events[2].event, { at, status: 'dependency_staging_unavailable' });
  assert.equal(first.events[3].event.campaign.private, undefined);
  await writeFile(activity, '\n', { flag: 'a' });
  const second = await readWorkerHistory(activity, first.state);
  assert.deepEqual(second.events.map(({ event }) => event.campaign.state), ['saving']);
  assert.ok(second.events[0].position > first.events.at(-1).position);
  assert.deepEqual((await readWorkerHistory(activity, first.state)).events, second.events);
  assert.deepEqual((await readWorkerHistory(activity, second.state)).events, []);
});

test('campaign summaries retain counts across workers and are projected through bounded activity frames', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-worker-summary-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const at = '2026-12-12T18:00:30.000Z';
  const now = Date.parse(at) + 1000;
  const digest = 'b'.repeat(64);
  const frozen = { digest, experiments: [
    { id: 'retained', campaign: { trials: [{}, {}, {}] } },
    { id: 'active', campaign: { trials: [{}, {}] } },
    { id: 'unmatched', campaign: { trials: [{}] } },
  ] };
  const last_completed_at = '2026-12-12T18:00:00.000Z';
  const snapshot = { protocol_sha256: digest, at, last_completed_at, trial: 2, completed: 1, state: 'running',
    private_path: '/discarded' };
  await Promise.all([
    writeFile(join(directory, '.campaign-progress-active.json'), JSON.stringify(snapshot)),
    writeFile(join(directory, '.campaign-progress-retained.json'), JSON.stringify({ ...snapshot, at: last_completed_at })),
    writeFile(join(directory, '.campaign-progress-unmatched.json'), JSON.stringify({ ...snapshot, protocol_sha256: 'other' })),
  ]);
  const campaigns = await readCampaignProgress(directory, frozen, now - 5000, now);
  assert.deepEqual(campaigns, [
    { experiment: 2, planned: 2, completed: 1, trial: 2, state: 'running', at, last_completed_at },
    { experiment: 1, planned: 3, completed: 1, trial: null, state: 'retained', at: last_completed_at, last_completed_at },
  ]);
  const file = join(directory, 'activity.jsonl');
  const event = { kind: 'worker_summary', at, task: 'generating', protocol_frozen_at: at, campaigns };
  await writeFile(file, [
    JSON.stringify(event),
    JSON.stringify({ ...event, at: new Date(now).toISOString(), campaigns: [{ ...campaigns[0], completed: 999 }] }),
    JSON.stringify({ ...event, at: last_completed_at, campaigns: [] }),
    '',
  ].join('\n'));
  assert.deepEqual((await readWorkerProgress(file)).summary, {
    at, task: 'generating', protocol_frozen_at: at, campaigns, claims_identified: null, claims_identified_at: null,
  });
});

test('upload workers use the full configured pool and retain single-session compatibility', () => {
  assert.deepEqual(workerSettings({ ...network, JUMPSERVE_WORKER_AUTH_VOLUMES: volumes.join(', ') }).volumes, volumes);
  assert.deepEqual(workerSettings({ ...network, JUMPSERVE_WORKER_AUTH_VOLUME: volumes[0] }).volumes, volumes.slice(0, 1));
  for (const invalid of ['', `${volumes[0]},${volumes[0]}`, `${volumes[0]},bad-slot`]) {
    assert.throws(() => workerSettings({ ...network, JUMPSERVE_WORKER_AUTH_VOLUMES: invalid }), /distinct signed-in volumes/);
  }
  const settings = { ...network, JUMPSERVE_WORKER_AUTH_VOLUME: volumes[0] };
  assert.equal(workerSettings(settings).persistentAssessmentId, undefined);
  const pilotId = '2b03f219-a6b4-433d-ae93-4ce473b84f30';
  assert.equal(workerSettings({ ...settings, JUMPSERVE_UPLOADED_ASSESSMENT_PERSISTENT_ID: pilotId.toUpperCase() }).persistentAssessmentId, pilotId);
  assert.throws(() => workerSettings({ ...settings, JUMPSERVE_UPLOADED_ASSESSMENT_PERSISTENT_ID: 'all' }), /assessment UUID/);
});

test('the idle coordinator checks an empty queue only once per invocation', async t => {
  const claim = t.mock.fn(async () => null);
  const completed = await runUploadedAssessmentPool(volumes, {
    claim, run: () => assert.fail('Started a worker without a job'), signal: new AbortController().signal,
    waitForWork: () => assert.fail('Held the batch lock with no work'),
  });
  assert.equal(completed, true);
  assert.equal(claim.mock.callCount(), 1);
});

test('uploads can start during other runs and a failed slot leaves its peers running', async t => {
  const queue = ['first'];
  const active = new Map();
  const used = [];
  const leases = new Set();
  const claim = t.mock.fn(async lease => {
    assert.ok(!leases.has(lease));
    leases.add(lease);
    return queue.shift() ?? null;
  });
  const run = async (job, _lease, volume) => {
    assert.ok(!active.has(volume), 'A session volume was reused before its previous run finished');
    used.push([job, volume]);
    const finish = Promise.withResolvers();
    active.set(volume, finish);
    try {
      await finish.promise;
    } finally {
      active.delete(volume);
    }
  };
  let polls = 0;
  const completed = await runUploadedAssessmentPool(volumes.slice(0, 2), {
    claim, run, signal: new AbortController().signal,
    waitForWork: async () => {
      switch (++polls) {
        case 1:
          assert.deepEqual(used, [['first', volumes[0]]]);
          assert.equal(claim.mock.callCount(), 2);
          queue.push('second', 'third');
          break;
        case 2:
          assert.deepEqual(used.at(-1), ['second', volumes[1]]);
          assert.equal(claim.mock.callCount(), 3);
          assert.equal(active.size, 2);
          active.get(volumes[0]).resolve();
          break;
        case 3:
          assert.deepEqual(used.at(-1), ['third', volumes[0]]);
          active.get(volumes[1]).reject(new Error('Worker failure'));
          queue.push('fourth');
          break;
        case 4:
          assert.equal(claim.mock.callCount(), 4);
          assert.ok(active.has(volumes[0]));
          active.get(volumes[0]).resolve();
          break;
        case 5:
          assert.deepEqual(used.at(-1), ['fourth', volumes[0]]);
          active.get(volumes[0]).resolve();
          break;
        default: assert.fail('Unexpected poll');
      }
      await setImmediate();
    },
  });
  assert.equal(completed, false);
  assert.equal(used.length, 4);
  assert.equal(active.size, 0);
});

test('twenty queued uploads can run concurrently with one lease per session volume', async () => {
  const controller = new AbortController();
  const claimed = new Set();
  const workers = new Map();
  const completed = await runUploadedAssessmentPool(volumes, {
    signal: controller.signal,
    claim: async lease => {
      claimed.add(lease);
      return { lease };
    },
    run: async (job, lease, volume) => {
      assert.equal(lease, job.lease);
      assert.ok(!workers.has(volume));
      const finish = Promise.withResolvers();
      workers.set(volume, finish);
      await finish.promise;
    },
    waitForWork: async () => {
      try {
        assert.equal(claimed.size, 20);
        assert.deepEqual([...workers.keys()], volumes);
      } finally {
        controller.abort();
        for (const finish of workers.values()) finish.resolve();
      }
    },
  });
  assert.equal(completed, false);
});
