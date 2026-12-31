import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostedBreakdownRequest, parseHostedBreakdownResult, readHostedBreakdownText } from '../lib/hosted-paper-breakdown.ts';
import { paperSandboxArgs, tryCoordinatorPaperBreakdown } from '../scripts/lib/jumpserve-coordinator-paper-breakdown.mjs';

const page = 'The reported claim is that the treatment reduces median delay by at least 5 ms in the 20-packet trial. Compare the paired measurements under the same initial load.';
const paper = { totalPages: 1, pages: [{ page: 1, text: page }] };
const state = { answers: {} };
const proposal = {
  requires_pdf: false, overview: 'The paper tests an improvement in median delay.', overview_refs: ['p1s1'],
  claims: [{ id: 'H1', claim: 'The treatment reduces median delay by at least 5 ms.', scope: 'The 20-packet trial.',
    criterion: 'Compare paired measurements under the same initial load.', claim_ref: 'p1s1', supporting_refs: ['p1s1'] }],
  questions: [],
};
const question = { id: 'trace', prompt: 'Which version of the trace did you use?', why: 'The source specifies two versions.', claim_ids: ['H1'] };

test('fast Step 2 accepts complete page text and validates cited claims and owner questions', () => {
  assert.deepEqual(readHostedBreakdownText(paper), paper);
  assert.equal(readHostedBreakdownText({ totalPages: 2, pages: paper.pages }), null);
  assert.equal(readHostedBreakdownText({ totalPages: 2, pages: [...paper.pages, { page: 2, text: '' }] }), null);
  assert.equal(readHostedBreakdownText({ totalPages: 1, pages: [{ page: 1, text: 'x'.repeat(200_001) }] }), null);
  const request = hostedBreakdownRequest(paper, 'Keep the paper’s decision rules.', state);
  assert.equal(request.store, false);
  assert.equal(request.text.format.strict, true);
  assert.ok(JSON.parse(request.input).pages[0].text.includes('[p1s1]'));
  const result = parseHostedBreakdownResult(JSON.stringify(proposal), paper, state);
  assert.deepEqual(result.claims[0], {
    id: 'H1', page: 1, claim: proposal.claims[0].claim, criterion: proposal.claims[0].criterion, scope: proposal.claims[0].scope,
  });
  assert.equal(result.ready, true);
  assert.equal(parseHostedBreakdownResult(JSON.stringify({ ...proposal, requires_pdf: true }), paper, state), null);
  assert.equal(parseHostedBreakdownResult(JSON.stringify({ ...proposal, overview_refs: ['p2s1'] }), paper, state), null);
  assert.equal(parseHostedBreakdownResult(JSON.stringify({
    ...proposal, claims: [{ ...proposal.claims[0], supporting_refs: ['p3s1'] }],
  }), paper, state), null);

  const waiting = parseHostedBreakdownResult(JSON.stringify({ ...proposal, questions: [question] }), paper, state);
  assert.equal(waiting.ready, false);
  assert.equal(waiting.claims, undefined);
  assert.deepEqual(waiting.snapshot.questions.trace, { ...question, step: 2, experiment_ids: [] });
  const prior = { questions: waiting.snapshot.questions, answers: {} };
  assert.equal(parseHostedBreakdownResult(JSON.stringify(proposal), paper, prior).ready, false);
  assert.equal(parseHostedBreakdownResult(JSON.stringify(proposal), paper, {
    ...prior, answers: { trace: { text: 'Version two.', answered_at: '2026-12-31T10:00:00Z' } },
  }).ready, true);
});

test('fast Step 2 checkpoints the question and later freezes the same inventory Stage 3 expects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-fast-step-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const retained = join(directory, 'retained');
  let savedAt, etag, modelCalls = 0, leaseChecks = 0;
  const prepare = async pages => {
    assert.equal(pages, paper);
    modelCalls++;
    return parseHostedBreakdownResult(JSON.stringify(modelCalls === 1 ? { ...proposal, questions: [question] } : proposal), paper, state);
  };
  const input = {
    directory, pdf: join(directory, 'paper.pdf'), source: { byte_count: 1024, sha256: 'a'.repeat(64) },
    guidance: { sha256: 'b'.repeat(64) }, state, attempt: 1, deadline: Date.now() + 120_000, signal: new AbortController().signal, prepare,
    confirmLease: async () => { leaseChecks++; },
  };
  const dependencies = {
    sandboxAvailable: async () => true, extract: async () => paper,
    checkpoint: async (action, args) => {
      if (action === 'read-breakdown') {
        if (!savedAt) return { status: 'empty', etag: null };
        await cp(retained, args.directory, { recursive: true });
        return { status: 'saved', etag, saved_at: savedAt };
      }
      assert.equal(args.etag, etag ?? null);
      await rm(retained, { recursive: true, force: true });
      await cp(args.directory, retained, { recursive: true });
      etag = String(modelCalls);
      savedAt = new Date().toISOString();
      return { saved_at: savedAt };
    },
  };
  const waiting = await tryCoordinatorPaperBreakdown(input, dependencies);
  assert.equal(waiting.ready, false);
  assert.equal(waiting.savedAt, savedAt);
  assert.deepEqual(await tryCoordinatorPaperBreakdown(input, dependencies), waiting);
  const answered = { ...state, answers: { trace: { text: 'Use the first trace.', answered_at: savedAt } } };
  const completed = await tryCoordinatorPaperBreakdown({ ...input, state: answered }, dependencies);
  assert.equal(completed.ready, true);
  assert.equal(modelCalls, 2);
  assert.equal(leaseChecks, 2);
  const frozen = await readFile(join(retained, 'hosted-checkpoint', 'primary-claims.json'), 'utf8');
  assert.equal(await readFile(join(retained, 'generator', 'primary-claims.json'), 'utf8'), frozen);
  assert.deepEqual(JSON.parse(frozen), completed.claims);
});

test('an uncertain fast model call falls back without submitting it again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-fast-fallback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const input = {
    directory, source: { byte_count: 200, sha256: 'c'.repeat(64) }, guidance: { sha256: 'd'.repeat(64) },
    state, attempt: 1, deadline: Date.now() + 120_000, signal: new AbortController().signal,
    prepare: async () => { calls++; throw new Error('Connection dropped'); },
  };
  const deps = {
    sandboxAvailable: async () => true, extract: async () => paper,
    checkpoint: async action => {
      assert.equal(action, 'read-breakdown');
      return { status: 'empty', etag: null };
    },
  };
  assert.equal(await tryCoordinatorPaperBreakdown(input, deps), null);
  assert.equal(await tryCoordinatorPaperBreakdown(input, deps), null);
  assert.equal(calls, 1);
  assert.equal(await tryCoordinatorPaperBreakdown(input, { ...deps, sandboxAvailable: async () => false }), null);
});

test('the PDF process is isolated with no inherited credentials and only read-only application and input mounts', () => {
  const args = paperSandboxArgs({ pdf: '/private/paper.pdf', node: '/usr/bin/node', dependencies: '/private/node_modules',
    sha256: 'a'.repeat(64), bytes: 100 });
  assert.ok(args.includes('--unshare-all') && args.includes('--clearenv') && args.includes('--die-with-parent'));
  assert.ok(!args.includes('--share-net') && !args.includes('--bind') && !args.includes('/etc'));
  const mount = args.indexOf('/private/paper.pdf');
  assert.equal(args[mount - 1], '--ro-bind');
  assert.equal(args[mount + 1], '/input.pdf');
});
