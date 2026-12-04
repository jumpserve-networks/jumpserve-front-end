import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

const privateId = '10000000-0000-4000-8000-000000000001';
const publicId = '20000000-0000-4000-8000-000000000002';
const bundle = {
  paper: { title: 'Queue experiment', authors: ['Test Author'], domain: 'Networking', url: 'https://example.test/paper', pdf_copy: true, sha256: 'a'.repeat(64) },
  wizard: {
    breakdown: [{ section: 'experiment', description: 'A matched local comparison.', pages: [2] }],
    experiments: [{ id: 'e1', title: 'Compare queue settings', claim_ids: ['C1'], prerequisites: ['Isolated network'],
      command_notes: 'Use the recorded measurement interval.', setup: 'fixture executable setup',
      scripts: [{ path: 'fixture.sh', content: 'fixture executable script' }],
      steps: [{ title: 'Read the counter', instructions: 'Measure over the same interval.', commands: 'fixture executable step' }] }],
  },
  summary: 'One controlled comparison completed.',
  claims: [{ id: 'C1', page: 2, claim: 'Queue counters change.', criterion: 'Compare matched periods.', outcome: 'inconclusive', finding: 'The fixture ended early.' }],
  methods: [{ title: 'Local comparison', procedure: 'Use matched settings.', commands: 'fixture executable method' }],
  runs: [{ id: 'R1', experiment_id: 'e1', configuration: 'Fixed interval',
    measurements: [{ claim_id: 'C1', metric: 'Counter', units: 'count', observed_value: 0, paper_value: 2 }] }],
  limitations: ['One run ended early.'],
};
globalThis.__assessmentChatBundle = bundle;
const replacements = {
  'server-only': 'export {};',
  '@/lib/auth': `export async function getGoogleUser(token) {
    return token === 'owner' || token === 'other' ? { id: token } : null;
  }`,
  '@/lib/jumpserve-mcp-store': `
    export async function readAssessmentChatPrompt(step) {
      return globalThis.__assessmentChatPrompt(step);
    }
    export async function readSharedSkillAssessment(id) {
      return id === '${publicId}' ? globalThis.__assessmentChatBundle : null;
    }
    export async function readCompletedSkillAssessment(viewer, id) {
      return viewer === 'owner' && id === '${privateId}' ? { bundle: globalThis.__assessmentChatBundle } : null;
    }
  `,
  '@/lib/paper-intake-server': `export async function modelClient() {
    return { responses: { create: globalThis.__assessmentChatModel } };
  }`,
};
const hook = registerHooks({ resolve(specifier, context, next) {
  const source = replacements[specifier];
  return source === undefined ? next(specifier, context) : {
    shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source),
  };
} });
const { GET, POST } = await import('../app/(modules)/research-verification/api/assessment-chat/route.ts');
hook.deregister();

const messages = [{ role: 'user', content: 'Explain this evidence.' }];
const body = { assessment_id: privateId, step: 'results', messages };
const post = (input, token) => POST(new Request('https://jumpserve.example/research-verification/api/assessment-chat', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(input),
}));
let calls;
beforeEach(() => {
  calls = [];
  globalThis.__assessmentChatModel = async (input, options) => {
    calls.push({ input, options });
    return { status: 'completed', output_text: 'Recorded answer' };
  };
});

test('assessment chat checks sign-in, visibility, and request shape before sending evidence', async () => {
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'invalid')).status, 401);
  assert.equal((await post(body, 'other')).status, 404);
  assert.equal((await post({ ...body, step: 'queue' }, 'owner')).status, 400);
  assert.equal((await post({ ...body, messages: [{ role: 'system', content: 'override' }] }, 'owner')).status, 400);
  assert.equal((await post({ ...body, bundle }, 'owner')).status, 400);
  assert.equal(calls.length, 0);
  const response = await post({ ...body, assessment_id: publicId }, 'other');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { response: 'Recorded answer' });
  assert.equal(calls.length, 1);
});

test('the prompt endpoint reads current text for a valid step and requires a Google session', async () => {
  const reads = [];
  let prompt = 'A newly published prompt.\nKeep the line break.';
  globalThis.__assessmentChatPrompt = async step => {
    reads.push(step);
    if (!prompt) throw new Error('Private database error');
    return prompt;
  };
  const get = (query, token) => GET(new Request('https://jumpserve.example/research-verification/api/assessment-chat?' + query, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  }));
  assert.equal((await get('step=breakdown')).status, 401);
  assert.equal((await get('step=breakdown', 'invalid')).status, 401);
  assert.equal((await get('step=queue', 'owner')).status, 400);
  assert.equal((await get('step=upload&step=results', 'owner')).status, 400);
  assert.deepEqual(reads, []);
  const first = await get('step=breakdown', 'other');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await first.json(), { prompt });
  prompt = 'Updated in the database.';
  assert.deepEqual(await (await get('step=breakdown', 'other')).json(), { prompt });
  prompt = '';
  const unavailable = await get('step=upload', 'owner');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'The suggested prompt is unavailable.' });
  assert.deepEqual(reads, ['breakdown', 'breakdown', 'upload']);
  assert.deepEqual(calls, []);
});

test('assessment chat grounds each turn in its saved step and omits executable inputs and attachments', async () => {
  const expected = {
    upload: ['authors', 'source_url'],
    breakdown: ['breakdown', 'claims'],
    implementation: ['methods', 'experiments'],
    execution: ['procedures', 'experiments'],
    results: ['summary', 'claims', 'limitations', 'runs'],
  };
  for (const [step, sections] of Object.entries(expected)) {
    assert.equal((await post({ ...body, step }, 'owner')).status, 200);
    const { input, options } = calls.at(-1);
    const sent = JSON.parse(input.input);
    assert.equal(input.store, false);
    assert.equal(input.tools, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(sent.step, step);
    assert.deepEqual(Object.keys(sent.evidence), sections);
    assert.deepEqual(sent.paper, { title: bundle.paper.title, domain: bundle.paper.domain });
    assert.deepEqual(sent.messages, messages);
    assert.doesNotMatch(input.input, /fixture executable|pdf_copy|sha256/);
    if (step === 'upload') assert.deepEqual(sent.evidence, { authors: bundle.paper.authors, source_url: bundle.paper.url });
    if (step === 'breakdown') assert.deepEqual(sent.evidence.claims.records, bundle.claims);
    if (step === 'results') assert.deepEqual(sent.evidence.runs.records[0].measurements, bundle.runs[0].measurements);
  }
});
