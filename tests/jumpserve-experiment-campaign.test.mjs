import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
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
    await json(join(first, 'draft.json'), protocol);
    const pilot = [...start, '--qualify-launcher', '--protocol', 'draft.json'];
    const failedPilot = readResult(invoke(first, 'experiment_campaign.py', pilot, { ...env, TEST_FAILED_TRIAL: 'one' }));
    assert.equal(failedPilot.qualified, false);
    assert.deepEqual(failedPilot.unresolved, { one: 'observation-check' });
    const qualified = readResult(invoke(first, 'experiment_campaign.py', pilot, env));
    assert.equal(qualified.qualified, true);
    assert.deepEqual(qualified.completed_trial_ids, ['one']);
    assert.deepEqual(qualified.measurements, []);
    await assert.rejects(readFile(join(first, 'evidence/campaigns/matched/one/completed.json')), { code: 'ENOENT' });
    assert.equal(JSON.parse(await readFile(join(first, 'evidence/launcher-checks/matched', digest + '.json'))).protocol_sha256, digest);
    await rm(trace);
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

test('collector repair reprocesses captured workloads and preserves qualified observations', async t => {
  for (const format of ['json', 'csv']) await t.test(format, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'jumpserve-collector-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const original = join(root, 'original');
    const continued = join(root, 'continued');
    const inputs = join(original, 'inputs');
    const checks = join(original, 'evidence/preflight/current/linux-guest');
    await Promise.all([mkdir(inputs, { recursive: true }), mkdir(checks, { recursive: true }), mkdir(continued)]);
    const workload = '#!/bin/sh\n# Capture a trial using the frozen input parameters.\n';
    const good = `#!/bin/sh
python3 - <<'PY'
import csv, json, os
from pathlib import Path
source = Path("raw/result.${format}")
value = json.loads(source.read_text())["value"] if source.suffix == ".json" else float(next(csv.DictReader(source.open()))["value"])
Path(os.environ["JUMPSERVE_TESTBED_OUTPUT"], "observations.json").write_text(json.dumps({"value": value, "samples": 3}))
PY
`;
    const bad = format === 'json' ? '#!/bin/sh\nexit 1\n'
      : good.replace('value = json.loads', 'if json.loads(Path("trial.json").read_text())["id"] == "two": raise ValueError("second shape")\nvalue = json.loads');
    const changed = good.replace('"value": value,', '"value": value + 1,');
    await writeFile(join(inputs, 'run.sh'), workload);
    const versions = { bad: join(root, 'initial.sh'), good: join(root, 'repair.sh'), changed: join(root, 'changed.sh') };
    await Promise.all([writeFile(versions.bad, bad), writeFile(versions.good, good), writeFile(versions.changed, changed)]);
    const image = `sha256:${'d'.repeat(64)}`;
    const paper = 'c'.repeat(64);
    const metric = format === 'json' ? 'Receiver throughput' : 'Simulation delivery ratio';
    const protocol = {
      version: 'jumpserve-experiment-protocol-v1', paper_sha256: paper, frozen_at: '2026-01-01T00:00:00Z',
      experiments: [{ id: 'comparison', mode: 'reproduction', claim_ids: ['claim'], sources: ['Page 2'],
        conditions: [{ name: 'Workload', value: 'Two levels', basis: 'Paper', policy: 'fixed' }],
        procedure: 'Run the same workload at both levels.', measurements: 'Record the declared output.',
        eligibility: 'Three samples.', minimum_coverage: 'Both levels.', decision_rule: 'Use the frozen estimator.',
        stopping_rule: 'Stop after two eligible trials.', scope: 'Matched testbed.',
        campaign: { input_directory: 'inputs', inputs: { 'run.sh': sha(workload) },
          trials: [{ id: 'one', timeout_seconds: 3, parameters: { value: 4, format } },
            { id: 'two', timeout_seconds: 3, parameters: { value: 8, format } }],
          collector: { sha256: sha(bad), raw_files: [`result.${format}`], timeout_seconds: 3 },
          quality: [{ field: 'samples', minimum: 3 }],
          measurements: [{ claim_id: 'claim', metric, units: format === 'json' ? 'Mbps' : 'percent',
            field: 'value', reduction: 'mean' }] } }],
      acquisitions: [{ id: 'work', experiment_ids: ['comparison'], requires: [
        { kind: 'measurement', id: 'calibration', description: 'Check the instrument under load.', unit: 'samples', minimum: 3 },
      ] }],
    };
    const protocolText = JSON.stringify(protocol);
    const digest = sha(protocolText);
    await writeFile(join(original, 'experiment-protocol.json'), protocolText);
    const capabilities = join(root, 'capabilities.json');
    await json(capabilities, { version: 1, image, profiles: { 'linux-guest': { 'network-namespaces': true } } });
    const calibration = JSON.stringify({ calibration: { unit: 'samples', value: 3 } });
    await writeFile(join(checks, 'raw.json'), calibration);
    await json(join(checks, 'calibration.json'), { id: 'calibration', protocol_sha256: digest, status: 'passed',
      environment: 'linux-guest', worker_image: image,
      observation: { path: 'evidence/preflight/current/linux-guest/raw.json', sha256: sha(calibration) } });

    const trace = join(root, 'workload-launches');
    await writeFile(join(root, 'jumpserve-linux-testbed'), `#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
source, output = map(pathlib.Path, sys.argv[1:3])
output.mkdir()
if (source / "raw").is_dir():
    assert set(p.name for p in source.iterdir()) == {"raw", "run.sh", "trial.json"}
    raise SystemExit(subprocess.call(["/bin/sh", "run.sh"], cwd=source, env={**os.environ, "JUMPSERVE_TESTBED_OUTPUT": str(output)}))
trial = json.loads((source / "trial.json").read_text())
with open(os.environ["TEST_TRIAL_LOG"], "a") as log:
    log.write(trial["id"] + "\\n")
fmt, value = (trial["parameters"][key] for key in ("format", "value"))
(output / ("result." + fmt)).write_text(json.dumps({"value": value}) if fmt == "json" else "value\\n" + str(value) + "\\n")
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TEST_TRIAL_LOG: trace };
    const args = ['comparison', '--expected-sha256', digest, '--capabilities', capabilities,
      '--checks', join(checks, '..'), '--budget-seconds', '60', '--collector'];
    const broken = readResult(invoke(original, 'experiment_campaign.py', [...args, versions.bad], env));
    assert.deepEqual(broken.completed_trial_ids, format === 'json' ? [] : ['one']);
    assert.equal(broken.unresolved.two, format === 'json' ? 'collector-repair-required' : 'collector-execution');
    const before = format === 'json' ? 'one\n' : 'one\ntwo\n';
    assert.equal(await readFile(trace, 'utf8'), before);
    const repeated = readResult(invoke(original, 'experiment_campaign.py', [...args, versions.bad], env));
    assert.ok(Object.values(repeated.unresolved).includes('collector-repair-required'));
    assert.equal(await readFile(trace, 'utf8'), before);
    const readiness = readResult(invoke(original, 'claim_preflight.py', [
      '--capabilities', capabilities, '--checks', join(checks, '..'), 'status',
    ])).acquisitions[0];
    assert.equal(readiness.campaign.collector_repairs[0].collector_sha256, sha(bad));
    assert.equal(readiness.campaign.collector_repairs[0].retained_captures, format === 'json' ? 1 : 2);

    let replaces = sha(bad);
    if (format === 'csv') {
      const rewrite = readResult(invoke(original, 'experiment_campaign.py', [
        ...args, versions.changed, '--replaces-collector', replaces,
      ], env));
      assert.equal(rewrite.unresolved.one, 'collector-changed-observation');
      assert.equal(await readFile(trace, 'utf8'), before);
      replaces = sha(changed);
    }
    const repaired = readResult(invoke(continued, 'experiment_campaign.py', [
      ...args, versions.good, '--replaces-collector', replaces, '--retained', original,
    ], env));
    assert.deepEqual(repaired.completed_trial_ids, ['one', 'two']);
    assert.equal(repaired.collector_sha256, sha(good));
    assert.equal(repaired.measurements[0].observed_value, 6);
    assert.equal(await readFile(trace, 'utf8'), 'one\ntwo\n');

    const evidence = join(continued, 'evidence');
    const originalEvidence = join(original, 'evidence');
    for (const entry of await readdir(originalEvidence, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = join(entry.parentPath, entry.name);
      const target = join(evidence, relative(originalEvidence, source));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target, constants.COPYFILE_EXCL);
    }
    await writeFile(join(continued, 'experiment-protocol.json'), protocolText);
    await mkdir(join(evidence, 'runs'));
    const record = JSON.parse(await readFile(join(evidence, 'campaigns/comparison/one/raw.json')));
    const observation = `evidence/campaigns/comparison/one/${record.attempt}/output/result.${format}`;
    const receipt = { run_id: 'comparison', experiment_id: 'comparison', origin: 'testbed', status: 'completed',
      started_at: record.started_at, finished_at: new Date().toISOString(), command: 'Run the paired workload.',
      testbed: 'Offline fixture', protocol_sha256: digest, collector_sha256: sha(good),
      comparable_claim_ids: ['claim'], observations: [{ path: observation, sha256: record.raw_sha256[`result.${format}`] }] };
    await json(join(evidence, 'runs/comparison.json'), receipt);
    const bundle = { paper: { sha256: paper }, claims: [{ id: 'claim', outcome: 'reproduced' }],
      runs: [{ id: 'comparison', experiment_id: 'comparison', artifact_sha256: sha(JSON.stringify(receipt)), started_at: receipt.started_at,
        measurements: [{ ...repaired.measurements[0], paper_value: 6 }] }] };
    const path = join(continued, 'assessment.json');
    await json(path, bundle);
    const verify = () => invoke(continued, 'check_experiment_evidence.py', ['--require-protocol', path]);
    assert.equal(verify().status, 0, verify().stderr);
    await writeFile(join(evidence, 'campaigns/comparison/collectors', sha(good), 'run.sh'), changed);
    assert.match(verify().stderr, /versioned implementation receipt/);
  });
});
