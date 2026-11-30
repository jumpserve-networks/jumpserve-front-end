import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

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
    export { canCoordinateUploadedAssessments, uploadedAssessmentCoordinator, listInProgressAssessments, readLocalAssessmentSourceTitle, readUploadedAssessmentProgress, recordUploadedAssessmentMilestone } from '${actualStore}';
    export const connectorActor = async token => token === '${'1'.repeat(43)}' ? '${owner}' : '${uploader}';
    export const readLocalAssessmentSource = async (owner, id) =>
      owner === '${uploader}' && id === '${assessmentId}' ? ${JSON.stringify(identity)} : null;
    export const readUploadedAssessmentStatus = async (owner, id) =>
      owner === '${uploader}' && id === '${assessmentId}' ? 'running' : null;
    export const queueUploadedAssessment = async (owner, id) => {
      if (owner !== '${uploader}' || id !== '${assessmentId}') throw new Error('Unexpected assessment owner.');
      return 'queued';
    };
    export const claimUploadedAssessment = async () => null;
    export const finishUploadedAssessment = async () => '${assessmentId}';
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

test('every signed-in uploader can queue the verified PDF in their own account', async () => {
  const body = { action: 'start', assessment_id: assessmentId, ...identity };
  const post = (value, bearer) => start(request('/research-verification/api/assessment-source', value, bearer));
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, '1'.repeat(43))).status, 404);
  assert.equal((await post({ ...body, sha256: 'e'.repeat(64) }, 'uploader-access')).status, 404);
  assert.equal((await post({ ...body, assessment_id: leaseId }, 'uploader-access')).status, 404);
  const response = await post(body, 'uploader-access');
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: 'queued' });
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

test('progress exposes only the uploader’s recorded milestones and timestamps', async t => {
  mockSupabaseEnvironment(t);
  const requested_at = '2026-11-30T10:00:00Z';
  const started_at = '2026-11-30T10:01:00Z';
  const milestones = { provisioning: '2026-11-30T10:02:00Z', generating: '2026-11-30T10:03:00Z' };
  const get = bearer => source(new Request(origin + '/research-verification/api/assessment-source?action=progress&assessment_id=' + assessmentId, {
    headers: { Authorization: `Bearer ${bearer}` },
  }));
  const reads = t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    assert.equal(url.pathname, '/rest/v1/research_uploaded_assessment_runs');
    assert.equal(url.searchParams.get('assessment_id'), 'eq.' + assessmentId);
    assert.equal(url.searchParams.get('select'), 'status,requested_at,started_at,finished_at,milestones');
    return Response.json(url.searchParams.get('owner_id') === 'eq.' + uploader ? [{
      status: 'running', requested_at, started_at, finished_at: null, milestones: { ...milestones, private_log: 'discarded' },
    }] : []);
  });
  assert.equal((await get('wrong-session')).status, 401);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await get('other-access')).status, 404);
  const response = await get('uploader-access');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { status: 'running', requested_at, started_at, finished_at: null, milestones });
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
    assert.equal(params.get('status'), 'in.(queued,running)');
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

test('the paper title comes from the verified private PDF and is visible only to its uploader', async t => {
  mockSupabaseEnvironment(t);
  const original = await readFile(new URL('../pdfs/synthetic_papers/training-set-1/SNC-MIX-002_router_buffers.pdf', import.meta.url));
  const sha256 = createHash('sha256').update(original).digest('hex');
  let stored = original;
  let storageReads = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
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
  const finish = { action: 'finish_uploaded_assessment', assessment_id: assessmentId, lease_id: leaseId, bundle: {} };
  const response = await post(finish, '1'.repeat(43), key);
  assert.deepEqual(await response.json(), { status: 'saved_private', assessment_id: assessmentId, generator_result_id: assessmentId });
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
