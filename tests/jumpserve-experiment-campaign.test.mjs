import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectHostedAcquisitions } from '../scripts/lib/jumpserve-hosted-claim-continuation.mjs';

const skill = fileURLToPath(new URL('../skills/jumpserve-paper-assessment/scripts/', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const json = (path, value) => writeFile(path, JSON.stringify(value));
const invoke = (cwd, script, args, env) => spawnSync('python3', ['-B', join(skill, script), ...args],
  { cwd, encoding: 'utf8', env, timeout: 15_000 });
const readResult = result => {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test('campaigns qualify a measured testbed, resume completed trials and recompute the reported metric', async t => {
  const scenarios = [
    { metric: 'Response time', units: 'ms', field: 'latency', reduction: 'median', values: [4, 6], expected: 5 },
    { metric: 'Delivery fraction', units: 'ratio', field: 'fraction', reduction: 'min', values: [0.95, 0.99], expected: 0.95 },
  ];
  for (const scenario of scenarios) await t.test(scenario.metric, async t => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'jumpserve-campaign-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    const first = join(base, 'first');
    const second = join(base, 'second');
    const materials = join(base, 'materials');
    const checks = join(first, 'evidence/preflight/current');
    const input = join(first, 'inputs');
    const image = `sha256:${'a'.repeat(64)}`;
    await Promise.all([mkdir(second), mkdir(input, { recursive: true }), mkdir(join(materials, 'file'), { recursive: true })]);
    const workload = '#!/bin/sh\n# Frozen workload fixture\n';
    const reference = 'Pinned benchmark fixture';
    await writeFile(join(input, 'run.sh'), workload);
    const trial = (id, value) => ({ id, timeout_seconds: 3, parameters: { field: scenario.field, value } });
    const protocol = {
      version: 'jumpserve-experiment-protocol-v1', paper_sha256: 'c'.repeat(64), frozen_at: '2026-01-01T00:00:00Z',
      acquisitions: [{ id: 'acquisition', experiment_ids: ['matched'], requires: [
        { kind: 'capability', id: 'network-namespaces' },
        { kind: 'material', slot: 'file', description: 'Supply the workload definition.', sha256: sha(reference) },
        { kind: 'measurement', id: 'interval', description: 'Read back the interval under load.', unit: 'ms', maximum: 20 },
      ] }],
      experiments: [{ id: 'matched', claim_ids: ['claim'], mode: 'reproduction', sources: ['Page 2'],
        conditions: [{ name: 'Workload', value: 'Two declared settings', basis: 'Page 2', policy: 'fixed' }],
        procedure: 'Run both settings', measurements: 'Record the observed metric', eligibility: 'Both measurements recorded',
        minimum_coverage: 'Both settings', decision_rule: 'Use the frozen estimator', stopping_rule: 'Two eligible trials',
        scope: 'Controlled testbed', campaign: { input_directory: 'inputs', inputs: { 'run.sh': sha(workload) },
          trials: [trial('one', scenario.values[0]), trial('two', scenario.values[1])],
          quality: [{ field: 'coverage', minimum: 1 }],
          measurements: [{ claim_id: 'claim', metric: scenario.metric, units: scenario.units,
            field: scenario.field, reduction: scenario.reduction }] },
      }],
    };
    const digest = sha(JSON.stringify(protocol));
    await json(join(first, 'experiment-protocol.json'), protocol);
    const capabilities = join(base, 'capabilities.json');
    await json(capabilities, { version: 1, image, profiles: {
      'linux-guest': { 'network-namespaces': true }, 'linux-accelerated': { 'network-namespaces': true, 'hardware-virtualization': true },
    } });
    for (const [profile, value] of [['linux-guest', 45], ['linux-accelerated', 12]]) {
      const directory = join(checks, profile);
      await mkdir(directory, { recursive: true });
      const output = JSON.stringify({ interval: { unit: 'ms', value } });
      await writeFile(join(directory, 'raw.json'), output);
      await json(join(directory, 'interval.json'), { id: 'interval', protocol_sha256: digest, status: 'passed',
        environment: profile, worker_image: image,
        observation: { path: `evidence/preflight/current/${profile}/raw.json`, sha256: sha(output) } });
    }
    const flags = ['--expected-sha256', digest, '--capabilities', capabilities, '--checks', checks, '--materials', materials];
    const status = () => readResult(invoke(first, 'claim_preflight.py', [...flags, 'status'])).acquisitions[0];
    const missing = status();
    assert.equal(missing.state, 'blocked');
    assert.equal(missing.blockers[0].kind, 'material');
    await writeFile(join(materials, 'file/workload.txt'), reference);
    await json(join(materials, 'manifest.json'), {
      files: [{ path: 'file/workload.txt', sha256: sha(reference), byte_count: Buffer.byteLength(reference) }],
    });
    assert.equal(status().state, 'ready');
    assert.equal(status().environment, 'linux-accelerated');

    await writeFile(join(base, 'jumpserve-linux-testbed'), `#!/usr/bin/env python3
import json, os, pathlib, sys
source, output = map(pathlib.Path, sys.argv[1:3])
assert sys.argv[sys.argv.index("--accelerator") + 1] == "kvm"
trial = json.loads((source / "trial.json").read_text())
output.mkdir()
with open(os.environ["TEST_TRIAL_LOG"], "a") as log:
    log.write(trial["id"] + "\\n")
params = trial["parameters"]
coverage = 0 if trial["id"] == os.getenv("TEST_FAILED_TRIAL") else 1
(output / "observations.json").write_text(json.dumps({params["field"]: params["value"], "coverage": coverage}))
`, { mode: 0o700 });
    const trace = join(base, 'invocations');
    const env = { ...process.env, PATH: `${base}:${process.env.PATH}`, TEST_TRIAL_LOG: trace };
    const start = ['matched', ...flags, '--budget-seconds', '45'];
    const partial = readResult(invoke(first, 'experiment_campaign.py', start, { ...env, TEST_FAILED_TRIAL: 'two' }));
    assert.deepEqual(partial.completed_trial_ids, ['one']);
    assert.deepEqual(partial.unresolved, { two: 'observation-check' });
    assert.deepEqual(partial.measurements, []);
    assert.equal(status().campaign.completed_trials, 1);

    const results = readResult(invoke(second, 'experiment_campaign.py', [...start, '--retained', first], env));
    assert.deepEqual(results.completed_trial_ids, ['one', 'two']);
    assert.equal(results.measurements[0].observed_value, scenario.expected);
    assert.equal(await readFile(trace, 'utf8'), 'one\ntwo\ntwo\n');

    const evidence = join(second, 'evidence');
    const firstTrial = 'evidence/campaigns/matched/one';
    await mkdir(join(evidence, 'runs'));
    await cp(join(first, firstTrial), join(second, firstTrial), { recursive: true });
    await json(join(second, 'experiment-protocol.json'), protocol);
    const proof = JSON.parse(await readFile(join(second, firstTrial, 'completed.json')));
    const relative = `${firstTrial}/${proof.attempt}/output/observations.json`;
    const receipt = { run_id: 'paired', experiment_id: 'matched', origin: 'testbed', status: 'completed',
      command: 'Run the matched campaign', testbed: 'Qualified Linux', protocol_sha256: digest,
      started_at: proof.started_at, finished_at: new Date().toISOString(), comparable_claim_ids: ['claim'],
      observations: [{ path: relative, sha256: proof.sha256 }] };
    await json(join(evidence, 'runs/paired.json'), receipt);
    const bundlePath = join(second, 'jumpserve-assessment.json');
    const bundle = { paper: { sha256: protocol.paper_sha256 }, claims: [{ id: 'claim', outcome: 'reproduced' }],
      runs: [{ id: 'paired', experiment_id: 'matched', artifact_sha256: sha(JSON.stringify(receipt)), started_at: receipt.started_at,
        measurements: [{ ...results.measurements[0], paper_value: scenario.expected }] }] };
    const check = () => invoke(second, 'check_experiment_evidence.py', ['--require-protocol', bundlePath]);
    await json(bundlePath, bundle);
    assert.equal(check().status, 0, check().stderr);
    bundle.runs[0].measurements[0].observed_value += 1;
    await json(bundlePath, bundle);
    assert.match(check().stderr, /frozen reductions/);
    bundle.runs[0].measurements[0].observed_value = scenario.expected;
    await json(bundlePath, bundle);
    await rm(join(evidence, 'campaigns/matched/two/completed.json'));
    assert.equal(check().status, 1);
  });
});

test('independent acquisitions for one claim can run and a campaign can use the remaining time', () => {
  const ready = (id, estimate) => ({ id, claim_ids: ['claim'], experiment_ids: [id],
    estimated_seconds: estimate, environment: 'linux-guest', fresh: true, state: 'ready', blockers: [] });
  const sweep = { ...ready('sweep', 90), campaign: { completed_trials: 3, pending_trials: 6, shortest_trial_seconds: 15 } };
  const plan = selectHostedAcquisitions([ready('reference', 10), ready('baseline', 10), sweep],
    [{ id: 'claim', outcome: 'inconclusive' }], 50);
  assert.deepEqual(plan.selected.map(row => row.id), ['reference', 'baseline', 'sweep']);
  assert.equal(plan.selected[2].budget_seconds, 30);
  assert.equal(plan.decisions[2].decision, 'selected-partial-campaign');
});
