import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {registerHooks} from 'node:module';
const researchHook = registerHooks({resolve(specifier, context, next) {return specifier === 'server-only' ? {shortCircuit: true, url: 'data:text/javascript,export%20%7B%7D%3B'} : next(specifier, context);}});
const research = await import('../lib/research-workflow-server.ts'); researchHook.deregister();
const {RECORD_KINDS} = await import('../lib/research-workflow.ts');
let originalFetch, originalEnvironment;
beforeEach(() => {
  originalFetch = globalThis.fetch; originalEnvironment = Object.fromEntries(['NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL', 'NEXT_PUBLIC_BENCHMARK_API_URL'].map(key => [key, process.env[key]]));
  for (const key of Object.keys(originalEnvironment)) delete process.env[key];
  globalThis.fetch = async () => {throw new Error('Unexpected network read in unit test');};
});
afterEach(() => {globalThis.fetch = originalFetch; for (const [key, value] of Object.entries(originalEnvironment)) {if (value === undefined) delete process.env[key]; else process.env[key] = value;}});

test('public research reads distinguish unconfigured missing unavailable and invalid snapshots', async () => {
  assert.equal((await research.getResearchStudies()).status, 'unavailable'); assert.equal((await research.getResearchSnapshot('invalid')).status, 'not-found');
  process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL = 'https://research.example.test'; const id = '81e65112-0e28-47d0-a22a-a9c503148018'; let calls = 0;
  for (const status of [404, 503]) {
    globalThis.fetch = async () => {calls++; return new Response('{}', {status});}; assert.equal((await research.getResearchSnapshot(id)).status, status === 404 ? 'not-found' : 'unavailable');
  }
  assert.equal(calls, 2); globalThis.fetch = async () => {throw new TypeError('Synthetic connection loss');}; assert.equal((await research.getResearchStudies()).status, 'unavailable');
  globalThis.fetch = async () => new Response('not JSON', {status: 200}); assert.equal((await research.getResearchStudies()).status, 'unavailable');
  globalThis.fetch = async () => Response.json({records: {}}); assert.equal((await research.getResearchSnapshot(id)).status, 'unavailable');
});

test('public research snapshots are complete public projections fetched without caching or credentials', async () => {
  const id = '81e65112-0e28-47d0-a22a-a9c503148018'; process.env.NEXT_PUBLIC_BENCHMARK_API_URL = 'https://benchmark.example.test/';
  const snapshot = {study: {id}, access: 'published-snapshot', records: Object.fromEntries(RECORD_KINDS.map(kind => [kind, []])), coverage: Object.fromEntries(RECORD_KINDS.map(kind => [kind, 0]))};
  const calls = []; globalThis.fetch = async (url, options) => {calls.push({url, options}); return Response.json(snapshot);};
  assert.deepEqual(await research.getResearchSnapshot(id), {status: 'available', data: snapshot}); assert.equal(calls[0].url, 'https://benchmark.example.test/research/studies/' + id);
  assert.equal(calls[0].options.cache, 'no-store'); assert.deepEqual(calls[0].options.headers, {Accept: 'application/json'}); assert.ok(calls[0].options.signal instanceof AbortSignal);
  globalThis.fetch = async () => Response.json({studies: [], has_more: true}); assert.deepEqual(await research.getResearchStudies(), {status: 'available', data: {studies: [], has_more: true}});
  snapshot.coverage.claims = 1; globalThis.fetch = async () => Response.json(snapshot); assert.equal((await research.getResearchSnapshot(id)).status, 'unavailable');
});
