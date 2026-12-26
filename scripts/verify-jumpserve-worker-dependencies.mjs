import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContainerWorkers, inspectBatchImage } from './lib/jumpserve-synthetic-containers.mjs';
import { BATCH_SKILLS } from './lib/jumpserve-synthetic-worker-inputs.mjs';

const [imageName, repository, revision] = process.argv.slice(2);
if (!imageName || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[a-f0-9]{40}$/.test(revision)) {
  throw new Error('Usage: node scripts/verify-jumpserve-worker-dependencies.mjs IMAGE GITHUB_REPOSITORY COMMIT_SHA');
}

const directory = await mkdtemp(join(tmpdir(), 'jumpserve-dependency-probe-'));
try {
  const output = join(directory, 'output');
  const paper = join(directory, 'placeholder.pdf');
  await mkdir(join(directory, BATCH_SKILLS.generator), { recursive: true });
  await mkdir(output);
  await writeFile(paper, '');
  const workers = createContainerWorkers({
    image: inspectBatchImage(imageName), snapshot: directory, timeoutMs: 180_000, offlineExperiments: true,
  });
  const manifest = await workers.probeHostedDependencies({ paper, output }, repository, revision);
  if (manifest.repositories?.[0]?.revision !== revision) throw new Error('The staged commit differs from the requested commit.');
  for (const [index, entry] of manifest.repositories.entries()) {
    const archive = createReadStream(join(output, 'staged-source', `source-${index}.tar.gz`));
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of archive) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    if (!bytes || bytes !== entry.byte_count || hash.digest('hex') !== entry.sha256) {
      throw new Error('A staged source archive did not match its receipt.');
    }
  }
  console.log(JSON.stringify(manifest));
} finally {
  await rm(directory, { recursive: true, force: true });
}
