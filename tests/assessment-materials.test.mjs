import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertMaterialsTarget, parseMaterialRepository } from '../lib/assessment-materials.ts';
import { stageAssessmentMaterials } from '../scripts/run-jumpserve-uploaded-assessment.mjs';

const owner = 'ca7f5020-6080-4ba1-997f-50b76041668c';
const original = '49fba703-453c-4fa1-9185-28f0cc8cba7a';
const attempt = '78f3b6ad-f87f-47e0-9ab8-d82195428d10';
const repository = { url: 'https://github.com/research-team/replay', revision: 'a'.repeat(40) };
const repositoryToken = 'github_pat_' + 'x'.repeat(32);
const replacements = {
  'server-only': 'export {};',
  '@/lib/auth': `export async function getGoogleUser(token) { return token === 'owner' ? { id: '${owner}' } : token === 'other' ? { id: 'other' } : null; }`,
  '@/lib/jumpserve-mcp-store': `
    export const uploadedAssessmentStartsEnabled = () => true;
    export const assessmentMaterialsAvailable = async () => true;
    export async function queueAssessmentWithMaterials(...args) { return globalThis.__queueMaterials(...args); }
    export async function reserveAssessmentMaterialFile(...args) { return globalThis.__reserveMaterial(...args); }
  `,
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  return replacements[specifier] ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(replacements[specifier]) }
    : next(specifier, context);
} });
const { downloadRepositorySnapshot } = await import('../lib/assessment-materials-github.ts');
const { POST } = await import('../app/(modules)/research-verification/api/assessment-materials/route.ts');
hooks.deregister();

function post(body, token) {
  return POST(new Request('https://jumpserve.example/research-verification/api/assessment-materials', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ source_id: original, assessment_id: attempt, ...body }),
  }));
}

test('materials route binds uploads and follow-ups to the verified actor and claim selection', async () => {
  const file = { name: 'workload.csv', sha256: 'a'.repeat(64), byte_count: 20 };
  globalThis.__reserveMaterial = async (...args) => {
    assert.deepEqual(args.slice(1), [original, attempt, file]);
    return args[0] === owner ? { status: 'pending', token: 'signed-upload', path: 'reserved' } : null;
  };
  globalThis.__queueMaterials = async (...args) => {
    assert.deepEqual(args.slice(1), [original, attempt, { file, repository }, ['C1'], 'private', repositoryToken, 60]);
    return args[0] === owner ? 'queued' : null;
  };
  const start = { action: 'start', file, repository, claim_ids: ['C1'], repository_token: repositoryToken };
  assert.equal((await post(start)).status, 401);
  assert.equal((await post(start, 'other')).status, 404);
  assert.equal((await post({ ...start, claim_ids: ['C1', 'C1'] }, 'owner')).status, 400);
  assert.equal((await post({ ...start, repository: { ...repository, url: 'https://github.com/research-team/replay?token=unsafe' } }, 'owner')).status, 400);
  const response = await post(start, 'owner');
  assert.equal(response.status, 202);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await response.json(), { status: 'queued' });
  assert.equal((await post({ action: 'upload', file }, 'other')).status, 404);
  assert.equal((await post({ action: 'upload', file }, 'owner')).status, 200);
});

test('materials starts validate and preserve the requested assessment visibility', async () => {
  const start = { action: 'start', assessment_id: original, clarification: 'Use the saved baseline.' };
  globalThis.__queueMaterials = async (_owner, _source, _assessment, _materials, _claims, visibility, _token, maxExperimentMinutes) => {
    assert.equal(visibility, 'public');
    assert.equal(maxExperimentMinutes, 2880);
    return 'queued';
  };
  assert.equal((await post({ ...start, visibility: 'unlisted' }, 'owner')).status, 400);
  assert.equal((await post({ ...start, visibility: 'public', max_experiment_minutes: 2881 }, 'owner')).status, 400);
  assert.equal((await post({ ...start, visibility: 'public', max_experiment_minutes: 2880 }, 'owner')).status, 202);
  globalThis.__queueMaterials = async () => 'visibility_conflict';
  const conflict = await post({ ...start, visibility: 'private' }, 'owner');
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /different visibility/);
});

test('repository credentials reach only the pinned GitHub request', async t => {
  const bytes = Buffer.from([0x1f, 0x8b, 0x08]);
  let redirect = 'https://codeload.github.com/research-team/replay/legacy.tar.gz/' + repository.revision;
  let transfers = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (String(input).startsWith('https://api.github.com/')) {
      assert.equal(String(input), `https://api.github.com/repos/research-team/replay/tarball/${repository.revision}`);
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.Authorization, `Bearer ${repositoryToken}`);
      return new Response(null, { status: 302, headers: { Location: redirect } });
    }
    transfers++;
    assert.equal(String(input), redirect);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return new Response(bytes);
  });
  assert.deepEqual(await downloadRepositorySnapshot(repository, repositoryToken), bytes);
  redirect = 'https://example.test/archive';
  await assert.rejects(downloadRepositorySnapshot(repository, repositoryToken), /GitHub did not grant access/);
  assert.equal(transfers, 1);
  assert.equal(parseMaterialRepository({ ...repository, revision: 'main' }), null);
});

test('the coordinator stages only verified bytes and strips download tickets from the worker manifest', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jumpserve-materials-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = 'https://db.example.test';
  const bytes = Buffer.from('condition,rtt\ncontrol,10\n');
  const file = { slot: 'file', name: 'trace.csv', byte_count: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    download_url: `${origin}/storage/v1/object/sign/research-assessment-materials/object?token=signed` };
  const source = { download_url: `${origin}/paper?token=signed` };
  const signal = new AbortController().signal;
  const read = t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(input.href, file.download_url);
    assert.equal(options.redirect, 'error');
    return new Response(bytes);
  });
  const staged = await stageAssessmentMaterials({ files: [file] }, source, join(directory, 'staged'), signal);
  assert.deepEqual(await readFile(join(staged, 'file', 'trace.csv')), bytes);
  const manifest = await readFile(join(staged, 'manifest.json'), 'utf8');
  assert.doesNotMatch(manifest, /download_url|token=signed/);
  assert.equal(JSON.parse(manifest).files[0].sha256, file.sha256);
  await assert.rejects(stageAssessmentMaterials({ files: [{ ...file, sha256: '0'.repeat(64) }] }, source, join(directory, 'wrong'), signal),
    /recorded identity/);
  await assert.rejects(stageAssessmentMaterials({ files: [{ ...file, download_url: file.download_url.replace(origin, 'https://evil.test') }] },
    source, join(directory, 'cross-origin'), signal), /valid private input/);
  assert.equal(read.mock.callCount(), 2);
});

test('follow-up results cannot change criteria, merge in other claims, or omit a selected claim', () => {
  const claim = { id: 'C1', page: 3, claim: 'Loaded latency improves.', criterion: 'Median RTT at most 20 ms.' };
  const target = { claims: [claim] };
  assert.doesNotThrow(() => assertMaterialsTarget(target, [{ ...claim, outcome: 'discrepant' }]));
  assert.throws(() => assertMaterialsTarget(target, [{ ...claim, criterion: 'Median RTT at most 30 ms.' }]), /original decision rules/);
  assert.throws(() => assertMaterialsTarget(target, [{ ...claim, id: 'C2' }]), /selected claim identities/);
  assert.throws(() => assertMaterialsTarget(target, []), /selected claim identities/);
});
