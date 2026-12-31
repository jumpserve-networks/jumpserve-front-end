import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ASSESSMENT_MATERIALS_BUCKET, assertMaterialsTarget, parseMaterialFile } from '../lib/assessment-materials.ts';
import { parsePrimaryClaimInventory, preparePrimaryClaimCoverage, summarizePrimaryClaimCoverage } from '../lib/assessment-primary-claims.ts';
import { canonicalJson } from '../lib/jumpserve-assessment-bundle.ts';
import { isExperimentMinutes, isPaperSha256, isUploadedAssessmentActivityKind, isWorkerTelemetryTimestamp, MAX_EXPERIMENT_MINUTES } from '../lib/local-assessment-source.ts';
import { isResearchId } from '../lib/research-experiment-queue.ts';
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from '../lib/research-paper-upload.ts';
import { parseWorkerHistoryBatch, WORKER_HISTORY_BATCH_SIZE } from '../lib/uploaded-worker-history.ts';
import { parseCampaignProgress, parseUploadedWorkerSummary } from '../lib/uploaded-worker-summary.ts';
import { privateResultsClient } from './jumpserve-assessment.mjs';
import { readActivityLines } from './lib/jumpserve-activity-lines.mjs';
import { readCheckedGeneratorArtifact, sha256, stageBatchGuidance } from './lib/jumpserve-synthetic-batch.mjs';
import { createEc2Workers, inspectEc2Batch, restoreAssessmentCheckpoint, retireAssessmentEvidenceDisks, stageCleanupVerified } from './lib/jumpserve-synthetic-ec2.mjs';
import { batchCasePaths } from './lib/jumpserve-synthetic-worker-inputs.mjs';
import { stageAuthorArtifacts } from './lib/jumpserve-author-artifacts.mjs';
import { primaryCoverageFile, primaryInventoryFile, readPrimaryClaimFile } from './lib/jumpserve-primary-claim-file.mjs';
import { hostedFinalizationFile, prepareTimedHostedAssessment, readHostedPreparation } from './lib/jumpserve-hosted-assessment-handoff.mjs';
import { finalizeRetainedUploadedAssessment, validateRetainedUploadedAssessment } from './lib/jumpserve-uploaded-assessment-recovery.mjs';
import { archiveAssessmentChatEvidence } from './lib/jumpserve-chat-evidence.mjs';
import { AssessmentCoordinatorRequestError } from './lib/jumpserve-coordinator-api.mjs';
import { createHostedWizardExchange } from './lib/jumpserve-hosted-wizard.mjs';
import { tryCoordinatorPaperBreakdown } from './lib/jumpserve-coordinator-paper-breakdown.mjs';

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
  let checkpoint;
  let summary;
  for (const line of await workerActivityLines(filename, 32_768)) {
    try {
      const { kind, at, saved_at, task, protocol_frozen_at, campaigns } = JSON.parse(line);
      if (typeof kind === 'string' && Object.hasOwn(workerMilestones, kind)) stages.add(workerMilestones[kind]);
      if (!isWorkerTelemetryTimestamp(at)) continue;
      if (kind === 'worker_heartbeat' && (!worker_heartbeat_at || Date.parse(at) > Date.parse(worker_heartbeat_at))) {
        worker_heartbeat_at = at;
      }
      if (isUploadedAssessmentActivityKind(kind) && (!latest_activity || Date.parse(at) >= Date.parse(latest_activity.at))) {
        latest_activity = { kind, at };
      }
      if (kind === 'checkpoint_saved' || kind === 'checkpoint_paused') {
        checkpoint = { observed: at, state: kind === 'checkpoint_saved' ? 'saved' : 'paused',
          at: kind === 'checkpoint_saved' && isWorkerTelemetryTimestamp(saved_at) ? saved_at : null };
      }
      if (kind === 'worker_summary' && (!summary || Date.parse(at) >= Date.parse(summary.at))) {
        summary = parseUploadedWorkerSummary({
          at, task, protocol_frozen_at, campaigns, claims_identified: null, claims_identified_at: null,
        }) ?? summary;
      }
    } catch { /* Invalid lines do not carry progress. */ }
  }
  return { stages: [...stages], worker_heartbeat_at, latest_activity, ...(checkpoint && { checkpoint }),
    ...(summary && { summary }) };
}

export async function readWorkerPrimaryClaims(filename) {
  for (const line of await workerActivityLines(filename, 512_000)) {
    // Only the worker host emits this frame. Model stdout is reduced to fixed activity events.
    if (line.startsWith('{"kind":"primary_claim_inventory",')) return parsePrimaryClaimInventory(JSON.parse(line).inventory);
  }
  return null;
}

async function withWorkerProgress(filename, { report, saveInventory, saveTelemetry, saveCheckpoint, saveSummary, saveWizard }, run) {
  const monitor = new AbortController();
  let inventory;
  let recorded = false;
  let reportedHeartbeat = 0;
  let reportedActivity = 0;
  let checkpointObserved;
  let inventorySavedAt = null;
  let campaignSummary;
  let pendingSummary;
  let reportedSummary;
  let nextWizardSync = 0;
  const exchangeWizard = saveWizard && createHostedWizardExchange(filename, saveWizard);
  const read = async (final = false) => {
    const progress = await readWorkerProgress(filename).catch(() => null);
    for (const stage of progress?.stages ?? []) report(stage);
    if (!recorded) {
      inventory ??= await readWorkerPrimaryClaims(filename).catch(() => null);
      if (inventory) {
        recorded = await saveInventory(inventory).then(() => true, () => false);
        if (recorded) inventorySavedAt = new Date().toISOString();
      }
    }
    if (exchangeWizard && (final || Date.now() >= nextWizardSync)) {
      await exchangeWizard().catch(() => {});
      nextWizardSync = Date.now() + 9_000;
    }
    if (!progress) return;
    if (progress.checkpoint && progress.checkpoint.observed !== checkpointObserved && saveCheckpoint) {
      const { observed, ...details } = progress.checkpoint;
      if (await saveCheckpoint(details).then(() => true, () => false)) checkpointObserved = observed;
    }
    const heartbeatAt = Date.parse(progress.worker_heartbeat_at);
    const activityAt = Date.parse(progress.latest_activity?.at);
    const worker_heartbeat_at = heartbeatAt > reportedHeartbeat ? progress.worker_heartbeat_at : null;
    const latest_activity = activityAt > reportedActivity ? progress.latest_activity : null;
    if ((worker_heartbeat_at || latest_activity) &&
        await saveTelemetry({ worker_heartbeat_at, latest_activity }).catch(() => false)) {
      if (worker_heartbeat_at) reportedHeartbeat = heartbeatAt;
      if (latest_activity) reportedActivity = activityAt;
    }
    if (progress.summary && (!campaignSummary || Date.parse(progress.summary.at) >= Date.parse(campaignSummary.at))) {
      campaignSummary = progress.summary;
    }
    if (campaignSummary || inventorySavedAt) {
      const summary = {
        task: campaignSummary?.task ?? 'generating',
        claims_identified: inventorySavedAt ? inventory.length : null,
        claims_identified_at: inventorySavedAt,
        protocol_frozen_at: campaignSummary?.protocol_frozen_at ?? null,
        campaigns: campaignSummary?.campaigns ?? [],
      };
      const key = JSON.stringify(summary);
      if (key !== pendingSummary?.key) pendingSummary = { key, value: { at: new Date().toISOString(), ...summary } };
      if (key !== reportedSummary && await saveSummary(pendingSummary.value).catch(() => false)) reportedSummary = key;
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
    await read(true);
  }
  if (!recorded) throw new Error('The Generator did not save a valid primary claim checkpoint.');
  return inventory;
}

export async function readWorkerHistory(filename, previous) {
  const { lines, cursor, more } = await readActivityLines(filename, previous?.cursor);
  const events = [];
  let task = previous?.task ?? 'generating';
  let protocol = previous?.protocol ?? false;
  for (const { position, line } of lines) {
    const event = [];
    try {
      const { kind, at, saved_at, inventory, campaign, ...summaryFields } = JSON.parse(line);
      if (!isWorkerTelemetryTimestamp(at)) continue;
      if (kind === 'worker_summary') {
        const summary = parseUploadedWorkerSummary({ at, ...summaryFields, claims_identified: null, claims_identified_at: null });
        if (!summary) continue;
        if (summary.task !== task) event.push({ at, status: summary.task });
        if (summary.protocol_frozen_at && !protocol) event.push({ at: summary.protocol_frozen_at, status: 'protocol_frozen' });
        task = summary.task;
        protocol ||= Boolean(summary.protocol_frozen_at);
      } else if (kind === 'campaign_status') {
        const checked = parseCampaignProgress(campaign);
        if (checked) event.push({ at: checked.at, status: 'campaign', campaign: checked });
      } else if (kind === 'primary_claim_inventory') {
        event.push({ at, status: 'claims_identified', count: parsePrimaryClaimInventory(inventory).length });
      } else if (isUploadedAssessmentActivityKind(kind) ||
          ['environment_building', 'codex_started', 'worker_completed', 'checkpoint_saved', 'checkpoint_paused',
            'dependency_staging_unavailable',
            'aws_testbed_started', 'aws_testbed_completed', 'aws_testbed_incomplete'].includes(kind)) {
        event.push({ at: kind === 'checkpoint_saved' && isWorkerTelemetryTimestamp(saved_at) ? saved_at : at, status: kind });
      }
    } catch { /* Invalid lines do not carry history. */ }
    for (const [index, record] of event.entries()) {
      const parsed = parseWorkerHistoryBatch([{ position: position * 2 + index, event: record }]);
      if (parsed) events.push(parsed[0]);
    }
  }
  return { state: { cursor, task, protocol }, events, more };
}

async function withWorkerHistory(filename, save, run) {
  const monitor = new AbortController();
  let state;
  const drain = async () => {
    let batch;
    do {
      batch = await readWorkerHistory(filename, state).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!batch) return;
      for (let start = 0; start < batch.events.length; start += WORKER_HISTORY_BATCH_SIZE) {
        const saved = await save(batch.events.slice(start, start + WORKER_HISTORY_BATCH_SIZE));
        if (!saved) throw new Error('The worker history write was not acknowledged.');
      }
      state = batch.state;
    } while (batch.more);
  };
  const watch = (async () => {
    while (!monitor.signal.aborted) {
      await drain().catch(() => {});
      await delay(4_000, undefined, { signal: monitor.signal }).catch(() => {});
    }
  })();
  try {
    return await run();
  } finally {
    monitor.abort();
    await watch;
    await drain().catch(() => console.warn('Could not finish publishing worker history. The activity log is retained.'));
  }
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

export function experimentsNeedMoreTime(bundle, recovery, campaigns, awsReceipts, deadlineElapsed = false) {
  const unresolved = bundle && new Set(bundle.claims.filter(claim =>
    claim.outcome === 'untested' || claim.outcome === 'inconclusive').map(claim => claim.id));
  if (unresolved?.size === 0) return false;
  return Boolean(recovery?.decisions?.some(row => row.decision === 'insufficient-time' &&
    row.claim_ids?.some(id => unresolved?.has(id)))) ||
    campaigns.some(campaign => campaign.completed < campaign.planned &&
      (campaign.state === 'out_of_time' || deadlineElapsed && ['running', 'collecting', 'saving'].includes(campaign.state))) ||
    awsReceipts.some(receipt => receipt?.status === 'blocked' && receipt.cleanup === 'no_lease' &&
      Number.isSafeInteger(receipt.deferred_deadline_ms));
}

async function checkpointNeedsTime(directory, stage, retained, bundle, deadlineElapsed) {
  const recovery = await readPrimaryClaimFile(join(retained, 'hosted-claim-recovery.json'))
    .catch(() => null);
  const progress = await readWorkerProgress(join(stage, 'activity.jsonl')).catch(() => null);
  const awsJournal = join(directory, 'hosted-aws');
  const requests = await readdir(awsJournal).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const receipts = [];
  for (const id of requests.filter(isPaperSha256)) {
    const receipt = await readPrimaryClaimFile(join(awsJournal, id, 'receipt.json'), 6 * 1024 * 1024).catch(() => null);
    if (receipt?.cleanup !== 'verified' && receipt?.cleanup !== 'no_lease') return false;
    const { status, cleanup, deferred_deadline_ms } = receipt;
    receipts.push({ status, cleanup, deferred_deadline_ms });
  }
  return experimentsNeedMoreTime(bundle, recovery, progress?.summary?.campaigns ?? [], receipts, deadlineElapsed);
}

async function runAssessment(job, { lease, key, results, settings, checkRuntime, signal: shutdown, persistentAssessmentId,
  checkpointBucket }) {
  const source = job?.source;
  const assessmentId = source?.assessment_id;
  if (!isResearchId(assessmentId)) throw new Error('Invalid uploaded-assessment claim.');
  const reported = new Set();
  const stop = new AbortController();
  const signal = AbortSignal.any([shutdown, stop.signal]);
  const checkpointed = Boolean(checkpointBucket);
  const wizardStep = job.wizard_step;
  const preparing = wizardStep === 2 || wizardStep === 3;
  const deadline = Date.parse(job.experiment_deadline_at);
  const finalizing = job.experiment_extension_minutes === 0;
  const continuing = job.experiment_extension_minutes > 0;
  const updateCheckpoint = details => results.updateUploadedCheckpoint(assessmentId, lease, details, key);
  let lastRenewed = Date.now();
  const renewLease = async () => {
    while (!signal.aborted) {
      await delay(20_000, undefined, { signal }).catch(() => {});
      if (signal.aborted) break;
      if (await updateCheckpoint({}).then(() => true, () => false)) lastRenewed = Date.now();
      else if (Date.now() - lastRenewed > 150_000) stop.abort();
    }
  };
  const keepLease = checkpointed ? renewLease() : Promise.resolve();
  let directory;
  let materialsDirectory;
  let launchedWorker = false;
  let previousStage;
  let milestoneWrites = Promise.resolve();
  const report = stage => {
    if (reported.has(stage)) return;
    reported.add(stage);
    milestoneWrites = milestoneWrites.then(() => results.recordUploadedAssessmentMilestone(assessmentId, lease, stage, key))
      .catch(() => { console.warn(`Could not record ${stage} for uploaded assessment ${assessmentId}.`); });
  };
  const flush = () => Promise.race([milestoneWrites, delay(4_000, undefined, { ref: false })]);
  const askForTime = async (bundle, restored) => {
    if (!checkpointed || preparing || finalizing || shutdown.aborted || (!launchedWorker && !restored) ||
        job.max_experiment_minutes >= MAX_EXPERIMENT_MINUTES) return false;
    const stage = restored ? previousStage : join(directory, 'ec2-generator');
    if (!stage || !await stageCleanupVerified(stage, assessmentId) ||
        !await checkpointNeedsTime(directory, stage, restored ?? join(stage, 'retrieved', 'case'), bundle, Date.now() >= deadline)) return false;
    await flush();
    if (!await results.requestUploadedTimeExtension(assessmentId, lease, key)) return false;
    console.log(`Uploaded assessment ${assessmentId} is waiting for a time extension decision.`);
    return true;
  };
  try {
    signal.throwIfAborted();
    if (wizardStep !== undefined && (!checkpointed || ![2, 3, 4].includes(wizardStep))) {
      throw new Error('The claimed assessment has an invalid phase.');
    }
    if (!isExperimentMinutes(job.max_experiment_minutes)) throw new Error('Invalid hosted experiment time limit.');
    if (!isPaperSha256(source.sha256) || !Number.isSafeInteger(source.byte_count) ||
        source.byte_count < 1 || source.byte_count > LOCAL_ASSESSMENT_PDF_MAX_BYTES) {
      throw new Error('The claimed PDF identity is invalid.');
    }
    const bytes = await downloadInput(source, '/storage/v1/object/sign/research-paper-uploads/local-assessment-sources/', signal);
    await mkdir(runs, { recursive: true, mode: 0o700 });
    if (checkpointed) {
      if (!Number.isFinite(deadline) || !Number.isSafeInteger(job.checkpoint_attempt) || job.checkpoint_attempt < 1) {
        throw new Error('The resumable assessment has no valid attempt or deadline.');
      }
      directory = join(runs, `${assessmentId}-recoverable`);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (job.checkpoint_attempt > 1 || wizardStep) {
        const attempt = await mkdtemp(join(directory, 'previous-attempt-'));
        const archive = join(attempt, 'ec2-generator');
        try {
          await rename(join(directory, 'ec2-generator'), archive);
          previousStage = archive;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    } else {
      directory = await mkdtemp(join(runs, `${assessmentId}-`));
    }
    const paths = batchCasePaths(directory);
    await mkdir(paths.artifactDirectory, { mode: 0o700, recursive: checkpointed });
    await writeFile(paths.paper, bytes, { flag: checkpointed ? 'w' : 'wx', mode: 0o600 });
    if (checkpointed && (job.checkpoint_attempt > 1 || wizardStep)) {
      for (const name of ['author-artifacts', 'assessment-materials', 'skills']) {
        await rm(join(directory, name), { recursive: true, force: true });
      }
    }
    const authorArtifacts = await stageAuthorArtifacts(process.env.JUMPSERVE_AUTHOR_ARTIFACT_DIRECTORY, source.sha256,
      join(directory, 'author-artifacts'), signal);
    materialsDirectory = job.materials ? join(directory, 'assessment-materials') : undefined;
    const assessmentMaterials = await stageAssessmentMaterials(job.materials, source, materialsDirectory, signal);
    const snapshot = join(directory, 'skills');
    await mkdir(snapshot, { mode: 0o700 });
    const { guidance, workflowFiles } = await stageBatchGuidance({ skillsDirectory, snapshot,
      published: { generator: job.guidance }, roles: ['generator'] });
    const { version_number: versionNumber, ...pinned } = guidance.generator;
    const target = job.materials?.target;
    if (checkpointed && job.checkpoint_attempt > 1 && !preparing) {
      const retained = join(directory, 'ec2-generator', 'retrieved', 'case');
      const restored = await restoreAssessmentCheckpoint(checkpointBucket, assessmentId, settings.region,
        retained, { finalOnly: !continuing && !finalizing && Date.now() < deadline, signal });
      if (continuing && !restored) throw new Error('The checkpoint needed for the approved extension is unavailable.');
      const finishedExtension = continuing && restored &&
        (await readPrimaryClaimFile(join(retained, 'hosted-extension-complete.json'), 1024).catch(() => null))
          ?.budget === job.max_experiment_minutes;
      if (restored && (!continuing || finishedExtension)) {
        report('validating');
        const checked = await validateRetainedUploadedAssessment({ runs, assessmentId, signal,
          evidenceChecker: evidenceCheckerPath(snapshot) });
        if (target) assertMaterialsTarget(target, checked.inventory);
        await results.recordUploadedPrimaryClaims(assessmentId, lease, checked.inventory, key);
        if (await askForTime(checked.bundle, retained)) return;
        report('saving');
        await flush();
        await results.finishUploadedAssessment(assessmentId, lease, checked.bundle, key, checked.coverage);
        console.log(`Saved uploaded assessment ${assessmentId} from its durable checkpoint.`);
        await archiveAssessmentChatEvidence({ results, key, assessmentId, bundle: checked.bundle,
          directory: checked.evidenceDirectory, signal }).catch(() => {});
        await retireAssessmentEvidenceDisks(settings.region, assessmentId).catch(() => {});
        return;
      }
      await rm(join(directory, 'ec2-generator'), { recursive: true, force: true });
      await rm(paths.artifactDirectory, { recursive: true, force: true });
      await mkdir(paths.artifactDirectory, { mode: 0o700 });
    }
    if (finalizing) throw new Error('No saved assessment report was available for finalization.');
    if (checkpointed && deadline <= Date.now()) throw new Error('The original assessment experiment budget is exhausted.');
    const wizardSync = snapshot => results.syncUploadedAssessmentWizard(assessmentId, lease, snapshot, key);
    const wizardState = checkpointed ? await wizardSync({}).catch(() => null) : null;
    if (wizardStep && !wizardState) throw new Error('The approved assessment step could not load its saved context.');
    const finishPreparation = async ({ ready, snapshot, claims }) => {
      if (ready && wizardStep === 2) {
        if (target) assertMaterialsTarget(target, claims);
        await results.recordUploadedPrimaryClaims(assessmentId, lease, claims, key);
      }
      await wizardSync(snapshot);
      await flush();
      if (!await results.finishUploadedWizardStep(assessmentId, lease, wizardStep, ready, key)) {
        throw new Error('JumpServe could not save the stage handoff.');
      }
    };
    if (wizardStep === 2 && !previousStage && !job.materials && !authorArtifacts) {
      const breakdown = await tryCoordinatorPaperBreakdown({
        directory, pdf: paths.paper, source, guidance: pinned, state: wizardState,
        assessmentId, bucket: checkpointBucket, region: settings.region, attempt: job.checkpoint_attempt, deadline, signal,
        async confirmLease() {
          const renewed = await updateCheckpoint({});
          if (renewed?.status !== 'recorded') throw new Error('The paper breakdown lease is no longer active.');
        },
        prepare: paper => {
          report('generating');
          return results.prepareUploadedPaperBreakdown(assessmentId, lease, paper, signal);
        },
      });
      if (breakdown) {
        const checkpoint = await updateCheckpoint({ state: 'saved', at: breakdown.savedAt });
        if (checkpoint?.status !== 'recorded') throw new Error('The coordinator could not confirm the paper breakdown checkpoint.');
        await finishPreparation(breakdown);
        console.log(`Saved Step 2 for ${assessmentId} on the coordinator.`);
        return;
      }
    }
    await checkRuntime();
    const remaining = checkpointed ? deadline - Date.now() : job.max_experiment_minutes * 60_000;
    if (remaining <= 0) throw new Error('The original assessment experiment budget is exhausted.');
    const persistentGenerator = assessmentId === persistentAssessmentId;
    const modelLabel = persistentGenerator ? ' using GPT-6.3 Astra in Persistent mode' : '';
    console.log(`Starting uploaded assessment ${assessmentId} with Generator v${versionNumber}${modelLabel}.`);
    const workers = createEc2Workers({ settings, snapshot, workflowFiles, timeoutMs: remaining,
      model: null, offlineExperiments: true, persistentGenerator });
    report('provisioning');
    const activity = join(directory, 'ec2-generator', 'activity.jsonl');
    const inventory = await withWorkerProgress(activity, {
      report,
      async saveInventory(claims) {
        if (target) assertMaterialsTarget(target, claims);
        await results.recordUploadedPrimaryClaims(assessmentId, lease, claims, key);
      },
      saveTelemetry: telemetry => results.recordUploadedAssessmentTelemetry(assessmentId, lease, telemetry, key),
      saveSummary: summary => results.recordUploadedWorkerSummary(assessmentId, lease, summary, key),
      saveCheckpoint: checkpointed ? updateCheckpoint : undefined,
      saveWizard: wizardState ? wizardSync : undefined,
    }, () => {
      launchedWorker = true;
      return withWorkerHistory(activity, events => results.appendUploadedWorkerHistory(assessmentId, lease, events, key),
        () => workers.generate({ paper: paths.paper, paperSha256: source.sha256, output: paths.artifactDirectory,
          guidance: pinned, assessmentId, signal, authorArtifacts, assessmentMaterials, followUp: Boolean(target),
          primaryClaimTracking: true, checkpointBucket, assessmentDeadline: deadline, wizardState, wizardStep,
          ...(continuing && { extensionBudget: job.max_experiment_minutes }) }));
    });
    const output = checkpointed ? join(directory, 'ec2-generator', 'retrieved', 'case', 'generator') : paths.artifactDirectory;
    if (preparing) {
      if (!await stageCleanupVerified(join(directory, 'ec2-generator'), assessmentId)) {
        throw new Error('JumpServe could not verify the preparation worker shut down.');
      }
      const frozen = join(directory, 'ec2-generator', 'retrieved', 'case', 'hosted-checkpoint');
      const handoff = await readHostedPreparation(frozen, wizardStep);
      const claims = handoff.ready && wizardStep === 2
        ? parsePrimaryClaimInventory(await readPrimaryClaimFile(join(frozen, primaryInventoryFile))) : undefined;
      await finishPreparation({ ...handoff, claims });
      return;
    }
    report('validating');
    const artifact = await readCheckedGeneratorArtifact({ paperSha256: source.sha256 }, { ...paths, artifactDirectory: output }, pinned);
    const bundle = JSON.parse(artifact);
    if (target) assertMaterialsTarget(target, bundle.claims);
    const returnedInventory = parsePrimaryClaimInventory(await readPrimaryClaimFile(join(output, primaryInventoryFile)));
    if (canonicalJson(inventory) !== canonicalJson(returnedInventory)) {
      throw new Error('The Generator changed its primary claim inventory after checkpointing.');
    }
    const coverage = await readPrimaryClaimFile(join(output, primaryCoverageFile));
    const coverageSummary = summarizePrimaryClaimCoverage(preparePrimaryClaimCoverage(inventory, coverage, bundle));
    const timedBundle = await prepareTimedHostedAssessment(bundle, { evidenceChecker: evidenceCheckerPath(snapshot),
      report: join(output, 'jumpserve-assessment.json'), signal, awsJournal: { path: join(directory, 'hosted-aws'), assessmentId } })
      .catch(() => { throw new Error('The hosted Generator evidence did not pass protocol validation.'); });
    if (await askForTime(timedBundle)) return;
    report('saving');
    await flush();
    await results.finishUploadedAssessment(assessmentId, lease, timedBundle, key, coverage);
    console.log(`Saved uploaded assessment ${assessmentId}. Claim coverage ${JSON.stringify(coverageSummary)}.`);
    await archiveAssessmentChatEvidence({ results, key, assessmentId, bundle: timedBundle, directory: output, signal })
      .then(count => console.log(`Archived chat evidence for ${count} of ${timedBundle.runs.length} runs in ${assessmentId}.`))
      .catch(() => console.warn(`Chat evidence archiving was interrupted for ${assessmentId}.`));
    if (checkpointed) await retireAssessmentEvidenceDisks(settings.region, assessmentId).catch(() => {});
  } catch (error) {
    if (await askForTime().catch(() => false)) return;
    stop.abort();
    await keepLease;
    if (directory && !reported.has('validating')) {
      const retained = join(directory, 'ec2-generator', 'retrieved', 'case', hostedFinalizationFile);
      if (await readPrimaryClaimFile(retained).catch(() => null)) report('validating');
    }
    await flush();
    const diagnostic = directory && await readFile(join(directory, 'ec2-generator', 'checkpoint-failure'), 'utf8').catch(() => '');
    if (diagnostic && /^[a-zA-Z0-9 .()_-]{1,160}$/.test(diagnostic)) {
      console.error(`Uploaded assessment ${assessmentId}: ${diagnostic}`);
    }
    if (checkpointed && !finalizing && !shutdown.aborted && job.checkpoint_attempt < 3) {
      const retry = await updateCheckpoint({ state: 'recovering', retry: true }).catch(() => null);
      if (retry?.status === 'recorded' &&
          (!launchedWorker || await stageCleanupVerified(join(directory, 'ec2-generator'), assessmentId))) {
        console.warn(`Uploaded assessment ${assessmentId} will resume from retained evidence.`);
        return;
      }
    } else if (!checkpointed || !shutdown.aborted) {
      await results.failUploadedAssessment(assessmentId, lease, key).catch(() => {});
    }
    console.error(`Uploaded assessment ${assessmentId} did not complete.`);
    throw error;
  } finally {
    stop.abort();
    await keepLease;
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
  const coordinatorApi = process.env.JUMPSERVE_COORDINATOR_API_URL;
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
    if (!coordinatorApi && !isPaperSha256(key)) throw new Error('Configure uploaded-assessment coordinator access.');
    const results = privateResultsClient(undefined, { coordinatorApi });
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
  if (!coordinatorApi && !isPaperSha256(key)) throw new Error('Configure uploaded-assessment coordinator access.');
  const { volumes, settings, persistentAssessmentId } = workerSettings(process.env);
  const checkpointBucket = process.env.JUMPSERVE_UPLOADED_ASSESSMENT_CHECKPOINT_BUCKET;
  if (!/^[a-z0-9-]{3,63}$/.test(checkpointBucket ?? '')) throw new Error('Configure the private assessment checkpoint bucket.');
  const results = privateResultsClient(undefined, { coordinatorApi });
  let runtime;
  const checkRuntime = () => runtime ??= Promise.resolve().then(() => inspectEc2Batch(settings));
  await retireAssessmentEvidenceDisks(settings.region).catch(() => {});
  const completed = await runUploadedAssessmentPool(volumes, {
    signal,
    claim: lease => results.claimUploadedAssessment(lease, key, true, true, true),
    run: (job, lease, workerAuthVolume) => runAssessment(job, { lease, key, results, checkRuntime, signal, persistentAssessmentId, checkpointBucket,
      settings: { ...settings, workerAuthVolume } }),
  });
  if (!completed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Keep signed URLs, paper text, and worker output out of the coordinator journal.
    console.error(error instanceof AssessmentCoordinatorRequestError
      ? error.message : 'The uploaded-assessment coordinator could not complete its work.');
    process.exitCode = 1;
  });
}
