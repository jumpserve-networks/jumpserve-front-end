import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareAssessmentBundle } from '../../lib/jumpserve-assessment-bundle.ts';
import { MAX_REVIEWED_ASSESSMENT_BYTES, prepareVerifierResult } from '../../lib/jumpserve-verification.ts';
import { isResearchId } from '../../lib/research-experiment-queue.ts';
import { DEFAULT_TRAINING_SET, isTrainingSetId } from '../../lib/training-batch.ts';
import { BATCH_SKILLS, batchCasePaths, PaperAssessmentError, requireReviewPreflight } from './jumpserve-synthetic-worker-inputs.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const digest = /^[a-f0-9]{64}$/;
const recoverableFormats = new Set(['/evidence_integrity', '/']
  .map(path => `Scorecard does not match jumpserve-verifier-scorecard-v1 at ${path}.`));

export async function stageBatchGuidance({ skillsDirectory, snapshot, published, previous, roles = Object.keys(BATCH_SKILLS) }) {
  const guidance = {};
  const workflowFiles = {};
  for (const role of roles) {
    const directory = BATCH_SKILLS[role];
    const revision = (previous ?? published)?.[role];
    const legacy = previous && revision?.source === 'bundled';
    const legacyFile = 'references/workflow.md';
    const staged = join(snapshot, directory);
    let workflowFile = legacy ? legacyFile : 'published-workflow.md';
    let bytes;
    if (previous) {
      bytes = await readFile(join(staged, workflowFile)).catch(error => {
        // Older published snapshots stored the pinned text at the legacy path.
        if (legacy || revision?.source !== 'supabase' || error.code !== 'ENOENT') throw error;
        workflowFile = legacyFile;
        return readFile(join(staged, workflowFile));
      });
    } else {
      if (revision?.role !== role || typeof revision.instructions !== 'string' || !revision.instructions.trim() ||
          Buffer.byteLength(revision.instructions) > 24_000) {
        throw new Error(`Published ${role} guidance is required.`);
      }
      bytes = revision.instructions;
    }
    const checksum = sha256(bytes);
    if (revision?.sha256 !== checksum || (!legacy &&
        ((previous && revision.source !== 'supabase') || !isResearchId(revision.version_id) ||
          !Number.isSafeInteger(revision.version_number) || revision.version_number < 1))) {
      throw new Error(`Could not verify the pinned ${role} workflow.`);
    }
    guidance[role] = legacy ? { source: 'bundled', sha256: checksum }
      : { source: 'supabase', version_id: revision.version_id, sha256: checksum, version_number: revision.version_number };
    workflowFiles[role] = workflowFile;
  }
  if (!previous) {
    // Verify every selected revision before creating any skill snapshot.
    for (const role of roles) {
      const directory = BATCH_SKILLS[role];
      const staged = join(snapshot, directory);
      await cp(join(skillsDirectory, directory), staged, { recursive: true, errorOnExist: true, force: false });
      await writeFile(join(staged, workflowFiles[role]), published[role].instructions, { flag: 'wx', mode: 0o600 });
    }
  }
  return { guidance, workflowFiles };
}

function fullRubric(key) {
  if (Array.isArray(key.rubric?.assertions)) return key.rubric.assertions.map(({ id, points }) => [id, points]);
  const rule = key.rubric?.original_rules;
  if (!rule) throw new Error('Answer key has no rubric.');
  if (rule.categories) return Object.entries(rule.categories);
  return Object.entries(rule).filter(([id]) => !['maximum', 'maximum_score', 'total_points'].includes(id))
    .flatMap(([id, value]) => Number.isSafeInteger(value) ? [[id, value]] :
      (/_\d+$/.test(id) ? [[id, Number(id.split('_').at(-1))]] : []));
}

export async function inventoryTrainingSet(root, trainingSet = DEFAULT_TRAINING_SET) {
  if (!isTrainingSetId(trainingSet)) throw new Error('Unknown training set.');
  const papers = join(root, 'pdfs', 'synthetic_papers');
  const keys = join(root, 'answer-keys');
  const setPapers = join(papers, trainingSet);
  const setKeys = join(keys, trainingSet);
  if (trainingSet !== DEFAULT_TRAINING_SET) return inventory(setPapers, setKeys);
  const entry = await stat(setPapers).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  // Code-only updates can still use inputs from an older coordinator package.
  return entry ? inventory(setPapers, setKeys) : inventory(papers, keys);
}

export async function inventory(papersDirectory, keysDirectory) {
  const keys = new Map();
  for (const directory of ['development', 'held-out']) {
    const split = directory === 'held-out' ? 'held_out' : directory;
    const entries = await readdir(join(keysDirectory, directory), { withFileTypes: true }).catch(error => {
      if (directory === 'held-out' && error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      if (!entry.isFile()) throw new Error(`Answer key must be a regular file (${entry.name}).`);
      const path = join(keysDirectory, directory, entry.name);
      const raw = await readFile(path);
      const key = JSON.parse(raw);
      const claimIds = (key.claims ?? [key.claim]).map(claim => claim?.id);
      if (key.schema_version !== 1 || key.split !== split || !identifier.test(key.paper_id ?? '') ||
          !digest.test(key.paper?.sha256 ?? '') || !claimIds.length ||
          claimIds.some(id => typeof id !== 'string' || !identifier.test(id)) || new Set(claimIds).size !== claimIds.length) {
        throw new Error(`Invalid benchmark key metadata (${entry.name}).`);
      }
      if (keys.has(key.paper.sha256)) throw new Error(`Multiple keys match a paper (${entry.name}).`);
      const rubric = fullRubric(key);
      const rubricMaximum = rubric.reduce((total, [, points]) => total + points, 0);
      if (!rubric.length || new Set(rubric.map(([id]) => id)).size !== rubric.length ||
          rubric.some(([id, points]) => typeof id !== 'string' || !identifier.test(id) || !Number.isSafeInteger(points) || points <= 0) ||
          (key.rubric.maximum !== undefined && key.rubric.maximum !== rubricMaximum)) {
        throw new Error(`Invalid full rubric (${entry.name}).`);
      }
      keys.set(key.paper.sha256, { paperId: key.paper_id, split, keyPath: path, keySha256: sha256(raw),
        claimIds, rubricMaximum, rubric });
    }
  }

  const ids = new Set();
  const cases = [];
  const papers = await readdir(papersDirectory, { withFileTypes: true });
  for (const entry of papers.filter(item => item.name.endsWith('.pdf')).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!entry.isFile()) throw new Error(`PDF must be a regular file (${entry.name}).`);
    const paperPath = join(papersDirectory, entry.name);
    const paperSha256 = sha256(await readFile(paperPath));
    const key = keys.get(paperSha256);
    if (!key) throw new Error(`No answer key matches ${entry.name} by SHA-256.`);
    if (ids.has(key.paperId)) throw new Error(`Duplicate paper ID (${key.paperId}).`);
    ids.add(key.paperId);
    cases.push({ ...key, paperName: entry.name, paperPath, paperSha256 });
  }
  if (!cases.length) throw new Error('No synthetic PDFs found.');
  return cases;
}

async function readArtifact(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') {
      throw new PaperAssessmentError('Expected a bounded regular output file.', { cause: error });
    }
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new PaperAssessmentError('Expected a bounded regular output file.');
    const bytes = await handle.readFile();
    if (bytes.length > limit) throw new PaperAssessmentError('Output exceeded its size limit.');
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
}

async function stageInput(input, expectedHash, path) {
  const bytes = await readFile(input).catch(error => {
    if (error.code === 'ENOENT') throw new PaperAssessmentError('A pinned paper input is missing.', { cause: error });
    throw error;
  });
  if (sha256(bytes) !== expectedHash) throw new PaperAssessmentError('A batch input changed after inventory.');
  await writeFile(path, bytes, { flag: 'wx', mode: 0o644 });
}

function requireGuidance(actual, pinned) {
  if (!actual || actual.source !== pinned.source || actual.sha256 !== pinned.sha256 || actual.version_id !== pinned.version_id) {
    throw new Error('Output does not identify the pinned skill guidance.');
  }
}

// Wrap pure validation, leaving shared filesystem and persistence failures to the batch.
function validatePaperOutput(validate) {
  try {
    return validate();
  } catch (error) {
    throw new PaperAssessmentError(error.message, { cause: error });
  }
}

function artifactGuidance({ source, version_id, sha256 }) {
  return source === 'supabase' ? { source, version_id, sha256 } : { source, sha256 };
}

function reviewInputs(caseDirectory, guidance, rubric) {
  return { ...batchCasePaths(caseDirectory), guidance, rubric };
}

export async function readCheckedGeneratorArtifact(testCase, review, guidance) {
  const artifact = await readArtifact(join(review.artifactDirectory, 'jumpserve-assessment.json'), MAX_REVIEWED_ASSESSMENT_BYTES);
  const { size } = await stat(review.paper);
  validatePaperOutput(() => {
    const { bundle } = prepareAssessmentBundle(JSON.parse(artifact));
    if (bundle.paper.sha256 !== testCase.paperSha256 || bundle.paper.byte_count !== size) {
      throw new Error('Generator artifact is for a different PDF.');
    }
    requireGuidance(bundle.skill_instructions, guidance);
  });
  return artifact;
}

async function checkedPreflight(testCase, artifact, review, preflight) {
  const expected = { paper_id: testCase.paperId, paper_sha256: testCase.paperSha256,
    answer_key_sha256: testCase.keySha256, assessment_sha256: sha256(artifact) };
  return requireReviewPreflight(await preflight(review, expected), expected);
}

async function readGrade(review, preflight) {
  const raw = await readArtifact(join(review.output, 'scorecard.json'), 90_000);
  let grade;
  try {
    grade = JSON.parse(raw);
  } catch (error) {
    throw new PaperAssessmentError('Could not parse the Verifier scorecard JSON.', { cause: error });
  }
  let corrected = false;
  if (preflight.pdf_bytes_checked === true) {
    if (grade && typeof grade === 'object' && !Array.isArray(grade)) {
      for (const field of ['paper_sha256', 'answer_key_sha256', 'assessment_sha256']) {
        // The independent preflight already matched the exact inputs. A supplied
        // value still has to pass the schema and input-identity checks.
        if (!Object.hasOwn(grade, field)) {
          grade[field] = preflight[field];
          corrected = true;
        }
      }
    }
    // These flags duplicate the successful trusted preflight and are kept in the raw output.
    if (grade?.evidence_integrity?.pdf_bytes_checked === true) {
      delete grade.evidence_integrity.pdf_bytes_checked;
      corrected = true;
    }
    if (grade?.preflight?.exit_code === 0 && grade.preflight.pdf_bytes_checked === true &&
        Object.keys(grade.preflight).length === 2) {
      delete grade.preflight;
      corrected = true;
    }
  }
  return { grade, corrected };
}

async function saveCorrectedGrade(review, grade) {
  await writeFile(join(review.output, 'scorecard.validated.json'), JSON.stringify(grade, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
}

function evaluateScorecard(testCase, artifact, grade, preflight, pinned) {
  const { scorecard } = prepareVerifierResult(artifact, grade, { deriveScoreTotals: true });
  requireGuidance(scorecard.skill_instructions, pinned);
  if (scorecard.paper_id !== testCase.paperId || scorecard.split !== testCase.split ||
      scorecard.answer_key_sha256 !== testCase.keySha256 || scorecard.mode !== 'fresh' ||
      scorecard.assessment_sha256 !== preflight.assessment_sha256 ||
      scorecard.evidence_integrity.status !== preflight.evidence_integrity.status ||
      scorecard.evidence_integrity.verified_runs !== preflight.evidence_integrity.verified_runs ||
      testCase.claimIds.length !== scorecard.claims.length ||
      !testCase.claimIds.every(id => scorecard.claims.some(claim => claim.key_claim_id === id))) {
    throw new Error('Scorecard does not match the pinned paper, key, or evidence preflight.');
  }
  const score = scorecard.score;
  if (!score) return { scorecard, problem: 'Verifier did not award a score.' };
  if (score.rubric_maximum !== testCase.rubricMaximum || scorecard.rubric.length !== testCase.rubric.length ||
      !testCase.rubric.every(([id, points]) => scorecard.rubric.some(item => item.criterion === id && item.maximum === points))) {
    throw new Error('Scorecard does not match the pinned rubric.');
  }
  if (scorecard.status !== 'scored' || scorecard.evidence_integrity.status !== 'verified' ||
      scorecard.blockers.length || scorecard.critical_failures.length) {
    return { scorecard, problem: 'Verifier could not complete scoring with verified evidence.' };
  }
  const fullCredit = score.earned === score.applicable_maximum && score.earned === score.rubric_maximum &&
    scorecard.rubric.every(item => item.earned === item.maximum) &&
    scorecard.claims.every(claim => claim.assessment === 'correct');
  return { scorecard, status: fullCredit ? 'passed' : 'completed' };
}

async function runBatch({ output, cases, guidance, runtime, generate, preflight, verify, reviewOnInstance,
  workerPool = [{ generate, preflight, verify, reviewOnInstance }], persistence, recoverFormat = false,
  signal: externalSignal, progress = () => {},
  now = () => performance.now() }) {
  if (!workerPool.length) throw new Error('A synthetic batch requires at least one worker.');
  const parallel = workerPool.length > 1;
  if (parallel && recoverFormat) throw new Error('Format recovery requires the original sequential batch.');
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
  const workerCancellation = parallel || externalSignal ? { signal } : {};
  let stop;
  const statePath = join(output, 'batch.json');
  const generatorGuidance = artifactGuidance(guidance.generator);
  const verifierGuidance = artifactGuidance(guidance.verifier);
  const plan = cases.map(item => ({ paper_id: item.paperId, pdf: item.paperName, paper_sha256: item.paperSha256,
    answer_key_sha256: item.keySha256, split: item.split, rubric_maximum: item.rubricMaximum }));
  const state = recoverFormat ? JSON.parse(await readArtifact(statePath, 256_000)) :
    { mode: 'fresh', status: 'running', started_at: new Date().toISOString(), guidance, runtime,
      cases: plan.map(item => ({ ...item, status: 'pending', steps: {} })) };
  let journalWrites = Promise.resolve();
  const persist = () => {
    const snapshot = JSON.stringify(state, null, 2) + '\n';
    const temporary = `${statePath}.tmp`;
    const write = journalWrites.then(async () => {
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, statePath);
    });
    journalWrites = write.catch(() => {});
    return write;
  };
  const reportProgress = (item, phase) => progress(item.paper_id, phase, item.pdf, item.database?.assessment_id);
  async function saveGenerator(item, paper, artifact) {
    if (!persistence || item.database?.generator_result_id) return;
    item.database ??= { assessment_id: randomUUID() };
    await persist();
    item.database.generator_result_id = await persistence.generator(item.database.assessment_id, paper, JSON.parse(artifact));
    await persist();
  }
  async function saveVerifier(item, artifact, grade) {
    if (!persistence || item.database?.verification_id) return;
    item.database.verification_id = await persistence.verifier(item.database.assessment_id, artifact, grade);
    await persist();
  }

  let firstIndex = 0;
  if (recoverFormat) {
    const index = state.cases.findIndex(item => item.paper_id === state.stop?.paper_id);
    if (state.mode !== 'fresh' || state.status !== 'stopped' || state.stop?.phase !== 'verifying' ||
        !recoverableFormats.has(state.stop.reason) || index < 0 || state.cases.length !== plan.length ||
        JSON.stringify(state.runtime) !== JSON.stringify(runtime) || JSON.stringify(state.guidance) !== JSON.stringify(guidance) ||
        !plan.every((item, offset) => {
          const previous = state.cases[offset];
          const validStatuses = offset < index ? ['passed', 'completed'] : [offset === index ? 'stopped' : 'pending'];
          return validStatuses.includes(previous.status) && Object.entries(item).every(([key, value]) => previous[key] === value);
        })) {
      throw new Error('Only a stopped scorecard with a known format error and the original batch inputs can be recovered.');
    }
    const testCase = cases[index];
    const review = reviewInputs(join(output, testCase.paperId), verifierGuidance, testCase.rubric);
    const artifact = await readCheckedGeneratorArtifact(testCase, review, generatorGuidance);
    const checked = await checkedPreflight(testCase, artifact, review, workerPool[0].preflight);
    const { grade, corrected } = await readGrade(review, checked);
    const { scorecard, status, problem } = evaluateScorecard(testCase, artifact, grade, checked, verifierGuidance);
    if (!corrected && scorecard === grade) throw new Error('The saved scorecard did not contain the expected format error.');
    if (problem) throw new Error(problem);
    await saveGenerator(state.cases[index], review.paper, artifact);
    await saveVerifier(state.cases[index], artifact, scorecard);
    await saveCorrectedGrade(review, scorecard);
    state.format_recoveries = [...(state.format_recoveries ?? (state.format_recovery ? [state.format_recovery] : [])),
      { stop: state.stop, stopped_at: state.finished_at, recovered_at: new Date().toISOString() }];
    delete state.format_recovery;
    delete state.stop;
    delete state.finished_at;
    state.status = 'running';
    Object.assign(state.cases[index], { status, score: scorecard.score });
    firstIndex = index + 1;
    reportProgress(state.cases[index], `${status} (revalidated saved scorecard)`);
  } else {
    // An existing output directory belongs to the previous attempt, including a recorded stop.
    await mkdir(output, { mode: 0o700 });
  }
  await persist();
  async function runPaper(index, { generate, preflight, verify, reviewOnInstance }) {
    const testCase = cases[index];
    const item = state.cases[index];
    const paperDirectory = join(output, testCase.paperId);
    const review = reviewInputs(paperDirectory, verifierGuidance, testCase.rubric);
    let phase = 'generating';
    let step;
    function startStep(role) {
      step = { role, startedAtMs: now() };
      item.steps ??= {};
      item.steps[role] = { status: 'running', durationMs: null, startedAt: new Date().toISOString() };
    }
    function finishStep(status) {
      if (!step) return;
      item.steps[step.role] = { ...item.steps[step.role], status, durationMs: Math.round(now() - step.startedAtMs) };
      step = undefined;
    }
    try {
      signal.throwIfAborted();
      item.status = phase;
      startStep('generator');
      if (persistence) item.database ??= { assessment_id: randomUUID() };
      await persist();
      reportProgress(item, phase);
      await mkdir(paperDirectory, { mode: 0o700 });
      await mkdir(review.artifactDirectory, { mode: 0o700 });
      await stageInput(testCase.paperPath, testCase.paperSha256, review.paper);
      signal.throwIfAborted();
      await generate({ assessmentId: item.database?.assessment_id, paper: review.paper, output: review.artifactDirectory,
        paperSha256: testCase.paperSha256, guidance: generatorGuidance, ...workerCancellation });
      const artifact = await readCheckedGeneratorArtifact(testCase, review, generatorGuidance);
      phase = 'saving_generator';
      await saveGenerator(item, review.paper, artifact);
      finishStep('completed');

      signal.throwIfAborted();
      phase = 'verifying';
      item.status = phase;
      startStep('verifier');
      await persist();
      reportProgress(item, phase);
      await mkdir(review.output, { mode: 0o700 });
      await stageInput(testCase.keyPath, testCase.keySha256, review.key);
      signal.throwIfAborted();
      const checked = await checkedPreflight(testCase, artifact, review, reviewOnInstance
        ? (input, expected) => reviewOnInstance({ ...input, expected, assessmentId: item.database?.assessment_id, ...workerCancellation })
        : preflight);
      if (!reviewOnInstance) {
        signal.throwIfAborted();
        await verify({ ...review, ...workerCancellation });
      }
      const { grade, corrected } = await readGrade(review, checked);
      const { scorecard, status, problem } = validatePaperOutput(() =>
        evaluateScorecard(testCase, artifact, grade, checked, verifierGuidance));
      if (corrected || scorecard !== grade) await saveCorrectedGrade(review, scorecard);
      item.score = scorecard.score;
      phase = 'saving_verifier';
      await persist();
      await saveVerifier(item, artifact, scorecard);
      phase = 'verifying';
      if (problem) throw new PaperAssessmentError(problem);
      finishStep('completed');
      item.status = status;
      await persist();
      reportProgress(item, status);
    } catch (error) {
      if (signal.aborted && error === signal.reason) {
        item.status = 'interrupted';
      } else if (error instanceof PaperAssessmentError && (phase === 'generating' || phase === 'verifying')) {
        item.status = phase === 'generating' ? 'generation_error' : 'verification_error';
        item[item.status] = error.message;
        finishStep('stopped');
        await persist();
        reportProgress(item, item.status.replace('_', ' '));
        return;
      } else {
        item.status = 'stopped';
        if (!stop) {
          stop = { paper_id: item.paper_id, phase, reason: error instanceof Error ? error.message : String(error) };
          controller.abort(new Error('Another paper stopped the batch.'));
        }
      }
      finishStep(item.status);
      if (parallel) reportProgress(item, item.status);
      await persist();
    }
  }

  let nextIndex = firstIndex;
  async function runWorker(worker) {
    while (!signal.aborted && nextIndex < cases.length) {
      const index = nextIndex++;
      try {
        await runPaper(index, worker);
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    }
  }

  if (parallel) {
    const outcomes = await Promise.allSettled(workerPool.map(runWorker));
    const rejected = outcomes.find(outcome => outcome.status === 'rejected');
    if (rejected) throw rejected.reason;
  } else {
    await runWorker(workerPool[0]);
  }
  const completionStatus = state.cases.every(item => item.status === 'passed') ? 'passed' : 'completed';
  state.status = stop ? 'stopped' : signal.aborted ? 'interrupted' : completionStatus;
  if (stop) state.stop = stop;
  state.finished_at = new Date().toISOString();
  await persist();
  return state;
}

export async function runSyntheticBatch(options) {
  if (!options.recoverFormat) return runBatch(options);
  const lock = join(options.output, '.format-recovery.lock');
  const handle = await open(lock, 'wx', 0o600);
  try {
    return await runBatch(options);
  } finally {
    await handle.close();
    await unlink(lock);
  }
}
