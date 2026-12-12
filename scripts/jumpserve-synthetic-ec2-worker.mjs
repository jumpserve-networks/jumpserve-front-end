import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createContainerWorkers, inspectBatchImage } from './lib/jumpserve-synthetic-containers.mjs';
import { batchCasePaths, requireReviewPreflight } from './lib/jumpserve-synthetic-worker-inputs.mjs';
import { primaryInventoryFile, readPrimaryClaimFile } from './lib/jumpserve-primary-claim-file.mjs';

const authVolume = '/mnt/jumpserve-codex';

async function withPrimaryClaimInventory(output, onActivity, run) {
  const controller = new AbortController();
  const forward = async () => {
    const inventory = await readPrimaryClaimFile(join(output, primaryInventoryFile)).catch(() => null);
    if (!Array.isArray(inventory) || !inventory.length) return false;
    onActivity({ kind: 'primary_claim_inventory', inventory });
    return true;
  };
  const watch = (async () => {
    while (!controller.signal.aborted) {
      if (await forward()) return true;
      await delay(1_000, undefined, { signal: controller.signal }).catch(() => {});
    }
    return false;
  })();
  try {
    return await run();
  } finally {
    controller.abort();
    if (!await watch) await forward();
  }
}

async function main() {
  const [mode, workdir] = process.argv.slice(2);
  const serve = mode === '--serve';
  const chatgpt = mode === '--chatgpt-volume';
  if (mode && !chatgpt && (!serve || !/^\/(?:private\/)?tmp\/jumpserve-codex-[a-z0-9_]+$/.test(workdir ?? ''))) {
    throw new Error('Invalid EC2 executor working directory.');
  }
  if (chatgpt && spawnSync('mountpoint', ['--quiet', authVolume], { timeout: 5_000 }).status !== 0) {
    throw new Error('Mount the dedicated Codex credential volume before starting the EC2 stage.');
  }
  const apiKey = mode ? undefined : readFileSync(0, 'utf8').trim();
  if (!mode && !apiKey) throw new Error('The stage requires a scoped Codex API key.');
  const job = JSON.parse(await readFile('job.json', 'utf8'));
  if (job.offlineExperiments === true && (!chatgpt || job.role !== 'generator' || job.terminal)) {
    throw new Error('Uploaded papers require an isolated Generator and a separate signed-in Codex client.');
  }
  if (job.primaryClaimTracking && !job.offlineExperiments) {
    throw new Error('Primary claim tracking requires an isolated uploaded assessment.');
  }
  const review = batchCasePaths(join(process.cwd(), 'case'));
  const onActivity = chatgpt ? event => console.log(JSON.stringify({ ...event, at: new Date().toISOString() })) : undefined;
  const onTerminal = chatgpt && job.terminal === true ? line => process.stdout.write(line + '\n') : undefined;
  const workers = createContainerWorkers({ image: inspectBatchImage('jumpserve-batch'), snapshot: join(process.cwd(), 'skills'),
    workflowFiles: job.workflowFiles, timeoutMs: job.timeoutMs, apiKey,
    offlineExperiments: job.offlineExperiments === true,
    chatgptAuthDirectory: chatgpt ? join(authVolume, 'session') : undefined, model: job.model, onActivity, onTerminal });

  let input;
  if (job.role === 'generator') {
    const paperSha256 = createHash('sha256').update(await readFile(review.paper)).digest('hex');
    if (paperSha256 !== job.paperSha256) throw new Error('The EC2 Generator PDF does not match the staged paper.');
    input = { paper: review.paper, output: review.artifactDirectory, paperSha256, guidance: job.guidance };
    input.primaryClaimTracking = job.primaryClaimTracking === true;
    if (job.authorArtifacts === true) {
      if (!job.offlineExperiments) throw new Error('Author artifacts require an isolated Generator worker.');
      const { verifyAuthorArtifacts } = await import('./lib/jumpserve-author-artifacts.mjs');
      input.authorArtifacts = join(review.caseDirectory, 'author-artifacts');
      await verifyAuthorArtifacts(input.authorArtifacts, paperSha256);
    }
    if (job.assessmentMaterials === true) {
      if (!job.offlineExperiments) throw new Error('Supporting materials require an isolated Generator worker.');
      input.assessmentMaterials = join(review.caseDirectory, 'assessment-materials');
      input.followUp = job.followUp === true;
    }
  } else if (job.role === 'verifier') {
    input = { ...review, guidance: job.guidance, rubric: job.rubric };
    onActivity?.({ kind: 'review_preflight' });
    const checked = requireReviewPreflight(await workers.preflight(input), job.expected);
    await writeFile(join(review.caseDirectory, 'preflight.json'), JSON.stringify(checked), { flag: 'wx', mode: 0o600 });
  } else {
    throw new Error('Unknown EC2 batch worker role.');
  }
  if (serve) {
    console.log(JSON.stringify(await workers.serve({ ...input, role: job.role }, workdir)));
  } else if (job.offlineExperiments) {
    const heartbeat = () => onActivity({ kind: 'worker_heartbeat' });
    heartbeat();
    const timer = setInterval(heartbeat, 30_000).unref();
    try {
      if (job.primaryClaimTracking) await withPrimaryClaimInventory(input.output, onActivity, () => workers.generate(input));
      else await workers.generate(input);
    } finally {
      clearInterval(timer);
    }
  } else if (job.role === 'generator') {
    await workers.generate(input);
  } else {
    await workers.verify(input);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'The EC2 stage failed.');
  process.exitCode = 1;
});
