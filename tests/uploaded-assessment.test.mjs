import assert from 'node:assert/strict';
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
    export { canCoordinateUploadedAssessments, uploadedAssessmentCoordinator } from '${actualStore}';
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
const { POST: worker } = await import('../app/(modules)/research-verification/api/assessment-results/route.ts');
hook.deregister();

const request = (path, input, bearer, coordinatorKey) => new Request(origin + path, {
  method: 'POST', body: JSON.stringify(input), headers: {
    'Content-Type': 'application/json',
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    ...(coordinatorKey ? { 'x-jumpserve-coordinator-key': coordinatorKey } : {}),
  },
});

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
