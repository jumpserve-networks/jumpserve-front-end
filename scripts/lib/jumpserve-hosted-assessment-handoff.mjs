import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { assembleHostedPrimaryClaimReport, parsePrimaryClaimInventory, preparePrimaryClaimCoverage } from '../../lib/assessment-primary-claims.ts';
import { assessmentExecutionTimes } from '../../lib/assessment-execution-time.ts';
import { canonicalJson, prepareAssessmentBundle } from '../../lib/jumpserve-assessment-bundle.ts';
import { parseWizardSnapshot, parseWizardState, projectWizardExperiments, WIZARD_SNAPSHOT_LIMIT } from '../../lib/hosted-assessment-wizard.ts';
import { MAX_SUMMARY_CAMPAIGNS, parseCampaignProgress } from '../../lib/uploaded-worker-summary.ts';
import { primaryCoverageFile, primaryInventoryFile, readAssessmentFileBytes, readPrimaryClaimFile } from './jumpserve-primary-claim-file.mjs';
import { capabilityReceiptFile, continueHostedClaims, writeCampaignDeadline } from './jumpserve-hosted-claim-continuation.mjs';
import { readActivityLines } from './jumpserve-activity-lines.mjs';
import { hostedWizardInputsReady, readHostedWizardDraft, watchHostedWizardDraft, wizardAnswersFile } from './jumpserve-hosted-wizard.mjs';

export const hostedFinalizationFile = 'hosted-finalization.json';
const reportFile = 'jumpserve-assessment.json';
const protocolFile = 'experiment-protocol.json';
const maxProtocolBytes = 2_000_000;
const readReport = path => readPrimaryClaimFile(join(path, reportFile), 650_000);
const runFile = promisify(execFile);
const protocolDigest = bytes => createHash('sha256').update(bytes).digest('hex');

function protocolTestbeds(bytes) {
  try {
    const experiments = JSON.parse(bytes)?.experiments;
    if (Array.isArray(experiments) && experiments.length) return {
      campaign: experiments.some(experiment => experiment?.campaign),
      aws: experiments.some(experiment => experiment?.aws_testbed),
    };
  } catch {
    // Wait for the worker to finish writing a readable draft.
  }
  return {};
}

async function saveCampaignProtocol(bytes, checkpointDirectory, evidenceChecker, signal, durableCheckpoint) {
  const candidate = join(checkpointDirectory, '.campaign-protocol.json');
  await writeFile(candidate, bytes, { flag: 'wx', mode: 0o400 });
  const valid = await runFile('python3', ['-B', evidenceChecker, '--protocol-only', candidate],
    { timeout: 10_000, signal }).then(() => true, () => false);
  await rm(candidate, { force: true });
  if (!valid || signal?.aborted) return;
  const digest = protocolDigest(bytes);
  if (durableCheckpoint) {
    await saveFrozenFile(join(durableCheckpoint, protocolFile), bytes);
    await saveFrozenFile(join(durableCheckpoint, 'campaign-protocol.sha256'), Buffer.from(digest));
  }
  await writeFile(candidate, digest, { flag: 'wx', mode: 0o400 });
  await rename(candidate, join(checkpointDirectory, 'campaign-protocol.sha256'));
  return digest;
}

async function saveFrozenFile(path, bytes) {
  await writeFile(path, bytes, { flag: 'wx', mode: 0o400, flush: true }).catch(async error => {
    if (error.code !== 'EEXIST' || !(await readAssessmentFileBytes(path, maxProtocolBytes)).equals(bytes)) throw error;
  });
}

async function hasLauncherQualification(output, bytes) {
  const digest = protocolDigest(bytes);
  const protocol = JSON.parse(bytes);
  const experiments = protocol.experiments.filter(experiment => experiment?.campaign && typeof experiment.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(experiment.id));
  const qualified = await Promise.all(experiments.map(async experiment => {
    const receipt = await readPrimaryClaimFile(join(output, 'evidence', 'launcher-checks', experiment.id, `${digest}.json`), 16_384)
      .catch(() => null);
    return receipt?.protocol_sha256 === digest && receipt.experiment_id === experiment.id &&
      Array.isArray(receipt.pilot_trial_ids) && receipt.pilot_trial_ids.length > 0;
  }));
  return qualified.some(Boolean);
}

async function freezeCampaignProtocol(output, checkpointDirectory, evidenceChecker, signal, requireQualification, durableCheckpoint, wizardInput) {
  if (durableCheckpoint) {
    const previous = await readAssessmentFileBytes(join(durableCheckpoint, protocolFile), maxProtocolBytes).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous) {
      const current = await readAssessmentFileBytes(join(output, protocolFile), maxProtocolBytes);
      if (!previous.equals(current)) throw new Error('The resumed campaign differs from its frozen protocol.');
      const digest = protocolDigest(previous);
      const approved = { digest, experiments: JSON.parse(previous).experiments };
      if (wizardInput?.wizardStep === 4 && requireQualification && protocolTestbeds(previous).campaign) {
        while (!signal.aborted && !await hasLauncherQualification(output, previous)) {
          await delay(250, undefined, { signal }).catch(() => {});
        }
        if (!await hasLauncherQualification(output, previous)) return approved;
      }
      await writeFile(join(checkpointDirectory, 'campaign-protocol.sha256'), digest, { flag: 'wx', mode: 0o400 });
      return approved;
    }
  }
  if (wizardInput?.wizardStep === 4) throw new Error('The approved experiment protocol is missing.');
  while (!signal.aborted) {
    const bytes = await readAssessmentFileBytes(join(output, protocolFile), maxProtocolBytes).catch(() => null);
    const beds = protocolTestbeds(bytes);
    if ((beds.campaign || beds.aws || (wizardInput && beds.campaign !== undefined)) &&
        (!wizardInput || await hostedWizardInputsReady(wizardInput)) &&
        (!beds.campaign || !requireQualification || await hasLauncherQualification(output, bytes))) {
      const digest = await saveCampaignProtocol(bytes, checkpointDirectory, evidenceChecker, signal, durableCheckpoint);
      if (digest) return { digest, experiments: JSON.parse(bytes).experiments };
    }
    await delay(250, undefined, { signal }).catch(() => {});
  }
}

const wizardStageFile = step => `wizard-step-${step}.json`;

export async function readHostedPreparation(checkpointDirectory, step) {
  const value = await readPrimaryClaimFile(join(checkpointDirectory, wizardStageFile(step)), WIZARD_SNAPSHOT_LIMIT);
  const snapshot = parseWizardSnapshot(value?.snapshot);
  if (value?.step !== step || typeof value.ready !== 'boolean' || !snapshot ||
      (value.ready && !(step === 2 ? snapshot.overview : snapshot.experiments?.length))) {
    throw new Error('The worker did not return a valid preparation result.');
  }
  return { ready: value.ready, snapshot };
}

export async function runHostedPreparation({ input, workers, evidenceChecker }) {
  const { output, wizardStep: step, durableCheckpoint, checkpointControl } = input;
  if ((step !== 2 && step !== 3) || !durableCheckpoint || !checkpointControl) {
    throw new Error('Preparation requires a checkpointed paper breakdown or experiment plan.');
  }
  const saved = await readHostedPreparation(durableCheckpoint, step).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (saved?.ready) return;
  const frozenPath = join(durableCheckpoint, step === 2 ? primaryInventoryFile : protocolFile);
  const frozen = await stat(frozenPath).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (!frozen) {
    const logName = `wizard-step-${step}-${Date.now()}.log`;
    await workers.generate({ ...input, checkpointDirectory: durableCheckpoint, reportOnly: true, logName,
      deadline: input.assessmentDeadline - 20_000 });
  }

  const draft = await readHostedWizardDraft(output);
  const state = parseWizardState(await readPrimaryClaimFile(join(checkpointControl, wizardAnswersFile), 1_400_000));
  const questions = Object.fromEntries(Object.entries(draft?.questions ?? {})
    .filter(([, question]) => question.step === step));
  const snapshot = { questions };
  const waiting = Object.values({ ...questions, ...state.questions })
    .some(question => question.step === step && !Object.hasOwn(state.answers, question.id));
  if (!waiting && step === 2) {
    if (!draft?.overview) throw new Error('The worker did not record a page-cited paper breakdown.');
    const inventory = parsePrimaryClaimInventory(await readPrimaryClaimFile(join(output, primaryInventoryFile)));
    await saveFrozenFile(join(durableCheckpoint, primaryInventoryFile), Buffer.from(JSON.stringify(inventory)));
    snapshot.overview = draft.overview;
  } else if (!waiting) {
    const inventory = parsePrimaryClaimInventory(await readPrimaryClaimFile(join(durableCheckpoint, primaryInventoryFile)));
    const bytes = await readAssessmentFileBytes(join(output, protocolFile), maxProtocolBytes);
    const protocol = JSON.parse(bytes);
    const experiments = projectWizardExperiments(protocol.experiments);
    const claims = new Set(inventory.map(claim => claim.id));
    if (protocol.paper_sha256 !== input.paperSha256 || !experiments?.length ||
        experiments.some(experiment => experiment.claim_ids.some(id => !claims.has(id)))) {
      throw new Error('The experiment plan does not match the approved paper breakdown.');
    }
    const temporary = await mkdtemp(join(dirname(output), '.wizard-protocol-'));
    try {
      if (!await saveCampaignProtocol(bytes, temporary, evidenceChecker, undefined, durableCheckpoint)) {
        throw new Error('The worker did not produce a valid experiment protocol.');
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    snapshot.experiments = experiments;
  }
  const path = join(durableCheckpoint, wizardStageFile(step));
  await writeFile(`${path}.tmp`, JSON.stringify({ step, ready: !waiting, snapshot }), { mode: 0o600, flush: true });
  await rename(`${path}.tmp`, path);
}

export async function readCampaignProgress(output, { digest, experiments }, workerStartedAt, now = Date.now()) {
  const campaigns = [];
  for (const [index, experiment] of experiments.entries()) {
    if (!experiment.campaign || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(experiment.id)) continue;
    const record = await readPrimaryClaimFile(join(output, `.campaign-progress-${experiment.id}.json`), 2048).catch(() => null);
    if (record?.protocol_sha256 !== digest) continue;
    const campaign = parseCampaignProgress({
      experiment: index + 1, planned: experiment.campaign.trials.length, completed: record.completed,
      trial: record.trial, state: record.state, at: record.at, last_completed_at: record.last_completed_at,
    });
    if (!campaign || Date.parse(campaign.at) > now) continue;
    campaigns.push(Date.parse(campaign.at) < workerStartedAt
      ? { ...campaign, trial: null, state: 'retained' } : campaign);
  }
  return campaigns.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, MAX_SUMMARY_CAMPAIGNS);
}

export async function publishCampaignHistory(output, frozen, cursors, since, onActivity) {
  for (const [index, experiment] of frozen.experiments.entries()) {
    if (!experiment.campaign || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(experiment.id)) continue;
    const filename = join(output, '.campaign-activity-' + experiment.id + '.jsonl');
    let batch;
    do {
      batch = await readActivityLines(filename, cursors.get(filename)).catch(() => null);
      if (!batch) break;
      for (const { line } of batch.lines) {
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record?.protocol_sha256 !== frozen.digest) continue;
        const campaign = parseCampaignProgress({
          ...record, experiment: index + 1, planned: experiment.campaign.trials.length,
        });
        if (campaign && Date.parse(campaign.at) >= since && Date.parse(campaign.at) <= Date.now()) {
          onActivity({ kind: 'campaign_status', campaign });
        }
      }
      cursors.set(filename, batch.cursor);
    } while (batch.more);
  }
}

async function publishCampaignProgress(output, freeze, signal, workerStartedAt, publish, onActivity, since = workerStartedAt) {
  const frozen = await freeze;
  if (!frozen.digest) return;
  const protocol_frozen_at = new Date().toISOString();
  const cursors = new Map();
  let last;
  while (true) {
    const campaigns = await readCampaignProgress(output, frozen, workerStartedAt);
    const current = JSON.stringify(campaigns);
    if (current !== last) {
      publish({ protocol_frozen_at, campaigns });
      last = current;
    }
    await publishCampaignHistory(output, frozen, cursors, since, onActivity);
    if (signal.aborted) return;
    await delay(2500, undefined, { signal }).catch(() => {});
  }
}

async function withFrozenInventory(output, checkpointDirectory, onActivity, generate, durableCheckpoint) {
  const stop = new AbortController();
  const freeze = async () => {
    const retained = durableCheckpoint && join(durableCheckpoint, primaryInventoryFile);
    const previous = retained && await readPrimaryClaimFile(retained).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const path = join(output, primaryInventoryFile);
    while (!stop.signal.aborted) {
      const inventory = previous ? parsePrimaryClaimInventory(previous)
        : await readPrimaryClaimFile(path).then(parsePrimaryClaimInventory).catch(() => null);
      if (inventory) {
        const staged = join(checkpointDirectory, '.inventory');
        const frozen = join(checkpointDirectory, primaryInventoryFile);
        await writeFile(staged, JSON.stringify(inventory), { flag: 'wx', mode: 0o400 });
        if (durableCheckpoint && !previous) {
          await writeFile(join(durableCheckpoint, primaryInventoryFile), JSON.stringify(inventory),
            { flag: 'wx', mode: 0o400, flush: true });
        }
        await rename(staged, frozen);
        onActivity({ kind: 'primary_claim_inventory', inventory });
        return inventory;
      }
      await delay(250, undefined, { signal: stop.signal }).catch(() => {});
    }
    throw new Error('The worker did not freeze a valid primary claim inventory during generation.');
  };
  const checkpoint = freeze().then(inventory => ({ inventory }), error => ({ error }));
  try {
    await generate();
  } finally {
    stop.abort();
    await checkpoint;
  }
  const { inventory, error } = await checkpoint;
  if (error) throw error;
  return inventory;
}

export function prepareHostedAssessmentHandoff({ inventory, report, coverage, paperSha256, paperBytes, guidance }) {
  const { bundle } = prepareAssessmentBundle(assembleHostedPrimaryClaimReport(inventory, report));
  if (bundle.paper.sha256 !== paperSha256 || bundle.paper.byte_count !== paperBytes) {
    throw new Error('The report does not identify the assessed PDF.');
  }
  const reported = bundle.skill_instructions;
  if (reported?.source !== guidance.source || reported?.version_id !== guidance.version_id || reported?.sha256 !== guidance.sha256) {
    throw new Error('The report does not identify the pinned Generator guidance.');
  }
  preparePrimaryClaimCoverage(inventory, coverage, bundle);
  return bundle;
}

async function verifyCoordinatorAwsReceipts(bundle, directory, journal) {
  if (!bundle.runs.length) return;
  const protocol = await readPrimaryClaimFile(join(directory, protocolFile), maxProtocolBytes);
  const awsExperiments = new Set(protocol.experiments.filter(experiment => experiment.aws_testbed).map(experiment => experiment.id));
  for (const run of bundle.runs) {
    if (!awsExperiments.has(run.experiment_id)) continue;
    const execution = await readPrimaryClaimFile(join(directory, 'evidence', 'runs', run.id + '.json'), 650_000);
    // The evidence checker has validated this path and its observation digest.
    const file = await readAssessmentFileBytes(join(directory, execution.aws_testbed_receipt), 6 * 1024 * 1024);
    const { request_id: requestId, assessment_id: assessmentId } = JSON.parse(file);
    if (!/^[a-f0-9]{64}$/.test(requestId) || assessmentId !== journal.assessmentId) {
      throw new Error('The AWS evidence does not identify a request from this assessment.');
    }
    const original = await readAssessmentFileBytes(join(journal.path, requestId, 'receipt.json'), 6 * 1024 * 1024);
    if (!file.equals(original)) throw new Error('The AWS receipt differs from the original coordinator evidence.');
  }
}

export async function prepareTimedHostedAssessment(bundle, { evidenceChecker, report, draft, signal, awsJournal }) {
  const { stdout } = await runFile('python3', ['-B', evidenceChecker, '--require-protocol', '--run-finish-times',
    ...(draft ? ['--draft', draft] : []), report], { timeout: 60_000, signal });
  const finishTimes = JSON.parse(stdout);
  if (awsJournal) await verifyCoordinatorAwsReceipts(bundle, dirname(report), awsJournal);
  const runs = bundle.runs.map(run => {
    if (!Object.hasOwn(finishTimes, run.id) || typeof finishTimes[run.id] !== 'string') {
      throw new Error('The validated evidence omitted a run finish time.');
    }
    return { ...run, finished_at: finishTimes[run.id] };
  });
  const timings = assessmentExecutionTimes(runs);
  const claims = bundle.claims.map(claim => {
    const duration = timings.claims.get(claim.id);
    return duration === undefined ? claim : { ...claim, execution_time_ms: duration };
  });
  const wizard = bundle.wizard && { ...bundle.wizard, experiments: bundle.wizard.experiments.map(experiment => {
    const duration = timings.experiments.get(experiment.id);
    return duration === undefined ? experiment : { ...experiment, execution_time_ms: duration };
  }) };
  return prepareAssessmentBundle({ ...bundle, runs, claims, ...(wizard && { wizard }) }).bundle;
}

class ReportValidationError extends Error {}

async function verifyHostedEvidence(evidenceChecker, deadline, report, draft) {
  const remaining = deadline - Date.now();
  if (remaining < 1) throw new Error('The assessment deadline elapsed during validation.');
  await runFile('python3', ['-B', evidenceChecker, '--require-protocol', ...(draft ? ['--draft', draft] : []), report],
    { timeout: Math.min(60_000, remaining) }).catch(() => {
    throw new ReportValidationError('The frozen protocol or evidence check failed. Check the report against the retained run receipts.');
  });
}

async function finalize({ original, candidate, checkpointDirectory, inventory, input, paperBytes, evidenceChecker, deadline }) {
  const { output, paperSha256, guidance } = input;
  let coverage;
  try {
    coverage = await readPrimaryClaimFile(join(candidate.directory, primaryCoverageFile));
  } catch {
    throw new ReportValidationError('Provide a valid primary-claim-coverage.json file.');
  }
  let bundle;
  try {
    bundle = prepareHostedAssessmentHandoff({ inventory, report: candidate.report, coverage, paperSha256, paperBytes, guidance });
    if (candidate.directory !== output && canonicalJson(bundle.runs) !== canonicalJson(original.runs)) {
      throw new Error('Report repair must preserve all original runs and measurements.');
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new ReportValidationError(error.message, { cause: error });
  }
  const staged = join(checkpointDirectory, 'checked-report.json');
  const bundlePath = join(output, reportFile);
  await writeFile(staged, JSON.stringify(bundle), { flag: 'wx', mode: 0o600 });
  try {
    await verifyHostedEvidence(evidenceChecker, deadline, bundlePath, staged);
    if (candidate.directory !== output) {
      // Publish just the checked coverage. All retained protocol and evidence files stay in place.
      await rename(join(candidate.directory, primaryCoverageFile), join(output, primaryCoverageFile));
    }
    await rename(staged, bundlePath);
    const stagedInventory = join(checkpointDirectory, 'checked-inventory.json');
    await copyFile(join(checkpointDirectory, primaryInventoryFile), stagedInventory);
    await rename(stagedInventory, join(output, primaryInventoryFile));
  } finally {
    await rm(staged, { force: true });
  }
}

export async function runHostedAssessmentHandoff({ input, workers, evidenceChecker, timeoutMs, onActivity }) {
  if (input.wizardStep === 4) {
    if (!input.durableCheckpoint || !(await readHostedPreparation(input.durableCheckpoint, 3)).ready) {
      throw new Error('The approved experiment plan is missing.');
    }
    const [approved, staged] = await Promise.all([
      readAssessmentFileBytes(join(input.durableCheckpoint, protocolFile), maxProtocolBytes),
      readAssessmentFileBytes(join(input.output, protocolFile), maxProtocolBytes),
    ]);
    if (!approved.equals(staged) || JSON.parse(approved).paper_sha256 !== input.paperSha256) {
      throw new Error('The worker workspace differs from the approved experiment protocol.');
    }
  }
  const workerStartedAt = Date.now();
  const deadline = Math.min(workerStartedAt + timeoutMs, input.assessmentDeadline ?? Infinity);
  const reserve = Math.min(5 * 60_000, Math.floor(Math.max(0, deadline - Date.now()) / 5));
  const workspace = dirname(input.output);
  const checkpointDirectory = await mkdtemp(join(workspace, '.claim-checkpoint-'));
  let workerProgress = { protocol_frozen_at: null, campaigns: [] };
  const publish = input.durableCheckpoint && onActivity
    ? (task, progress = workerProgress) => {
      workerProgress = progress;
      onActivity({ kind: 'worker_summary', task, ...workerProgress });
    } : undefined;
  let repairDirectory;
  try {
    if (input.primaryClaimTracking) {
      await writeCampaignDeadline(checkpointDirectory, deadline - reserve);
      if (input.requireLauncherQualification) {
        await writeFile(join(checkpointDirectory, 'launcher-qualification-required'), '', { flag: 'wx', mode: 0o400 });
      }
      const capabilities = await workers.probeHostedCapabilities(Math.min(55_000, Math.floor(timeoutMs / 5)));
      const receipt = join(checkpointDirectory, capabilityReceiptFile);
      await writeFile(receipt, JSON.stringify(capabilities), { flag: 'wx', mode: 0o400 });
      await copyFile(receipt, join(workspace, capabilityReceiptFile));
    }
    publish?.('generating');
    const stop = new AbortController();
    const wizard = input.wizardEnabled && onActivity ? watchHostedWizardDraft(input, stop.signal, onActivity) : undefined;
    const frozen = input.primaryClaimTracking
      ? freezeCampaignProtocol(input.output, checkpointDirectory, evidenceChecker, stop.signal, input.requireLauncherQualification,
        input.durableCheckpoint, input.wizardEnabled ? input : undefined)
        .catch(error => ({ error }))
        .then(result => {
          if (input.wizardEnabled && result?.experiments) {
            const experiments = projectWizardExperiments(result.experiments);
            if (experiments) onActivity?.({ kind: 'assessment_wizard', snapshot: { experiments } });
          }
          return result ?? {};
        })
      : Promise.resolve({});
    const progress = publish
      ? publishCampaignProgress(input.output, frozen, stop.signal, workerStartedAt,
        status => publish('generating', status), onActivity).catch(() => {})
      : undefined;
    let inventory;
    try {
      const retainedReport = input.durableCheckpoint && await readPrimaryClaimFile(join(workspace, hostedFinalizationFile))
        .catch(error => { if (error.code !== 'ENOENT') throw error; });
      inventory = await withFrozenInventory(input.output, checkpointDirectory, onActivity,
        async () => {
          if (retainedReport) {
            const report = join(input.output, reportFile);
            try {
              await verifyHostedEvidence(evidenceChecker, deadline, report);
              return;
            } catch (error) {
              if (!(error instanceof ReportValidationError)) throw error;
            }
          }
          await workers.generate({ ...input, checkpointDirectory, deadline: deadline - reserve });
        }, input.durableCheckpoint);
    } finally {
      stop.abort();
      await frozen;
      await progress;
      await wizard;
    }
    let frozenProtocolSha256 = null;
    if (input.primaryClaimTracking) {
      const { digest, error } = await frozen;
      if (error) throw error;
      const bytes = await readAssessmentFileBytes(join(input.output, protocolFile), maxProtocolBytes).catch(() => null);
      if (digest && (!bytes || protocolDigest(bytes) !== digest)) {
        throw new Error('The hosted experiment campaign does not match its checkpointed protocol.');
      }
      frozenProtocolSha256 = digest ?? null;
      if (!digest && bytes && protocolTestbeds(bytes).campaign) {
        const evidence = await readdir(join(input.output, 'evidence/campaigns')).catch(failure => {
          if (failure.code === 'ENOENT') return [];
          throw failure;
        });
        if (evidence.length || !await saveCampaignProtocol(bytes, checkpointDirectory, evidenceChecker, undefined, input.durableCheckpoint)) {
          throw new Error('The hosted experiment campaign must be checkpointed before measuring.');
        }
        frozenProtocolSha256 = protocolDigest(bytes);
      }
    }
    const original = await readReport(input.output).catch(() => {
      throw new Error('The Generator did not return a readable report with retained experiment runs.');
    });
    const { size: paperBytes } = await stat(input.paper);
    if (input.primaryClaimTracking) {
      const checkpoint = { inventory, frozenProtocolSha256 };
      const filename = join(workspace, hostedFinalizationFile);
      if (input.durableCheckpoint) {
        const previous = await readPrimaryClaimFile(filename).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (previous && canonicalJson(previous) !== canonicalJson(checkpoint)) {
          throw new Error('The assessment finalization record differs from the retained checkpoint.');
        }
        if (!previous) await writeFile(filename, JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600, flush: true });
      } else {
        await writeFile(filename, JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600, flush: true });
      }
    }
    const options = { original, checkpointDirectory, inventory, input, paperBytes, evidenceChecker, deadline };
    publish?.('checking_evidence');
    try {
      await finalize({ ...options, candidate: { directory: input.output, report: original } });
    } catch (error) {
      const remaining = deadline - Date.now();
      if (!(error instanceof ReportValidationError) || !Array.isArray(original?.runs) || remaining < 15_000) throw error;
      const validationReserve = Math.min(60_000, Math.max(5_000, Math.floor(remaining / 4)));
      console.warn(`Repairing the hosted assessment report. ${error.message}`);
      repairDirectory = await mkdtemp(join(workspace, '.report-repair-'));
      publish?.('repairing_report');
      await workers.repairGeneratorReport({ paper: input.paper, output: repairDirectory, retainedOutput: input.output,
        checkpointDirectory, deadline: deadline - validationReserve, problem: error.message });
      publish?.('checking_evidence');
      await finalize({ ...options, candidate: { directory: repairDirectory, report: await readReport(repairDirectory) } });
    }
    if (input.primaryClaimTracking) {
      await continueHostedClaims({ input, checkpointDirectory, deadline,
        async resume(continuation) {
          const retained = workerProgress.campaigns.map(campaign => ({ ...campaign, trial: null, state: 'retained' }));
          publish?.('continuing_experiments', { ...workerProgress, campaigns: retained });
          const stopContinuation = new AbortController();
          const monitor = publish && publishCampaignProgress(continuation.output, frozen, stopContinuation.signal,
            workerStartedAt, ({ campaigns }) => {
              const updated = new Set(campaigns.map(campaign => campaign.experiment));
              publish('continuing_experiments', { ...workerProgress,
                campaigns: [...campaigns, ...retained.filter(campaign => !updated.has(campaign.experiment))]
                  .slice(0, MAX_SUMMARY_CAMPAIGNS) });
            }, onActivity, Date.now()).catch(() => {});
          try {
            await workers.resumeHostedClaims({ ...continuation, hostedAwsExchange: input.hostedAwsExchange });
          } finally {
            stopContinuation.abort();
            await monitor;
          }
        },
        onValidation: publish && (() => publish('checking_evidence')),
        preflightHelper: join(dirname(evidenceChecker), 'claim_preflight.py'),
        prepareReport: (report, coverage) => prepareHostedAssessmentHandoff({
          inventory, report, coverage, paperSha256: input.paperSha256, paperBytes, guidance: input.guidance,
        }),
        verifyEvidence: report => verifyHostedEvidence(evidenceChecker, deadline, report),
      });
    }
  } finally {
    if (repairDirectory) await rm(repairDirectory, { recursive: true, force: true });
    await rm(checkpointDirectory, { recursive: true, force: true });
  }
}
