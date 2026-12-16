import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ASSESSMENT_MATERIALS_BUCKET, assertMaterialsTarget, parseMaterialFile } from '../lib/assessment-materials.ts';
import { parsePrimaryClaimInventory, preparePrimaryClaimCoverage, summarizePrimaryClaimCoverage } from '../lib/assessment-primary-claims.ts';
import { canonicalJson } from '../lib/jumpserve-assessment-bundle.ts';
import { isExperimentMinutes, isPaperSha256, isUploadedAssessmentActivityKind, isWorkerTelemetryTimestamp } from '../lib/local-assessment-source.ts';
import { isResearchId } from '../lib/research-experiment-queue.ts';
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from '../lib/research-paper-upload.ts';
import { privateResultsClient } from './jumpserve-assessment.mjs';
import { readCheckedGeneratorArtifact, sha256, stageBatchGuidance } from './lib/jumpserve-synthetic-batch.mjs';
import { createEc2Workers, inspectEc2Batch } from './lib/jumpserve-synthetic-ec2.mjs';
import { batchCasePaths } from './lib/jumpserve-synthetic-worker-inputs.mjs';
import { stageAuthorArtifacts } from './lib/jumpserve-author-artifacts.mjs';
import { primaryCoverageFile, primaryInventoryFile, readPrimaryClaimFile } from './lib/jumpserve-primary-claim-file.mjs';
import { hostedFinalizationFile, prepareTimedHostedAssessment } from './lib/jumpserve-hosted-assessment-handoff.mjs';
import { finalizeRetainedUploadedAssessment, validateRetainedUploadedAssessment } from './lib/jumpserve-uploaded-assessment-recovery.mjs';
import { archiveAssessmentChatEvidence } from './lib/jumpserve-chat-evidence.mjs';

const skillsDirectory = fileURLToPath(new URL('../skills/', import.meta.url));
const runs = join(process.env.JUMPSERVE_RUNS_DIRECTORY || join(homedir(), 'jumpserve-runs'), 'uploaded-assessments');
const evidenceCheckerPath = directory => join(directory, 'jumpserve-paper-assessment', 'scripts', 'check_experiment_evidence.py');
const workerMilestones = {
  environment_building: 'preparing_worker',
  codex_started: 'generating',
  results_collecting: 'collecting',
};

async function workerActivityLines(filename, limit) {
  const file = await open(filename, 'r');
  try {
    const { size } = await file.stat();
    const offset = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    // Ignore incomplete lines at the edges of the bounded read.
    lines.pop();
    if (offset) lines.shift();
    return lines;
  } finally {
    await file.close();
  }
}

export async function readWorkerProgress(filename) {
  const stages = new Set();
  let worker_heartbeat_at = null;
  let latest_activity = null;
  for (const line of await workerActivityLines(filename, 32_768)) {
    try {
      const { kind, at } = JSON.parse(line);
      if (typeof kind === 'string' && Object.hasOwn(workerMilestones, kind)) stages.add(workerMilestones[kind]);
      if (!isWorkerTelemetryTimestamp(at)) continue;
      if (kind === 'worker_heartbeat' && (!worker_heartbeat_at || Date.parse(at) > Date.parse(worker_heartbeat_at))) {
        worker_heartbeat_at = at;
      }
      if (isUploadedAssessmentActivityKind(kind) && (!latest_activity || Date.parse(at) >= Date.parse(latest_activity.at))) {
        latest_activity = { kind, at };
      }
    } catch { /* Invalid lines do not carry progress. */ }
  }
  return { stages: [...stages], worker_heartbeat_at, latest_activity };
}

export async function readWorkerPrimaryClaims(filename) {
  for (const line of await workerActivityLines(filename, 512_000)) {
    // Only the worker host emits this frame. Model stdout is reduced to fixed activity events.
    if (line.startsWith('{"kind":"primary_claim_inventory",')) return parsePrimaryClaimInventory(JSON.parse(line).inventory);
  }
  return null;
}

async function withWorkerProgress(filename, { report, saveInventory, saveTelemetry }, run) {
  const monitor = new AbortController();
  let inventory;
  let recorded = false;
  let reportedHeartbeat = 0;
  let reportedActivity = 0;
  const read = async () => {
    const progress = await readWorkerProgress(filename).catch(() => null);
    for (const stage of progress?.stages ?? []) report(stage);
    if (!recorded) {
      inventory ??= await readWorkerPrimaryClaims(filename).catch(() => null);
      if (inventory) recorded = await saveInventory(inventory).then(() => true, () => false);
    }
    if (!progress) return;
    const heartbeatAt = Date.parse(progress.worker_heartbeat_at);
    const activityAt = Date.parse(progress.latest_activity?.at);
    const worker_heartbeat_at = heartbeatAt > reportedHeartbeat ? progress.worker_heartbeat_at : null;
    const latest_activity = activityAt > reportedActivity ? progress.latest_activity : null;
    if ((worker_heartbeat_at || latest_activity) &&
        await saveTelemetry({ worker_heartbeat_at, latest_activity }).catch(() => false)) {
      if (worker_heartbeat_at) reportedHeartbeat = heartbeatAt;
      if (latest_activity) reportedActivity = activityAt;
    }
  };
  const watch = (async () => {
    while (!monitor.signal.aborted) {
      await read();
      await delay(4_000, undefined, { signal: monitor.signal }).catch(() => {});
    }
  })();
  try {
    await run();
  } finally {
    monitor.abort();
    await watch;
    await read();
  }
  if (!recorded) throw new Error('The Generator did not save a valid primary claim checkpoint.');
  return inventory;
}

export function workerSettings(env) {
  const volumes = (env.JUMPSERVE_WORKER_AUTH_VOLUMES || env.JUMPSERVE_WORKER_AUTH_VOLUME || '')
    .split(',').map(volume => volume.trim()).filter(Boolean);
  const workerZone = env.JUMPSERVE_WORKER_ZONE;
  const workerSubnet = env.JUMPSERVE_WORKER_SUBNET_ID;
  const workerSecurityGroup = env.JUMPSERVE_WORKER_SECURITY_GROUP_ID;
  const testbed = env.JUMPSERVE_UPLOADED_ASSESSMENT_TESTBED || 'software';
  const persistentAssessmentId = env.JUMPSERVE_UPLOADED_ASSESSMENT_PERSISTENT_ID?.trim().toLowerCase() || undefined;
  if (persistentAssessmentId && !isResearchId(persistentAssessmentId)) {
    throw new Error('Use an assessment UUID for JUMPSERVE_UPLOADED_ASSESSMENT_PERSISTENT_ID.');
  }
  if (testbed !== 'software' && testbed !== 'accelerated') {
    throw new Error('Set JUMPSERVE_UPLOADED_ASSESSMENT_TESTBED to software or accelerated.');
  }
  if (!volumes.length || volumes.some(volume => !/^vol-[a-f0-9]{17}$/.test(volume)) ||
      new Set(volumes).size !== volumes.length || !/^us-east-1[a-z]$/.test(workerZone ?? '') ||
      !/^subnet-[a-f0-9]{17}$/.test(workerSubnet ?? '') || !/^sg-[a-f0-9]{17}$/.test(workerSecurityGroup ?? '')) {
    throw new Error('The uploaded-assessment runner requires distinct signed-in volumes and a dedicated worker subnet.');
  }
  return { volumes, persistentAssessmentId, settings: { profile: 'jumpserve-experiment', region: 'us-east-1',
    instanceProfile: 'JumpServeExperimentWorkload-SSM', instanceType: testbed === 'accelerated' ? 'c8i.large' : 't3.medium',
    workerZone, workerSubnet, workerSecurityGroup } };
}

export async function runUploadedAssessmentPool(volumes, { claim, run, signal,
  waitForWork = signal => delay(15_000, undefined, { signal }) }) {
  const active = new Map();
  const failed = new Set();
  try {
    while (!signal.aborted) {
      for (const volume of volumes) {
        if (signal.aborted) break;
        if (active.has(volume) || failed.has(volume)) continue;
        const lease = randomUUID();
        // Fetch only when a slot is free and stop probing at the first empty response.
        const job = await claim(lease);
        if (job === null) break;
        const task = run(job, lease, volume).catch(() => {
          // An unsuccessful worker may still be tearing down its volume attachment.
          failed.add(volume);
        }).finally(() => active.delete(volume));
        active.set(volume, task);
      }
      if (!active.size || signal.aborted) break;
      await waitForWork(signal);
    }
  } catch (error) {
    if (!signal.aborted || error?.name !== 'AbortError') throw error;
  } finally {
    await Promise.all(active.values());
  }
  return !signal.aborted && failed.size === 0;
}

async function downloadInput(source, pathPrefix, signal, origin) {
  const url = new URL(source.download_url);
  if (url.protocol !== 'https:' || url.username || url.password ||
      (origin && url.origin !== origin) || !url.pathname.startsWith(pathPrefix)) {
    throw new Error('The coordinator did not receive a valid private input download ticket.');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!response.ok || !response.body) throw new Error('The coordinator could not download an assessment input.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > source.byte_count) throw new Error('The downloaded input exceeds its verified size.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (size !== source.byte_count || sha256(bytes) !== source.sha256) throw new Error('The downloaded input did not match its recorded identity.');
  return bytes;
}

export async function stageAssessmentMaterials(materials, source, directory, signal) {
  if (!materials) return undefined;
  const { files, repository, clarification, target } = materials;
  if (!Array.isArray(files) || files.length > 2 || new Set(files.map(file => file.slot)).size !== files.length) {
    throw new Error('The assessment materials manifest is invalid.');
  }
  await mkdir(directory, { mode: 0o700 });
  const origin = new URL(source.download_url).origin;
  const manifestFiles = [];
  for (const item of files) {
    const file = parseMaterialFile(item);
    if (!file || !['file', 'archive'].includes(item.slot)) throw new Error('The assessment material is invalid.');
    const folder = join(directory, item.slot);
    const bytes = await downloadInput(item, `/storage/v1/object/sign/${ASSESSMENT_MATERIALS_BUCKET}/`, signal, origin);
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, file.name), bytes, { flag: 'wx', mode: 0o600 });
    manifestFiles.push({ ...file, path: `${item.slot}/${file.name}` });
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ repository, clarification, target, files: manifestFiles }),
    { flag: 'wx', mode: 0o600 });
  return directory;
}

async function runAssessment(job, { lease, key, results, settings, checkRuntime, signal, persistentAssessmentId }) {
  const source = job?.source;
  const assessmentId = source?.assessment_id;
  if (!isResearchId(assessmentId)) throw new Error('Invalid uploaded-assessment claim.');
  const reported = new Set();
  let directory;
  let materialsDirectory;
  let milestoneWrites = Promise.resolve();
  const report = stage => {
    if (reported.has(stage)) return;
    reported.add(stage);
    milestoneWrites = milestoneWrites.then(() => results.recordUploadedAssessmentMilestone(assessmentId, lease, stage, key))
      .catch(() => { console.warn(`Could not record ${stage} for uploaded assessment ${assessmentId}.`); });
  };
  const flush = () => Promise.race([milestoneWrites, delay(4_000, undefined, { ref: false })]);
  try {
    signal.throwIfAborted();
    if (!isExperimentMinutes(job.max_experiment_minutes)) throw new Error('Invalid hosted experiment time limit.');
    if (!isPaperSha256(source.sha256) || !Number.isSafeInteger(source.byte_count) ||
        source.byte_count < 1 || source.byte_count > LOCAL_ASSESSMENT_PDF_MAX_BYTES) {
      throw new Error('The claimed PDF identity is invalid.');
    }
    const bytes = await downloadInput(source, '/storage/v1/object/sign/research-paper-uploads/local-assessment-sources/', signal);
    await mkdir(runs, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(runs, `${assessmentId}-`));
    const paths = batchCasePaths(directory);
    await mkdir(paths.artifactDirectory, { mode: 0o700 });
    await writeFile(paths.paper, bytes, { flag: 'wx', mode: 0o600 });
    const authorArtifacts = await stageAuthorArtifacts(process.env.JUMPSERVE_AUTHOR_ARTIFACT_DIRECTORY, source.sha256,
      join(directory, 'author-artifacts'), signal);
    materialsDirectory = job.materials ? join(directory, 'assessment-materials') : undefined;
    const assessmentMaterials = await stageAssessmentMaterials(job.materials, source, materialsDirectory, signal);
    const snapshot = join(directory, 'skills');
    await mkdir(snapshot, { mode: 0o700 });
    const { guidance, workflowFiles } = await stageBatchGuidance({ skillsDirectory, snapshot,
      published: { generator: job.guidance }, roles: ['generator'] });
    const { version_number: versionNumber, ...pinned } = guidance.generator;
    await checkRuntime();
    const persistentGenerator = assessmentId === persistentAssessmentId;
    const modelLabel = persistentGenerator ? ' using GPT-6.3 Astra in Persistent mode' : '';
    console.log(`Starting uploaded assessment ${assessmentId} with Generator v${versionNumber}${modelLabel}.`);
    const workers = createEc2Workers({ settings, snapshot, workflowFiles, timeoutMs: job.max_experiment_minutes * 60_000,
      model: null, offlineExperiments: true, persistentGenerator });
    report('provisioning');
    const target = job.materials?.target;
    const inventory = await withWorkerProgress(join(directory, 'ec2-generator', 'activity.jsonl'), {
      report,
      async saveInventory(claims) {
        if (target) assertMaterialsTarget(target, claims);
        await results.recordUploadedPrimaryClaims(assessmentId, lease, claims, key);
      },
      saveTelemetry: telemetry => results.recordUploadedAssessmentTelemetry(assessmentId, lease, telemetry, key),
    }, () => workers.generate({ paper: paths.paper, paperSha256: source.sha256, output: paths.artifactDirectory,
        guidance: pinned, assessmentId, signal, authorArtifacts, assessmentMaterials, followUp: Boolean(target),
        primaryClaimTracking: true }));
    report('validating');
    const artifact = await readCheckedGeneratorArtifact({ paperSha256: source.sha256 }, paths, pinned);
    const bundle = JSON.parse(artifact);
    if (target) assertMaterialsTarget(target, bundle.claims);
    const returnedInventory = parsePrimaryClaimInventory(await readPrimaryClaimFile(join(paths.artifactDirectory, primaryInventoryFile)));
    if (canonicalJson(inventory) !== canonicalJson(returnedInventory)) {
      throw new Error('The Generator changed its primary claim inventory after checkpointing.');
    }
    const coverage = await readPrimaryClaimFile(join(paths.artifactDirectory, primaryCoverageFile));
    const coverageSummary = summarizePrimaryClaimCoverage(preparePrimaryClaimCoverage(inventory, coverage, bundle));
    const timedBundle = await prepareTimedHostedAssessment(bundle, { evidenceChecker: evidenceCheckerPath(snapshot),
      report: join(paths.artifactDirectory, 'jumpserve-assessment.json'), signal })
      .catch(() => { throw new Error('The hosted Generator evidence did not pass protocol validation.'); });
    report('saving');
    await flush();
    await results.finishUploadedAssessment(assessmentId, lease, timedBundle, key, coverage);
    console.log(`Saved uploaded assessment ${assessmentId}. Claim coverage ${JSON.stringify(coverageSummary)}.`);
    await archiveAssessmentChatEvidence({ results, key, assessmentId, bundle: timedBundle, directory: paths.artifactDirectory, signal })
      .then(count => console.log(`Archived chat evidence for ${count} of ${timedBundle.runs.length} runs in ${assessmentId}.`))
      .catch(() => console.warn(`Chat evidence archiving was interrupted for ${assessmentId}.`));
  } catch (error) {
    if (directory && !reported.has('validating')) {
      const retained = join(directory, 'ec2-generator', 'retrieved', 'case', hostedFinalizationFile);
      if (await readPrimaryClaimFile(retained).catch(() => null)) report('validating');
    }
    await flush();
    await results.failUploadedAssessment(assessmentId, lease, key).catch(() => {});
    console.error(`Uploaded assessment ${assessmentId} did not complete.`);
    throw error;
  } finally {
    if (materialsDirectory) await rm(materialsDirectory, { recursive: true, force: true }).catch(() => {
      console.warn(`Could not clean up the staged inputs for uploaded assessment ${assessmentId}.`);
    });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    recover: { type: 'string' }, check: { type: 'boolean' }, legacy: { type: 'boolean' }, 'archive-evidence': { type: 'boolean' },
  } });
  if ((values.check || values.legacy || values['archive-evidence']) && !values.recover) throw new Error('Select an assessment to recover.');
  if (values.check && values['archive-evidence']) throw new Error('Select validation or evidence archiving.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const { signal } = controller;
  const key = process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY;
  // Keep the service credential out of worker, validator and Docker subprocess environments.
  delete process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY;
  if (values.recover) {
    const assessmentId = values.recover;
    const checked = await validateRetainedUploadedAssessment({ runs, assessmentId, legacy: values.legacy, signal,
      evidenceChecker: evidenceCheckerPath(skillsDirectory) });
    signal.throwIfAborted();
    console.log(`Validated retained evidence for ${assessmentId} (${checked.bundle.runs.length} runs).`);
    if (values.check) return;
    if (!isPaperSha256(key)) throw new Error('Configure the uploaded-assessment coordinator key.');
    const results = privateResultsClient();
    if (!values['archive-evidence']) {
      await finalizeRetainedUploadedAssessment({ results, key, assessmentId, lease: randomUUID(), ...checked });
      console.log(`Saved uploaded assessment ${assessmentId} from retained evidence.`);
    }
    const count = await archiveAssessmentChatEvidence({ results, key, assessmentId, bundle: checked.bundle,
      directory: checked.evidenceDirectory, signal });
    console.log(`Archived chat evidence for ${count} of ${checked.bundle.runs.length} runs in ${assessmentId}.`);
    if (count < checked.bundle.runs.length) process.exitCode = 1;
    return;
  }
  if (!isPaperSha256(key)) throw new Error('Configure the uploaded-assessment coordinator key.');
  const { volumes, settings, persistentAssessmentId } = workerSettings(process.env);
  const results = privateResultsClient();
  let runtime;
  const checkRuntime = () => runtime ??= Promise.resolve().then(() => inspectEc2Batch(settings));
  const completed = await runUploadedAssessmentPool(volumes, {
    signal,
    claim: lease => results.claimUploadedAssessment(lease, key),
    run: (job, lease, workerAuthVolume) => runAssessment(job, { lease, key, results, checkRuntime, signal, persistentAssessmentId,
      settings: { ...settings, workerAuthVolume } }),
  });
  if (!completed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    // Keep signed URLs, paper text, and worker output out of the coordinator journal.
    console.error('The uploaded-assessment coordinator could not complete its work.');
    process.exitCode = 1;
  });
}
