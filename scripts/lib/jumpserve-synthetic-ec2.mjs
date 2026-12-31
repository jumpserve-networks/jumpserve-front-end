import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BATCH_SKILLS, batchCasePaths, PaperAssessmentError } from './jumpserve-synthetic-worker-inputs.mjs';
import { containerCodexSession } from './jumpserve-synthetic-containers.mjs';
import { wizardAnswersFile } from './jumpserve-hosted-wizard.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(scripts, 'jumpserve-synthetic-ec2.py');
const require = createRequire(import.meta.url);
const runFile = promisify(execFile);

export async function restoreAssessmentCheckpoint(bucket, assessment, region, destination, { finalOnly, signal } = {}) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await runFile('python3', ['-B', join(scripts, 'jumpserve-assessment-checkpoint.py'), 'restore',
    bucket, assessment, region, destination, ...(finalOnly ? ['--final-only'] : [])], { signal, timeout: 900_000 });
  return await stat(destination).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

export function retireAssessmentEvidenceDisks(region, assessment) {
  return runFile('python3', ['-B', launcher, 'retire-checkpoint-disks', region,
    ...(assessment ? ['--assessment', assessment] : [])], { timeout: 60_000 });
}

async function stageHostedAssessmentValidators(payload) {
  const workerScripts = join(payload, 'scripts', 'lib');
  await mkdir(workerScripts, { recursive: true, mode: 0o700 });
  for (const name of ['register-typescript.mjs', 'jumpserve-activity-lines.mjs', 'jumpserve-primary-claim-file.mjs',
    'jumpserve-hosted-assessment-handoff.mjs', 'jumpserve-hosted-claim-continuation.mjs', 'jumpserve-hosted-wizard.mjs']) {
    await copyFile(join(scripts, 'lib', name), join(workerScripts, name));
  }
  for (const name of ['assessment-dependencies.ts', 'assessment-execution-time.ts', 'assessment-primary-claims.ts', 'hosted-assessment-wizard.ts', 'jumpserve-assessment-bundle.ts', 'paper-breakdown-evidence.ts',
    'paper-detail-dependencies.ts', 'paper-field-limits.ts', 'platform-worker-heartbeat.ts', 'research-paper-breakdown.ts',
    'uploaded-worker-summary.ts']) {
    await copyFile(join(scripts, '..', 'lib', name), join(payload, 'lib', name));
  }
  // Use the same installed AJV and its runtime dependencies on the worker as on the coordinator.
  const manifestPath = require.resolve('ajv/package.json');
  const ajvRequire = createRequire(manifestPath);
  for (const name of ['ajv', ...Object.keys(require(manifestPath).dependencies)]) {
    const directory = dirname(ajvRequire.resolve(`${name}/package.json`));
    await cp(directory, join(payload, 'node_modules', name), { recursive: true });
  }
}

class WorkerReadinessError extends PaperAssessmentError {}

function awsOptions({ profile, region, instanceProfile, instanceType }) {
  return ['--profile', profile, '--region', region, '--instance-profile', instanceProfile, '--instance-type', instanceType];
}

function controllerEnvironment() {
  const env = { ...process.env };
  for (const name of ['JUMPSERVE_BATCH_CODEX_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[name];
  return env;
}

export function inspectEc2Batch(settings) {
  const check = spawnSync('python3', ['-B', launcher, 'check', ...awsOptions(settings)],
    { encoding: 'utf8', timeout: 50_000, env: controllerEnvironment() });
  if (check.status !== 0) throw new Error(`EC2 runtime check failed. ${check.stderr?.trim() || check.error?.code || check.status}`);
  return JSON.parse(check.stdout);
}

export async function stageCleanupVerified(stageDirectory, assessmentId) {
  try {
    // The lease journal is written by the coordinator after AWS cleanup succeeds.
    const lease = JSON.parse(await readFile(join(stageDirectory, 'aws-lease', 'state.json'), 'utf8'));
    return typeof assessmentId === 'string' && lease.assessment_id === assessmentId &&
      Array.isArray(lease.stacks) && lease.stacks.length === 1 && lease.stacks[0]?.cleaned === true;
  } catch {
    return false;
  }
}

async function executeStage(args, apiKey, terminal, { signal: cancellation, stageDirectory, assessmentId }) {
  cancellation?.throwIfAborted();
  const child = spawn('python3', ['-B', launcher, 'run', ...args], { env: controllerEnvironment(),
    detached: true, stdio: ['pipe', terminal ? 'pipe' : 'ignore', 'pipe'] });
  if (terminal) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', terminal.append);
  let diagnostic = '';
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  if (cancellation) {
    cancellation.addEventListener('abort', interrupt, { once: true });
  } else {
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
  }
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192); });
  try {
    child.stdin.end(apiKey === undefined ? undefined : `${apiKey}\n`);
    const [status, signal] = await once(child, 'close');
    if (status !== 0 || (interrupted && !cancellation)) {
      cancellation?.throwIfAborted();
      const message = `EC2 stage ${interrupted ? 'interrupted' : `exited with ${status ?? signal}`}. ${diagnostic.trim()}`;
      if (!interrupted && await stageCleanupVerified(stageDirectory, assessmentId)) {
        const readiness = await readFile(join(stageDirectory, 'worker-readiness-failure'), 'utf8').catch(() => null);
        if (readiness === 'ssm_not_ready') throw new WorkerReadinessError(message);
        throw new PaperAssessmentError(message);
      }
      throw new Error(message);
    }
  } finally {
    cancellation?.removeEventListener('abort', interrupt);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

export function createEc2Workers({ settings, snapshot, workflowFiles, timeoutMs, generatorTimeoutMs = timeoutMs,
  model, apiKey, openTerminal, offlineExperiments = false, persistentGenerator = false }) {
  const workerAuth = settings.workerAuthVolume;
  const authMode = workerAuth ? 'worker-chatgpt' : apiKey === undefined ? 'chatgpt' : 'api-key';
  const live = Boolean(openTerminal && workerAuth);
  async function stage(role, input, stageDirectory) {
    input.signal?.throwIfAborted();
    const caseDirectory = dirname(stageDirectory);
    const paperId = basename(caseDirectory);
    const payload = join(stageDirectory, 'payload');
    const staged = batchCasePaths(join(payload, 'case'));
    const isVerifier = role === 'verifier';
    const stageTimeoutMs = isVerifier ? timeoutMs : generatorTimeoutMs;
    await mkdir(stageDirectory, { mode: 0o700 });
    if (input.wizardState) {
      await writeFile(join(stageDirectory, wizardAnswersFile), JSON.stringify(input.wizardState), { flag: 'wx', mode: 0o600 })
        .catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
    await mkdir(isVerifier ? staged.output : staged.artifactDirectory, { recursive: true, mode: 0o700 });
    await mkdir(join(payload, 'lib'), { mode: 0o700 });
    await mkdir(join(payload, 'skills'), { mode: 0o700 });
    const imageContext = join(payload, 'worker-image');
    await mkdir(imageContext, { mode: 0o700 });
    try {
      await copyFile(input.paper, staged.paper);
      if (input.authorArtifacts) {
        if (isVerifier || !offlineExperiments) throw new Error('Author artifacts require an isolated Generator worker.');
        await cp(input.authorArtifacts, join(staged.caseDirectory, 'author-artifacts'), { recursive: true, errorOnExist: true, force: false });
        await copyFile(join(scripts, 'lib', 'jumpserve-author-artifacts.mjs'), join(payload, 'lib', 'jumpserve-author-artifacts.mjs'));
      }
      if (input.assessmentMaterials) {
        if (isVerifier || !offlineExperiments) throw new Error('Supporting materials require an isolated Generator worker.');
        await cp(input.assessmentMaterials, join(staged.caseDirectory, 'assessment-materials'),
          { recursive: true, errorOnExist: true, force: false });
      }
      for (const skill of isVerifier ? Object.values(BATCH_SKILLS) : [BATCH_SKILLS.generator]) {
        await cp(join(snapshot, skill), join(payload, 'skills', skill), { recursive: true, errorOnExist: true, force: false });
      }
      if (isVerifier) {
        await copyFile(input.key, staged.key);
        await cp(input.artifactDirectory, staged.artifactDirectory, { recursive: true, errorOnExist: true, force: false });
      }
      await copyFile(join(scripts, 'jumpserve-synthetic-batch.Dockerfile'), join(imageContext, 'Dockerfile'));
      if (!isVerifier) {
        for (const file of ['guest-init.sh', 'guest-launch.py', 'linux-testbed.py', 'worker-dependencies.py', 'dependency-mirror.mjs']) {
          await copyFile(join(scripts, 'jumpserve-linux-testbed', file), join(imageContext, file));
        }
        await copyFile(join(scripts, '..', 'skills', BATCH_SKILLS.generator, 'scripts', 'hosted_aws_testbed.py'),
          join(imageContext, 'hosted_aws_testbed.py'));
      }
      await copyFile(join(scripts, 'jumpserve-synthetic-ec2-worker.mjs'), join(payload, 'worker.mjs'));
      await copyFile(join(scripts, 'jumpserve-collect-worker-output.py'), join(payload, 'collect-worker-output.py'));
      if (input.checkpointBucket) {
        await copyFile(join(scripts, 'jumpserve-assessment-checkpoint.py'), join(payload, 'assessment-checkpoint.py'));
        await copyFile(join(scripts, 'jumpserve-hosted-aws-exchange.py'), join(payload, 'hosted-aws-exchange.py'));
      }
      for (const file of ['jumpserve-synthetic-containers.mjs', 'jumpserve-synthetic-worker-inputs.mjs',
        'jumpserve-synthetic-activity.mjs', 'jumpserve-synthetic-activity-schema.json', 'jumpserve-synthetic-terminal-proxy.mjs',
        'jumpserve-primary-claim-file.mjs']) {
        await copyFile(join(scripts, 'lib', file), join(payload, 'lib', file));
      }
      if (input.primaryClaimTracking) await stageHostedAssessmentValidators(payload);
      await writeFile(join(payload, 'job.json'), JSON.stringify({ role, guidance: input.guidance, model, timeoutMs: stageTimeoutMs, workflowFiles, terminal: live,
        ...(offlineExperiments ? { offlineExperiments: true } : {}),
        ...(offlineExperiments && workerAuth && persistentGenerator && !isVerifier ? { persistentGenerator: true } : {}),
        ...(offlineExperiments && settings.instanceType === 'c8i.large' ? { acceleratedTestbed: true } : {}),
        ...(input.primaryClaimTracking ? { primaryClaimTracking: true } : {}),
        ...(input.wizardState ? { wizardEnabled: true } : {}),
        ...(input.wizardStep && { wizardStep: input.wizardStep }),
        ...(input.checkpointBucket ? { assessmentDeadline: input.assessmentDeadline, durableCheckpoints: true,
          ...(input.extensionBudget && { extensionBudget: input.extensionBudget }) } : {}),
        ...(input.authorArtifacts ? { authorArtifacts: true } : {}),
        ...(input.assessmentMaterials ? { assessmentMaterials: true, followUp: input.followUp === true } : {}),
        ...(isVerifier ? { expected: input.expected, rubric: input.rubric } : { paperSha256: input.paperSha256 }) }),
      { flag: 'wx', mode: 0o600 });
      if (authMode === 'chatgpt') {
        const session = containerCodexSession(role, input, workflowFiles, model);
        await writeFile(join(stageDirectory, 'session.json'), JSON.stringify({ ...session, timeoutMs: stageTimeoutMs }), { flag: 'wx', mode: 0o600 });
      }

      input.signal?.throwIfAborted();
      const terminal = live ? openTerminal(paperId, role) : undefined;
      try {
        const leaseMinutes = Math.ceil(stageTimeoutMs / 60_000) + (offlineExperiments ? 40 : 20);
        await executeStage([...awsOptions(settings), '--role', role, '--stage', stageDirectory,
          '--assessment-id', input.assessmentId, '--ttl-minutes', String(leaseMinutes),
          ...(offlineExperiments ? ['--detached'] : []),
          ...(input.checkpointBucket ? ['--checkpoint-bucket', input.checkpointBucket,
            '--assessment-deadline', String(input.assessmentDeadline)] : []),
          '--codex-auth', authMode, ...(workerAuth ? ['--worker-auth-volume', workerAuth, '--worker-zone', settings.workerZone] : []),
          ...(settings.workerSubnet ? ['--worker-subnet', settings.workerSubnet, '--worker-security-group', settings.workerSecurityGroup] : []),
          ...(terminal ? ['--terminal'] : [])], apiKey, terminal,
        { signal: input.signal, stageDirectory, assessmentId: input.assessmentId });
      } finally {
        await terminal?.finish();
      }
      const returned = join(stageDirectory, 'retrieved', 'case');
      const preflight = isVerifier ? await readFile(join(returned, 'preflight.json'), 'utf8').then(JSON.parse).catch(error => {
        if (error instanceof SyntaxError || error.code === 'ENOENT' || error.code === 'EISDIR') {
          throw new PaperAssessmentError('The Verifier did not return a valid evidence preflight record.', { cause: error });
        }
        throw error;
      }) : undefined;
      const returnedOutput = join(returned, role);
      const returnedDirectory = await stat(returnedOutput).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!returnedDirectory?.isDirectory()) throw new PaperAssessmentError(`The ${role} did not return its output directory.`);
      if (input.checkpointBucket) return;
      const temporary = await mkdtemp(join(caseDirectory, `.${role}-received-`));
      try {
        const complete = join(temporary, 'output');
        await cp(returnedOutput, complete, { recursive: true, errorOnExist: true, force: false });
        // The batch creates an empty output directory before provisioning. Publish only a complete copy.
        await rename(complete, input.output);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      return preflight;
    } finally {
      await rm(payload, { recursive: true, force: true });
      for (const file of ['.model-key', 'identity', 'identity.pub', 'input.tar.gz', 'session.json', '.controller-scorecard.json']) {
        await rm(join(stageDirectory, file), { force: true });
      }
    }
  }

  async function runStage(role, input) {
    const stageDirectory = join(dirname(input.output), `ec2-${role}`);
    try {
      return await stage(role, input, stageDirectory);
    } catch (error) {
      if (!(error instanceof WorkerReadinessError)) throw error;
      input.signal?.throwIfAborted();
      await rename(stageDirectory, `${stageDirectory}-provisioning-attempt-1`);
      return stage(role, input, stageDirectory);
    }
  }

  return { generate: input => runStage('generator', input), reviewOnInstance: input => runStage('verifier', input) };
}
