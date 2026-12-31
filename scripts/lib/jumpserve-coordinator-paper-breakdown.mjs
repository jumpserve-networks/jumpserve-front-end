import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parsePrimaryClaimInventory } from '../../lib/assessment-primary-claims.ts';
import { HOSTED_BREAKDOWN_MAX_PDF_BYTES } from '../../lib/hosted-paper-breakdown.ts';
import { parseWizardSnapshot, WIZARD_SNAPSHOT_LIMIT } from '../../lib/hosted-assessment-wizard.ts';
import { canonicalJson } from '../../lib/jumpserve-assessment-bundle.ts';
import { primaryInventoryFile, readPrimaryClaimFile } from './jumpserve-primary-claim-file.mjs';

const runFile = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const bubblewrap = '/usr/bin/bwrap';
const producer = 'coordinator-text-v1';
const receiptFile = 'wizard-step-2.json';

export function paperSandboxArgs({ pdf, sha256, bytes, node, dependencies }) {
  return [
    '--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--dev', '/dev', '--tmpfs', '/tmp', '--setenv', 'HOME', '/tmp',
    '--ro-bind', node, '/app/node', '--ro-bind', join(root, 'lib'), '/app/lib',
    '--ro-bind', join(root, 'scripts'), '/app/scripts', '--ro-bind', join(root, 'skills'), '/app/skills',
    '--ro-bind', dependencies, '/app/node_modules',
    '--ro-bind', pdf, '/input.pdf', '--chdir', '/app',
    '/app/node', '--max-old-space-size=192', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--import', '/app/scripts/lib/register-typescript.mjs', '/app/scripts/jumpserve-extract-hosted-paper.mjs',
    sha256, String(bytes),
  ];
}

function parseBreakdown(value) {
  const snapshot = parseWizardSnapshot(value?.snapshot);
  if (typeof value?.ready !== 'boolean' || !snapshot || snapshot.experiments || snapshot.activity ||
    Object.values(snapshot.questions ?? {}).some(question => question.step !== 2)) return null;
  if (!value.ready) return snapshot.overview ? null : { ready: false, snapshot };
  if (!snapshot.overview) return null;
  try {
    return { ready: true, snapshot, claims: parsePrimaryClaimInventory(value.claims) };
  } catch {
    return null;
  }
}

async function readResult(directory, record) {
  const { step, producer: recordedBy, ready, snapshot, context } = record;
  if (step !== 2 || recordedBy !== producer || typeof context !== 'string') {
    throw new Error('The coordinator breakdown checkpoint has invalid provenance.');
  }
  const claims = ready ? await readPrimaryClaimFile(join(directory, primaryInventoryFile), WIZARD_SNAPSHOT_LIMIT) : undefined;
  const result = parseBreakdown({ ready, snapshot, claims });
  if (!result) throw new Error('The saved coordinator breakdown is invalid.');
  return { result, context };
}

async function runCheckpoint(action, { bucket, assessmentId, region, directory, etag, signal }) {
  const { stdout } = await runFile('python3', [
    '-B', join(root, 'scripts/jumpserve-assessment-checkpoint.py'), action, bucket, assessmentId, region, directory,
    ...(etag ? ['--etag', etag] : []),
  ], { signal, timeout: 35_000, maxBuffer: 64_000 });
  return JSON.parse(stdout);
}

async function readPaper(pdf, source, signal) {
  const { stdout } = await runFile(bubblewrap, paperSandboxArgs({
    pdf, sha256: source.sha256, bytes: source.byte_count, node: await realpath(process.execPath),
    dependencies: await realpath(join(root, 'node_modules')),
  }), { env: { PATH: '/usr/bin:/bin' }, signal, timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 1_300_000 });
  return JSON.parse(stdout);
}

export async function tryCoordinatorPaperBreakdown(
  { directory, pdf, source, guidance, state, assessmentId, bucket, region, attempt, deadline, signal, prepare, confirmLease },
  { checkpoint = runCheckpoint, extract = readPaper,
    sandboxAvailable = () => access(bubblewrap, constants.X_OK).then(() => true, () => false) } = {},
) {
  if (source.byte_count > HOSTED_BREAKDOWN_MAX_PDF_BYTES || !await sandboxAvailable()) return null;
  const context = createHash('sha256').update(canonicalJson({
    paper: source.sha256, guidance: guidance.sha256, answers: state.answers,
  })).digest('hex');
  const scratch = await mkdtemp(join(directory, '.paper-breakdown-'));
  const checkpointArgs = { bucket, assessmentId, region, signal };
  try {
    const previous = join(scratch, 'previous');
    const retained = await checkpoint('read-breakdown', { ...checkpointArgs, directory: previous });
    if (retained.status === 'worker') return null;
    if (retained.status === 'saved') {
      const frozen = join(previous, 'hosted-checkpoint');
      const record = await readPrimaryClaimFile(join(frozen, receiptFile), WIZARD_SNAPSHOT_LIMIT);
      const saved = await readResult(frozen, record);
      if (saved.result.ready || saved.context === context) {
        return { ...saved.result, savedAt: retained.saved_at };
      }
    } else if (retained.status !== 'empty') {
      throw new Error('The coordinator did not confirm the paper breakdown checkpoint.');
    }
    const resultPath = join(directory, `.paper-breakdown-${context}.json`);
    let result;
    try {
      result = parseBreakdown(await readPrimaryClaimFile(resultPath, WIZARD_SNAPSHOT_LIMIT));
      if (!result) return null;
    } catch (error) {
      // An empty or invalid attempt file means the model call may already have been submitted.
      if (error.code !== 'ENOENT' || attempt > 1 || deadline - Date.now() < 45_000) return null;
      const paper = await extract(pdf, source, signal).catch(() => null);
      signal.throwIfAborted();
      if (!paper) return null;
      await writeFile(resultPath, '', { flag: 'wx', mode: 0o600, flush: true });
      result = parseBreakdown(await prepare(paper).catch(() => null));
      signal.throwIfAborted();
      if (!result) return null;
      await writeFile(`${resultPath}.tmp`, JSON.stringify(result), { mode: 0o600, flush: true });
      await rename(`${resultPath}.tmp`, resultPath);
    }
    const pending = join(scratch, 'pending');
    const frozen = join(pending, 'hosted-checkpoint');
    const generator = join(pending, 'generator');
    await mkdir(frozen, { recursive: true, mode: 0o700 });
    await mkdir(generator, { mode: 0o700 });
    await writeFile(join(frozen, receiptFile), JSON.stringify({
      step: 2, producer, context, ready: result.ready, snapshot: result.snapshot,
    }), { mode: 0o600 });
    if (result.ready) {
      const inventory = JSON.stringify(result.claims);
      await writeFile(join(frozen, primaryInventoryFile), inventory, { mode: 0o600 });
      await writeFile(join(generator, primaryInventoryFile), inventory, { mode: 0o600 });
    }
    // Once publication is attempted, a retry must reconcile the manifest before another worker can start.
    await confirmLease();
    const { saved_at: savedAt } = await checkpoint('save-breakdown', {
      ...checkpointArgs, directory: pending, etag: retained.etag,
    });
    if (typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) {
      throw new Error('The coordinator did not confirm that it saved the paper breakdown.');
    }
    return { ...result, savedAt };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
