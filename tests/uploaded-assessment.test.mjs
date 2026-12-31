import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { decodeAssessmentCursor, encodeAssessmentCursor, newestAssessmentFirst } from '../lib/research-assessment-cursor.ts';
import { experimentsNeedMoreTime } from '../scripts/run-jumpserve-uploaded-assessment.mjs';
import { assessmentCoordinatorPost } from '../scripts/lib/jumpserve-coordinator-api.mjs';

const owner = 'ca7f5020-6080-4ba1-997f-50b76041668c';
const uploader = '007ff842-af84-47ee-bccd-df9e779ecb56';
const assessmentId = '49fba703-453c-4fa1-9185-28f0cc8cba7a';
const leaseId = '78f3b6ad-f87f-47e0-9ab8-d82195428d10';
const identity = { sha256: 'a'.repeat(64), byte_count: 123 };
const key = 'b'.repeat(64);
const origin = 'https://jumpserve.example';
process.env.JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED = 'true';
process.env.JUMPSERVE_SYNTHETIC_BATCH_OWNER_ID = owner;
process.env.JUMPSERVE_UPLOADED_ASSESSMENT_COORDINATOR_KEY = key;
process.env.JUMPSERVE_MCP_ENABLED = 'true';
process.env.NEXT_PUBLIC_SITE_URL = origin;

const moduleUrl = source => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
const actualStore = new URL('../lib/jumpserve-mcp-store.ts', import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'server-only') return moduleUrl('export {};');
  if (specifier === '@/lib/supabase/server') return moduleUrl('export const createStaticClient = () => {};');
  if (specifier === '@/lib/auth') return moduleUrl(`
    export const getGoogleUser = async token => token === 'uploader-access' ? { id: '${uploader}' }
      : token === 'other-access' ? { id: '${owner}' } : null;
    export const requireGoogleUser = () => {};
  `);
  if (specifier === '@/lib/jumpserve-mcp-store') return moduleUrl(`
    export { answerUploadedAssessmentExtension, appendUploadedWorkerHistory, archiveUploadedRunEvidence, canCoordinateUploadedAssessments, uploadedAssessmentStartsEnabled, listInProgressAssessments, listPublicInProgressAssessments, readPublicInProgressPaperTitle, readPublicUploadedAssessmentProgress, readLocalAssessmentSourceTitle, readSavedAssessmentCatalog, readUploadedAssessmentProgress, readUploadedWorkerHistory, recordUploadedAssessmentMilestone, recordUploadedAssessmentTelemetry, recordUploadedPrimaryClaims, recordUploadedWorkerSummary, requestUploadedAssessmentExtension, updateUploadedCheckpoint } from '${actualStore}';
    export const connectorActor = async token => token === '${'1'.repeat(43)}' ? '${owner}' : '${uploader}';
    export const readLocalAssessmentSource = async (owner, id) =>
      owner === '${uploader}' && id === '${assessmentId}' ? ${JSON.stringify(identity)} : null;
    export const readUploadedAssessmentStatus = async (owner, id) =>
      owner === '${uploader}' && id === '${assessmentId}' ? 'running' : null;
    export const queueUploadedAssessment = async (owner, id, visibility, maxExperimentMinutes) => {
      if (owner !== '${uploader}' || id !== '${assessmentId}') throw new Error('Unexpected assessment owner.');
      if (visibility === 'public') return 'visibility_conflict';
      if (visibility !== undefined && visibility !== 'private') throw new Error('Unexpected assessment visibility.');
      if (maxExperimentMinutes === 120) return 'experiment_time_conflict';
      if (maxExperimentMinutes !== 60 && maxExperimentMinutes !== 2880) throw new Error('Unexpected experiment time.');
      return 'queued';
    };
    export { oldestUnstartedAssessmentSeconds } from '${actualStore}';
    export { answerHostedAssessmentQuestion, continueHostedAssessment, finishHostedAssessmentStep, readHostedAssessmentWizard, readHostedBreakdownLease, syncHostedAssessmentWizard } from '${actualStore}';
    export const claimUploadedAssessment = async (...args) => globalThis.__assessmentCoordinatorFixture?.claim(...args) ?? null;
    export const claimUploadedFinalization = async (id, lease) => id === '${assessmentId}' && lease === '${leaseId}';
    export const finishUploadedAssessment = async (...args) => globalThis.__assessmentCoordinatorFixture
      ? globalThis.__assessmentCoordinatorFixture.finish(...args) : '${assessmentId}';
    export const localAssessmentSourceDownload = () => {};
    export const reserveLocalAssessmentSource = () => {};
    export const failUploadedAssessment = () => {};
    export const previewAssessment = () => {};
    export const getSkillInstructions = () => {};
    export const saveGeneratorResult = () => {};
    export const saveVerifierResult = () => {};
    export const saveCoachReport = () => {};
  `);
  return next(specifier, context);
} });
const { GET: source, POST: start } = await import('../app/(modules)/research-verification/api/assessment-source/route.ts');
const { GET: inProgress } = await import('../app/(modules)/research-verification/api/assessment-source/in-progress/route.ts');
const { POST: worker } = await import('../app/(modules)/research-verification/api/assessment-results/route.ts');
const { GET: readWizard, POST: replyWizard } = await import('../app/(modules)/research-verification/api/assessment-wizard/route.ts');
const { GET: savedAssessments } = await import('../app/(modules)/research-verification/api/private-assessments/route.ts');
await import('../lib/hosted-paper-breakdown-server.ts');
const { openAssessmentRunEvidence, readCompletedSkillAssessment, readUploadedAssessmentRun, readUploadedAssessmentStatus } = await import(actualStore);
hook.deregister();

const request = (path, input, bearer, coordinatorKey) => new Request(origin + path, {
  method: 'POST', body: JSON.stringify(input), headers: {
    'Content-Type': 'application/json',
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    ...(coordinatorKey ? { 'x-jumpserve-coordinator-key': coordinatorKey } : {}),
  },
});

function mockSupabaseEnvironment(t) {
  for (const [key, value] of Object.entries({
    NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.example',
    SUPABASE_SECRET_KEY: 'test-service-key',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

test('an uploader can answer a specific time extension request through a verified session', async t => {
  mockSupabaseEnvironment(t);
  const at = '2026-12-24T13:35:48.772591+00:00';
  const body = { action: 'answer_time_extension', assessment_id: assessmentId, requested_at: at, additional_minutes: 30 };
  const reads = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_answer_uploaded_assessment_extension');
    const input = JSON.parse(options.body);
    assert.equal(input.p_assessment, assessmentId);
    assert.equal(input.p_requested_at, at);
    assert.ok(input.p_additional_minutes === 0 || input.p_additional_minutes === 30);
    return Response.json(input.p_owner === uploader ? 'accepted' : null);
  });
  const post = (input, token) => start(request('/research-verification/api/assessment-source', input, token));
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'other-access')).status, 404);
  assert.equal((await post({ ...body, additional_minutes: -1 }, 'uploader-access')).status, 400);
  assert.equal((await post({ ...body, owner_id: owner }, 'uploader-access')).status, 400);
  assert.deepEqual(await (await post(body, 'uploader-access')).json(), { status: 'accepted' });
  assert.deepEqual(await (await post({ ...body, additional_minutes: 0 }, 'uploader-access')).json(), { status: 'accepted' });
  assert.equal(reads.mock.callCount(), 3);
});

test('wizard questions and replies are available only to the assessment owner', async t => {
  mockSupabaseEnvironment(t);
  const question = { id: 'conditions', step: 2, prompt: 'Which version ran?', why: 'Identify the tested setup.',
    claim_ids: ['C1'], experiment_ids: [] };
  const state = { questions: { conditions: question },
    answers: { conditions: { text: 'The first version.', answered_at: '2026-12-31T12:10:00Z' } } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/research_answer_uploaded_assessment_question')) {
      const decision = JSON.parse(options.body);
      assert.equal(decision.p_assessment, assessmentId);
      assert.equal(decision.p_question, question.id);
      return Response.json(decision.p_owner === uploader ? state.answers.conditions : null);
    }
    assert.equal(parsed.searchParams.get('assessment_id'), `eq.${assessmentId}`);
    if (parsed.pathname.endsWith('/research_uploaded_assessment_runs')) {
      return Response.json(parsed.searchParams.get('owner_id') === `eq.${uploader}` ? [{ wizard_state: state }] : []);
    }
    assert.ok(parsed.pathname.endsWith('/research_uploaded_assessment_claims'));
    return Response.json([{ id: 'C1', page: 3, claim: 'There is a measurable improvement.', scope: 'Local network.',
      criterion: 'Compare the paired baseline and treatment measures.' }]);
  });
  const path = '/research-verification/api/assessment-wizard';
  const read = token => readWizard(new Request(`${origin}${path}?assessment_id=${assessmentId}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }));
  assert.equal((await read()).status, 401);
  assert.equal((await read('other-access')).status, 404);
  assert.deepEqual((await (await read('uploader-access')).json()).state, state);
  const body = { assessment_id: assessmentId, question_id: question.id, text: 'The first version.' };
  assert.equal((await replyWizard(request(path, body, 'other-access'))).status, 404);
  assert.equal((await replyWizard(request(path, { ...body, owner_id: uploader }, 'uploader-access'))).status, 400);
  assert.deepEqual(await (await replyWizard(request(path, body, 'uploader-access'))).json(), { answer: state.answers.conditions });
});

test('an extension is offered for unfinished timed experiments and never for completed claims or missing prerequisites', () => {
  const claim = { id: 'C1', outcome: 'untested' };
  const open = { claims: [claim] };
  const complete = { claims: [{ ...claim, outcome: 'reproduced' }] };
  const decisions = { decisions: [{ claim_ids: ['C1'], decision: 'insufficient-time' }] };
  const campaign = { state: 'out_of_time', completed: 3, planned: 4 };
  const deferred = { status: 'blocked', cleanup: 'no_lease', deferred_deadline_ms: 1 };
  assert.equal(experimentsNeedMoreTime(open, decisions, [], []), true);
  assert.equal(experimentsNeedMoreTime(complete, decisions, [campaign], [deferred]), false);
  assert.equal(experimentsNeedMoreTime(open, null, [campaign], []), true);
  assert.equal(experimentsNeedMoreTime(open, null, [{ ...campaign, completed: 4 }], []), false);
  assert.equal(experimentsNeedMoreTime(open, null, [{ ...campaign, state: 'running' }], [], true), true);
  assert.equal(experimentsNeedMoreTime(open, null, [], [deferred]), true);
  assert.equal(experimentsNeedMoreTime(open, null, [], [{ ...deferred, cleanup: 'pending' }]), false);
  assert.equal(experimentsNeedMoreTime(open, { decisions: [{ claim_ids: ['C1'], decision: 'prerequisite-unavailable' }] }, [], []), false);
});

test('every signed-in uploader can queue the verified PDF in their own account with hosted starts enabled', async t => {
  const body = { action: 'start', assessment_id: assessmentId, ...identity };
  const post = (value, bearer) => start(request('/research-verification/api/assessment-source', value, bearer));
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, '1'.repeat(43))).status, 404);
  assert.equal((await post({ ...body, sha256: 'e'.repeat(64) }, 'uploader-access')).status, 404);
  assert.equal((await post({ ...body, assessment_id: leaseId }, 'uploader-access')).status, 404);
  const response = await post(body, 'uploader-access');
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: 'queued' });
  assert.equal((await post({ ...body, visibility: 'private' }, 'uploader-access')).status, 202);
  assert.equal((await post({ ...body, visibility: 'public' }, 'uploader-access')).status, 409);
  assert.equal((await post({ ...body, visibility: 'unlisted' }, 'uploader-access')).status, 400);
  assert.equal((await post({ ...body, max_experiment_minutes: 2880 }, 'uploader-access')).status, 202);
  for (const value of [0, -1, 1.5, 2881, '60', null]) {
    assert.equal((await post({ ...body, max_experiment_minutes: value }, 'uploader-access')).status, 400);
  }
  assert.equal((await post({ ...body, max_experiment_minutes: 120 }, 'uploader-access')).status, 409);
  assert.equal((await post({ ...body, action: 'verify', max_experiment_minutes: 60 }, 'uploader-access')).status, 400);
  assert.equal((await post({ ...body, action: 'verify', visibility: 'public' }, 'uploader-access')).status, 400);
  const previous = process.env.JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED;
  t.after(() => { process.env.JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED = previous; });
  process.env.JUMPSERVE_UPLOADED_ASSESSMENTS_ENABLED = 'false';
  assert.equal((await post(body, 'uploader-access')).status, 404);
  assert.equal((await post({ ...body, action: 'reserve' }, 'uploader-access')).status, 404);
});

test('assessment status requires the uploader and returns only the current phase', async () => {
  const get = bearer => source(new Request(origin + '/research-verification/api/assessment-source?action=status&assessment_id=' + assessmentId, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  }));
  assert.equal((await get()).status, 401);
  assert.equal((await get('other-access')).status, 404);
  const response = await get('uploader-access');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { status: 'running' });
});

test('the owner’s progress page can identify a saved follow-up from its run', async t => {
  mockSupabaseEnvironment(t);
  let resumedFrom = leaseId;
  let legacy = false;
  t.mock.method(globalThis, 'fetch', async request => {
    const { pathname, searchParams } = new URL(request);
    assert.equal(pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(searchParams.get('assessment_id'), `eq.${assessmentId}`);
    if (searchParams.get('owner_id') !== `eq.${uploader}`) return Response.json([]);
    if (legacy && searchParams.get('select') === 'status,resumed_from') {
      return Response.json({ code: '42703', message: 'column resumed_from does not exist' }, { status: 400 });
    }
    if (legacy) {
      assert.equal(searchParams.get('select'), 'status');
      return Response.json([{ status: 'completed' }]);
    }
    assert.equal(searchParams.get('select'), 'status,resumed_from');
    return Response.json([{ status: 'completed', resumed_from: resumedFrom }]);
  });
  assert.deepEqual(await readUploadedAssessmentRun(uploader, assessmentId), { status: 'completed', followUp: true });
  assert.equal(await readUploadedAssessmentStatus(uploader, assessmentId), 'completed');
  assert.equal(await readUploadedAssessmentRun(owner, assessmentId), null);
  resumedFrom = null;
  assert.deepEqual(await readUploadedAssessmentRun(uploader, assessmentId), { status: 'completed', followUp: false });
  legacy = true;
  assert.deepEqual(await readUploadedAssessmentRun(uploader, assessmentId), { status: 'completed', followUp: false });
});

test('saved assessments project initiator names only for visible assessments', async t => {
  mockSupabaseEnvironment(t);
  const catalogPath = origin + '/research-verification/api/private-assessments';
  const publicRow = { id: assessmentId, owner_id: uploader, title: 'Public study', authors: null, created_at: '2026-12-02T10:00:00Z', visibility: 'public' };
  const privateRow = { ...publicRow, id: leaseId, title: 'Private study', visibility: 'private' };
  let profileExists = true;
  let googleReads = 0;
  const publicLimits = [];
  const reads = t.mock.method(globalThis, 'fetch', async request => {
    const url = new URL(request);
    if (url.pathname === '/rest/v1/research_uploaded_assessment_runs') return Response.json([]);
    if (url.pathname === '/rest/v1/profiles') {
      assert.equal(url.searchParams.get('select'), 'id,first_name,last_name');
      assert.equal(url.searchParams.get('id'), `in.(${uploader})`);
      return Response.json(profileExists ? [{ id: uploader, first_name:'María José', last_name:'de la Cruz' }] : []);
    }
    if (url.pathname === '/auth/v1/admin/users/' + uploader) {
      googleReads++;
      return Response.json({ id:uploader, email:'private@example.test', identities:[
        { provider:'google', identity_data:{ full_name:'Verified Google Display Name', email:'private@example.test' } },
        { provider:'email', identity_data:{ full_name:'Unrelated Email Name' } },
      ] });
    }
    assert.equal(url.pathname, '/rest/v1/research_skill_submissions');
    assert.equal(url.searchParams.get('study_id'), 'is.null');
    assert.equal(url.searchParams.get('completed_at'), 'not.is.null');
    if (url.searchParams.has('id')) {
      assert.equal(url.searchParams.get('select'), 'bundle,owner_id');
      assert.equal(url.searchParams.get('or'), `(visibility.is.null,visibility.eq.public,owner_id.eq.${owner})`);
      return Response.json([]);
    }
    if (url.searchParams.get('visibility') === 'eq.public') {
      assert.ok(url.searchParams.get('select').includes('owner_id'));
      publicLimits.push(url.searchParams.get('limit'));
      return Response.json([publicRow]);
    }
    if (url.searchParams.get('owner_id') === 'eq.' + uploader) {
      return Response.json([{ ...privateRow, owner_id: uploader }]);
    }
    assert.equal(url.searchParams.get('or'), `(visibility.is.null,visibility.eq.public,owner_id.eq.${owner})`);
    return Response.json([{ ...publicRow, owner_id: uploader }]);
  });
  const catalog = (scope, token) => savedAssessments(new Request(`${catalogPath}?scope=${scope}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }));
  assert.equal((await catalog('all')).status, 401);
  assert.equal(reads.mock.callCount(), 0);
  const publicList = await (await catalog('public')).json();
  assert.deepEqual(publicList.papers.map(row => [row.title, row.visibility, row.initiated_by]), [['Public study', 'public', 'María José de la Cruz']]);
  assert.doesNotMatch(JSON.stringify(publicList), /owner_id|first_name|last_name|private@example/);
  for (const size of ['50', '150']) {
    const response = await savedAssessments(new Request(`${catalogPath}?scope=public&page_size=${size}`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), publicList);
  }
  assert.deepEqual(publicLimits, ['11', '51', '151']);
  assert.equal((await savedAssessments(new Request(`${catalogPath}?scope=public&page_size=151`))).status, 400);
  assert.deepEqual((await (await catalog('all', 'other-access')).json()).papers.map(row => [row.title,row.initiated_by]), [['Public study','María José de la Cruz']]);
  assert.deepEqual((await (await catalog('mine', 'uploader-access')).json()).papers.map(row => [row.title,row.initiated_by]), [['Private study','María José de la Cruz']]);
  profileExists = false;
  assert.equal((await (await catalog('public')).json()).papers[0].initiated_by, null);
  assert.equal(googleReads, 0);
  const signedInList = await (await catalog('all', 'other-access')).json();
  assert.equal(signedInList.papers[0].initiated_by, 'Verified Google Display Name');
  assert.doesNotMatch(JSON.stringify(signedInList), /private@example|Unrelated Email Name|owner_id/);
  assert.equal(googleReads, 1);
  assert.equal(await readCompletedSkillAssessment(owner, leaseId), null);
});

test('catalogue pages include only the viewer’s active runs and prefer a completed row for the same ID', async t => {
  mockSupabaseEnvironment(t);
  const requestedAt = '2026-12-02T10:00:00Z';
  const runs = Array.from({length:12}, (_, i) => ({
    assessment_id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    requested_at: requestedAt,
    status: i % 2 ? 'queued' : 'running',
  }));
  const completed = [
    {id: runs.at(-1).assessment_id, owner_id:uploader, created_at:'2026-12-02T11:00:00Z', title:'Completed paper', authors:[], visibility:'public'},
    {id: leaseId, owner_id:owner, created_at:'2026-12-02T12:00:00Z', title:'Other public paper', authors:[], visibility:'public'},
  ];
  let activeReads = 0;
  let staleRunStatus = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url);
    const query = path.searchParams;
    const filter = query.getAll('or').join(',');
    const match = filter.match(/(?:completed_at|requested_at)\.lt\.([^,]+),and\((?:completed_at|requested_at)\.eq\.[^,]+,(?:id|assessment_id)\.lt\.([^)]*)\)/);
    const cursor = match ? {created_at:match[1], id:match[2]} : null;
    const afterCursor = row => !cursor || newestAssessmentFirst(row, cursor) > 0;
    if (path.pathname === '/rest/v1/research_uploaded_assessment_runs') {
      activeReads++;
      assert.equal(query.get('select'), 'assessment_id,status,requested_at');
      assert.equal(query.get('status'), 'in.(queued,running,awaiting_extension,awaiting_inputs,awaiting_continue)');
      assert.equal(query.get('order'), 'requested_at.desc,assessment_id.desc');
      assert.equal(query.get('limit'), '11');
      assert.ok([uploader,owner].some(id => query.get('owner_id') === 'eq.' + id));
      if (query.get('owner_id') !== 'eq.' + uploader) return Response.json([]);
      const candidates = staleRunStatus ? runs : runs.slice(0,-1);
      return Response.json([...candidates].reverse().filter(run => afterCursor({created_at:run.requested_at,id:run.assessment_id})).slice(0,11));
    }
    if (path.pathname === '/rest/v1/profiles') return Response.json([
      {id:uploader,first_name:'Paper',last_name:'Uploader'},{id:owner,first_name:'Other',last_name:'Researcher'},
    ]);
    assert.equal(path.pathname, '/rest/v1/research_skill_submissions');
    const filterOwner = query.get('owner_id');
    return Response.json(completed.filter(row => afterCursor(row) && (!filterOwner || filterOwner === 'eq.' + row.owner_id)));
  });
  const get = async (scope, token, before) => {
    const query = new URLSearchParams({scope});
    if (before) query.set('before', before);
    const response = await savedAssessments(new Request(origin + '/research-verification/api/private-assessments?' + query, {
      headers: token ? {Authorization: `Bearer ${token}`} : {},
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.ok((await get('public')).papers.every(row => !row.run_status));
  assert.equal(activeReads, 0);
  assert.ok((await get('all', 'other-access')).papers.every(row => !row.run_status));
  const all = await get('all', 'uploader-access');
  assert.equal(all.papers[0].title, 'Other public paper');
  assert.equal(all.papers[1].title, 'Completed paper');
  assert.equal(all.papers[2].run_status, 'running');
  assert.equal(all.papers[2].initiated_by, 'Paper Uploader');
  assert.deepEqual(decodeAssessmentCursor(all.next_cursor), {created_at: requestedAt, id:runs[3].assessment_id});
  staleRunStatus = false;
  const older = await get('all', 'uploader-access', all.next_cursor);
  assert.deepEqual(older.papers.map(row => row.id), runs.slice(0,3).reverse().map(run => run.assessment_id));
  assert.equal(older.next_cursor, null);
  const mine = await get('mine', 'uploader-access');
  assert.equal(mine.papers[0].title, 'Completed paper');
  assert.ok(mine.papers.slice(1).every(row => row.run_status));
  assert.equal(encodeAssessmentCursor(mine.papers.at(-1)), mine.next_cursor);
  assert.doesNotMatch(JSON.stringify(all), /owner_id|assessment_id|requested_at|lease_id/);
});

test('saved follow-ups expose only the ID and title of an accessible parent', async t => {
  mockSupabaseEnvironment(t);
  const privateParentId = '00000000-0000-4000-8000-000000000001';
  const secondChildId = '00000000-0000-4000-8000-000000000002';
  const child = { id: assessmentId, owner_id: uploader, title: 'Follow-up', authors: null,
    created_at: '2026-12-09T12:00:00Z', visibility: 'public' };
  const links = [
    { assessment_id: assessmentId, resumed_from: leaseId },
    { assessment_id: secondChildId, resumed_from: privateParentId },
  ];
  const parent = { id: leaseId, title: 'Earlier public assessment' };
  const privateParent = { id: privateParentId, title: 'Earlier private assessment' };
  let ownerParentQueries = 0;
  let publicParentQueries = 0;
  t.mock.method(globalThis, 'fetch', async request => {
    const { pathname, searchParams } = new URL(request);
    const select = searchParams.get('select');
    if (pathname === '/rest/v1/profiles') return Response.json([{ id: uploader, first_name: 'Test', last_name: 'Uploader' }]);
    if (pathname === '/rest/v1/research_uploaded_assessment_runs') {
      if (select !== 'assessment_id,resumed_from') return Response.json([]);
      assert.equal(searchParams.get('resumed_from'), 'not.is.null');
      assert.ok(searchParams.get('assessment_id').includes(assessmentId));
      return Response.json(links);
    }
    assert.equal(pathname, '/rest/v1/research_skill_submissions');
    if (select === 'id,title:bundle->paper->>title') {
      assert.equal(searchParams.get('study_id'), 'is.null');
      assert.equal(searchParams.get('completed_at'), 'not.is.null');
      assert.equal(searchParams.get('id'), `in.(${leaseId},${privateParentId})`);
      if (searchParams.get('visibility') === 'eq.public') {
        publicParentQueries++;
        return Response.json([parent]);
      }
      assert.equal(searchParams.get('or'), `(visibility.is.null,visibility.eq.public,owner_id.eq.${uploader})`);
      ownerParentQueries++;
      return Response.json([parent, privateParent]);
    }
    return Response.json([child, { ...child, id: secondChildId }]);
  });
  const catalogPath = origin + '/research-verification/api/private-assessments';
  const legacyResponse = await savedAssessments(new Request(`${catalogPath}?scope=public`));
  assert.equal(legacyResponse.status, 200);
  assert.ok((await legacyResponse.json()).papers.every(paper => !('parent_assessment' in paper)));
  const publicResponse = await savedAssessments(new Request(`${catalogPath}?scope=public&lineage=1`));
  assert.equal(publicResponse.status, 200);
  const publicList = await publicResponse.json();
  assert.deepEqual(publicList.papers.map(paper => paper.parent_assessment), [parent, undefined]);
  assert.ok(!JSON.stringify(publicList).includes(privateParentId));
  const ownerResponse = await savedAssessments(new Request(`${catalogPath}?scope=all&lineage=1`, { headers: { Authorization: 'Bearer uploader-access' } }));
  assert.equal(ownerResponse.status, 200);
  assert.deepEqual((await ownerResponse.json()).papers.map(paper => paper.parent_assessment), [parent, privateParent]);
  assert.equal(publicParentQueries, 1);
  assert.equal(ownerParentQueries, 1);
});

test('public progress shares only safe telemetry with verified viewers and private runs remain owner-only', async t => {
  mockSupabaseEnvironment(t);
  const requested_at = '2026-11-30T10:00:00Z';
  const started_at = '2026-11-30T10:01:00Z';
  const milestones = { provisioning: '2026-11-30T10:02:00Z', generating: '2026-11-30T10:03:00Z' };
  const worker_heartbeat_at = '2026-11-30T10:04:00Z';
  const last_checkpoint_saved_at = '2026-11-30T10:03:45Z';
  const latest_activity = { kind: 'command_started', at: '2026-11-30T10:03:50Z' };
  const worker_summary = { at: worker_heartbeat_at, task: 'generating', claims_identified: 3, claims_identified_at: started_at,
    protocol_frozen_at: started_at, campaigns: [{ experiment: 1, trial: 2, planned: 3, completed: 1,
      state: 'running', at: latest_activity.at, last_completed_at: last_checkpoint_saved_at }] };
  const get = (bearer, scope = 'owner', action = 'progress') => source(new Request(
    `${origin}/research-verification/api/assessment-source?action=${action}&assessment_id=${assessmentId}&scope=${scope}`, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  }));
  let visibility = 'private';
  let status = 'running';
  let lease = leaseId;
  const wizardQuestions = {
    paper: { id: 'paper', step: 2, prompt: 'Which dataset did the paper use?', why: 'The paper lists two versions.',
      claim_ids: ['C1'], experiment_ids: [] },
    plan: { id: 'plan', step: 3, prompt: 'Which trace can we replay?', why: 'The original trace is unavailable.',
      claim_ids: ['C1'], experiment_ids: ['E1'] },
  };
  const wizardAnswers = {};
  const reads = t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/rest/v1/research_skill_submissions') {
      assert.equal(url.searchParams.get('select'), 'claims:bundle->claims');
      assert.equal(url.searchParams.get('owner_id'), 'eq.' + uploader);
      assert.equal(url.searchParams.get('id'), 'eq.' + assessmentId);
      return Response.json([{ claims:[{ id:'C1', claim:'An unverified claim.', outcome:'inconclusive',
        finding:'The next planned comparison requires a supporting file or dataset. Use Provide missing inputs to supply it for this claim.' }] }]);
    }
    assert.equal(url.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(url.searchParams.get('assessment_id'), 'eq.' + assessmentId);
    const publicRead = url.searchParams.get('visibility') === 'eq.public';
    assert.equal(url.searchParams.get('select'),
      'status,requested_at,started_at,finished_at,milestones,worker_heartbeat_at,worker_activity_kind,worker_activity_at,max_experiment_minutes,last_checkpoint_saved_at,checkpoint_status' +
      (publicRead ? '' : ',experiment_extension_requested_at,worker_summary,worker_summary_lease_id,lease_id' +
        ',wizard_questions:wizard_state->questions,wizard_answers:wizard_state->answers,wizard_step'));
    if (publicRead) assert.equal(url.searchParams.has('owner_id'), false);
    const allowed = publicRead ? visibility === 'public' : url.searchParams.get('owner_id') === 'eq.' + uploader;
    return Response.json(allowed ? [{
      status, requested_at, started_at, finished_at: null, milestones: { ...milestones, private_log: 'discarded' },
      worker_heartbeat_at, worker_activity_kind: latest_activity.kind, worker_activity_at: latest_activity.at, max_experiment_minutes: 2880, raw: 'discarded',
      last_checkpoint_saved_at, checkpoint_status: 'saved', checkpoint_object: 'discarded',
      worker_summary: { ...worker_summary, raw: 'discarded' }, worker_summary_lease_id: leaseId, lease_id: lease,
      wizard_questions: wizardQuestions, wizard_answers: wizardAnswers,
    }] : []);
  });
  assert.equal((await get(undefined, 'public')).status, 401);
  assert.equal((await get('wrong-session', 'public')).status, 401);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await get('other-access')).status, 404);
  assert.equal((await get('other-access', 'public')).status, 404);
  const progress = { status: 'running', requested_at, started_at, finished_at: null, milestones, worker_heartbeat_at, latest_activity,
    max_experiment_minutes: 2880, last_checkpoint_saved_at, checkpoint_status: 'saved' };
  const response = await get('uploader-access');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { ...progress, worker_summary, worker_summary_current: true, wizard_question_step: 2 });
  lease = assessmentId;
  wizardAnswers.paper = { text: 'Use the first dataset version.', answered_at: started_at };
  assert.deepEqual(await (await get('uploader-access')).json(), {
    ...progress, worker_summary, worker_summary_current: false, wizard_question_step: 3,
  });
  visibility = 'public';
  const publicResponse = await get('other-access', 'public');
  assert.equal(publicResponse.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await publicResponse.json(), progress);
  assert.equal((await get('other-access', 'public', 'status')).status, 404);
  status = 'completed';
  assert.deepEqual(await (await get('other-access', 'public')).json(), { ...progress, status });
  assert.deepEqual(await (await get('uploader-access')).json(), {
    ...progress, status, worker_summary, worker_summary_current:false, needs_inputs:true,
  });
});

test('assessment progress preserves old records when the telemetry columns have yet to be installed', async t => {
  mockSupabaseEnvironment(t);
  const existing = { status: 'running', requested_at: '2026-12-12T12:00:00Z', started_at: null, finished_at: null, milestones: {} };
  t.mock.method(globalThis, 'fetch', async input => {
    const select = new URL(input).searchParams.get('select');
    const missing = ['worker_heartbeat_at', 'wizard_state', 'worker_summary'].find(column => select.includes(column));
    return missing ? Response.json({ code: '42703', message: `column ${missing} does not exist` }, { status: 400 })
      : Response.json([existing]);
  });
  assert.deepEqual(await source(new Request(`${origin}/research-verification/api/assessment-source?action=progress&assessment_id=${assessmentId}`, {
    headers: { Authorization: 'Bearer uploader-access' },
  })).then(response => response.json()), { ...existing, worker_heartbeat_at: null, latest_activity: null });
});

test('worker history pages are owner-only and project only validated status fields', async t => {
  mockSupabaseEnvironment(t);
  const at = '2026-12-21T12:00:00Z';
  const get = (bearer, cursor = '') => source(new Request(
    origin + '/research-verification/api/assessment-source?action=worker-history&assessment_id=' + assessmentId + cursor, {
      headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    }));
  let historySize = 6;
  const reads = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get('assessment_id'), 'eq.' + assessmentId);
    if (url.pathname.endsWith('/research_uploaded_assessment_runs')) {
      return Response.json(url.searchParams.get('owner_id') === 'eq.' + uploader ? [{ status: 'completed' }] : []);
    }
    if (url.pathname.endsWith('/research_uploaded_worker_history_chronological')) {
      assert.equal(url.searchParams.get('select'), 'id,event');
      const ordered = [6, 1, 2, 3, 4, 5].slice(0, historySize).map((id, index) => ({
        id, event: { at: new Date(Date.parse(at) + index * 1000).toISOString(), status: 'command_started' },
      }));
      if (new Headers(options.headers).get('prefer') === 'count=exact') {
        assert.equal(url.searchParams.get('order'), 'occurred_at.desc,id.desc');
        assert.equal(url.searchParams.get('limit'), '5');
        assert.equal(url.searchParams.has('offset'), false);
        const rows = ordered.toReversed().slice(0, 5);
        const range = rows.length ? `0-${rows.length - 1}` : '*';
        return Response.json(rows, { headers: { 'Content-Range': `${range}/${historySize}` } });
      }
      assert.equal(url.searchParams.get('order'), 'occurred_at.asc,id.asc');
      assert.equal(url.searchParams.get('limit'), '6');
      const offset = Number(url.searchParams.get('offset'));
      assert.ok(offset === 0 || offset === 5);
      return Response.json(ordered.slice(offset));
    }
    assert.equal(url.pathname, '/rest/v1/research_uploaded_worker_history');
    assert.equal(url.searchParams.get('select'), 'id,event');
    assert.equal(url.searchParams.get('limit'), '51');
    if (url.searchParams.has('id')) {
      const cursor = url.searchParams.get('id');
      assert.ok(cursor === 'gt.60' || cursor === 'lt.11');
      assert.equal(url.searchParams.get('order'), cursor === 'gt.60' ? 'id.asc' : 'id.desc');
      const id = cursor === 'gt.60' ? 61 : 10;
      return Response.json([{ id, event: { at, status: 'checkpoint_saved', raw: 'discard me' } }]);
    }
    assert.equal(url.searchParams.get('order'), 'id.desc');
    return Response.json(Array.from({ length: 51 }, (_, index) => ({
      id: 60 - index, event: { at, status: 'command_started', raw: 'discard me' },
    })));
  });
  assert.equal((await get(undefined)).status, 401);
  assert.equal((await get('uploader-access', '&before=4&after=3')).status, 400);
  for (const invalidPage of ['&page=', '&page=-1', '&page=1.5', '&page=0&after=60', '&page=last&before=11', '&page=9007199254740991']) {
    assert.equal((await get('uploader-access', invalidPage)).status, 400);
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await get('other-access', '&scope=public')).status, 404);
  assert.equal(reads.mock.callCount(), 1);
  const response = await get('uploader-access');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const first = await response.json();
  assert.equal(first.entries.length, 50);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.entries[0], { id: 60, at, status: 'command_started' });
  assert.deepEqual(await (await get('uploader-access', '&before=11')).json(),
    { entries: [{ id: 10, at, status: 'checkpoint_saved' }], hasMore: false });
  assert.deepEqual(await (await get('uploader-access', '&after=60')).json(),
    { entries: [{ id: 61, at, status: 'checkpoint_saved' }], hasMore: false });
  assert.equal((await get('other-access', '&page=0')).status, 404);
  const oldest = await (await get('uploader-access', '&page=0')).json();
  const next = await (await get('uploader-access', '&page=1')).json();
  assert.deepEqual(oldest.entries.map(entry => entry.id), [6, 1, 2, 3, 4]);
  assert.equal(oldest.hasMore, true);
  assert.deepEqual(next.entries.map(entry => entry.id), [5]);
  assert.equal(next.hasMore, false);
  assert.equal((await get('other-access', '&page=last')).status, 404);
  assert.deepEqual(await (await get('uploader-access', '&page=last')).json(), { ...next, page: 1 });
  historySize = 5;
  assert.deepEqual(await (await get('uploader-access', '&page=last')).json(), { ...oldest, hasMore: false, page: 0 });
  historySize = 0;
  assert.deepEqual(await (await get('uploader-access', '&page=last')).json(), { entries: [], hasMore: false, page: 0 });
});

test('worker summaries can roll out after the existing upload progress projection', async t => {
  mockSupabaseEnvironment(t);
  const existing = { status: 'running', requested_at: '2026-12-12T12:00:00Z', started_at: null, finished_at: null, milestones: {} };
  const reads = t.mock.method(globalThis, 'fetch', async input => new URL(input).searchParams.get('select').includes('worker_summary')
    ? Response.json({ code: '42703', message: 'column worker_summary does not exist' }, { status: 400 })
    : Response.json([existing]));
  const response = await source(new Request(`${origin}/research-verification/api/assessment-source?action=progress&assessment_id=${assessmentId}`, {
    headers: { Authorization: 'Bearer uploader-access' },
  }));
  assert.deepEqual(await response.json(), { ...existing, worker_heartbeat_at: null, latest_activity: null });
  assert.equal(reads.mock.callCount(), 2);
});

test('the in-progress endpoint queries only active rows for the verified user and follows the ID cursor', async t => {
  mockSupabaseEnvironment(t);
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    assessment_id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    status: 'queued', requested_at: '2026-11-29T12:00:00Z',
  }));
  const newest = { assessment_id: assessmentId, status: 'running', requested_at: '2026-11-29T12:30:00Z' };
  const fetch = t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    const params = url.searchParams;
    assert.equal(url.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(params.get('select'), 'assessment_id,status,requested_at');
    assert.equal(params.get('status'), 'in.(queued,running,awaiting_extension,awaiting_inputs,awaiting_continue)');
    assert.equal(params.get('order'), 'assessment_id.asc');
    assert.equal(params.get('limit'), '100');
    if (params.get('owner_id') === 'eq.' + owner) return Response.json([]);
    assert.equal(params.get('owner_id'), 'eq.' + uploader);
    if (!params.has('assessment_id')) return Response.json(firstPage);
    assert.equal(params.get('assessment_id'), 'gt.' + firstPage.at(-1).assessment_id);
    return Response.json([newest]);
  });
  const get = bearer => inProgress(new Request(origin + '/research-verification/api/assessment-source/in-progress?owner_id=' + uploader, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  }));
  assert.equal((await get()).status, 401);
  assert.equal((await get('invalid')).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await (await get('other-access')).json(), { assessments: [] });
  const response = await get('uploader-access');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { assessments: [newest, ...firstPage] });
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 500 }));
  assert.equal((await get('uploader-access')).status, 503);
});

test('the public in-progress endpoint lists public active runs across accounts without returning owner IDs', async t => {
  mockSupabaseEnvironment(t);
  const path = origin + '/research-verification/api/assessment-source/in-progress?scope=public';
  const requested_at = '2026-12-02T10:00:00Z';
  const rows = [
    {assessment_id:assessmentId,status:'queued',requested_at,owner_id:uploader,visibility:'public'},
    {assessment_id:leaseId,status:'running',requested_at,owner_id:owner,visibility:'public'},
    {assessment_id:'10000000-0000-4000-8000-000000000001',status:'running',requested_at,owner_id:owner,visibility:'private'},
    {assessment_id:'10000000-0000-4000-8000-000000000002',status:'completed',requested_at,owner_id:owner,visibility:'public'},
  ];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    const params = url.searchParams;
    if (url.pathname === '/rest/v1/profiles') return Response.json([
      {id:uploader,first_name:'Alex',last_name:'Chen'}, {id:owner,first_name:'Jordan',last_name:'Patel'},
    ]);
    assert.equal(url.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(params.get('select'), 'assessment_id,status,requested_at,owner_id');
    assert.equal(params.get('visibility'), 'eq.public');
    assert.equal(params.get('status'), 'in.(queued,running,awaiting_extension,awaiting_inputs,awaiting_continue)');
    assert.equal(params.has('owner_id'), false);
    const id = params.get('assessment_id')?.slice(3);
    return Response.json(rows.filter(row => row.visibility === 'public' && ['queued','running'].includes(row.status) && (!id || id === row.assessment_id)));
  });
  const get = token => inProgress(new Request(path, {headers:token ? {Authorization:`Bearer ${token}`} : {}}));
  const assessments = [
    {assessment_id:assessmentId,status:'queued',requested_at,initiated_by:'Alex Chen',can_view_progress:false},
    {assessment_id:leaseId,status:'running',requested_at,initiated_by:'Jordan Patel',can_view_progress:false},
  ];
  const result = await get();
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {assessments});
  assert.deepEqual(await (await get('other-access')).json(), {assessments:assessments.map(row => ({...row,can_view_progress:true}))});
  for (const row of rows.slice(2)) {
    const response = await inProgress(new Request(`${path}&action=title&assessment_id=${row.assessment_id}`));
    assert.equal(response.status, 404);
  }
});

test('the paper title uses the verified PDF and anonymous title reads require a public active run', async t => {
  mockSupabaseEnvironment(t);
  const original = await readFile(new URL('../pdfs/synthetic_papers/training-set-1/SNC-MIX-002_router_buffers.pdf', import.meta.url));
  const sha256 = createHash('sha256').update(original).digest('hex');
  let stored = original;
  let storageReads = 0;
  let visibility = 'public';
  const fetch = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/rest/v1/research_uploaded_assessment_runs') {
      assert.equal(url.searchParams.get('assessment_id'), 'eq.' + assessmentId);
      assert.equal(url.searchParams.get('visibility'), 'eq.public');
      assert.equal(url.searchParams.get('status'), 'in.(queued,running,awaiting_extension,awaiting_inputs,awaiting_continue)');
      return Response.json(visibility === 'public' ? [{owner_id:uploader}] : []);
    }
    if (url.pathname === '/rest/v1/research_skill_sources') {
      assert.equal(url.searchParams.get('id'), 'eq.' + assessmentId);
      assert.equal(url.searchParams.get('select'), 'sha256,byte_count');
      if (url.searchParams.get('owner_id') === 'eq.' + owner) return Response.json([]);
      assert.equal(url.searchParams.get('owner_id'), 'eq.' + uploader);
      return Response.json([{ sha256, byte_count: original.byteLength }]);
    }
    assert.ok(url.pathname.startsWith('/storage/v1/'));
    assert.ok(url.pathname.endsWith('/research-paper-uploads/local-assessment-sources/' + uploader + '/' + sha256 + '.pdf'));
    storageReads++;
    return new Response(options.method === 'HEAD' ? null : stored, { headers: { 'Content-Type': 'application/pdf' } });
  });
  const get = bearer => source(new Request(origin + '/research-verification/api/assessment-source?action=title&assessment_id=' + assessmentId, {
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
  }));
  assert.equal((await get()).status, 401);
  assert.equal((await get('invalid')).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await get('other-access')).status, 404);
  assert.equal(storageReads, 0);
  const response = await get('uploader-access');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { title: 'Router Buffer Capacity and Interactive Delay Under Persistent Bottleneck Load' });
  const publicTitle = () => inProgress(new Request(origin + '/research-verification/api/assessment-source/in-progress?scope=public&action=title&assessment_id=' + assessmentId));
  assert.deepEqual(await (await publicTitle()).json(), { title: 'Router Buffer Capacity and Interactive Delay Under Persistent Bottleneck Load' });
  visibility = 'private';
  const readsBeforePrivateRequest = storageReads;
  assert.equal((await publicTitle()).status, 404);
  assert.equal(storageReads, readsBeforePrivateRequest);
  stored = Buffer.from(original);
  stored[stored.length - 1] ^= 1;
  assert.equal((await get('uploader-access')).status, 404);
});

test('worker operations require the coordinator key and its scoped CLI session', async () => {
  const post = (body, bearer, coordinatorKey) => worker(request(
    '/research-verification/api/assessment-results', body, bearer, coordinatorKey,
  ));
  const claim = { action: 'claim_uploaded_assessment', lease_id: leaseId };
  assert.equal((await post(claim, undefined, key)).status, 401);
  assert.equal((await post(claim, '2'.repeat(43), key)).status, 403);
  assert.equal((await post(claim, '1'.repeat(43))).status, 403);
  assert.deepEqual(await (await post(claim, '1'.repeat(43), key)).json(), { job: null });
  assert.deepEqual(await (await post({ ...claim, supports_materials: true, supports_primary_claims: true,
    supports_experiment_time: true }, '1'.repeat(43), key)).json(), { job: null });
  const recovery = { action: 'claim_uploaded_finalization', assessment_id: assessmentId, lease_id: leaseId };
  assert.equal((await post(recovery, '2'.repeat(43), key)).status, 403);
  assert.equal((await post(recovery, '1'.repeat(43))).status, 403);
  assert.equal((await post({ ...recovery, source: 'extra' }, '1'.repeat(43), key)).status, 400);
  assert.deepEqual(await (await post(recovery, '1'.repeat(43), key)).json(), { claimed: true });
  const finish = { action: 'finish_uploaded_assessment', assessment_id: assessmentId, lease_id: leaseId, bundle: {} };
  const response = await post(finish, '1'.repeat(43), key);
  assert.deepEqual(await response.json(), { status: 'saved_private', assessment_id: assessmentId, generator_result_id: assessmentId });
});

test('the hosted coordinator renews AWS credentials and retries a claim without a JumpServe session', async t => {
  mockSupabaseEnvironment(t);
  const publicKeyEnv = 'JUMPSERVE_COORDINATOR_SIGNING_PUBLIC_KEY';
  const previous = process.env[publicKeyEnv];
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  process.env[publicKeyEnv] = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const resource = origin + '/research-verification/api/assessment-results';
  const signed = (body, { age = 0, audience = resource, sentBody = body } = {}) => {
    const ts = String(Math.floor(Date.now() / 1000) - age);
    const signature = sign('sha256', Buffer.from(`jumpserve-assessment-coordinator-v1\n${audience}\n${ts}\n${body}`), privateKey);
    return new Request(resource, { method: 'POST', body: sentBody, headers: {
      'content-type': 'application/json',
      'x-jumpserve-coordinator-timestamp': ts,
      'x-jumpserve-coordinator-signature': signature.toString('base64'),
    } });
  };
  let activeLease;
  let workerStarts = 0;
  let saved = false;
  globalThis.__assessmentCoordinatorFixture = {
    claim(lease, materials, primary, timing, checkpoints, extensions) {
      assert.ok(materials && primary && timing && checkpoints && extensions);
      if (activeLease && activeLease !== lease) return null;
      if (!activeLease) workerStarts++;
      activeLease = lease;
      return { assessment_id: assessmentId };
    },
    finish(id, lease) {
      if (id !== assessmentId || lease !== activeLease) return null;
      saved = true;
      return assessmentId;
    },
  };
  t.after(() => {
    delete globalThis.__assessmentCoordinatorFixture;
    if (previous === undefined) delete process.env[publicKeyEnv];
    else process.env[publicKeyEnv] = previous;
  });
  const claim = { action: 'claim_uploaded_assessment', lease_id: leaseId, supports_materials: true,
    supports_primary_claims: true, supports_experiment_time: true, supports_checkpoints: true, supports_extensions: true };
  const raw = JSON.stringify(claim);
  assert.equal((await worker(signed(raw, { age: 61 }))).status, 401);
  assert.equal((await worker(signed(raw, { audience: 'https://wrong.example' }))).status, 401);
  assert.equal((await worker(signed(raw, { sentBody: raw.replace(leaseId, assessmentId) }))).status, 401);
  assert.equal((await worker(signed('{"action":"coach","report":{}}'))).status, 403);
  assert.equal((await worker(signed('{"action":"claim_uploaded_finalization","lease_id":"invalid"}'))).status, 400);
  const queueRead = t.mock.method(globalThis, 'fetch', async url => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(parsed.searchParams.get('select'), 'requested_at');
    assert.equal(parsed.searchParams.get('status'), 'eq.queued');
    assert.equal(parsed.searchParams.get('started_at'), 'is.null');
    assert.equal(parsed.searchParams.get('limit'), '1');
    return Response.json([{ requested_at: new Date(Date.now() - 400_000).toISOString() }]);
  });
  const health = await worker(signed('{"action":"coordinator_queue_health"}'));
  assert.equal(health.status, 200);
  assert.ok((await health.json()).oldest_queued_seconds >= 400);
  assert.equal(queueRead.mock.callCount(), 1);
  queueRead.mock.restore();
  let signedRequests = 0;
  const client = () => assessmentCoordinatorPost('https://fixture.execute-api.us-east-1.amazonaws.com/assessment-coordinator', {
    credentials: async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fixture-only', sessionToken: `aws-session-${signedRequests}` }),
    fetchRequest: async (url, options) => {
      assert.equal(url.pathname, '/assessment-coordinator');
      assert.match(options.headers.authorization, /^AWS4-HMAC-SHA256 .*\/us-east-1\/execute-api\/aws4_request/);
      assert.equal(options.headers['x-amz-security-token'], `aws-session-${signedRequests}`);
      assert.equal(options.headers['x-jumpserve-coordinator-key'], undefined);
      const result = await worker(signed(options.body));
      // The first claim reached JumpServe, but its reply did not reach the coordinator.
      return ++signedRequests === 1 ? new Response(null, { status: 502 }) : result;
    },
  });
  assert.deepEqual(await client()(claim), { job: { assessment_id: assessmentId } });
  const restarted = client();
  assert.deepEqual(await restarted({ ...claim, lease_id: assessmentId }), { job: null });
  await assert.rejects(restarted({ action: 'finish_uploaded_assessment', assessment_id: assessmentId,
    lease_id: assessmentId, bundle: {} }), /HTTP 409/);
  assert.deepEqual(await restarted({ action: 'finish_uploaded_assessment', assessment_id: assessmentId, lease_id: leaseId,
    bundle: {} }), { status: 'saved_private', assessment_id: assessmentId, generator_result_id: assessmentId });
  assert.equal(workerStarts, 1);
  assert.equal(saved, true);
  assert.equal(signedRequests, 5);

  const review = { action: 'prepare_uploaded_paper_breakdown', assessment_id: assessmentId, lease_id: leaseId,
    paper: { totalPages: 1, pages: [{ page: 1, text: 'The paper compares transfer latency for two workloads and specifies a five millisecond threshold.' }] } };
  assert.equal((await worker(request(resource, review, 'a'.repeat(43), key))).status, 403);
  const priorApiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-key-not-a-secret';
  t.after(() => { if (priorApiKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = priorApiKey; });
  let modelCalls = 0;
  const instructions = 'Keep the criteria from the paper.';
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.openai.com') {
      modelCalls++;
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      assert.equal(body.tools, undefined);
      assert.ok(JSON.parse(body.input).pages[0].text.includes('[p1s1]'));
      return Response.json({ object: 'response', status: 'completed', output: [{ type: 'message', content: [{
        type: 'output_text', text: JSON.stringify({ requires_pdf: false, overview: 'Two workloads are compared.',
          overview_refs: ['p1s1'], questions: [], claims: [{ id: 'C1', claim: 'The workloads differ in latency.',
            scope: 'The tested workloads.', criterion: 'Compare results against five milliseconds.',
            claim_ref: 'p1s1', supporting_refs: ['p1s1'] }] }),
      }] }] });
    }
    if (url.pathname.endsWith('/research_skill_get_instructions')) {
      assert.equal(JSON.parse(options.body).p_version_id, assessmentId);
      return Response.json([{ role: 'generator', version_id: assessmentId, version_number: 1,
        instructions, sha256: createHash('sha256').update(instructions).digest('hex') }]);
    }
    assert.equal(url.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(url.searchParams.get('status'), 'eq.running');
    assert.equal(url.searchParams.get('wizard_step'), 'eq.2');
    assert.match(url.searchParams.get('lease_expires_at'), /^gt\./);
    return Response.json(url.searchParams.get('lease_id') === `eq.${leaseId}`
      ? [{ guidance_version_id: assessmentId, wizard_state: { answers: {} } }] : []);
  });
  assert.equal((await worker(signed(JSON.stringify({ ...review, lease_id: assessmentId })))).status, 409);
  assert.equal(modelCalls, 0);
  const breakdown = await worker(signed(JSON.stringify(review)));
  assert.equal(breakdown.status, 200);
  const prepared = await breakdown.json();
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.breakdown.claims[0].page, 1);
  assert.equal(modelCalls, 1);

  let uncertainCalls = 0;
  const noReplay = assessmentCoordinatorPost('https://fixture.execute-api.us-east-1.amazonaws.com/assessment-coordinator', {
    credentials: async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fixture-only' }),
    fetchRequest: async () => { uncertainCalls++; return new Response(null, { status: 502 }); },
  });
  await assert.rejects(noReplay(review, undefined, 1_000, { retry: false }), /HTTP 502/);
  assert.equal(uncertainCalls, 1);
});

test('run evidence is tied to a completed run and a private owner storage path', async t => {
  mockSupabaseEnvironment(t);
  const artifact = 'f'.repeat(64);
  const bundle = { version: 'jumpserve-assessment-v1', paper: { ...identity, title: 'Fixture', domain: 'Networks', authors: [] },
    summary: 'Fixture summary.', methods: [], limitations: ['One run ended early.'],
    claims: [{ id: 'C1', page: 1, claim: 'Queue depth increased.', criterion: 'Measure the new depth.',
      outcome: 'inconclusive', finding: 'The comparison ended early.' }],
    runs: [{ id: 'R1', configuration: 'Isolated queue.', started_at: '2026-12-16T01:10:00Z', artifact_sha256: artifact,
      measurements: [{ claim_id: 'C1', metric: 'Depth', units: 'packets', paper_value: null, observed_value: 1 }] }],
  };
  const path = `research-assessment-materials/assessment-run-evidence/${uploader}/${assessmentId}/${artifact}/observation-0-0.json`;
  let storageWrites = 0;
  let storageReads = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/rest/v1/research_uploaded_assessment_runs') {
      assert.equal(url.searchParams.get('status'), 'eq.completed');
      return Response.json([{ owner_id: uploader }]);
    }
    if (url.pathname === '/rest/v1/research_skill_submissions') {
      assert.equal(url.searchParams.get('id'), `eq.${assessmentId}`);
      assert.equal(url.searchParams.get('completed_at'), 'not.is.null');
      return Response.json(url.searchParams.get('owner_id') === `eq.${uploader}` ? [{ id: assessmentId, bundle }] : []);
    }
    if (options.method === 'HEAD') {
      storageReads++;
      return new Response(null, { status: 404 });
    }
    assert.equal(url.pathname, `/storage/v1/object/${path}`);
    assert.equal(options.method, 'POST');
    assert.equal(JSON.parse(Buffer.from(options.body)).text, '0,1\n');
    storageWrites++;
    return Response.json({ Key: path });
  });
  const body = { action: 'archive_uploaded_run_evidence', assessment_id: assessmentId, run_id: 'R1',
    artifact_sha256: artifact, evidence: { observation: 0, page: 0, text: '0,1\n' } };
  const post = (input, token) => worker(request('/research-verification/api/assessment-results', input, token, key));
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  assert.equal((await post({ ...body, artifact_sha256: 'd'.repeat(64) }, '1'.repeat(43))).status, 409);
  assert.equal(storageWrites, 0);
  assert.deepEqual(await (await post(body, '1'.repeat(43))).json(), { status: 'archived' });
  assert.equal(storageWrites, 1);
  assert.equal(await openAssessmentRunEvidence(owner, assessmentId), null);
  assert.equal(storageReads, 0);
  const read = await openAssessmentRunEvidence(uploader, assessmentId);
  assert.equal(await read(artifact, 0, 0), null);
  assert.equal(storageReads, 1);
});

test('only a scoped coordinator with the active lease can record an allowed stage', async t => {
  mockSupabaseEnvironment(t);
  const body = { action: 'record_uploaded_assessment_milestone', assessment_id: assessmentId, lease_id: leaseId, stage: 'generating' };
  const post = (value, bearer, coordinatorKey = key) => worker(request(
    '/research-verification/api/assessment-results', value, bearer, coordinatorKey,
  ));
  const writes = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_record_uploaded_assessment_milestone');
    const input = JSON.parse(options.body);
    assert.deepEqual(input, { p_assessment: assessmentId, p_lease: input.p_lease, p_stage: 'generating' });
    return Response.json(input.p_lease === leaseId);
  });
  const bearer = '1'.repeat(43);
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  assert.equal((await post(body, bearer, 'c'.repeat(64))).status, 403);
  assert.equal((await post({ ...body, stage: 'private terminal line' }, bearer)).status, 400);
  assert.equal((await post({ ...body, command: 'extra field' }, bearer)).status, 400);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal((await post({ ...body, lease_id: assessmentId }, bearer)).status, 409);
  assert.deepEqual(await (await post(body, bearer)).json(), { status: 'recorded' });
});

test('worker history appends a validated batch through the active coordinator lease', async t => {
  mockSupabaseEnvironment(t);
  const at = '2026-12-21T12:00:00Z';
  const events = [{ position: 3, event: { status: 'command_started', at } },
    { position: 9, event: { status: 'command_completed', at } }];
  const body = { action: 'append_uploaded_worker_history', assessment_id: assessmentId, lease_id: leaseId, events };
  const post = (value, bearer = '1'.repeat(43)) => worker(request('/research-verification/api/assessment-results', value, bearer, key));
  const writes = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_append_uploaded_worker_history');
    const input = JSON.parse(options.body);
    assert.deepEqual(input, { p_assessment: assessmentId, p_lease: input.p_lease, p_events: events });
    return Response.json(input.p_lease === leaseId);
  });
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  assert.equal((await post({ ...body, events: events.toReversed() })).status, 400);
  assert.equal((await post({ ...body, events: [{ position: 3, event: { status: 'completed', at } }] })).status, 400);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal((await post({ ...body, lease_id: assessmentId })).status, 409);
  const withPrivateField = [{ ...events[0], event: { ...events[0].event, command: 'discard me' } }, events[1]];
  assert.deepEqual(await (await post({ ...body, events: withPrivateField })).json(), { status: 'recorded' });
});

test('worker telemetry accepts only fixed activity codes and timestamps from the leased coordinator', async t => {
  mockSupabaseEnvironment(t);
  const worker_heartbeat_at = '2026-12-12T12:00:30Z';
  const latest_activity = { kind: 'command_completed', at: '2026-12-12T12:00:15Z' };
  const body = { action: 'record_uploaded_assessment_telemetry', assessment_id: assessmentId, lease_id: leaseId,
    worker_heartbeat_at, latest_activity };
  const post = (value, bearer = '1'.repeat(43)) => worker(request('/research-verification/api/assessment-results', value, bearer, key));
  const writes = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_record_uploaded_assessment_telemetry');
    const input = JSON.parse(options.body);
    assert.deepEqual(input, { p_assessment: assessmentId, p_lease: input.p_lease, p_heartbeat_at: worker_heartbeat_at,
      p_activity_kind: latest_activity.kind, p_activity_at: latest_activity.at });
    return Response.json(input.p_lease === leaseId);
  });
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  assert.equal((await post({ ...body, latest_activity: { ...latest_activity, command: 'raw terminal data' } })).status, 400);
  assert.equal((await post({ ...body, latest_activity: { ...latest_activity, kind: 'constructor' } })).status, 400);
  assert.equal((await post({ ...body, worker_heartbeat_at: '2026-02-31T12:00:00Z' })).status, 400);
  assert.equal((await post({ ...body, worker_heartbeat_at: null, latest_activity: null })).status, 400);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal((await post({ ...body, lease_id: assessmentId })).status, 409);
  assert.deepEqual(await (await post(body)).json(), { status: 'recorded' });
});

test('worker summaries persist only bounded structured progress from the leased coordinator', async t => {
  mockSupabaseEnvironment(t);
  const at = '2026-12-12T12:00:30Z';
  const campaign = { experiment: 2, planned: 5, completed: 2, trial: 3, state: 'collecting', at, last_completed_at: at };
  const summary = { at, task: 'generating', claims_identified: 3, claims_identified_at: at, protocol_frozen_at: at, campaigns: [campaign] };
  const body = { action: 'record_uploaded_worker_summary', assessment_id: assessmentId, lease_id: leaseId, summary };
  const post = (value, bearer = '1'.repeat(43)) => worker(request('/research-verification/api/assessment-results', value, bearer, key));
  const writes = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_record_uploaded_worker_summary');
    const input = JSON.parse(options.body);
    assert.deepEqual(input, { p_assessment: assessmentId, p_lease: input.p_lease, p_at: at, p_summary: summary });
    return Response.json(input.p_lease === leaseId);
  });
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  for (const campaigns of [[{ ...campaign, completed: 6 }], [{ ...campaign, state: '/private/path' }], [campaign, campaign]]) {
    assert.equal((await post({ ...body, summary: { ...summary, campaigns } })).status, 400);
  }
  assert.equal((await post({ ...body, summary: { ...summary, task: 'command arguments' } })).status, 400);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal((await post({ ...body, lease_id: assessmentId })).status, 409);
  const projected = { ...summary, raw: 'discarded', campaigns: [{ ...campaign, command: 'discarded' }] };
  assert.deepEqual(await (await post({ ...body, summary: projected })).json(), { status: 'recorded' });
});

test('primary claim checkpoints require coordinator access and pass only validated inventory to Supabase', async t => {
  mockSupabaseEnvironment(t);
  const claim = { id: 'delay', page: 4, claim: 'Delay increases RTT.',
    criterion: 'Measure the effect of configured delay on RTT.', scope: 'An unloaded link.' };
  const body = { action: 'record_uploaded_primary_claims', assessment_id: assessmentId, lease_id: leaseId, inventory: [claim] };
  const post = (value, bearer) => worker(request('/research-verification/api/assessment-results', value, bearer, key));
  const writes = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/research_record_uploaded_primary_claims');
    const input = JSON.parse(options.body);
    assert.deepEqual(input, { p_assessment: assessmentId, p_lease: leaseId, p_inventory: [claim] });
    return Response.json(true);
  });
  const bearer = '1'.repeat(43);
  assert.equal((await post(body, '2'.repeat(43))).status, 403);
  assert.equal((await post({ ...body, inventory: [{ ...claim, page: 0 }] }, bearer)).status, 422);
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(await (await post(body, bearer)).json(), { status: 'recorded' });
});
