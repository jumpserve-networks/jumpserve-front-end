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
if (args.includes('--version')) console.log('codex-cli 0.171.0');
if (args[0] === 'inspect') {
  const calls = fs.readFileSync(journal, 'utf8').trim().split('\\n').map(JSON.parse);
  const executor = calls.find(call => call[0] === 'run' && call.includes('exec-server'));
  console.log(JSON.stringify({ [executor[executor.indexOf('--network') + 1]]: { IPAddress: '172.19.0.2' } }));
}
if (args[0] === 'start' && !fs.readFileSync(0, 'utf8').includes('Experiment commands have no internet access')) process.exit(1);
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = directory + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const worker = createContainerWorkers({ image: 'fixture', snapshot: directory, workflowFiles: { generator: 'guidance.md' },
    timeoutMs: 15_000, chatgptAuthDirectory: auth, offlineExperiments: true, kvmGroup: 107 });
  const authorArtifacts = join(directory, 'author-artifacts');
  await worker.generate({ paper: join(directory, 'paper.pdf'), output, paperSha256: 'a'.repeat(64), guidance: {}, authorArtifacts });

  const calls = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
  const network = calls.find(call => call[0] === 'network' && call[1] === 'create');
  assert.ok(network.includes('--internal'));
  const isolated = network.at(-1);
  const executor = calls.find(call => call[0] === 'run' && call.includes('exec-server'));
  const client = calls.find(call => call[0] === 'create');
  const attach = calls.find(call => call[0] === 'network' && call[1] === 'connect');
  const start = calls.find(call => call[0] === 'start');
  assert.equal(executor[executor.indexOf('--network') + 1], isolated);
  assert.equal(client[client.indexOf('--network') + 1], 'bridge');
  assert.ok(client.includes('CODEX_EXEC_SERVER_URL=ws://172.19.0.2:8745'));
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
});
