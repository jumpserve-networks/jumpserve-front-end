import { realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { MAX_RUN_OBSERVATION_BYTES, MAX_RUN_RECEIPT_BYTES, parseRunEvidenceReceipt,
  redactRunEvidence, RUN_EVIDENCE_OBJECT_CHARS, RUN_EVIDENCE_PAGE_CHARS } from '../../lib/assessment-chat-evidence.ts';
import { readAssessmentFileBytes } from './jumpserve-primary-claim-file.mjs';
import { sha256 } from './jumpserve-synthetic-batch.mjs';

async function readEvidence(root, path, maxBytes) {
  const resolved = await realpath(join(root, path));
  const inside = relative(root, resolved);
  if (isAbsolute(path) || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) {
    throw new Error('An evidence path left the assessment directory.');
  }
  return readAssessmentFileBytes(resolved, maxBytes);
}

export async function archiveAssessmentChatEvidence({ results, key, assessmentId, bundle, directory, signal }) {
  const root = await realpath(directory);
  // Limit failures to the missing evidence. The assessment is already saved.
  let archived = 0;
  for (const run of bundle.runs) {
    signal?.throwIfAborted();
    const save = part => results.archiveUploadedRunEvidence(assessmentId, run, part, key);
    try {
      const receipt = (await readEvidence(root, `evidence/runs/${run.id}.json`, MAX_RUN_RECEIPT_BYTES)).toString('utf8');
      const index = parseRunEvidenceReceipt(receipt, run.id, run.artifact_sha256);
      if (!index) continue;
      const pages = [];
      for (const [observation, entry] of index.observations.entries()) {
        signal?.throwIfAborted();
        let text;
        try {
          const bytes = await readEvidence(root, entry.path, MAX_RUN_OBSERVATION_BYTES);
          if (sha256(bytes) !== entry.sha256) throw new Error('The linked observation changed.');
          const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          if (!decoded.includes('\0')) text = redactRunEvidence(decoded);
        } catch {
          // Keep the digest in the index even when text is unavailable.
        }
        if (text) {
          for (let offset = 0; offset < text.length; offset += RUN_EVIDENCE_OBJECT_CHARS) {
            signal?.throwIfAborted();
            await save({ observation, page: offset / RUN_EVIDENCE_OBJECT_CHARS,
              text: text.slice(offset, offset + RUN_EVIDENCE_OBJECT_CHARS) });
          }
        }
        pages.push(Math.ceil((text?.length ?? 0) / RUN_EVIDENCE_PAGE_CHARS));
      }
      await save({ receipt, pages });
      archived++;
    } catch {
      signal?.throwIfAborted();
    }
  }
  return archived;
}
