import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePrimaryClaimInventory } from '../../lib/assessment-primary-claims.ts';
import { canonicalJson } from '../../lib/jumpserve-assessment-bundle.ts';
import { isResearchId } from '../../lib/research-experiment-queue.ts';
import { LOCAL_ASSESSMENT_PDF_MAX_BYTES } from '../../lib/research-paper-upload.ts';
import { hostedFinalizationFile, prepareHostedAssessmentHandoff, prepareTimedHostedAssessment } from './jumpserve-hosted-assessment-handoff.mjs';
import { primaryCoverageFile, primaryInventoryFile, readAssessmentFileBytes, readPrimaryClaimFile } from './jumpserve-primary-claim-file.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function validateRetainedUploadedAssessment({ runs, assessmentId, evidenceChecker, legacy = false, signal }) {
  if (!isResearchId(assessmentId)) throw new Error('Use a valid assessment ID.');
  const directories = await readdir(runs, { withFileTypes: true });
  const matches = directories.filter(entry => entry.isDirectory() && entry.name.startsWith(`${assessmentId}-`));
  if (matches.length !== 1) throw new Error('Expected one retained workspace for the requested assessment.');
  const directory = join(runs, matches[0].name);
  const retained = join(directory, 'ec2-generator', 'retrieved', 'case');
  const output = join(retained, 'generator');
  const reportPath = join(output, 'jumpserve-assessment.json');
  const paper = await readAssessmentFileBytes(join(directory, 'paper.pdf'), LOCAL_ASSESSMENT_PDF_MAX_BYTES);
  const [report, returnedInventory, coverage, guidanceText, checkpoint] = await Promise.all([
    readPrimaryClaimFile(reportPath, 650_000),
    readPrimaryClaimFile(join(output, primaryInventoryFile)).then(parsePrimaryClaimInventory),
    readPrimaryClaimFile(join(output, primaryCoverageFile)),
    readAssessmentFileBytes(join(directory, 'skills', 'jumpserve-paper-assessment', 'published-workflow.md'), 24_000),
    readPrimaryClaimFile(join(retained, hostedFinalizationFile)).catch(error => {
      if (legacy && error.code === 'ENOENT') return undefined;
      throw error;
    }),
  ]);
  const inventory = checkpoint === undefined ? returnedInventory : parsePrimaryClaimInventory(checkpoint?.inventory);
  if (canonicalJson(inventory) !== canonicalJson(returnedInventory)) {
    throw new Error('The retained primary claims differ from the worker checkpoint.');
  }
  if (checkpoint && checkpoint.frozenProtocolSha256 !== null) {
    const protocol = await readAssessmentFileBytes(join(output, 'experiment-protocol.json'), 2_000_000);
    if (hash(protocol) !== checkpoint.frozenProtocolSha256) {
      throw new Error('The retained protocol differs from the worker checkpoint.');
    }
  }
  const guidance = { source: 'supabase', version_id: report.skill_instructions?.version_id, sha256: hash(guidanceText) };
  const bundle = prepareHostedAssessmentHandoff({ inventory, report, coverage, paperSha256: hash(paper),
    paperBytes: paper.length, guidance });
  if (canonicalJson(bundle.runs) !== canonicalJson(report.runs)) throw new Error('Recovery changed the recorded runs.');
  const scratch = await mkdtemp(join(directory, '.finalization-'));
  try {
    const draft = join(scratch, 'checked-report.json');
    await writeFile(draft, JSON.stringify(bundle), { flag: 'wx', mode: 0o600 });
    const timedBundle = await prepareTimedHostedAssessment(bundle, { evidenceChecker, report: reportPath, draft, signal,
      awsJournal: { path: join(directory, 'hosted-aws'), assessmentId } });
    return { bundle: timedBundle, inventory, coverage, evidenceDirectory: output };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function finalizeRetainedUploadedAssessment({ results, key, assessmentId, lease, bundle, inventory, coverage }) {
  if (!await results.claimUploadedFinalization(assessmentId, lease, key)) {
    throw new Error('The requested assessment does not have a recoverable finalization lease.');
  }
  try {
    // The database compares this inventory with the already committed checkpoint.
    await results.recordUploadedPrimaryClaims(assessmentId, lease, inventory, key);
    await results.recordUploadedAssessmentMilestone(assessmentId, lease, 'saving', key);
    return await results.finishUploadedAssessment(assessmentId, lease, bundle, key, coverage);
  } catch (error) {
    await results.failUploadedAssessment(assessmentId, lease, key).catch(() => {});
    throw error;
  }
}
