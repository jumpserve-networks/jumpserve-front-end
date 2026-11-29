import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPaperSha256 } from '../lib/local-assessment-source.ts';
import { isResearchId } from '../lib/research-experiment-queue.ts';
import { PAPER_UPLOAD_MAX_BYTES } from '../lib/research-paper-upload.ts';
import { privateResultsClient } from './jumpserve-assessment.mjs';
import { readCheckedGeneratorArtifact, sha256, stageBatchGuidance } from './lib/jumpserve-synthetic-batch.mjs';
import { createEc2Workers, inspectEc2Batch } from './lib/jumpserve-synthetic-ec2.mjs';
import { batchCasePaths } from './lib/jumpserve-synthetic-worker-inputs.mjs';

const skillsDirectory = fileURLToPath(new URL('../skills/', import.meta.url));
const timeoutMs = 65 * 60_000;

function workerSettings(env) {
  const workerAuthVolume = (env.JUMPSERVE_WORKER_AUTH_VOLUMES || env.JUMPSERVE_WORKER_AUTH_VOLUME || '').split(',')[0].trim();
  const workerZone = env.JUMPSERVE_WORKER_ZONE;
  const workerSubnet = env.JUMPSERVE_WORKER_SUBNET_ID;
  const workerSecurityGroup = env.JUMPSERVE_WORKER_SECURITY_GROUP_ID;
  if (!/^vol-[a-f0-9]{17}$/.test(workerAuthVolume) || !/^us-east-1[a-z]$/.test(workerZone ?? '') ||
      !/^subnet-[a-f0-9]{17}$/.test(workerSubnet ?? '') || !/^sg-[a-f0-9]{17}$/.test(workerSecurityGroup ?? '')) {
    throw new Error('The uploaded-assessment runner requires a signed-in volume and a dedicated worker subnet.');
  }
  return { profile: 'jumpserve-experiment', region: 'us-east-1', instanceProfile: 'JumpServeExperimentWorkload-SSM',
    instanceType: 't3.medium', workerAuthVolume, workerZone, workerSubnet, workerSecurityGroup };
}

async function downloadPaper(source, signal) {
  const url = new URL(source.download_url);
  if (url.protocol !== 'https:' || url.username || url.password ||
      !url.pathname.startsWith('/storage/v1/object/sign/research-paper-uploads/local-assessment-sources/')) {
    throw new Error('The coordinator did not receive a private PDF download ticket.');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!response.ok || !response.body) throw new Error('The coordinator could not download the PDF.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > source.byte_count) throw new Error('The downloaded PDF exceeds its verified size.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (size !== source.byte_count || sha256(bytes) !== source.sha256) throw new Error('The downloaded PDF did not match the upload.');
  return bytes;
}

async function main() {
  const key = process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY;
  if (!isPaperSha256(key)) throw new Error('Configure the uploaded-assessment coordinator key.');
  // Keep the service credential out of worker and Docker subprocess environments.
  delete process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY;
  const settings = workerSettings(process.env);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const { signal } = controller;
  const lease = randomUUID();
  const results = privateResultsClient();
  const job = await results.claimUploadedAssessment(lease, key);
  if (job === null) return;
  const source = job?.source;
  const assessmentId = source?.assessment_id;
  if (!isResearchId(assessmentId)) throw new Error('Invalid uploaded-assessment claim.');
  try {
    signal.throwIfAborted();
    if (!isPaperSha256(source.sha256) || !Number.isSafeInteger(source.byte_count) ||
        source.byte_count < 1 || source.byte_count > PAPER_UPLOAD_MAX_BYTES) {
      throw new Error('The claimed PDF identity is invalid.');
    }
    const bytes = await downloadPaper(source, signal);
    const runs = join(process.env.JUMPSERVE_RUNS_DIRECTORY || join(homedir(), 'jumpserve-runs'), 'uploaded-assessments');
    await mkdir(runs, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(runs, `${assessmentId}-`));
    const paths = batchCasePaths(directory);
    await mkdir(paths.artifactDirectory, { mode: 0o700 });
    await writeFile(paths.paper, bytes, { flag: 'wx', mode: 0o600 });
    const snapshot = join(directory, 'skills');
    await mkdir(snapshot, { mode: 0o700 });
    const { guidance, workflowFiles } = await stageBatchGuidance({ skillsDirectory, snapshot,
      published: { generator: job.guidance }, roles: ['generator'] });
    const { version_number: versionNumber, ...pinned } = guidance.generator;
    inspectEc2Batch(settings);
    console.log(`Starting uploaded assessment ${assessmentId} with Generator v${versionNumber}.`);
    await createEc2Workers({ settings, snapshot, workflowFiles, timeoutMs, model: null, offlineExperiments: true })
      .generate({ paper: paths.paper, paperSha256: source.sha256, output: paths.artifactDirectory,
        guidance: pinned, assessmentId, signal });
    const artifact = await readCheckedGeneratorArtifact({ paperSha256: source.sha256 }, paths, pinned);
    await results.finishUploadedAssessment(assessmentId, lease, JSON.parse(artifact), key);
    console.log(`Saved uploaded assessment ${assessmentId}.`);
  } catch (error) {
    await results.failUploadedAssessment(assessmentId, lease, key).catch(() => {});
    throw error;
  }
}

main().catch(() => {
  // Keep signed URLs, paper text, and worker output out of the coordinator journal.
  console.error('The uploaded-assessment coordinator could not complete its work.');
  process.exitCode = 1;
});
