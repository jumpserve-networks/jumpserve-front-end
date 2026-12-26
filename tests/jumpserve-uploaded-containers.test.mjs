import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContainerWorkers } from '../scripts/lib/jumpserve-synthetic-containers.mjs';

test('Docker 25 creates and connects the authenticated client before starting it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-docker25-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const auth = join(await realpath(directory), 'auth');
  const output = join(directory, 'generator');
  await mkdir(auth, { mode: 0o700 });
  await writeFile(join(auth, 'auth.json'), '{}', { mode: 0o600 });
  await mkdir(output);
  const journal = join(directory, 'docker.jsonl');
  await writeFile(join(directory, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const journal = ${JSON.stringify(journal)};
fs.appendFileSync(journal, JSON.stringify(args) + '\\n');
if (args.filter(arg => arg === '--network').length > 1) process.exit(125);
if (process.env.FIXTURE_DEPENDENCIES_UNAVAILABLE && args.includes('/usr/local/lib/jumpserve-dependency-mirror.mjs')) process.exit(1);
if (args.includes('--version')) console.log('codex-cli 0.171.0');
if (args[0] === 'logs') console.error('Error [ERR_MODULE_NOT_FOUND]: private path');
if (args[0] === 'inspect') {
  if (args[2].includes('State.Status')) {
    console.log('exited exit=1');
    process.exit(0);
  }
  const calls = fs.readFileSync(journal, 'utf8').trim().split('\\n').map(JSON.parse);
  const network = calls.findLast(call => call[0] === 'network' && call[1] === 'create').at(-1);
  const address = args.at(-1).endsWith('-dependencies') ? '172.19.0.3' : '172.19.0.2';
  console.log(JSON.stringify({ [network]: { IPAddress: address } }));
}
if (args[0] === 'start' && args.includes('--attach')) {
  const prompt = fs.readFileSync(0, 'utf8');
  const expected = process.env.FIXTURE_DEPENDENCIES_UNAVAILABLE ? 'Public dependency staging is unavailable' : 'jumpserve-dependencies github for public GitHub repositories and pinned submodules';
  if (!prompt.includes(expected)) process.exit(1);
}
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = directory + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const activity = [];
  const worker = createContainerWorkers({ image: 'fixture', snapshot: directory, workflowFiles: { generator: 'guidance.md' },
    timeoutMs: 15_000, chatgptAuthDirectory: auth, offlineExperiments: true, kvmGroup: 107,
    onActivity: event => activity.push(event) });
  const authorArtifacts = join(directory, 'author-artifacts');
  await worker.generate({ paper: join(directory, 'paper.pdf'), output, paperSha256: 'a'.repeat(64), guidance: {}, authorArtifacts });

  const calls = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
  const network = calls.find(call => call[0] === 'network' && call[1] === 'create');
  assert.ok(network.includes('--internal'));
  const isolated = network.at(-1);
  const executor = calls.find(call => call[0] === 'run' && call.includes('exec-server'));
  const mirror = calls.find(call => call[0] === 'create' && call.includes('/usr/local/lib/jumpserve-dependency-mirror.mjs'));
  const client = calls.find(call => call[0] === 'create' && call !== mirror);
  const clientName = client[client.indexOf('--name') + 1];
  const mirrorName = mirror[mirror.indexOf('--name') + 1];
  const attach = calls.find(call => call[0] === 'network' && call[1] === 'connect' && call.at(-1) === clientName);
  const mirrorAttach = calls.find(call => call[0] === 'network' && call[1] === 'connect' && call.at(-1) === mirrorName);
  const start = calls.find(call => call[0] === 'start' && call.at(-1) === clientName);
  assert.deepEqual(mirrorAttach, ['network', 'connect', isolated, mirrorName]);
  assert.ok(calls.indexOf(mirror) < calls.indexOf(mirrorAttach));
  assert.ok(calls.indexOf(mirrorAttach) < calls.findIndex(call => call[0] === 'start' && call.at(-1) === mirrorName));
  assert.ok(mirror.includes('--read-only'));
  assert.ok(!mirror.includes('--rm'));
  assert.ok(!mirror.includes('--mount') && !mirror.includes('--env') && !mirror.includes('--publish'));
  assert.equal(executor[executor.indexOf('--network') + 1], isolated);
  assert.equal(client[client.indexOf('--network') + 1], 'bridge');
  assert.ok(client.includes('CODEX_EXEC_SERVER_URL=ws://172.19.0.2:8745'));
  assert.ok(client.includes('shell_environment_policy.set.JUMPSERVE_DEPENDENCY_MIRROR="http://172.19.0.3:8747"'));
  assert.ok(client.some(arg => arg.includes('/codex-credentials')));
  assert.ok(!executor.some(arg => arg.includes('/codex-credentials')));
  assert.ok(executor.includes('/dev/kvm:/dev/kvm:rw'));
  assert.equal(executor[executor.indexOf('--group-add') + 1], '107');
  assert.ok(!client.some(arg => arg.includes('/dev/kvm')));
  assert.ok(!client.some(arg => arg.includes('/paper.pdf')));
  assert.ok(executor.includes(`type=bind,source=${authorArtifacts},destination=/author-artifacts,readonly`));
  assert.ok(!client.some(arg => arg.includes('/author-artifacts')));
  const name = client[client.indexOf('--name') + 1];
  assert.deepEqual(attach, ['network', 'connect', isolated, name]);
  assert.deepEqual(start, ['start', '--attach', '--interactive', name]);
  assert.ok(calls.indexOf(client) < calls.indexOf(attach));
  assert.ok(calls.indexOf(attach) < calls.indexOf(start));
  assert.ok(calls.some(call => call[0] === 'network' && call[1] === 'rm' && call[2] === isolated));

  const limitedOutput = join(directory, 'no-mirror', 'generator');
  await mkdir(limitedOutput, { recursive: true });
  const warn = t.mock.method(console, 'warn', () => {});
  process.env.FIXTURE_DEPENDENCIES_UNAVAILABLE = '1';
  try {
    await worker.generate({ paper: join(directory, 'paper.pdf'), output: limitedOutput, paperSha256: 'a'.repeat(64), guidance: {},
      durableCheckpoint: join(directory, 'hosted-checkpoint') });
  } finally {
    delete process.env.FIXTURE_DEPENDENCIES_UNAVAILABLE;
  }
  const limited = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse).slice(calls.length);
  assert.ok(limited.some(call => call[0] === 'start' && call.includes('--attach')));
  assert.ok(!limited.some(call => call.some(arg => arg.includes('shell_environment_policy.set.JUMPSERVE_DEPENDENCY_MIRROR'))));
  const failedMirror = limited.find(call => call.includes('/usr/local/lib/jumpserve-dependency-mirror.mjs'));
  const failedMirrorName = failedMirror[failedMirror.indexOf('--name') + 1];
  const logs = limited.findIndex(call => call[0] === 'logs' && call.at(-1) === failedMirrorName);
  const cleanup = limited.findIndex(call => call[0] === 'rm' && call.at(-1) === failedMirrorName);
  assert.ok(logs >= 0 && logs < cleanup);
  const [diagnostic] = warn.mock.calls[0].arguments;
  assert.match(diagnostic, /exited exit=1.*ERR_MODULE_NOT_FOUND/);
  assert.doesNotMatch(diagnostic, /private path/);
  assert.ok((await readFile(join(directory, 'hosted-dependency-staging.log'), 'utf8')).includes(diagnostic));
  assert.deepEqual(activity.map(event => event.kind), ['codex_started', 'dependency_staging_unavailable', 'codex_started']);
});
