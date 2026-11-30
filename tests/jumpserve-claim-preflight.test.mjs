import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../skills/jumpserve-paper-assessment/scripts/claim_preflight.py', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');
const json = (path, data) => writeFile(path, JSON.stringify(data));

test('independent claim groups resume and share verified observations without changing the frozen plan', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-claim-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, 'approved');
  const checks = join(directory, 'evidence', 'preflight', 'current');
  await Promise.all([mkdir(archive), mkdir(checks, { recursive: true })]);
  const experiment = (id, claim) => ({ id, claim_ids: [claim], mode: 'adaptation', sources: ['PDF page 1'],
    conditions: [{ name: 'Setting', value: 'Paired', policy: 'fixed', basis: 'PDF page 1' }],
    procedure: 'Run the paired comparison', measurements: 'Record elapsed time', eligibility: 'Retain both arms',
    minimum_coverage: 'Two arms', decision_rule: 'Compare elapsed time', stopping_rule: 'One pair', scope: 'Local' });
  const artifact = { file: 'input.json', source: 'https://example.com/research/input.json', revision: 'published v1' };
  const plan = { version: 'jumpserve-experiment-protocol-v1', paper_sha256: 'a'.repeat(64),
    frozen_at: '2026-05-31T00:00:00Z',
    experiments: [experiment('first', 'c1'), experiment('second', 'c2'), experiment('lab', 'c3')],
    acquisitions: [
      { id: 'replay', experiment_ids: ['first', 'second'], requires: [{ kind: 'artifact', ...artifact }] },
      { id: 'live', experiment_ids: ['lab'], requires: [{ kind: 'check', id: 'env', description: 'Ensure local testbed is ready.' }] },
    ] };
  const file = join(directory, 'experiment-protocol.json');
  await json(file, plan);
  const frozen = sha(await readFile(file));
  const run = (...args) => spawnSync('python3', ['-B', helper, '--expected-sha256', frozen,
    '--artifacts', archive, '--checks', checks, ...args], { cwd: directory, encoding: 'utf8' });
  const checked = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const states = () => checked('status').acquisitions.map(row => row.state);
  assert.deepEqual(states(), ['blocked', 'blocked']);
  assert.deepEqual(checked('status').acquisitions[0].blockers[0].requirement,
    { kind: 'artifact', ...artifact });

  const probe = 'probe passed';
  await writeFile(join(checks, 'probe.txt'), probe);
  await json(join(checks, 'env.json'), { id: 'env', protocol_sha256: 'b'.repeat(64), status: 'passed',
    observation: { path: 'evidence/preflight/current/probe.txt', sha256: sha(probe) } });
  assert.deepEqual(states(), ['blocked', 'blocked']);
  await json(join(checks, 'env.json'), { id: 'env', protocol_sha256: frozen, status: 'passed',
    observation: { path: 'evidence/preflight/current/probe.txt', sha256: sha(probe) } });
  assert.deepEqual(states(), ['blocked', 'ready']);
  assert.equal(run('record', 'live', 'evidence/preflight/current/probe.txt').status, 1);
  await writeFile(join(directory, 'evidence', 'live.json'), '{"measured":true}');
  checked('record', 'live', 'evidence/live.json');

  const data = '{"rows":3}';
  await json(join(archive, 'manifest.json'), { version: 1, paper_sha256: plan.paper_sha256,
    files: [{ ...artifact, sha256: sha(data), byte_count: data.length }] });
  await writeFile(join(archive, artifact.file), data.replace('3', '4'));
  assert.deepEqual(states(), ['blocked', 'recorded']);
  await writeFile(join(archive, artifact.file), data);
  const { acquisitions } = checked('status');
  assert.equal(acquisitions[0].state, 'ready');
  assert.deepEqual(acquisitions[0].claim_ids, ['c1', 'c2']);
  await writeFile(join(directory, 'evidence', 'archive.json'), '{"rows":3,"verified":true}');
  const saved = checked('record', 'replay', 'evidence/archive.json');
  assert.deepEqual(checked('record', 'replay', 'evidence/archive.json'), saved);
  assert.equal(run('record', 'replay', 'evidence/live.json').status, 1);
  assert.deepEqual(states(), ['recorded', 'recorded']);
  await writeFile(join(directory, 'evidence', 'live.json'), '{"changed":true}');
  assert.deepEqual(states(), ['recorded', 'blocked']);
  await json(file, { ...plan, frozen_at: '2026-05-31T01:00:00Z' });
  assert.match(run('status').stderr, /frozen SHA-256/);
});
