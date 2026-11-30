import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stageAuthorArtifacts, verifyAuthorArtifacts } from '../scripts/lib/jumpserve-author-artifacts.mjs';

const paper = 'a'.repeat(64);
const data = Buffer.from('{"observations":3}\n');
const entry = {
  file: 'counts.json',
  sha256: createHash('sha256').update(data).digest('hex'),
  byte_count: data.length,
  source: 'https://example.com/studies/counts.json',
  revision: 'published archive v1',
};

async function fixture(t, files = [entry]) {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-author-artifacts-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const pack = join(directory, paper);
  await mkdir(pack);
  await writeFile(join(pack, 'manifest.json'), JSON.stringify({ version: 1, paper_sha256: paper, files }));
  await writeFile(join(pack, entry.file), data);
  return { directory, pack, destination: join(directory, 'staged') };
}

test('verified author data is staged only for the exact PDF and checked again on receipt', async t => {
  const { directory, destination } = await fixture(t);
  assert.equal(await stageAuthorArtifacts(directory, 'b'.repeat(64), destination), undefined);
  assert.equal(await stageAuthorArtifacts(directory, paper, destination), destination);
  assert.deepEqual(await readFile(join(destination, entry.file)), data);
  await verifyAuthorArtifacts(destination, paper);
  await writeFile(join(destination, entry.file), Buffer.alloc(data.length));
  await assert.rejects(verifyAuthorArtifacts(destination, paper), /do not match/);
});

test('invalid paths, URLs, duplicates and links are rejected before a pack can be mounted', async t => {
  for (const files of [[{ ...entry, file: '../counts.json' }], [{ ...entry, source: 'https://author.example/counts?token=private' }], [entry, entry]]) {
    const { directory, destination } = await fixture(t, files);
    await assert.rejects(stageAuthorArtifacts(directory, paper, destination), /manifest entry/);
  }
  const { directory, pack, destination } = await fixture(t);
  await rm(join(pack, entry.file));
  await symlink('manifest.json', join(pack, entry.file));
  await assert.rejects(stageAuthorArtifacts(directory, paper, destination), { code: 'ELOOP' });
});
