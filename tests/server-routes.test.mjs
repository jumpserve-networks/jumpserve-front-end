// These units await page selection before static rendering. Next Flight,
// hydration, OAuth and browser navigation are separate integration boundaries.
import assert from 'node:assert/strict';
import {afterEach, beforeEach, mock, test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {JSDOM} from 'jsdom';

globalThis.__routeReact = React;
const boundary = name => `export function ${name}(props){globalThis.__routeState.captures.push({name:'${name}',props});return globalThis.__routeReact.createElement('div',{'data-boundary':'${name}'});}`;
const replacements = {
  'server-only': 'export {};',
  'next/link': "export default function Link({prefetch, ...props}){return globalThis.__routeReact.createElement('a',props);}",
  'next/navigation': "export function notFound(){throw Object.assign(new Error('Synthetic notFound'),{code:'NEXT_NOT_FOUND'});}export function redirect(url){throw Object.assign(new Error('Synthetic redirect'),{code:'NEXT_REDIRECT',url});}export const permanentRedirect=redirect;export function useRouter(){return {push(){}};}",
  '@/lib/supabase/server': 'export async function createClient(){return globalThis.__routeState.client;}',
  '@/lib/auth': "export async function getGoogleUser(){return globalThis.__routeState.user;}export async function requireGoogleUser(path){globalThis.__routeState.authPaths.push(path);if(globalThis.__routeState.authError)throw globalThis.__routeState.authError;return globalThis.__routeState.user;}",
  '@/lib/local-paper-assessment-server': "export async function loadSharedLocalPaperAssessment(id){globalThis.__routeState.localReads=(globalThis.__routeState.localReads??0)+1;return globalThis.__routeState.localAssessment??{status:'absent'};}",
  '@/lib/assessment-chat-server': "export async function readAssessmentForChat(viewer,id){globalThis.__routeState.chatRead={viewer,id};return globalThis.__routeState.skillAssessment??null;}",
  '@/lib/jumpserve-mcp-store': `
    export async function readSharedSkillAssessment(){return globalThis.__routeState.skillAssessment??null;}
    export async function assessmentPdfDownload(id,owner){
      const state=globalThis.__routeState;
      state.pdfReads??=[];state.pdfReads.push({owner,id});
      const available=owner===undefined ? state.sharedPdf : owner===state.previewOwner && !state.preview?.studyId && state.preview?.pdfReady;
      return available ? new Response(null,{status:303,headers:{Location:'https://storage.example.test/verified.pdf'}}) : new Response(null,{status:404});
    }
    export async function readCompletedSkillAssessment(viewerId,id,ownerOnly){
      const state=globalThis.__routeState;
      state.previewReads??=[];state.previewReads.push({viewerId,id});
      if (!state.preview || state.preview.studyId || state.preview.completed === false) return null;
      const owner=viewerId===state.previewOwner;
      if ((ownerOnly || state.preview.visibility === 'private') && !owner) return null;
      return {bundle:state.preview.bundle,owner,pdfReady:owner&&state.preview.pdfReady};
    }
    export async function readLocalAssessmentSource(owner,assessmentId){globalThis.__routeState.sourceReads??=[];globalThis.__routeState.sourceReads.push({owner,assessmentId});return globalThis.__routeState.source??null;}
    export async function localAssessmentSourceDownload(owner){const state=globalThis.__routeState;return owner===state.previewOwner?state.sourcePdf??null:null;}
    export async function assessmentMaterialsContext(){return globalThis.__routeState.materialsContext??null;}
    export function uploadedAssessmentStartsEnabled(){return Boolean(globalThis.__routeState.hostedStarts);}
    export async function assessmentMaterialsAvailable(){return Boolean(globalThis.__routeState.materialsAvailable);}
    export async function readUploadedAssessmentRun(){return globalThis.__routeState.uploadRun??null;}
    export async function readPublicUploadedAssessmentProgress(id){const s=globalThis.__routeState;s.publicProgressRead=id;return s.publicProgress??null;}
    export async function readPublicInProgressPaperTitle(id){const s=globalThis.__routeState;s.publicTitleRead=id;return s.publicTitle??null;}
    export async function listSkillInstructionRevisions(){const state=globalThis.__routeState;state.skillHistoryReads=(state.skillHistoryReads??0)+1;if(state.skillHistoryError)throw state.skillHistoryError;return state.skillHistory??[];}
    export async function getSkillInstructions(role,versionId){const state=globalThis.__routeState;state.skillRead={role,versionId};if(state.skillHistoryError)throw state.skillHistoryError;return state.skillRevision??null;}
  `,
  '@/app/components/research-workflow/shared-local-paper-assessment': boundary('SharedLocalPaperAssessment'),
  '@/app/components/research-workflow/skill-assessment': boundary('SkillAssessment'),
  '@/app/components/research-workflow/assessment-input-chat': boundary('AssessmentInputChat'),
  '@/app/components/research-workflow/hosted-assessment-wizard': boundary('SavedHostedWizardQuestions'),
  '@/app/components/auth-button': boundary('AuthButton'),
  '@/app/components/profile-editor': boundary('ProfileEditor'),
  '@/app/components/platform-updates': boundary('PlatformUpdates'),
  '@/lib/platform-updates-store': 'export async function readPlatform(client,id){globalThis.__routeState.platformReads.push({client,id});return globalThis.__routeState.platform;}',
  '@/app/components/research-workflow/assessments': boundary('Assessments'),
  '@/app/components/research-workflow/start-synthetic-batch': boundary('StartSyntheticBatch'),
  '@/app/components/research-workflow/training-batch-progress': boundary('TrainingBatchProgress'),
  '@/lib/synthetic-batch-server': `
    export function getSyntheticBatchConfiguration(){return globalThis.__routeState.batchConfiguration??null;}
    export function getTrainingBatchHistorySource(){return globalThis.__routeState.batchSource??null;}
    export async function loadTrainingBatchHistory(source,page){globalThis.__routeState.historyRead={source,page};return globalThis.__routeState.batchHistory??{batches:[],hasMore:false};}
    export async function readTrainingBatch(source,id,viewerId){globalThis.__routeState.batchRead={source,id,viewerId};return globalThis.__routeState.batch??null;}
  `,
  '@/app/components/research-workflow/assessment-detail': boundary('AssessmentDetail'),
  '@/app/components/research-workflow/paper-assessment': "export function PaperAssessment(props){globalThis.__routeState.captures.push({name:'PaperAssessment',props});return globalThis.__routeReact.createElement(globalThis.__routeReact.Fragment,null,props.header,props.children);}",
  '@/app/components/research-workflow/paper-assessment-steps': boundary('PaperAssessmentSteps'),
  '@/app/components/research-workflow/local-assessment-upload': boundary('AssessmentStartUnavailable')+boundary('LocalAssessmentUpload')+boundary('UploadedAssessmentProgress')+boundary('PublicUploadedAssessmentProgress'),
  '@/app/components/research-workflow/paper-review': boundary('PaperReviewPanel'),
  '@/app/components/research-workflow/claim-designer': boundary('ClaimDesigner'),
  '@/app/components/research-workflow/design-claim': boundary('DesignClaim'),
  '@/app/components/research-workflow/workspace': ['PaperIntake', 'OwnerStudies', 'StudyWorkspace'].map(boundary).join('\n'),
  '@/app/components/research-ideas/idea-workspace': ['IdeaIntake', 'IdeaWorkspace'].map(boundary).join('\n'),
  '@/app/components/research-workflow/assessment-results': boundary('AssessmentResult')+boundary('AssessmentResults'),
  '@/app/components/research-workflow/study-panel': 'export function studyView(value){globalThis.__routeState.views.push(value);return globalThis.__routeState.selectedView;}',
  '@/app/components/user-preferences': "export function LocalDateTime({value,fallback}){return globalThis.__routeReact.createElement('time',{dateTime:value},value??fallback);}export function useUserPreferences(){return null;}",
};
const hook = registerHooks({resolve(specifier, context, next) {return Object.hasOwn(replacements, specifier) ? {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(replacements[specifier])} : next(specifier, context);}});
const paths = {
  home: 'app/page.tsx', module: 'app/(modules)/[moduleId]/page.tsx', login: 'app/login/page.tsx', profile: 'app/profile/page.tsx',
  assessments: 'app/(modules)/research-verification/assessments/page.tsx', review: 'app/(modules)/research-verification/assessment/[assessmentId]/page.tsx', newPaper: 'app/(modules)/research-verification/new-assessment/page.tsx',
  reviewStep: 'app/(modules)/research-verification/assessment/[assessmentId]/step/[stepNumber]/page.tsx',
  assessmentPdf: 'app/(modules)/research-verification/assessment/[assessmentId]/paper/route.ts',
  assessmentChat: 'app/(modules)/research-verification/assessment/[assessmentId]/chat/page.tsx',
  myAssessments: 'app/(modules)/research-verification/my-assessments/page.tsx',
  inProgressAssessments: 'app/(modules)/research-verification/in-progress/assessments/page.tsx',
  trainingBatches: 'app/(modules)/research-verification/training-batches/page.tsx', trainingBatch: 'app/(modules)/research-verification/training-batch/[id]/page.tsx',
  design: 'app/(modules)/research-verification/experiment-design/[studyId]/page.tsx', designClaim: 'app/(modules)/research-verification/design-claim/[studyId]/[claimId]/page.tsx', workspace: 'app/(modules)/research-verification/workspace/[studyId]/page.tsx', ideaEvidence: 'app/(modules)/research-ideas/workspace/[studyId]/page.tsx',
  newIdea: 'app/(modules)/research-ideas/new-idea/page.tsx', ideas: 'app/(modules)/research-ideas/workspace/page.tsx', idea: 'app/(modules)/research-ideas/ideas/[studyId]/page.tsx', publishedPaper: 'app/(modules)/research-verification/assessments/[assessmentId]/page.tsx', publishedIdea: 'app/(modules)/research-ideas/studies/[studyId]/page.tsx',
  oldAssessments: 'app/(modules)/research-verification/previous-assessments/page.tsx', oldWorkspace: 'app/(modules)/research-verification/workspace/page.tsx', oldNewStudy: 'app/(modules)/research-verification/new-study/page.tsx', oldQueue: 'app/(modules)/research-verification/experiment-queue/page.tsx',
  platform:'app/(modules)/research-verification/platform-updates/page.tsx',platformDetail:'app/(modules)/research-verification/platform-updates/[id]/page.tsx',legacyStudy:'app/(modules)/research-verification/studies/[studyId]/page.tsx',legacyResults:'app/(modules)/research-verification/test-results/page.tsx',ideaResults:'app/(modules)/research-ideas/test-results/page.tsx',paperMethods:'app/(modules)/research-verification/methods/page.tsx',ideaMethods:'app/(modules)/research-ideas/methods/page.tsx',
  skillRevision:'app/(modules)/research-verification/platform-updates/skills/[role]/[versionId]/page.tsx',
};
const pages = {};
for (const [name, path] of Object.entries(paths)) pages[name] = await import('../' + path);
const {TEST_MODULES} = await import('../lib/test-modules.ts');
const {PublicLandingPage} = await import('../app/components/public-landing-page.tsx');
hook.deregister();

const ID = '3705a384-081d-4d8c-b75d-7e576c149151';
const OTHER = '8f43d6a0-c5ed-4468-bc43-022cc775c093';
const BASE = '/research-verification';
const assessmentPath = `${BASE}/assessment/${ID}`;
const stepPath = number => `${assessmentPath}/step/${number}`;
let state, environment;
beforeEach(() => {
  environment = {...process.env}; process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL = 'https://catalog.example.test';
  state = {user: null, captures: [], authPaths: [], queries: [], views: [], selectedView: 'protocol', row: null, rowError: null,platformReads:[],platform:{status:'unavailable',reason:'Original unavailable'}};
  state.client = {auth: {getUser: async () => ({data: {user: state.user}})}, from(table) {
    const query = {table}; state.queries.push(query); return {select(columns) {query.columns = columns; return {eq(field, value) {Object.assign(query, {field, value}); return {maybeSingle: async () => ({data: state.row, error: state.rowError})};}};}};
  }};
  globalThis.__routeState = state;
  mock.method(globalThis, 'fetch', async url => assert.fail('Unexpected route request to ' + url));
});
afterEach(() => {mock.restoreAll(); for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]; Object.assign(process.env, environment);});
const props = (params = {}, query = {}) => ({params: Promise.resolve(params), searchParams: Promise.resolve(query)});
const stepProps = (stepNumber = 2, query = {}, assessmentId = ID) => props({assessmentId, stepNumber: String(stepNumber)}, query);
const documentOf = element => new JSDOM(renderToStaticMarkup(element)).window.document;
const renderPage = async (name, options = props()) => documentOf(await pages[name].default(options));
const capture = name => state.captures.findLast(value => value.name === name)?.props;
const google = () => ({id: 'synthetic-google-owner', email: 'owner@example.test', app_metadata: {provider: 'google'}, identities: [{provider: 'google'}]});
const assertNotFound = action => assert.rejects(action, {code: 'NEXT_NOT_FOUND'});

test('local assessments expose only the public projection to visitors and keep owner editing separate',async()=>{
 const value={study_id:ID,public:'Shared output'};state.localAssessment={status:'available',owner:'synthetic-google-owner',value};
 await renderPage('reviewStep',stepProps());
 const { header, ...shared } = capture('SharedLocalPaperAssessment');
 assert.deepEqual(shared, {value,requested:'breakdown'});
 assert.deepEqual(header.props, {assessmentId:ID,embedded:true});
 assert.equal(capture('PaperAssessment'),undefined);
 state.captures=[];state.user={id:OTHER};await renderPage('reviewStep',stepProps());assert.deepEqual(capture('SharedLocalPaperAssessment').value,value);
 state.captures=[];state.user=google();await renderPage('reviewStep',stepProps());assert.ok(capture('PaperAssessment'));assert.equal(capture('SharedLocalPaperAssessment'),undefined);
 state.captures=[];state.localAssessment={status:'unavailable'};const document=await renderPage('reviewStep',stepProps());assert.match(document.body.textContent,/temporarily unavailable/);assert.ok(capture('AssessmentDetail'));
});

test('shared skill assessments use the canonical page and its approved projection', async () => {
  state.skillAssessment = { summary: 'Approved evidence' };
  const query = { tag: ['one','two'] };
  await renderPage('reviewStep', stepProps(4, query));
  assert.deepEqual(capture('SkillAssessment'), { bundle: state.skillAssessment, assessmentId: ID, current: 'execution', query, pdfReady: undefined, chatInitiallyOpen: false });
  assert.equal(capture('PaperAssessment'), undefined);
});

test('the browser PDF route serves verified owner attachments with the MCP connector disabled', async () => {
  process.env.JUMPSERVE_MCP_ENABLED = 'false';
  const owner = google();
  state.previewOwner = owner.id;
  state.preview = { pdfReady: true, studyId: null };
  const request = new Request(`http://localhost:6001${assessmentPath}/paper`);
  const read = () => pages.assessmentPdf.GET(request, props({ assessmentId: ID }));

  assert.equal((await read()).status, 404);
  assert.deepEqual(state.pdfReads, [{ owner: undefined, id: ID }]);
  state.user = { ...owner, id: OTHER };
  assert.equal((await read()).status, 404);
  assert.deepEqual(state.pdfReads.at(-1), { owner: OTHER, id: ID });

  state.user = owner;
  const response = await read();
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), 'https://storage.example.test/verified.pdf');
  assert.deepEqual(state.pdfReads.at(-1), { owner: owner.id, id: ID });
  state.preview.pdfReady = false;
  assert.equal((await read()).status, 404);

  state.pdfReads = [];
  state.user = null;
  state.sharedPdf = true;
  assert.equal((await read()).status, 303);
  assert.deepEqual(state.pdfReads, [{ owner: undefined, id: ID }]);
});

test('signed-in viewers can read completed assessments and only the owner gets the PDF link', async () => {
  const owner = google();
  const bundle = { paper: { pdf_copy: true } };
  const query = {};
  const options = stepProps(5, query);
  state.previewOwner = owner.id;
  state.preview = { bundle, studyId: null, pdfReady: true };

  await renderPage('reviewStep', options);
  assert.equal(state.previewReads, undefined);
  assert.equal(capture('SkillAssessment'), undefined);

  state.user = { ...owner, id: OTHER };
  const viewerDocument = await renderPage('reviewStep', options);
  assert.deepEqual(state.previewReads, [{ viewerId: OTHER, id: ID }]);
  assert.deepEqual(capture('SkillAssessment'), { bundle, assessmentId: ID, current: 'results', query, pdfReady: false, chatInitiallyOpen: false });
  assert.equal(viewerDocument.querySelector('meta[name="robots"]')?.content, 'noindex, nofollow');

  state.user = owner;
  const document = await renderPage('reviewStep', options);
  assert.deepEqual(state.previewReads.at(-1), { viewerId: owner.id, id: ID });
  assert.deepEqual(capture('SkillAssessment'), { bundle, assessmentId: ID, current: 'results', query, pdfReady: true, chatInitiallyOpen: false });
  assert.equal(document.querySelector('meta[name="robots"]')?.content, 'noindex, nofollow');
  assert.doesNotMatch(document.body.textContent, /Private|Public sharing includes|Share publicly/i);
  assert.equal(document.querySelector('main form'), null);

  state.user = { ...owner, id: OTHER };
  for (const preview of [{ ...state.preview, studyId: ID }, { ...state.preview, completed: false }]) {
    state.captures = [];
    state.preview = preview;
    await renderPage('reviewStep', options);
    assert.equal(capture('SkillAssessment'), undefined);
  }
});

test('public results are available anonymously and keep the uploaded PDF owner-only', async () => {
  const owner = google();
  state.skillAssessment = { paper: { title: 'Published results' } };
  state.previewOwner = owner.id;
  state.preview = { bundle: { paper: { title: 'Published results', pdf_copy: true } }, visibility: 'public', pdfReady: true };
  const options = stepProps();
  for (const user of [null, { ...owner, id: OTHER }]) {
    state.user = user;
    const document = await renderPage('reviewStep', options);
    assert.deepEqual(capture('SkillAssessment').bundle, state.skillAssessment);
    assert.equal(document.querySelector('meta[name="robots"]'), null);
  }
  state.user = owner;
  const document = await renderPage('reviewStep', options);
  assert.deepEqual(capture('SkillAssessment').bundle, state.preview.bundle);
  assert.equal(capture('SkillAssessment').pdfReady, true);
  assert.equal(document.querySelector('meta[name="robots"]'), null);

  state.skillAssessment = null;
  state.preview.visibility = 'private';
  state.user = { ...owner, id: OTHER };
  state.captures = [];
  await renderPage('reviewStep', options);
  assert.equal(capture('SkillAssessment'), undefined);
});

test('legacy assessment chat links preserve sign-in and open the drawer on the numbered step', async () => {
  const options = props({ assessmentId: ID }, { step: 'execution' });
  const assessmentPath = `${BASE}/assessment/${ID}`;
  state.authError = new Error('sign-in required');
  await assert.rejects(() => pages.assessmentChat.default(options), /sign-in required/);
  assert.deepEqual(state.authPaths, [`${assessmentPath}/chat?step=execution`]);
  assert.equal(state.chatRead, undefined);
  state.authError = null;
  state.user = google();
  await assertNotFound(() => pages.assessmentChat.default(props({ assessmentId: ID }, { step: 'queue' })));
  await assertNotFound(() => pages.assessmentChat.default(options));
  state.skillAssessment = { paper: { title: 'Recorded paper' } };
  await assert.rejects(pages.assessmentChat.default(options), {code:'NEXT_REDIRECT',url:stepPath(4)+'?chat=1'});
  assert.deepEqual(state.chatRead, {viewer:state.user.id,id:ID});
  await assert.rejects(pages.assessmentChat.default(props({assessmentId:ID},{step:'upload'})), {
    code:'NEXT_REDIRECT',url:stepPath(1)+'?chat=1',
  });
  await renderPage('reviewStep',stepProps(4,{chat:'1',tag:'fixture'}));
  assert.equal(capture('SkillAssessment').chatInitiallyOpen,true);
  assert.deepEqual(capture('SkillAssessment').query,{tag:'fixture'});
  state.captures = [];
  await renderPage('reviewStep', stepProps(2,{chat:'1',chatClaim:'C2'}));
  assert.equal(capture('SkillAssessment').chatInitiallyOpen, true);
  assert.equal(capture('SkillAssessment').chatClaimId, 'C2');
  assert.deepEqual(capture('SkillAssessment').query, {});
});

test('retired Verifier step links open Experiment Results and drop the Verifier cursor', async () => {
  for (const step of ['verifier', 'verifier-results']) {
    const query = { step, verifier_before: 'previous-review', tag: ['one', 'two'] };
    await assert.rejects(() => renderPage('review', props({ assessmentId: ID }, query)), {
      code: 'NEXT_REDIRECT', url: `${stepPath(5)}?tag=one&tag=two`,
    });
  }
  assert.equal(state.previewReads, undefined);
  assert.equal(capture('SkillAssessment'), undefined);
});

test('platform pages authenticate the exact task and keep unavailable data distinct from missing tasks',async()=>{
  await renderPage('platformDetail',props({id:ID}));assert.deepEqual(state.authPaths,['/research-verification/platform-updates/'+ID]);assert.equal(capture('PlatformUpdates').taskId,ID);assert.equal(capture('PlatformUpdates').initial,state.platform);assert.deepEqual(state.platformReads,[{client:state.client,id:ID}]);
  state.platform={status:'available',data:{operator_id:'owner',operator_role:'owner',tasks:[{id:ID}]}};await renderPage('platformDetail',props({id:ID}));assert.equal(capture('PlatformUpdates').initial,state.platform);
  state.platform.data.tasks=[];await assertNotFound(()=>pages.platformDetail.default(props({id:ID})));
  state.authPaths=[];await assertNotFound(()=>pages.platformDetail.default(props({id:'invalid'})));assert.deepEqual(state.authPaths,[]);
});

test('retired platform activity returns not found before authentication or data reads', async () => {
  for (const view of ['activity', ['other', 'activity']]) {
    await assertNotFound(() => pages.platform.default(props({}, {view})));
  }
  assert.deepEqual(state.authPaths, []);
  assert.deepEqual(state.platformReads, []);
  assert.equal(state.skillHistoryReads, undefined);
});

test('platform updates shows skill revision history behind sign-in and keeps instruction text on the revision page', async () => {
  const published = '2026-11-21T08:00:00Z';
  const reactivated = '2026-11-23T08:00:00Z';
  state.skillHistory = [
    {role:'generator',version_id:ID,version_number:5,first_published_at:published,last_published_at:published,active:false},
    {role:'generator',version_id:OTHER,version_number:4,first_published_at:published,last_published_at:reactivated,active:true},
  ];
  state.authError = Object.assign(new Error('Synthetic required login'), {code:'AUTH_REQUIRED'});
  await assert.rejects(pages.platform.default(props()), {code:'AUTH_REQUIRED'});
  assert.equal(state.skillHistoryReads,undefined);
  state.authError = null;
  state.authPaths.length = 0;
  const document = await renderPage('platform');
  assert.deepEqual(state.authPaths,['/research-verification/platform-updates']);
  assert.deepEqual(state.platformReads,[]);
  assert.deepEqual(Array.from(document.querySelectorAll('h2'), heading => heading.textContent), ['Generator','Verifier','Coach']);
  const generator = document.querySelector('section[aria-labelledby="generator-revisions"]');
  const revisionPath = '/research-verification/platform-updates/skills/generator/' + OTHER;
  assert.deepEqual(Array.from(generator.querySelectorAll('a'), link => link.textContent), ['v5','v4']);
  assert.equal(generator.querySelector('[aria-label="Generator v4"]').getAttribute('href'),revisionPath);
  assert.match(generator.lastElementChild.lastElementChild.textContent,/Last reactivated.*Active/);
  assert.match(document.querySelector('section[aria-labelledby="coach-revisions"]').textContent,/No published revisions yet/);
  assert.equal(document.querySelector('a[href="/research-verification/platform-updates?view=activity"]'),null);
  assert.equal(document.querySelector('pre'),null);

  const instructions = '# Recorded instructions\n\nKeep literal <script> text in the revision.\n';
  state.skillRevision = {role:'generator',version_id:OTHER,version_number:4,sha256:'a'.repeat(64),instructions};
  const route = props({role:'generator',versionId:OTHER});
  const detail = await renderPage('skillRevision',route);
  assert.equal(state.authPaths.at(-1),revisionPath);
  assert.deepEqual(state.skillRead,{role:'generator',versionId:OTHER});
  assert.equal(detail.querySelector('h1').textContent,'Generator v4');
  assert.equal(detail.querySelector('pre').textContent,instructions);
  assert.equal(detail.querySelector('script'),null);
  await assertNotFound(()=>pages.skillRevision.default(props({role:'unrecognized',versionId:OTHER})));
  delete state.skillRevision;
  await assertNotFound(()=>pages.skillRevision.default(route));
  state.skillHistoryError = new Error('Private database error');
  for (const target of [await renderPage('platform'),await renderPage('skillRevision',route)]) {
    assert.match(target.querySelector('[role="alert"]').textContent,/temporarily unavailable/);
    assert.doesNotMatch(target.body.textContent,/Private database error/);
  }
});

test('research result redirects preserve queries and methods explain frozen evidence boundaries',async()=>{
  await assert.rejects(pages.legacyStudy.default(props({studyId:ID},{view:'protocol'})),{code:'NEXT_REDIRECT',url:BASE+'/assessment/'+ID+'?view=protocol'});
  await assert.rejects(pages.legacyResults.default(props({},{name:'A & B'})),{code:'NEXT_REDIRECT',url:BASE+'/assessments?name=A+%26+B'});
  await renderPage('ideaResults');assert.equal(capture('AssessmentResults').kind,'idea');
  for(const name of ['paperMethods','ideaMethods']){const document=await renderPage(name);assert.match(document.body.textContent,/protocol/);assert.match(document.body.textContent,/evidence/);}
  assert.deepEqual(state.authPaths,[]);
});

test('home shows both research pathways and only resumes a safe module deep link for a verified Google user', async () => {
  for (const user of [null, {id: 'email-only', app_metadata: {provider: 'email'}, identities: []}, {...google(), is_anonymous: true}]) {
    state.user = user; const document = await renderPage('home', props({}, {next: '/research-verification/assessment/' + ID}));
    assert.match(document.body.textContent, /Choose your research path/); assert.equal(document.querySelector('[aria-label="Requested page"]'), null);
    assert.equal([...document.querySelectorAll('a')].find(a => a.textContent === 'View assessments').getAttribute('href'), BASE + '/assessments');
  }
  state.user = google(); let document = await renderPage('home', props({}, {next: '/research-verification/assessment/' + ID + '?job=' + OTHER}));
  assert.equal([...document.querySelectorAll('a')].find(a => a.textContent.includes('Continue to requested page')).getAttribute('href'), BASE + '/assessment/' + ID + '?job=' + OTHER);
  for (const next of [undefined, ['https://untrusted.example.test'], 'https://untrusted.example.test', '//untrusted.example.test', '/not-a-module']) {
    document = await renderPage('home', props({}, {next})); assert.equal(document.querySelector('[aria-label="Requested page"]'), null);
  }
  assert.equal(documentOf(React.createElement(PublicLandingPage)).querySelector('[aria-label="Requested page"]'), null);
});

test('module pages expose only available modules and retain canonical tool links', async () => {
  for (const entry of TEST_MODULES) {
    const metadata = await pages.module.generateMetadata(props({moduleId: entry.id})); assert.equal(metadata.title, entry.name);
    if (entry.status !== 'available') {await assertNotFound(() => pages.module.default(props({moduleId: entry.id}))); continue;}
    const document = await renderPage('module', props({moduleId: entry.id})); assert.equal(document.querySelector('h1').textContent.trim(), entry.name);
    assert.deepEqual([...document.querySelectorAll('nav a')].map(a => a.getAttribute('href')), entry.sections.map(section => section.href));
    if (entry.id === 'research-verification') assert.doesNotMatch(document.body.textContent, /Test module/);
    else assert.match(document.body.textContent, /Test module/);
  }
  assert.deepEqual(await pages.module.generateMetadata(props({moduleId: 'unknown'})), {title: 'Module not found', description: undefined});
  for (const moduleId of ['unknown', 'congestion-control-emulated', 'congestion-control-real-world',
    'ipv6-dns-study', 'http2-compliance-study', 'leo-emergency-failover', 'reliable-sketch-study', 'propagation-delay-study']) {
    await assertNotFound(() => pages.module.default(props({moduleId})));
  }
});

test('login preserves a plain-text provider error and treats arrays as the first recorded message', async () => {
  for (const error of [undefined, '', [], ['First recorded error', 'Later error'], '<script>untrusted()</script>']) {
    const document = await renderPage('login', props({}, {error})); const expected = Array.isArray(error) ? error[0] : error;
    assert.equal(document.querySelector('[role="alert"]')?.textContent.trim() ?? null, expected || null); assert.equal(document.querySelector('script'), null);
    assert.equal(capture('AuthButton').placement, 'inline');
  }
});

test('profile and idea intake require the exact resumable Google action before rendering controls', async () => {
  const entries = [['profile', props(), '/profile', 'ProfileEditor'], ['newIdea', props({}, {topic: 'Ω'}), '/research-ideas/new-idea?topic=%CE%A9', 'IdeaIntake'], ['ideas', props(), '/research-ideas/workspace', 'OwnerStudies']];
  for (const [name, options, path, control] of entries) {
    state.authPaths.length = 0; state.captures.length = 0; const document = await renderPage(name, options);
    assert.deepEqual(state.authPaths, [path]); assert.ok(document.querySelector(`[data-boundary="${control}"]`));
    state.authError = Object.assign(new Error('Synthetic required login'), {code: 'AUTH_REQUIRED'}); state.captures.length = 0;
    await assert.rejects(pages[name].default(options), {code: 'AUTH_REQUIRED'}); assert.equal(state.captures.length, 0); state.authError = null;
  }
  assert.equal(capture('OwnerStudies')?.kind, undefined); // Denied page rendered no controls.
});

test('assessment list passes safe filters and selects the in-progress tab', async () => {
  for (const [query, expected] of [
    [{}, {before: undefined, mine: false, inProgress: false, name: '', view: 'table'}],
    [{before: ['first', 'second'], mine: ['1'], name: ['unexpected'], status: ['in-progress'], view: ['card']}, {before: 'invalid', mine: false, inProgress: false, name: '', view: 'table'}],
  ]) {
    await renderPage('assessments', props({}, query)); assert.deepEqual(capture('Assessments'), expected);
  }
  await renderPage('myAssessments', props({}, {before:'recorded-cursor',name:'  Example Ω  ',view:'card'}));
  assert.deepEqual(capture('Assessments'), {before:'recorded-cursor',mine:true,inProgress:false,name:'Example Ω',view:'card'});
  await renderPage('inProgressAssessments', props());
  assert.deepEqual(capture('Assessments'), {inProgress:true});
  for (const [route, query, url] of [
    ['assessments',{mine:'1',view:'card',before:'recorded-cursor',tag:['a&b','second']},BASE+'/my-assessments?view=card&before=recorded-cursor&tag=a%26b&tag=second'],
    ['assessments',{mine:'1',status:'in-progress'},BASE+'/in-progress/assessments'],
    ['assessments',{status:'in-progress',before:'old'},BASE+'/in-progress/assessments?before=old'],
    ['myAssessments',{mine:'0',name:'A & B'},BASE+'/my-assessments?name=A+%26+B'],
  ]) await assert.rejects(pages[route].default(props({},query)), {code:'NEXT_REDIRECT',url});
  assert.deepEqual(state.authPaths, []);
});

test('training batch history and progress are shared while launch belongs to the configured owner', async () => {
  const batchId = 12;
  const previousBatch = 9;
  state.batchConfiguration = { ownerId: ID };
  state.batchSource = { kind: 's3', bucket: 'training-batches' };
  state.batchHistory = { batches: [
    { id: batchId, status: 'running', recordedAt: '2026-11-02T00:00:00Z', passed: 1, total: 5, papers: [
      { id: 'paper-a', fileName: 'a.pdf', status: 'passed' },
      { id: 'paper-b', fileName: 'b.pdf', status: 'completed' },
      { id: 'paper-c', fileName: 'c.pdf', status: 'generation_error' },
      { id: 'paper-d', fileName: 'd.pdf', status: 'verification_error' },
      { id: 'paper-e', fileName: 'e.pdf', status: 'verifying' },
    ] },
    { id: previousBatch, status: 'requested', recordedAt: '2026-11-01T00:00:00Z', passed: 0, total: 0, papers: [] },
  ], hasMore: true };
  state.user = { ...google(), id: OTHER };
  const launchPath = BASE + '/training-batches';
  const progressPath = BASE + '/training-batch/' + batchId;
  const history = await renderPage('trainingBatches');
  assert.deepEqual(state.authPaths, [launchPath]);
  assert.deepEqual(state.historyRead, { source: state.batchSource, page: 1 });
  assert.ok(history.querySelector(`a[href="${progressPath}"]`));
  assert.ok(history.querySelector(`a[href="${BASE}/training-batch/${previousBatch}"]`));
  const pagination = history.querySelector('nav[aria-label="Training batch pages"]');
  assert.deepEqual(Array.from(pagination.querySelectorAll('button'), button => button.textContent), ['Previous page', 'Next page']);
  assert.equal(pagination.querySelector('a'), null);
  const markers = history.querySelector(`[aria-label="Paper outcomes for batch ${batchId}"]`);
  assert.deepEqual(Array.from(markers.querySelectorAll('li'), marker => marker.title), [
    'a.pdf · Passed', 'b.pdf · Imperfect', 'c.pdf · Generation error', 'd.pdf · Verification error', 'e.pdf · Verifying',
  ]);
  assert.deepEqual(Array.from(markers.querySelectorAll('[aria-hidden="true"]'), marker => marker.textContent), ['✓', '•', '×', '×', '–']);
  assert.match(history.body.textContent, /1 of 5 passed/);
  assert.equal(history.querySelector(`[aria-label="Paper outcomes for batch ${previousBatch}"]`), null);
  assert.deepEqual(capture('StartSyntheticBatch'), { title: 'Training Batches', disabled: true });
  state.batch = { id: batchId, status: 'running' };
  await renderPage('trainingBatch', props({ id: String(batchId) }));
  assert.equal(state.authPaths.at(-1), progressPath);
  assert.deepEqual(state.batchRead, { source: state.batchSource, id: batchId, viewerId: OTHER });
  assert.deepEqual(capture('TrainingBatchProgress'), { id: batchId, initial: state.batch });

  state.user = { ...google(), id: ID };
  await renderPage('trainingBatches', props({}, { page: '2' }));
  assert.equal(state.authPaths.at(-1), launchPath + '?page=2');
  assert.deepEqual(state.historyRead, { source: state.batchSource, page: 2 });
  assert.deepEqual(capture('StartSyntheticBatch'), { title: 'Training Batches', disabled: false });
  delete state.batchConfiguration;
  await renderPage('trainingBatches');
  assert.deepEqual(capture('StartSyntheticBatch'), { title: 'Training Batches', disabled: true });
  state.captures.length = 0;
  await renderPage('myAssessments');
  assert.equal(capture('StartSyntheticBatch'), undefined);
  await assertNotFound(() => pages.trainingBatch.default(props({ id: 'invalid' })));

  state.authError = Object.assign(new Error('Synthetic required login'), { code: 'AUTH_REQUIRED' });
  delete state.historyRead;
  await assert.rejects(pages.trainingBatches.default(props()), { code: 'AUTH_REQUIRED' });
  assert.equal(state.historyRead, undefined);
});

test('canonical assessment validates saved queue identities while showing the owner wizard', async () => {
  await renderPage('reviewStep', stepProps(2, {job: OTHER}));
  assert.deepEqual(capture('AssessmentDetail'), {assessmentId: ID, gapId: undefined, launchId: undefined, embedded: true}); assert.deepEqual(state.authPaths, []);
  const assessment=capture('PaperAssessment');assert.equal(assessment.wizard,true);assert.equal(assessment.ownerOnly,true);assert.equal(assessment.embedded,true);assert.equal(assessment.header.props.assessmentId,ID);
  await renderPage('reviewStep', stepProps(3, {gap: OTHER, run: ID, tag: ['a&b', 'second']}));
  assert.deepEqual(state.authPaths, [stepPath(3) + '?gap=' + OTHER + '&run=' + ID + '&tag=a%26b&tag=second']);
  for (const [id, query] of [['invalid', {}], [ID, {job: 'invalid'}], [ID, {gap: ['invalid']}], [ID, {run: 'invalid'}], [ID, {run: OTHER}]]) {
    state.authPaths.length = 0; await assertNotFound(() => pages.review.default(props({assessmentId: id}, query))); await assertNotFound(() => pages.reviewStep.default(stepProps(2, query, id))); assert.deepEqual(state.authPaths, []);
  }
});

test('legacy wizard links redirect to the corresponding numbered route', async () => {
  for (const [step, number] of [[undefined,2],['breakdown',2],['implementation',3],['execution',4],['queue',4],['upload',1],['results',5],[['queue'],2],['https://example.test',2],['unknown',2]]) {
    await assert.rejects(pages.review.default(props({assessmentId:ID},{step})), {code:'NEXT_REDIRECT',url:stepPath(number)});
  }
  await assert.rejects(pages.reviewStep.default(stepProps(3, {step:'results', tag:['one','two']})), {
    code:'NEXT_REDIRECT',url:stepPath(3)+'?tag=one&tag=two',
  });
  for (const step of ['0','6','01','1e0','1.0','results']) {
    await assertNotFound(() => pages.reviewStep.default(stepProps(step)));
  }
  assert.deepEqual(state.authPaths,[]);
});

test('numbered step links remain publicly readable and cannot authorize an action', async () => {
  for (const step of [2,3,4,5]) {
    const page = await pages.reviewStep.default(stepProps(step));
    const wizard = React.Children.toArray(page.props.children).find(child => child.props?.wizard);
    assert.equal(wizard.props.wizard,true);assert.equal(wizard.props.ownerOnly,true);assert.deepEqual(state.authPaths,[]);
  }
  state.authError = Object.assign(new Error('Synthetic required login'), {code:'AUTH_REQUIRED'});
  await assert.rejects(pages.reviewStep.default(stepProps(2, {gap: OTHER})), {code:'AUTH_REQUIRED'});
});

test('new assessment shows the upload form and redirects saved upload links to Step 1',async()=>{
 await assert.rejects(pages.newPaper.default(props({}, {assessment:ID})), {code:'NEXT_REDIRECT',url:stepPath(1)});
 state.hostedStarts=true;
 const document=await renderPage('newPaper');
 assert.equal(capture('PaperIntake'),undefined);assert.equal(capture('PaperAssessmentSteps'),undefined);
 assert.equal(capture('LocalAssessmentUpload'),undefined);
 assert.equal(document.querySelector('[aria-label="assessment prompt"]'),null);
 const signIn=document.querySelector('a[href^="/login?"]');
 assert.equal(new URL(signIn.href,'https://example.test').searchParams.get('next'),BASE+'/new-assessment');
 assert.doesNotMatch(document.body.textContent,/Add Plugin to (Claude|Codex)|claude plugin install|codex plugin add|install from a zip/i);
 assert.doesNotMatch(document.body.textContent,/Share an assessment|View saved assessments/);
 assert.deepEqual(state.authPaths,[]);
 state.user=google();
 state.hostedStarts=false;
 const unavailable=await renderPage('newPaper');
 assert.equal(capture('LocalAssessmentUpload'),undefined);
 assert.ok(unavailable.querySelector('[data-boundary="AssessmentStartUnavailable"]'));
 assert.doesNotMatch(unavailable.body.textContent, /JumpServe will run experiments/);
 state.hostedStarts=true;
 const hosted=await renderPage('newPaper');
 assert.equal(hosted.querySelector('h1').textContent,'Assess a Paper');
 assert.doesNotMatch(hosted.body.textContent,/Verify Existing Claims/i);
 assert.equal(capture('LocalAssessmentUpload').ownerId,state.user.id);
 assert.equal(capture('LocalAssessmentUpload').materialsAvailable,false);
 assert.equal(hosted.querySelector('[data-boundary="AssessmentStartUnavailable"]'),null);
 assert.equal(state.sourceReads,undefined);
});

test('hosted and completed assessment steps match the New Assessment width and horizontal padding', async () => {
  const horizontalLayout = document => [...document.querySelector('main').classList]
    .filter(className => /^(mx|max-w|px)-/.test(className)).sort();
  const inset = horizontalLayout(await renderPage('newPaper'));
  const owner = google();
  state.user = owner;
  state.uploadRun = { status: 'running', followUp: false };
  const active = await renderPage('reviewStep', stepProps(1));
  assert.equal(capture('UploadedAssessmentProgress').status, 'running');
  assert.deepEqual(horizontalLayout(active), inset);

  const bundle = { paper: { title: 'Saved paper', authors: ['Test Author'], domain: 'Networking' } };
  state.previewOwner = owner.id;
  state.preview = { bundle, visibility: 'private' };
  for (const step of [2, 3, 4, 5]) {
    assert.deepEqual(horizontalLayout(await renderPage('reviewStep', stepProps(step))), inset);
  }

  state.user = null;
  state.skillAssessment = bundle;
  for (const step of [1, 2, 3, 4, 5]) {
    assert.deepEqual(horizontalLayout(await renderPage('reviewStep', stepProps(step))), inset);
  }
});

test('Step 1 scopes private source and live progress to the signed-in uploader',async()=>{
 state.authError = Object.assign(new Error('Synthetic required login'), {code:'AUTH_REQUIRED'});
 await assert.rejects(pages.reviewStep.default(stepProps(1)), {code:'AUTH_REQUIRED'});
 assert.deepEqual(state.authPaths,[stepPath(1)]);
 assert.equal(state.sourceReads,undefined);
 assert.equal(state.publicProgressRead,undefined);

 state.user=google();
 state.source={sha256:'c'.repeat(64),byte_count:9276};
 await renderPage('reviewStep',stepProps(1));
 assert.equal(capture('UploadedAssessmentProgress').ownerId,state.user.id);
 assert.deepEqual(capture('UploadedAssessmentProgress').source,state.source);
 assert.equal(capture('UploadedAssessmentProgress').hosted,false);
 assert.deepEqual(state.sourceReads,[{owner:state.user.id,assessmentId:ID}]);
 state.sourceReads=[];
 state.uploadRun={status:'running',followUp:false};
 await renderPage('reviewStep',stepProps(1));
 assert.equal(capture('UploadedAssessmentProgress').status,'running');
 assert.deepEqual(state.sourceReads,[]);
 state.uploadRun={status:'completed',followUp:true};
 state.previewOwner=state.user.id;
 state.preview={bundle:{paper:{title:'Saved paper',authors:['Test Author'],domain:'Networking',pdf_copy:true}},pdfReady:true};
 await renderPage('reviewStep',stepProps(1));
 assert.equal(capture('UploadedAssessmentProgress').status,'completed');
 assert.equal(capture('UploadedAssessmentProgress').followUp,true);
 assert.equal(capture('UploadedAssessmentProgress').paper.title,'Saved paper');
 assert.equal(capture('UploadedAssessmentProgress').pdfHref,assessmentPath+'/paper');
});

test('the uploader can open Step 2 and read the private source PDF before the result is saved', async () => {
 const owner = google();
 state.user = owner;
 state.previewOwner = owner.id;
 state.uploadRun = { status: 'queued', followUp: false };
 state.sourcePdf = 'https://storage.example.test/verified-source.pdf';
 await renderPage('reviewStep', stepProps(2));
 const progress = capture('UploadedAssessmentProgress');
 assert.equal(progress.current, 'breakdown');
 assert.equal(progress.status, 'queued');
 assert.equal(progress.pdfHref, assessmentPath + '/paper');
 const request = new Request('https://jumpserve.example' + assessmentPath + '/paper');
 const response = await pages.assessmentPdf.GET(request, { params: Promise.resolve({ assessmentId: ID }) });
 assert.equal(response.headers.get('location'), state.sourcePdf);
 state.user = { ...google(), id: OTHER };
 const denied = await pages.assessmentPdf.GET(request, { params: Promise.resolve({ assessmentId: ID }) });
 assert.equal(denied.status, 404);
});

test('Step 4 offers one question for a recorded dependency and Step 5 shows the saved results', async () => {
 const owner = google();
 const blocked = { id:'C1', claim:'The emulator matches the browser.', outcome:'inconclusive',
  finding:'The comparison needs paired observations.\n\nThe next planned comparison requires a supporting file or dataset. Use Provide missing inputs to supply it for this claim.' };
 const timed = { id:'C2', claim:'The emulator scales to larger sites.', outcome:'untested',
  finding:'The next planned acquisition required an estimated 180 seconds. The worker had 60 seconds available for it.' };
 const bundle = {
   paper:{title:'Browser emulation'}, claims:[blocked, timed],
   runs:[{experiment_id:'local-control'}],
   wizard:{experiments:[
     {id:'local-control',claim_evidence:[{claim_id:'C1',summary:'The worker tested one local page.'}]},
     {id:'study-data',claim_evidence:[{claim_id:'C1',summary:'The load times for the original websites are missing.'}]},
   ]},
 };
 state.user = owner;
 state.previewOwner = owner.id;
 state.preview = { bundle, visibility:'public' };
 state.skillAssessment = bundle;
 state.hostedStarts = true;
 state.uploadRun = { status:'completed', followUp:false };
 state.materialsContext = { available:true, followUpId:OTHER };

 await renderPage('reviewStep', stepProps(4));
 assert.equal(capture('SkillAssessment').current, 'execution');
 const content = capture('SkillAssessment').ownerContent.props.children;
 assert.equal(content[0].props.step, 4);
 assert.equal(content[1].length, 1);
 assert.deepEqual(content[1][0].props.claims, [{id:'C1',claim:blocked.claim,title:'Data from the study',
    guidance:'Upload the measurements or files needed to check the paper’s results.',
    summary:'The load times for the original websites are missing.'}]);
 assert.equal(content[1][0].props.followUpId, OTHER);
 await renderPage('reviewStep', stepProps(5));
 assert.equal(capture('SkillAssessment').current, 'results');
 assert.equal(capture('SkillAssessment').ownerContent, undefined);

 state.captures = [];
 state.user = null;
 await renderPage('reviewStep', stepProps(5));
 assert.deepEqual(capture('SkillAssessment').bundle, bundle);

 state.captures = [];
 state.user = owner;
 state.uploadRun = { status:'completed', followUp:true };
 state.preview.bundle = { ...bundle, claims:[timed, {...blocked, finding:'The trial ran using the supplied dataset.'}] };
 state.skillAssessment = null;
 await renderPage('reviewStep', stepProps(5));
 assert.equal(capture('SkillAssessment').current, 'results');
});

test('Step 1 shows a public progress timeline to a signed-in non-uploader', async () => {
 state.user=google();
 state.publicProgress={status:'running',requested_at:'2026-12-15T15:00:00Z',started_at:null,finished_at:null,milestones:{}};
 state.publicTitle={title:'Public networking paper'};
 await renderPage('reviewStep',stepProps(1));
 assert.deepEqual(capture('PublicUploadedAssessmentProgress'), {
  assessmentId:ID, viewerId:state.user.id, initialProgress:state.publicProgress, title:state.publicTitle.title,
 });
 assert.equal(state.publicProgressRead,ID);
 assert.equal(state.publicTitleRead,ID);
 assert.equal(capture('UploadedAssessmentProgress'),undefined);
 assert.equal(state.sourceReads,undefined);
});

test('public completed assessments show Step 1 with results available through the wizard', async () => {
 state.skillAssessment={paper:{title:'Recorded paper',authors:['Test Author'],domain:'Networking',url:'https://example.test/paper',pdf_copy:true}};
 const document=await renderPage('reviewStep',stepProps(1));
 assert.equal(capture('PaperAssessmentSteps').results,true);
 assert.doesNotMatch(document.body.textContent,/View results/i);
 const header=document.querySelector('header');
 assert.equal(document.querySelector('[data-boundary="PaperAssessmentSteps"]').nextElementSibling,header);
 assert.equal(header.querySelector('h1').textContent,'Recorded paper');
 assert.match(header.textContent,/Test Author.*Networking/);
 assert.equal(header.querySelector('button[aria-haspopup="dialog"]').textContent,'Chat with AI');
 const source = header.querySelector('a[href="https://example.test/paper"]');
 const pdf = header.querySelector(`a[href="${assessmentPath}/paper"]`);
 assert.equal(source.parentElement,pdf.parentElement);
 assert.deepEqual([...source.parentElement.children].map(element=>element.textContent),['Networking','Source paper','Download source PDF']);
 assert.equal(capture('UploadedAssessmentProgress'),undefined);
 assert.equal(state.sourceReads,undefined);
 assert.deepEqual(state.authPaths,[]);
});

test('paper review and experiment design validate frozen identities before requesting authorization', async () => {
  for (const [name, params, path, control] of [['design', {studyId: ID}, BASE + '/experiment-design/' + ID, 'ClaimDesigner'], ['designClaim', {studyId: ID, claimId: OTHER}, BASE + '/design-claim/' + ID + '/' + OTHER, 'DesignClaim']]) {
    state.authPaths.length = 0; await renderPage(name, props(params)); assert.deepEqual(state.authPaths, [path]); assert.ok(capture(control));
    for (const field of Object.keys(params)) {
      state.authPaths.length = 0; await assertNotFound(() => pages[name].default(props({...params, [field]: 'invalid'}))); assert.deepEqual(state.authPaths, []);
    }
  }
});

test('workspace routes retain the selected view and reject malformed UUIDs before authentication', async () => {
  for (const [name, root, kind] of [['workspace', BASE, undefined], ['ideaEvidence', '/research-ideas', 'idea']]) {
    for (const view of [undefined, 'untrusted-view']) {
      state.views.length = 0; state.authPaths.length = 0; await renderPage(name, props({studyId: ID}, {view}));
      assert.deepEqual(state.views, [view]); assert.deepEqual(state.authPaths, [root + '/workspace/' + ID + (view ? '?view=protocol' : '')]);
      assert.equal(capture('StudyWorkspace').studyId, ID); assert.equal(capture('StudyWorkspace').view, 'protocol'); assert.equal(capture('StudyWorkspace').kind, kind);
    }
    for (const invalid of ['invalid', '-'.repeat(36), 'a'.repeat(36)]) {
      state.authPaths.length = 0; await assertNotFound(() => pages[name].default(props({studyId: invalid}))); assert.deepEqual(state.authPaths, []);
    }
  }
});

test('idea result wrappers retain identity and old paper reports redirect into the same assessment', async () => {
  const options = props({studyId: ID}, {view: 'sources'}); await renderPage('idea', options);
  assert.equal(capture('IdeaWorkspace').studyId, ID); assert.equal(state.authPaths.at(-1), '/research-ideas/ideas/' + ID + '?view=sources');
  await assert.rejects(pages.publishedPaper.default(props({assessmentId: ID}, {view: 'protocol',tag:['a&b','second']})),{code:'NEXT_REDIRECT',url:BASE+'/assessment/'+ID+'?view=protocol&tag=a%26b&tag=second'});
  await assertNotFound(()=>pages.publishedPaper.default(props({assessmentId:'invalid'})));
  await renderPage('publishedIdea', options); const result = capture('AssessmentResult'); assert.equal(result.kind, 'idea'); assert.equal(result.params, options.params); assert.equal(result.searchParams, options.searchParams);
});

test('legacy routes preserve ordinary query parameters and queue job identities in their canonical redirect', async () => {
  for (const [name, expected] of [['oldAssessments', BASE + '/assessments?name=A+%26+B'], ['oldWorkspace', BASE + '/my-assessments?name=A+%26+B'], ['oldNewStudy', BASE + '/new-assessment?name=A+%26+B']]) {
    await assert.rejects(pages[name].default(props({}, {name: 'A & B'})), {code: 'NEXT_REDIRECT', url: expected});
  }
  const cases = [[{}, BASE + '/my-assessments'], [{study: ID}, BASE + '/assessment/' + ID + '#experiment-queue'], [{assessment: ID, job: OTHER, view: 'private'}, BASE + '/assessment/' + ID + '?job=' + OTHER + '#job-' + OTHER], [{sourceAssessment: ID, gap: OTHER, run: ID}, BASE + '/assessment/' + ID + '?gap=' + OTHER + '&run=' + ID + '#experiment-queue']];
  for (const [query, url] of cases) await assert.rejects(pages.oldQueue.default(props({}, query)), {code: 'NEXT_REDIRECT', url});
  for (const query of [{assessment: 'invalid'}, {study: ID, assessment: OTHER}, {assessment: ID, sourceAssessment: OTHER, gap: ID}, {job: ID}, {sourceAssessment: ID}, {gap: OTHER}, {assessment: ID, run: OTHER}, {assessment: ID, view: 'unexpected'}, {assessment: [ID, OTHER]}]) await assertNotFound(() => pages.oldQueue.default(props({}, query)));
});
