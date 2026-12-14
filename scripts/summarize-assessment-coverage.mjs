// Compare claim coverage across retained assessments without exposing their contents.
import { join } from 'node:path';
import { assembleHostedPrimaryClaimReport, parsePrimaryClaimInventory, preparePrimaryClaimCoverage, summarizePrimaryClaimCoverage } from '../lib/assessment-primary-claims.ts';
import { prepareAssessmentBundle } from '../lib/jumpserve-assessment-bundle.ts';
import { primaryCoverageFile, primaryInventoryFile, readPrimaryClaimFile } from './lib/jumpserve-primary-claim-file.mjs';

const directories = process.argv.slice(2);
if (!directories.length) {
  console.error('Provide one or more retained Generator output directories.');
  process.exitCode = 2;
}
for (const directory of directories) {
  const [draft, inventory, coverage] = await Promise.all([
    readPrimaryClaimFile(join(directory, 'jumpserve-assessment.json'), 650_000),
    readPrimaryClaimFile(join(directory, primaryInventoryFile)).then(parsePrimaryClaimInventory),
    readPrimaryClaimFile(join(directory, primaryCoverageFile)),
  ]);
  const { bundle } = prepareAssessmentBundle(assembleHostedPrimaryClaimReport(inventory, draft));
  const verified = preparePrimaryClaimCoverage(inventory, coverage, bundle);
  console.log(JSON.stringify({ paper_sha256: bundle.paper.sha256, ...summarizePrimaryClaimCoverage(verified) }));
}
