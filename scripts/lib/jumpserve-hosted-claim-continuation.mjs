import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalJson, MAX_BUNDLE_BYTES } from '../../lib/jumpserve-assessment-bundle.ts';
import { primaryCoverageFile, readPrimaryClaimFile } from './jumpserve-primary-claim-file.mjs';

const runFile = promisify(execFile);
const protocolFile = 'experiment-protocol.json';
const reportFile = 'jumpserve-assessment.json';
export const capabilityReceiptFile = 'hosted-capabilities.json';
const recoveryReceiptFile = 'hosted-claim-recovery.json';
const startupMs = 30_000;

export function selectHostedAcquisitions(acquisitions, claims, availableSeconds) {
  const unresolved = new Set(claims.filter(claim => ['inconclusive', 'untested'].includes(claim.outcome)).map(claim => claim.id));
  const planned = new Set();
  const scheduled = new Set();
  const selected = [];
  const decisions = [];
  for (const acquisition of acquisitions) {
    const claimIds = acquisition.claim_ids.filter(id => unresolved.has(id));
    if (!claimIds.length) continue;
    for (const id of claimIds) planned.add(id);
    const { id, experiment_ids, estimated_seconds, environment } = acquisition;
    const availableClaims = claimIds.filter(id => !scheduled.has(id));
    let decision;
    if (!acquisition.fresh || acquisition.state === 'recorded') {
      decision = 'already-recorded-or-replay';
    } else if (acquisition.state !== 'ready') {
      decision = 'prerequisite-unavailable';
    } else if (!Number.isSafeInteger(estimated_seconds) || estimated_seconds <= 0) {
      decision = 'duration-unavailable';
    } else if (!availableClaims.length) {
      decision = 'overlapping-acquisition';
    } else if (estimated_seconds > availableSeconds) {
      decision = 'insufficient-time';
    } else {
      decision = 'selected';
      selected.push({ id, claim_ids: availableClaims, experiment_ids, estimated_seconds, environment });
      for (const id of availableClaims) scheduled.add(id);
      availableSeconds -= estimated_seconds;
    }
    decisions.push({ id, claim_ids: claimIds, decision, estimated_seconds, available_seconds: availableSeconds, blockers: acquisition.blockers });
  }
  for (const id of unresolved) {
    if (!planned.has(id)) decisions.push({ claim_ids: [id], decision: 'no-frozen-acquisition' });
  }
  return { selected, decisions };
}

function checkContinuation(original, originalCoverage, bundle, coverage, selected, startedAt) {
  const selectedClaims = new Set(selected.flatMap(acquisition => acquisition.claim_ids));
  const selectedExperiments = new Map(selected.flatMap(acquisition =>
    acquisition.experiment_ids.map(id => [id, new Set(acquisition.claim_ids)])));
  const priorRuns = new Map(original.runs.map(run => [run.id, run]));
  const runs = new Map(bundle.runs.map(run => [run.id, run]));
  if (original.runs.some(run => canonicalJson(run) !== canonicalJson(runs.get(run.id)))) {
    throw new Error('Continuation changed retained runs or measurements.');
  }
  const added = bundle.runs.filter(run => !priorRuns.has(run.id));
  if (!added.length || added.some(run => Date.parse(run.started_at) < startedAt ||
      run.measurements.some(item => !selectedExperiments.get(run.experiment_id)?.has(item.claim_id)))) {
    throw new Error('Continuation must add fresh measurements from the selected acquisitions.');
  }
  const priorFindings = new Map(original.claims.map(claim => [claim.id, claim]));
  if (bundle.claims.length !== original.claims.length || bundle.claims.some(claim => !priorFindings.has(claim.id) ||
      (!selectedClaims.has(claim.id) && canonicalJson(claim) !== canonicalJson(priorFindings.get(claim.id))))) {
    throw new Error('Continuation changed claims outside the selected acquisitions.');
  }
  const priorCoverage = new Map(originalCoverage.map(record => [record.id, record]));
  if (coverage.some(record => {
    const prior = priorCoverage.get(record.id);
    return selectedClaims.has(record.id)
      ? canonicalJson(record.attempts.slice(0, prior.attempts.length)) !== canonicalJson(prior.attempts)
      : canonicalJson(record) !== canonicalJson(prior);
  })) throw new Error('Continuation changed retained coverage.');
}

async function copyEvidenceTree(source, destination, limits) {
  const file = await lstat(source);
  if ((!file.isDirectory() && !file.isFile()) || ++limits.files > 10_000 ||
      (limits.bytes += file.isFile() ? file.size : 0) > 512 * 1024 * 1024) {
    throw new Error('Continuation evidence exceeds the retained archive limits.');
  }
  if (file.isFile()) {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    return;
  }
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const name of await readdir(source)) {
    await copyEvidenceTree(join(source, name), join(destination, name), limits);
  }
}

async function recordTimeLimits(report, coverage, plan, output, checkpointDirectory, prepareReport) {
  const scheduled = new Set(plan.selected.flatMap(item => item.claim_ids));
  let spareBytes = MAX_BUNDLE_BYTES - Buffer.byteLength(canonicalJson(report));
  let updated = false;
  for (const claim of report.claims) {
    if (scheduled.has(claim.id)) continue;
    const row = plan.decisions.find(item => item.decision === 'insufficient-time' && item.claim_ids.includes(claim.id));
    if (!row) continue;
    const finding = `${claim.finding}\n\nThe next planned acquisition required an estimated ${row.estimated_seconds} seconds. The worker had ${row.available_seconds} seconds available for it.`;
    const extraBytes = Buffer.byteLength(JSON.stringify(finding)) - Buffer.byteLength(JSON.stringify(claim.finding));
    if ([...finding].length > 2000 || extraBytes > spareBytes) continue;
    spareBytes -= extraBytes;
    claim.finding = finding;
    updated = true;
  }
  if (updated) {
    const bundle = prepareReport(report, coverage);
    const staged = join(checkpointDirectory, 'report-with-time-limits.json');
    await writeFile(staged, JSON.stringify(bundle), { flag: 'wx', mode: 0o600 });
    await rename(staged, join(output, reportFile));
  }
}

export async function continueHostedClaims({ input, workers, checkpointDirectory, preflightHelper, prepareReport, verifyEvidence, deadline }) {
  const { output, authorArtifacts } = input;
  const workspace = dirname(output);
  const receipt = join(workspace, recoveryReceiptFile);
  const writeReceipt = value => writeFile(receipt, JSON.stringify({ version: 1, ...value }), { mode: 0o600 })
    .catch(() => console.warn('Could not retain the hosted claim recovery receipt.'));
  const removeScratch = directory => rm(directory, { recursive: true, force: true })
    .catch(() => console.warn('Could not remove hosted claim continuation scratch files.'));
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    await writeReceipt({ status: 'deadline' });
    return;
  }
  let candidate;
  let verified;
  let decisions;
  let stage = 'preflight';
  try {
    const report = await readPrimaryClaimFile(join(output, reportFile), 650_000);
    const originalCoverage = await readPrimaryClaimFile(join(output, primaryCoverageFile));
    if (report.claims.every(claim => ['reproduced', 'discrepant'].includes(claim.outcome))) return;
    const capabilities = join(checkpointDirectory, capabilityReceiptFile);
    const { stdout } = await runFile('python3', ['-B', preflightHelper, '--protocol', join(output, protocolFile),
      '--checks', join(output, 'evidence', 'preflight', 'current'), '--capabilities', capabilities,
      ...(authorArtifacts ? ['--artifacts', authorArtifacts] : []), 'status'],
      { timeout: Math.min(30_000, Math.max(1, deadline - Date.now())), maxBuffer: 512_000 });
    const validationMs = Math.min(60_000, Math.max(5_000, Math.floor((deadline - Date.now()) / 5)));
    const continuationDeadline = deadline - validationMs;
    const availableSeconds = Math.max(0, Math.floor((continuationDeadline - Date.now() - startupMs) / 1000));
    const plan = selectHostedAcquisitions(JSON.parse(stdout).acquisitions, report.claims, availableSeconds);
    decisions = plan.decisions;
    await recordTimeLimits(report, originalCoverage, plan, output, checkpointDirectory, prepareReport);
    if (!plan.selected.length) {
      await writeReceipt({ status: 'no-ready-acquisition', decisions });
      return;
    }
    await writeFile(join(checkpointDirectory, 'continuation.json'), JSON.stringify(plan.selected), { flag: 'wx', mode: 0o400 });
    candidate = await mkdtemp(join(workspace, '.claim-continuation-'));
    stage = 'execution';
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    await workers.resumeHostedClaims({ ...input, output: candidate, retainedOutput: output, checkpointDirectory, deadline: continuationDeadline });
    stage = 'validation';
    const coverage = await readPrimaryClaimFile(join(candidate, primaryCoverageFile));
    const bundle = prepareReport(await readPrimaryClaimFile(join(candidate, reportFile), 650_000), coverage);
    checkContinuation(report, originalCoverage, bundle, coverage, plan.selected, startedAt);
    verified = await mkdtemp(join(workspace, '.continuation-verified-'));
    const limits = { files: 0, bytes: 0 };
    await copyEvidenceTree(output, verified, limits);
    await copyEvidenceTree(join(candidate, 'evidence'), join(verified, 'evidence'), limits);
    await writeFile(join(verified, reportFile), JSON.stringify(bundle), { mode: 0o600 });
    await writeFile(join(verified, primaryCoverageFile), JSON.stringify(coverage), { mode: 0o600 });
    await verifyEvidence(join(verified, reportFile));
  } catch {
    await writeReceipt({ status: 'retained-original', stage, decisions });
    if (verified) await removeScratch(verified);
    return;
  } finally {
    if (candidate) await removeScratch(candidate);
  }
  // The assessment is collected only after this worker exits. Restore the verified original if promotion fails.
  const previous = join(workspace, `${basename(verified)}-original`);
  let movedOriginal = false;
  try {
    await rename(output, previous);
    movedOriginal = true;
    await rename(verified, output);
  } catch {
    if (movedOriginal) await rename(previous, output);
    await removeScratch(verified);
    await writeReceipt({ status: 'retained-original', stage: 'promotion', decisions });
    return;
  }
  await removeScratch(previous);
  await writeReceipt({ status: 'added-verified-runs', decisions });
}
