import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

const privateId = '10000000-0000-4000-8000-000000000001';
const publicId = '20000000-0000-4000-8000-000000000002';
const inProgressId = '30000000-0000-4000-8000-000000000003';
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
  runs: [{ id: 'R1', experiment_id: 'e1', configuration: 'Fixed interval', artifact_sha256: 'a'.repeat(64),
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
    export async function readHostedAssessmentWizard(viewer, id) {
      return viewer === 'owner' && id === '${inProgressId}' ? {
        claims: [
          { id: 'C1', page: 1, claim: 'The counters change.', criterion: 'Compare intervals.', scope: 'One route.' },
          { id: 'C2', page: 2, claim: 'The effect holds with a second route.', criterion: 'Compare both routes.', scope: 'Two routes.' },
        ],
        state: { overview: { text: 'A study about network counters.', pages: [1] }, answers: { input: { text: 'Private author reply', answered_at: '2026-12-31T00:00:00Z' } } },
      } : null;
    }
    export async function openAssessmentRunEvidence(viewer, id) {
      if (viewer !== 'owner' || id !== '${publicId}') return null;
      return (digest, page, observation) => {
        globalThis.__assessmentEvidenceReads.push({ digest, page, observation });
        return observation === undefined ? { text: 'Actual queue command and testbed' } : { text: '1,34,2' };
      };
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
  globalThis.__assessmentEvidenceReads = [];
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

test('claim chat uses the saved Step 2 claim for the assessment owner while work is in progress', async () => {
  const request = { assessment_id: inProgressId, step: 'breakdown', messages, claim_id: 'C2' };
  assert.equal((await post(request, 'other')).status, 404);
  assert.equal((await post({ ...request, claim_id: 'unknown' }, 'owner')).status, 404);
  assert.equal((await post({ ...request, claim_id: 'invalid id' }, 'owner')).status, 400);
  assert.equal((await post({ ...request, step: 'execution' }, 'owner')).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(request, 'owner')).status, 200);
  const { input } = calls[0];
  const context = JSON.parse(input.input[0].content);
  assert.equal(context.selected_claim, 'C2');
  assert.equal(context.evidence.claims.records[0].criterion, 'Compare both routes.');
  assert.doesNotMatch(input.input[0].content, /Private author reply/);
  assert.equal(input.tools, undefined);
});

test('assessment chat grounds the first turn in its saved step and retrieves detailed evidence on demand', async () => {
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
    const sent = JSON.parse(input.input[0].content);
    assert.equal(input.store, false);
    assert.deepEqual(input.tools.map(tool => tool.name), ['read_assessment_evidence']);
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(sent.step, step);
    assert.deepEqual(Object.keys(sent.evidence), sections);
    assert.deepEqual(sent.paper, { title: bundle.paper.title, domain: bundle.paper.domain });
    assert.deepEqual(sent.messages, messages);
    assert.doesNotMatch(input.input[0].content, /fixture executable|pdf_copy|sha256/);
    if (step === 'upload') assert.deepEqual(sent.evidence, { authors: bundle.paper.authors, source_url: bundle.paper.url });
    if (step === 'breakdown') assert.deepEqual(sent.evidence.claims.records, bundle.claims);
    if (step === 'results') assert.deepEqual(sent.evidence.runs.records[0].measurements, bundle.runs[0].measurements);
  }
});

test('chat can inspect saved scripts across accounts and reads actual observations only for the owner', async () => {
  async function lookup(kind, token, observation = null) {
    let retrieved;
    globalThis.__assessmentChatModel = async request => {
      if (request.input.length === 1) return { status: 'completed', output: [{
        type: 'function_call', name: 'read_assessment_evidence', call_id: 'lookup', arguments: JSON.stringify({ kind, index: 0, observation, page: 0 }),
      }] };
      retrieved = JSON.parse(request.input.at(-1).output);
      return { status: 'completed', output_text: 'Recorded answer' };
    };
    assert.equal((await post({ ...body, assessment_id: publicId }, token)).status, 200);
    return retrieved;
  }
  assert.match((await lookup('experiment', 'other')).text, /fixture executable script/);
  assert.deepEqual(await lookup('receipt', 'other'), { available: false });
  assert.match((await lookup('receipt', 'owner')).text, /Actual queue command and testbed/);
  assert.equal((await lookup('observation', 'owner', 0)).text, '1,34,2');
  assert.deepEqual(globalThis.__assessmentEvidenceReads, [
    { digest: 'a'.repeat(64), page: 0, observation: undefined },
    { digest: 'a'.repeat(64), page: 0, observation: 0 },
  ]);
});
