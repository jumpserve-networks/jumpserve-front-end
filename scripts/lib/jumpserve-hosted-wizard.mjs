import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWizardDraft, parseWizardSnapshot, parseWizardState, WIZARD_SNAPSHOT_LIMIT } from '../../lib/hosted-assessment-wizard.ts';
import { readActivityLines } from './jumpserve-activity-lines.mjs';
import { readPrimaryClaimFile } from './jumpserve-primary-claim-file.mjs';

export const wizardAnswersFile = 'assessment-wizard-answers.json';
const draftFile = 'assessment-wizard-draft.json';

export const readHostedWizardDraft = output => readPrimaryClaimFile(join(output, draftFile), 65_536).then(parseWizardDraft).catch(() => null);

export async function hostedWizardInputsReady({ output, checkpointControl }, through = 3, draft) {
  const local = draft ?? await readHostedWizardDraft(output);
  const state = await readPrimaryClaimFile(join(checkpointControl, wizardAnswersFile), 1_400_000)
    .then(parseWizardState).catch(() => ({ answers: {} }));
  const questions = Object.values({ ...local?.questions, ...state.questions }).filter(question => question.step <= through);
  return questions.every(question => Object.hasOwn(state.answers, question.id));
}

export async function watchHostedWizardDraft(input, signal, publish) {
  let previous;
  while (true) {
    const draft = await readHostedWizardDraft(input.output);
    if (draft) {
      const { overview, questions, activity } = draft;
      const snapshot = { questions, ...(activity && { activity }),
        ...(overview && await hostedWizardInputsReady(input, 2, draft) && { overview }) };
      const current = JSON.stringify(snapshot);
      if (current !== previous) publish({ kind: 'assessment_wizard', snapshot });
      previous = current;
    }
    if (signal.aborted) break;
    await delay(1250, undefined, { signal }).catch(() => {});
  }
}

export function createHostedWizardExchange(activity, synchronize) {
  const destination = join(dirname(activity), wizardAnswersFile);
  let cursor;
  let previous;
  return async () => {
    const { lines, cursor: next } = await readActivityLines(activity, cursor).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return { lines: [], cursor };
    });
    const snapshot = {};
    for (const { line } of lines) {
      if (!line.includes('"kind":"assessment_wizard"') || Buffer.byteLength(line) > WIZARD_SNAPSHOT_LIMIT) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.kind !== 'assessment_wizard') continue;
      const update = parseWizardSnapshot(frame.snapshot);
      if (!update) continue;
      if (update.overview) snapshot.overview ??= update.overview;
      if (update.experiments) snapshot.experiments ??= update.experiments;
      if (update.questions) snapshot.questions = { ...update.questions, ...snapshot.questions };
      if (update.activity) snapshot.activity = { ...snapshot.activity, ...update.activity };
    }
    const state = JSON.stringify(parseWizardState(await synchronize(snapshot)));
    cursor = next;
    if (state === previous) return;
    const temporary = destination + '.' + randomUUID();
    try {
      await writeFile(temporary, state, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
      previous = state;
    } finally {
      await rm(temporary, { force: true });
    }
  };
}
