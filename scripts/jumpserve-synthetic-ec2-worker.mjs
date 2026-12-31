import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createContainerWorkers, inspectBatchImage } from './lib/jumpserve-synthetic-containers.mjs';
import { batchCasePaths, requireReviewPreflight } from './lib/jumpserve-synthetic-worker-inputs.mjs';
const authVolume = '/mnt/jumpserve-codex';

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
  let kvmGroup;
  if (job.acceleratedTestbed === true) {
    if (!job.offlineExperiments) throw new Error('Accelerated testbeds require an isolated assessment executor.');
    const device = statSync('/dev/kvm');
    if (!device.isCharacterDevice() || (device.mode & 0o007)) throw new Error('The worker KVM device must be private.');
    kvmGroup = device.gid;
  }
  const review = batchCasePaths(join(process.cwd(), 'case'));
  const onActivity = chatgpt ? event => console.log(JSON.stringify({ ...event, at: new Date().toISOString() })) : undefined;
  const onTerminal = chatgpt && job.terminal === true ? line => process.stdout.write(line + '\n') : undefined;
  const workers = createContainerWorkers({ image: inspectBatchImage('jumpserve-batch'), snapshot: join(process.cwd(), 'skills'),
    workflowFiles: job.workflowFiles, timeoutMs: job.timeoutMs, apiKey,
    offlineExperiments: job.offlineExperiments === true, kvmGroup,
    chatgptAuthDirectory: chatgpt ? join(authVolume, 'session') : undefined, model: job.model,
    persistentGenerator: chatgpt && job.offlineExperiments === true && job.persistentGenerator === true, onActivity, onTerminal });

  let input;
  if (job.role === 'generator') {
    const paperSha256 = createHash('sha256').update(await readFile(review.paper)).digest('hex');
    if (paperSha256 !== job.paperSha256) throw new Error('The EC2 Generator PDF does not match the staged paper.');
    input = { paper: review.paper, output: review.artifactDirectory, paperSha256, guidance: job.guidance };
    input.primaryClaimTracking = job.primaryClaimTracking === true;
    if (job.durableCheckpoints) {
      if (!input.primaryClaimTracking || !Number.isSafeInteger(job.assessmentDeadline)) {
        throw new Error('Durable checkpoints require a fixed assessment deadline and claim tracking.');
      }
      input.checkpointControl = join(review.caseDirectory, 'checkpoint-control');
      input.wizardEnabled = job.wizardEnabled === true;
      if (job.wizardStep !== undefined) {
        if (!input.wizardEnabled || ![2, 3, 4].includes(job.wizardStep)) {
          throw new Error('The uploaded assessment phase is invalid.');
        }
        input.wizardStep = job.wizardStep;
      }
      input.durableCheckpoint = join(review.caseDirectory, 'hosted-checkpoint');
      input.assessmentDeadline = job.assessmentDeadline;
      if (job.extensionBudget !== undefined) {
        if (!Number.isSafeInteger(job.extensionBudget) || job.extensionBudget < 2 || job.extensionBudget > 2880) {
          throw new Error('The approved experiment time is invalid.');
        }
        input.extensionBudget = job.extensionBudget;
      }
      if (input.wizardStep === undefined || input.wizardStep === 4) input.hostedAwsExchange = join(review.caseDirectory, 'hosted-aws');
    }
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
      if (job.primaryClaimTracking) {
        await import('./scripts/lib/register-typescript.mjs');
        const { runHostedAssessmentHandoff, runHostedPreparation } = await import('./scripts/lib/jumpserve-hosted-assessment-handoff.mjs');
        const evidenceChecker = join(process.cwd(), 'skills', 'jumpserve-paper-assessment', 'scripts', 'check_experiment_evidence.py');
        if (input.wizardStep === 2 || input.wizardStep === 3) {
          await runHostedPreparation({ input, workers, evidenceChecker });
        } else {
          await runHostedAssessmentHandoff({ input: { ...input, requireLauncherQualification: true }, workers,
            evidenceChecker, timeoutMs: job.timeoutMs, onActivity });
        }
        if (input.extensionBudget) {
          await writeFile(join(review.caseDirectory, 'hosted-extension-complete.json'),
            JSON.stringify({ budget: input.extensionBudget }), { mode: 0o600, flush: true });
        }
      } else {
        await workers.generate(input);
      }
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
