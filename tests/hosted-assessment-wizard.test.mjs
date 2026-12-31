import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostedWizardExchange, hostedWizardInputsReady } from '../scripts/lib/jumpserve-hosted-wizard.mjs';

test('the coordinator retries a wizard snapshot before delivering owner replies to the same worker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-wizard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = { output: directory, checkpointControl: directory };
  const activity = join(directory, 'activity.jsonl');
  const question = {
    id: 'E1-data', step: 3, prompt: 'Which version of the trace should I use?', why: 'The run uses paired observations.',
    claim_ids: ['C1'], experiment_ids: ['E1'],
  };
  const runningQuestion = { ...question, id: 'E2-data', step: 4, experiment_ids: ['E2'] };
  const overview = { text: 'The paper compares request latency under two queueing conditions.', pages: [3] };
  const snapshot = { questions: { [question.id]: question, [runningQuestion.id]: runningQuestion }, overview };
  await writeFile(join(directory, 'assessment-wizard-draft.json'), JSON.stringify({ questions: [question, runningQuestion], overview }));
  assert.equal(await hostedWizardInputsReady(input, 2), true);
  assert.equal(await hostedWizardInputsReady(input), false);
  const events = [];
  const reply = { text: 'Use the trace from October.', answered_at: '2026-12-31T12:10:00Z' };
  const exchange = createHostedWizardExchange(activity, async update => {
    events.push(update);
    if (events.length === 1) throw new Error('Retry after an unavailable response.');
    return { ...snapshot, answers: { [question.id]: reply } };
  });
  await writeFile(activity, JSON.stringify({ kind: 'assessment_wizard', snapshot }) + '\n');
  await assert.rejects(exchange, /unavailable response/);
  await appendFile(activity, '{"kind":"assessment_wizard"');
  await exchange();
  assert.deepEqual(events, [snapshot, snapshot]);
  assert.equal(await hostedWizardInputsReady(input), true);
  const state = JSON.parse(await readFile(join(directory, 'assessment-wizard-answers.json'), 'utf8'));
  assert.deepEqual(state.answers, { [question.id]: reply });
  await appendFile(activity, ',"snapshot":{"activity":{"E2":"waiting_for_input"}}}\n');
  await exchange();
  assert.deepEqual(events.at(-1), { activity: { E2: 'waiting_for_input' } });
});
