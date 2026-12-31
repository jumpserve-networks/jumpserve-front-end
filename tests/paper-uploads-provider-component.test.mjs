import './support/dom.mjs';
import assert from 'node:assert/strict';
import {afterEach,beforeEach,test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
globalThis.__uploadReact=React;
class Manager{
 constructor(ownerId,request,upload){this.ownerId=ownerId;this.request=request;this.upload=upload;this.state={uploads:[],activity:[],notices:[],error:'',persistenceError:''};this.listeners=new Set();this.storageKey='synthetic-owner-key';this.calls=[];globalThis.__uploadManager=this;}
 subscribe=listener=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};getSnapshot=()=>this.state;getServerSnapshot=()=>this.state;
 start=storage=>this.calls.push(['start',storage]);stop=()=>this.calls.push(['stop']);refresh=()=>this.calls.push(['refresh']);syncPreferences=()=>this.calls.push(['sync']);hasTransfers=()=>this.transfers;
 enqueue=()=>{};retry=id=>this.calls.push(['retry',id]);trackAssessment=()=>{};dismiss=(...args)=>this.calls.push(['dismiss',...args]);dismissActivity=(...args)=>this.calls.push(['dismissActivity',...args]);
 emit(patch){this.state={...this.state,...patch};for(const listener of this.listeners)listener();}
}
globalThis.__uploadManagerClass=Manager;
class WorkManager{
 constructor(ownerId){this.ownerId=ownerId;this.storageKey='synthetic-work-key';this.state={activity:[],error:'',persistenceError:''};this.listeners=new Set();}
 subscribe=listener=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};getSnapshot=()=>this.state;getServerSnapshot=()=>this.state;
 start=()=>{};stop=()=>{};refresh=()=>{};syncPreferences=()=>{};hasSubmissions=()=>false;
}
globalThis.__uploadWorkManagerClass=WorkManager;

const replacements={
 'next/link':"export default function Link({prefetch,scroll,...props}){return globalThis.__uploadReact.createElement('a',props);}",
 'next/navigation':'export const useRouter=()=>globalThis.__uploadRouter;export const usePathname=()=>"/";export const useSearchParams=()=>new URLSearchParams();',
 '@/app/components/user-preferences':'export const useUserPreferences=()=>globalThis.__uploadPreferences;',
 '@/lib/paper-upload-manager':'export const PaperUploadManager=globalThis.__uploadManagerClass;',
 '@/lib/paper-work-manager':'export const PaperWorkManager=globalThis.__uploadWorkManagerClass;',
 '@/lib/paper-intake-client':'export const paperIntakeRequest=(...args)=>globalThis.__uploadRequest(...args);',
 '@/lib/supabase/client':'export const createClient=()=>globalThis.__uploadClient;',
 '@/lib/browser-auth':`
  export async function requireAccessToken(message,owner){if(owner!==globalThis.__uploadPreferences?.userId)throw Error(message);return "test-access-token";}
  export async function readBrowserSession(){return {user:{id:globalThis.__uploadPreferences?.userId},access_token:"test-access-token"};}
 `,
};
const hooks=registerHooks({resolve(specifier,context,next){return replacements[specifier]?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(replacements[specifier])}:next(specifier,context);}});
const {PaperUploadsProvider,usePaperUploads}=await import('../app/components/research-workflow/paper-uploads-provider.tsx');
const {LocalAssessmentUpload,PublicUploadedAssessmentProgress,UploadedAssessmentProgress}=await import('../app/components/research-workflow/local-assessment-upload.tsx');
const {AssessmentMaterialsDrawer}=await import('../app/components/research-workflow/assessment-materials-drawer.tsx');
const {AssessmentInputChat}=await import('../app/components/research-workflow/assessment-input-chat.tsx');
hooks.deregister();
let uploads,requests;
beforeEach(()=>{uploads=[];requests=[];globalThis.__uploadPreferences={userId:'synthetic-owner'};globalThis.__uploadRequest=(...args)=>requests.push(args);globalThis.__uploadClient={storage:{from:bucket=>({uploadToSignedUrl:async(...args)=>{uploads.push([bucket,...args]);return{error:null};}})}};});afterEach(cleanup);
const manager=()=>globalThis.__uploadManager;

test('step notifications advance while the assessment page is closed and can be dismissed independently', async t => {
 const ownerId = globalThis.__uploadPreferences.userId;
 const assessmentId = '49fba703-453c-4fa1-9185-28f0cc8cba7a';
 const OriginalFormData = globalThis.FormData;
 globalThis.FormData = window.FormData;
 t.after(() => { globalThis.FormData = OriginalFormData; });
 const destinations = [];
 globalThis.__uploadRouter = { push: path => destinations.push(path) };
 let followUpId;
 let currentStatus = 'queued';
 let questionStep;
 let summary;
 let extensionRequest;
 const started = '2026-12-12T12:00:00Z';
 const milestones = {};
 let poll;
 const schedule = window.setTimeout.bind(window);
 t.mock.method(window, 'setTimeout', (fn, delay, ...args) => {
   if (delay !== 5000) return schedule(fn, delay, ...args);
   poll = fn;
   return -1;
 });
 const fetcher = t.mock.method(globalThis, 'fetch', async (path, options) => {
   assert.equal(options.headers.Authorization, 'Bearer test-access-token');
   if (options.method !== 'POST') {
     if (path === `/research-verification/api/assessment-source?action=title&assessment_id=${followUpId}`) {
       return Response.json({ title: 'Queue discipline in shared networks' });
     }
     assert.equal(path, `/research-verification/api/assessment-source?action=progress&assessment_id=${followUpId}`);
     return Response.json({ status: currentStatus, requested_at: started,
       started_at: currentStatus === 'queued' ? null : started, finished_at: null, milestones,
       wizard_question_step: questionStep, worker_summary: summary, experiment_extension_requested_at: extensionRequest });
   }
   assert.equal(path, '/research-verification/api/assessment-materials');
   const body = JSON.parse(options.body);
   assert.equal(body.action, 'start');
   assert.equal(body.source_id, assessmentId);
   assert.notEqual(body.assessment_id, assessmentId);
   assert.deepEqual(body.claim_ids, ['C2']);
   assert.equal(body.visibility, 'public');
   assert.equal(body.clarification, 'Use the latency distribution from the supplemental trace.');
   followUpId = body.assessment_id;
   return Response.json({ status: 'queued' }, { status: 202 });
 });
 const page = content => React.createElement(PaperUploadsProvider, null, content);
 const view = render(page(React.createElement(AssessmentMaterialsDrawer, { ownerId, assessmentId, title: 'Queue discipline comparison', claims: [
   { id: 'C1', claim: 'The control has higher loss.' }, { id: 'C2', claim: 'The treatment reduces tail latency.' },
 ] })));
 await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Provide missing inputs for Queue discipline comparison' })));
 assert.ok(screen.getByRole('dialog', { name: 'Provide missing inputs' }));
 assert.equal(screen.getByRole('radio', {name:/^Public/}).checked, true);
 assert.equal(screen.getByRole('radio', {name:/^Private/}).disabled, false);
 await act(async () => fireEvent.click(screen.getByRole('checkbox', { name: 'The control has higher loss.' })));
 fireEvent.change(screen.getByLabelText('Setup clarification'), { target: { value: 'Use the latency distribution from the supplemental trace.' } });
 await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Resume affected experiments' })));
 assert.equal(fetcher.mock.callCount(), 3);
 assert.deepEqual(destinations, [`/research-verification/assessment/${followUpId}/step/1`]);
 view.rerender(page(null));
 assert.ok(screen.getByRole('heading', { name: 'Step 2 · Paper Breakdown' }));
 currentStatus = 'running';
 await act(async () => poll());
 const toast = within(screen.getByRole('complementary', { name: 'Paper notifications' }));
 assert.ok(toast.getByText('Follow-up assessment'));
 assert.ok(toast.getByText('Queue discipline in shared networks'));
 assert.ok(toast.getByText('Preparing paper and guidance'));
 for (const [stage, label] of [
   ['provisioning', 'Starting virtual machine'],
   ['preparing_worker', 'Preparing worker environment'],
   ['generating', 'Running the Generator'],
 ]) {
   milestones[stage] = started;
   await act(async () => poll());
   assert.ok(toast.getByText(label));
 }
 const stepPath = step => `/research-verification/assessment/${followUpId}/step/${step}`;
 const dismiss = step => click(`Dismiss Step ${step} notification for Queue discipline in shared networks`);
 assert.equal(toast.getByRole('link', { name: 'View progress' }).getAttribute('href'), stepPath(2));
 await dismiss(2);
 await act(async () => poll());
 assert.equal(screen.queryByRole('complementary', { name: 'Paper notifications' }), null);
 questionStep = 3;
 await act(async () => poll());
 assert.ok(screen.getByRole('heading', { name: 'Step 3 · Experiment Steps' }));
 assert.equal(screen.getByRole('link', { name: 'Reply to JumpServe' }).getAttribute('href'), stepPath(3) + '#assessment-questions');
 questionStep = undefined;
 summary = { at: started, task: 'generating', claims_identified: 2, claims_identified_at: started,
   protocol_frozen_at: null, campaigns: [] };
 await act(async () => poll());
 assert.equal(screen.getByRole('link', { name: 'View progress' }).getAttribute('href'), stepPath(3));
 await dismiss(3);
 summary = { ...summary, protocol_frozen_at: started };
 await act(async () => poll());
 assert.ok(screen.getByRole('heading', { name: 'Step 4 · Experiment Activity' }));
 assert.equal(screen.getByRole('link', { name: 'View progress' }).getAttribute('href'), stepPath(4));
 for (const [stage, label] of [
   ['collecting', 'Collecting worker output'],
   ['validating', 'Validating the assessment'],
   ['saving', 'Saving the assessment'],
 ]) {
   milestones[stage] = started;
   await act(async () => poll());
   assert.ok(screen.getByText(label));
 }
 await dismiss(4);
 currentStatus = 'awaiting_extension';
 extensionRequest = '2026-12-12T13:00:00Z';
 await act(async () => poll());
 assert.equal(screen.getByRole('link', { name: 'Review time request' }).getAttribute('href'), stepPath(4));
 currentStatus = 'completed';
 await act(async () => poll());
 assert.ok(screen.getByRole('heading', { name: 'Step 5 · Experiment Results' }));
 assert.equal(screen.getByRole('link', { name: 'View results' }).getAttribute('href'), stepPath(5));
});

for (const visibility of ['public', 'private']) test(`new assessments with optional supporting material can start ${visibility}`, async t => {
 const ownerId = globalThis.__uploadPreferences.userId;
 const file = new File(['%PDF-1.4\nFixture\n%%EOF'], 'sample.pdf', { type: 'application/pdf' });
 const OriginalFormData = globalThis.FormData;
 globalThis.FormData = class extends window.FormData { get(name) { return name === 'paper' ? file : super.get(name); } };
 t.after(() => { globalThis.FormData = OriginalFormData; });
 const destinations = [];
 const requests = [];
 globalThis.__uploadRouter = { replace: path => destinations.push(path) };
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   if (options.method !== 'POST') return Response.json({
     status: 'queued', requested_at: '2026-12-12T12:00:00Z', started_at: null, finished_at: null, milestones: {},
   });
   requests.push({ path, ...JSON.parse(options.body) });
   const status = requests.at(-1).action === 'reserve' ? 'stored' : requests.at(-1).action === 'verify' ? 'ready' : 'queued';
   return Response.json({ status });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(LocalAssessmentUpload, { ownerId, materialsAvailable: true })));
 const advancedSummary = screen.getByText('Advanced options');
 fireEvent.click(advancedSummary);
 const advanced = within(advancedSummary.closest('details'));
 const visibilityOptions = within(advanced.getByRole('group', { name: 'Assessment visibility' }));
 const publicChoice = visibilityOptions.getByRole('radio', { name: /^Public/ });
 const privateChoice = visibilityOptions.getByRole('radio', { name: /^Private/ });
 assert.equal(publicChoice.checked, true);
 assert.ok(advanced.getByRole('slider', { name: 'Maximum experiment time' }));
 const materials = advanced.getByRole('region', { name: 'Supporting materials (optional)' });
 const field = within(materials).getByLabelText('Setup clarification');
 fireEvent.change(field, { target: { value: 'Use a warmed-up baseline before collecting latency.' } });
 assert.equal(publicChoice.checked, true);
 assert.equal(privateChoice.matches(':disabled'), false);
 if (visibility === 'private') fireEvent.click(privateChoice);
 fireEvent.click(advancedSummary);
 await act(async () => fireEvent.submit(field.form));
 await waitFor(() => assert.equal(destinations.length, 1));
 assert.deepEqual(requests.map(request => request.action), ['reserve', 'verify', 'start']);
 assert.equal(requests.at(-1).path, '/research-verification/api/assessment-materials');
 assert.equal(requests.at(-1).clarification, 'Use a warmed-up baseline before collecting latency.');
 assert.equal(requests.at(-1).visibility, visibility);
 assert.equal(requests.at(-1).max_experiment_minutes, 60);
 assert.equal(requests.at(-1).source_id, requests[0].assessment_id);
 assert.equal(requests.at(-1).assessment_id, requests[0].assessment_id);
 assert.deepEqual(destinations, [`/research-verification/assessment/${requests[0].assessment_id}/step/2`]);
});
const show=()=>render(React.createElement(PaperUploadsProvider,{},React.createElement(Consumer)));
function Consumer(){const context=usePaperUploads();return React.createElement('p',{},context.signedIn?'Owner context':'Logged out context');}
const emit=async state=>act(async()=>manager().emit(state));
const click=async name=>act(async()=>fireEvent.click(screen.getByRole('button',{name,exact:true})));
function activity(changes={}){return{id:'assessment-id',title:'Retained assessment',phase:'assessing',status:'running',counts:{finished:0,total:2,reproduced:0,discrepant:0,blocked:1,running:1,queued:0,waiting:1},...changes};}

test('upload provider forwards owner scope and exact signed upload contract then tears down listeners',async()=>{
 const view=show();assert.ok(screen.getByText('Owner context'));assert.equal(manager().ownerId,'synthetic-owner');await manager().request('/owner-records',{method:'GET'});assert.equal(requests[0][2],'synthetic-owner');const file={name:'original.pdf'};await manager().upload({bucket:'private-papers',path:'original.pdf',token:'synthetic-signed'},file);assert.deepEqual(uploads[0],['private-papers','original.pdf','synthetic-signed',file,{contentType:'application/pdf',upsert:false}]);
 window.dispatchEvent(new window.Event('online'));window.dispatchEvent(new window.StorageEvent('storage',{key:'unrelated'}));window.dispatchEvent(new window.StorageEvent('storage',{key:manager().storageKey}));assert.ok(manager().calls.some(c=>c[0]==='refresh'));assert.equal(manager().calls.filter(c=>c[0]==='sync').length,1);
 manager().transfers=true;const leaving=new window.Event('beforeunload',{cancelable:true});window.dispatchEvent(leaving);assert.equal(leaving.defaultPrevented,true);view.unmount();assert.ok(manager().calls.some(c=>c[0]==='stop'));
});
test('unconfirmed signed uploads fail and unavailable preference context stays logged out',async()=>{
 globalThis.__uploadPreferences=null;globalThis.__uploadClient.storage.from=()=>({uploadToSignedUrl:async()=>({error:{message:'private diagnostic'}})});show();assert.ok(screen.getByText('Logged out context'));await assert.rejects(manager().upload({bucket:'private',path:'original',token:'synthetic'},{}),/could not be confirmed/);
});
test('paper notifications retain retryable failures original statuses and dismiss identities',async()=>{
 show();await emit({uploads:[{id:'retry',retryable:true,message:'Original interrupted upload'}],notices:[{id:'retry',kind:'failed',title:'Retry paper'},{id:'ready',kind:'ready',title:'Ready paper'},{id:'failed',kind:'failed',title:'Failed paper'}]});assert.ok(screen.getByText('Original interrupted upload'));await click('Retry upload');assert.ok(manager().calls.some(c=>c[0]==='retry'&&c[1]==='retry'));await click('Dismiss notification for Failed paper');assert.ok(manager().calls.some(c=>c[0]==='dismiss'&&c[1]==='failed'));const review=screen.getByRole('link',{name:'Review paper'});review.addEventListener('click',event=>event.preventDefault());await act(async()=>fireEvent.click(review));assert.ok(manager().calls.some(c=>c[0]==='dismiss'&&c[1]==='ready'));assert.ok(screen.getByRole('link',{name:'View paper details'}));
});
test('assessment activity preserves measured zero counts status errors and foreground progress semantics',async()=>{
 show();await emit({activity:[activity()]});assert.ok(screen.getByRole('progressbar'));assert.ok(screen.getByText('0 of 2 recorded claim checks finished.'));assert.ok(screen.getByText(/1 waiting/));await click('Dismiss assessment notification for Retained assessment');assert.deepEqual(manager().calls.at(-1),['dismissActivity','assessment-id','assessing']);
 await emit({activity:[activity({statusError:'Original status unavailable'})],error:'Synthetic polling failure',persistenceError:'Original preference save failed'});assert.equal(screen.queryByRole('progressbar'),null);assert.ok(screen.getByText('Original status unavailable'));assert.ok(screen.getByText('Original preference save failed'));await click('Retry status');assert.equal(manager().calls.at(-1)[0],'refresh');
});
test('finished preparing unavailable and unrecorded assessment states remain distinct',async()=>{
 show();for(const value of [activity({phase:'preparing',counts:null}),activity({status:'unavailable',counts:null}),activity({phase:'finished',status:'completed',counts:null}),activity({counts:null})]){await emit({activity:[value]});if(value.status==='unavailable')assert.ok(screen.getByText('Current assessment progress is unknown.'));else if(value.phase==='preparing')assert.ok(screen.getByText('Extracting the paper information for your review.'));else assert.ok(screen.getByText('Waiting for recorded claim status.'));}
});
test('finished claim counts remain visible after the live running and waiting counters end',async()=>{
 show();await emit({activity:[activity({phase:'finished',status:'completed'})]});assert.ok(screen.getByText('0 of 2 recorded claim checks finished.'));assert.equal(screen.queryByText(/1 running/),null);
});
test('upload consumer requires the shared provider',()=>{assert.throws(()=>render(React.createElement(Consumer)),/shared upload provider/);});
test('empty activity counts remain recorded zero and unknown progress keeps its automatic retry text',async()=>{
 show();await emit({activity:[activity({counts:{finished:0,total:0,reproduced:0,discrepant:0,blocked:0,running:0,queued:0,waiting:0}})]});assert.ok(screen.getByText('0 of 0 recorded claim checks finished.'));assert.ok(screen.getByRole('progressbar'));assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'),null);assert.equal(screen.queryByText(/need attention/),null);await emit({activity:[activity({status:'unavailable',counts:null})],error:'Original status retrieval unavailable'});assert.ok(screen.getByText(/JumpServe will retry automatically/));assert.equal(screen.queryByText(/last recorded progress is shown/),null);
});
test('unavailable local storage still starts the owner-bound provider and anonymous requests omit an owner identity',async t=>{
 const original=Object.getOwnPropertyDescriptor(window,'localStorage');Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new Error('Browser storage disabled');}});t.after(()=>Object.defineProperty(window,'localStorage',original));globalThis.__uploadPreferences=null;show();assert.deepEqual(manager().calls.find(call=>call[0]==='start'),['start',undefined]);await manager().request('/public-projection');assert.equal(requests.at(-1)[2],undefined);
});

test('a verified upload opens Step 2 before queueing finishes and keeps the timeline after completion', async t => {
 const ownerId = globalThis.__uploadPreferences.userId;
 const file = new File(['%PDF-1.4\nFixture\n%%EOF'], 'sample.pdf', {type:'application/pdf'});
 const OriginalFormData = globalThis.FormData;
 globalThis.FormData = class extends window.FormData { get(name) { return name === 'paper' ? file : super.get(name); } };
 t.after(() => { globalThis.FormData = OriginalFormData; });
 const destinations = [];
 let refreshes = 0;
 globalThis.__uploadRouter = { replace: path => destinations.push(path), refresh() { refreshes++; } };
 let assessmentId;
 let acceptVerification;
 const verificationResponse = new Promise(resolve => { acceptVerification = resolve; });
 let acceptStart;
 const startResponse = new Promise(resolve => { acceptStart = resolve; });
 let currentStatus;
 let detailError = false;
 let progressReads = 0;
 let titleReads = 0;
 const now = Date.now();
 t.mock.method(Date, 'now', () => now);
 const started = new Date(now - (274 * 60 + 11) * 1000).toISOString();
 let worker_heartbeat_at;
 let latest_activity;
 let worker_summary;
 let history = [];
 const historyTime = id => new Date(Date.parse(started) + id * 1000).toISOString();
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   assert.equal(options.headers.Authorization, 'Bearer test-access-token');
   if (options.method === 'POST') {
     const {action, assessment_id, visibility, max_experiment_minutes} = JSON.parse(options.body);
     assert.equal(visibility, action === 'start' ? 'private' : undefined);
     assert.equal(max_experiment_minutes, action === 'start' ? 2880 : undefined);
     if (action === 'reserve') {
       assessmentId = assessment_id;
       return Response.json({status:'stored'});
     }
     assert.equal(assessment_id, assessmentId);
     return action === 'verify' ? verificationResponse : startResponse;
   }
   const url = new URL(path, window.location.origin);
   const action = url.searchParams.get('action');
   assert.ok(action === 'progress' || action === 'title' || action === 'worker-history');
   assert.equal(url.searchParams.get('assessment_id'), assessmentId);
   assert.equal(options.cache, 'no-store');
   if (action === 'worker-history') {
     const selection = url.searchParams.get('page');
     assert.match(selection, /^(last|\d+)$/);
     const ordered = history.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id);
     const page = selection === 'last' ? Math.max(0, Math.ceil(ordered.length / 5) - 1) : Number(selection);
     const offset = page * 5;
     return Response.json({ page, entries: ordered.slice(offset, offset + 5), hasMore: offset + 5 < ordered.length });
   }
   if (action === 'title') {
     titleReads++;
     return Response.json({title:'PDF title'});
   }
   progressReads++;
   if (!currentStatus || detailError) return Response.json({}, {status:503});
   return Response.json({status:currentStatus, requested_at:started, started_at:started, finished_at:null,
     milestones:{provisioning:historyTime(4), generating:historyTime(3)}, worker_heartbeat_at, latest_activity, max_experiment_minutes:2880,
     worker_summary, worker_summary_current: Boolean(worker_summary)});
 });
 const polls = new Map();
 let nextTimer = -1;
 const schedule = window.setTimeout.bind(window);
 const cancel = window.clearTimeout.bind(window);
 t.mock.method(window, 'setTimeout', (fn, delay, ...args) => {
   if (delay !== 5000) return schedule(fn, delay, ...args);
   const id = nextTimer--;
   polls.set(id, fn);
   return id;
 });
 t.mock.method(window, 'clearTimeout', id => {
   if (id < 0) polls.delete(id);
   else cancel(id);
 });
 const poll = () => {
   const ready = [...polls.values()];
   polls.clear();
   return Promise.all(ready.map(fn => fn()));
 };
 const page = content => React.createElement(PaperUploadsProvider, {}, content);
 const view = render(page(React.createElement(LocalAssessmentUpload, {ownerId, materialsAvailable:false})));
 fireEvent.click(screen.getByText('Advanced options'));
 const publicOption = screen.getByRole('radio', {name:/^Public/});
 const privateOption = screen.getByRole('radio', {name:/^Private/});
 assert.equal(publicOption.checked, true);
 fireEvent.click(privateOption);
 assert.equal(privateOption.checked, true);
 const limit = screen.getByRole('slider', { name: 'Maximum experiment time' });
 assert.equal(limit.value, '60');
 assert.equal(limit.getAttribute('aria-valuetext'), '1 hour');
 assert.equal(limit.min, '30');
 assert.equal(limit.max, '2880');
 assert.equal(limit.step, '30');
 fireEvent.change(limit, { target: { value: '90' } });
 assert.equal(limit.getAttribute('aria-valuetext'), '1 hour 30 minutes');
 fireEvent.change(limit, { target: { value: '2880' } });
 assert.equal(limit.getAttribute('aria-valuetext'), '48 hours');
 const form = screen.getByRole('button',{name:'Upload and start assessment'}).closest('form');
 await act(async () => fireEvent.submit(form));
 assert.ok(await screen.findByRole('heading', { name: 'Step 1 · Paper Upload' }));
 assert.ok(screen.getByText('Verifying PDF…'));
 await click('Dismiss Step 1 notification for sample.pdf');
 await act(async () => acceptVerification(Response.json({ status:'ready' })));
 await screen.findByText('Queuing assessment…');
 assert.ok(screen.getByRole('heading', { name: 'Step 2 · Paper Breakdown' }));
 assert.equal(screen.queryByText('Waiting for a virtual machine worker.'), null);
 const progressPath = '/research-verification/assessment/'+assessmentId+'/step/2';
 assert.deepEqual(destinations, [progressPath]);
 const progressLink = screen.getByRole('link', {name:'View progress'});
 assert.equal(progressLink.getAttribute('href'), progressPath);
 assert.ok(within(screen.getByRole('complementary', { name: 'Paper notifications' })).getByText('sample.pdf'));
 const initialUrl = window.location.href;
 const initialHistory = window.history.state;
 const flashes = [];
 const scrolls = [];
 const prototype = window.Element.prototype;
 const animationMethods = {
   scrollIntoView(options) { scrolls.push({ panel: this, options }); },
   animate(keyframes, options) {
     const cancel = t.mock.fn();
     flashes.push({ panel: this, keyframes, options, cancel });
     return { cancel };
   },
 };
 for (const [name, value] of Object.entries(animationMethods)) {
   const previous = Object.getOwnPropertyDescriptor(prototype, name);
   Object.defineProperty(prototype, name, { configurable: true, value });
   t.after(() => { if (previous) Object.defineProperty(prototype, name, previous); else delete prototype[name]; });
 }
 t.after(() => window.history.replaceState(initialHistory, '', initialUrl));
 let navigationAllowed;
 document.addEventListener('click', event => {
   navigationAllowed = !event.defaultPrevented;
   event.preventDefault();
 }, { once: true });
 fireEvent.click(progressLink);
 assert.equal(navigationAllowed, true);
 assert.equal(flashes.length, 0);

 window.history.replaceState(null, '', progressPath);
 view.rerender(page(React.createElement(UploadedAssessmentProgress, {assessmentId, ownerId, status:null, hosted:true})));
 assert.ok(screen.getByRole('heading', {name:'Assessment progress'}));
 const panel = screen.getByRole('region', { name: 'Assessment progress' });
 const border = panel.querySelector('svg[aria-hidden="true"] rect');
 assert.deepEqual(scrolls, [{ panel, options: { block: 'nearest' } }]);
 assert.equal(flashes[0].panel, border);
 assert.equal(border.getAttribute('opacity'), '0');
 assert.equal(flashes[0].options.fill, 'none');
 assert.deepEqual(flashes[0].keyframes.map(({ strokeDashoffset, opacity }) => [strokeDashoffset, opacity]),
   [['100', 1], ['0', 1], ['0', 1], ['0', 0]]);
 assert.equal(fireEvent.click(progressLink), false);
 assert.equal(flashes.length, 2);
 assert.equal(flashes[0].cancel.mock.callCount(), 1);
 assert.equal(flashes[1].panel, border);
 assert.equal(scrolls.length, 2);
 assert.equal(screen.getByRole('navigation',{name:'Assessment steps'}).nextElementSibling,screen.getByRole('heading',{name:'sample.pdf'}).closest('header'));
 assert.equal(screen.getByRole('button', {name:/Chat with AI is available after/}).disabled, true);
 assert.equal(screen.queryByRole('button', {name:'Start assessment',exact:true}), null);
 assert.ok(screen.getByRole('status').textContent.includes('Queuing assessment'));
 await act(async () => acceptStart(Response.json({status:'queued'},{status:202})));
 const notice = screen.getByRole('complementary',{name:'Paper notifications'});
 assert.ok(notice.classList.contains('fixed') && notice.classList.contains('bottom-4') && notice.classList.contains('right-4'));
 assert.ok(within(notice).getByText('Waiting for a virtual machine worker.'));
 assert.ok(screen.getByRole('heading', {name:'PDF title'}));
 assert.ok(within(notice).getByText('PDF title'));
 assert.equal(screen.getByRole('link', {name:'View progress'}).getAttribute('href'), progressPath);
 await act(async () => poll());
 assert.ok(screen.getByText('Status is temporarily unavailable. Retrying…'));
 currentStatus = 'running';
 history = [
   { id: 1, status: 'queued', at: historyTime(1) },
   { id: 2, status: 'running', at: historyTime(2) },
   ...Array.from({ length: 7 }, (_, index) => ({ id: index + 3, status: 'checkpoint_saved', at: historyTime(index + 3) })),
   { id: 12, status: 'codex_started', at: historyTime(6.5) },
 ];
 const readsBeforeRunning = progressReads;
 await act(async () => poll());
 assert.equal(progressReads - readsBeforeRunning, 1);
 assert.ok(screen.getByRole('heading',{name:'Step 2 · Paper Breakdown'}));
 const timeline = screen.getByRole('region',{name:'Assessment timeline'});
 const overview = within(timeline).getByRole('heading', { name: 'Current stage' }).parentElement.parentElement;
 assert.ok(within(overview).getByText('Running the Generator'));
 assert.ok(await within(overview).findByText('4 hours 34 minutes 11 seconds elapsed'));
 assert.ok(within(overview).getByText('48 hours'));
 const stages = within(timeline).getByText('Run stages').closest('details');
 assert.equal(stages.open, false);
 assert.equal(stages.querySelector('[aria-current="step"] span').textContent, 'Running the Generator');
 assert.deepEqual([...stages.querySelectorAll('time')].map(time => time.dateTime), [started, started, historyTime(3), historyTime(4)]);
 assert.ok(within(notice).getByText('Running the Generator'));
 const workerHistory = screen.getByRole('region', { name: 'Worker activity history' });
 const previousHistory = within(workerHistory).getByRole('button', { name: 'Previous' });
 const nextHistory = within(workerHistory).getByRole('button', { name: 'Next' });
 const visibleHistoryTimes = () => [...workerHistory.querySelectorAll('time')].map(time => time.dateTime);
 assert.equal(previousHistory.disabled, false);
 assert.equal(nextHistory.disabled, true);
 assert.ok(within(workerHistory).getByText('Page 2'));
 assert.deepEqual(visibleHistoryTimes(), [6, 6.5, 7, 8, 9].map(historyTime));
 history.push({ id: 10, status: 'checkpoint_saved', at: historyTime(10) },
   { id: 11, status: 'checkpoint_saved', at: historyTime(11) });
 await act(async () => poll());
 assert.ok(within(workerHistory).getByText('Page 3'));
 assert.deepEqual(visibleHistoryTimes(), [10, 11].map(historyTime));
 await act(async () => fireEvent.click(previousHistory));
 assert.ok(within(workerHistory).getByText('Started the Generator'));
 assert.deepEqual(visibleHistoryTimes(), [6, 6.5, 7, 8, 9].map(historyTime));
 await act(async () => fireEvent.click(previousHistory));
 assert.equal(previousHistory.disabled, true);
 assert.equal(nextHistory.disabled, false);
 assert.ok(within(workerHistory).getByText('Queued for a worker'));
 assert.deepEqual(visibleHistoryTimes(), [1, 2, 3, 4, 5].map(historyTime));
 await act(async () => fireEvent.click(nextHistory));
 assert.deepEqual(visibleHistoryTimes(), [6, 6.5, 7, 8, 9].map(historyTime));
 worker_heartbeat_at = new Date(now - 1000).toISOString();
 latest_activity = { kind:'command_started', at:worker_heartbeat_at };
 history.push({ id: 13, status: 'command_started', at: worker_heartbeat_at },
   { id: 14, status: 'command_completed', at: worker_heartbeat_at });
 await act(async () => poll());
 const heartbeat = screen.getByRole('complementary', { name: 'Worker heartbeat' });
 assert.ok(within(heartbeat).getByText('Fresh'));
 assert.equal(timeline.contains(heartbeat), false);
 assert.equal(Boolean(within(timeline).queryByRole('heading', { name: 'Latest worker activity' })), false);
 assert.deepEqual(visibleHistoryTimes(), [6, 6.5, 7, 8, 9].map(historyTime));
 await act(async () => fireEvent.click(nextHistory));
 assert.deepEqual(visibleHistoryTimes(), [historyTime(10), historyTime(11), worker_heartbeat_at, worker_heartbeat_at]);
 assert.deepEqual([...workerHistory.querySelectorAll('li span')].map(element => element.textContent),
   ['Saved a checkpoint', 'Saved a checkpoint', 'Started a command', 'Finished a command']);
 assert.equal(within(workerHistory).getByText('Started a command').nextElementSibling.dateTime, latest_activity.at);
 const earlierTask = new Date(now - 2000).toISOString();
 worker_summary = { at: worker_heartbeat_at, task: 'generating', claims_identified: 5, claims_identified_at: started,
   protocol_frozen_at: started, campaigns: [
     { experiment: 2, planned: 12, trial: 5, completed: 4, state: 'running', at: worker_heartbeat_at, last_completed_at: worker_heartbeat_at },
     { experiment: 3, planned: 2, trial: 1, completed: 0, state: 'running', at: earlierTask, last_completed_at: null },
   ] };
 await act(async () => poll());
 assert.ok(within(overview).getByRole('heading', { name: 'Working on' }));
 assert.ok(within(overview).getByText('Running experiment 2, trial 5 of 12'));
 assert.deepEqual([...overview.querySelectorAll('time')].map(time => time.dateTime), [earlierTask, worker_heartbeat_at]);
 const completedMilestones = within(timeline).getByRole('heading', { name: 'Completed milestones' }).parentElement;
 assert.ok(within(completedMilestones).getByText('Identified 5 primary claims'));
 assert.ok(within(completedMilestones).getByText('Froze the experiment protocol'));
 assert.ok(within(completedMilestones).getByText('Experiment 2 · Evidence saved for 4 of 12 trials'));
 assert.deepEqual([...completedMilestones.querySelectorAll('time')].map(time => time.dateTime), [started, started, worker_heartbeat_at]);
 assert.deepEqual(within(timeline).queryAllByRole('heading', { name: /^(Worker summary|Run progress)$/ }), []);
 worker_summary = { ...worker_summary, task: 'repairing_report' };
 await act(async () => poll());
 assert.ok(within(timeline).getByText('Repairing the assessment report'));
 detailError = true;
 await act(async () => poll());
 assert.ok(screen.getByText(/Showing the last recorded progress/));
 assert.ok(within(timeline).getByText('Last recorded activity'));
 assert.ok(within(timeline).getByText('Running the Generator'));
 assert.ok(within(notice).getByText('Running the Generator'));
 detailError = false;
 currentStatus = 'completed';
 history.push({ id: 15, status: 'completed', at: new Date(now).toISOString() });
 await act(async () => poll());
 const result = '/research-verification/assessment/'+assessmentId;
 await waitFor(() => assert.equal(screen.getByRole('button',{name:'Step 5: Experiment Results'}).getAttribute('href'), result+'/step/5'));
 assert.equal(refreshes, 1);
 view.rerender(page(React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, status:'completed', hosted:true, paper:{title:'Saved paper',authors:['Test Author'],domain:'Networking'},pdfHref:result+'/paper',
 })));
 assert.ok(screen.getByRole('heading',{name:'Saved paper'}));
 assert.ok(screen.getByText('Test Author'));
 assert.equal(screen.getByRole('button',{name:'Chat with AI',exact:true}).getAttribute('aria-haspopup'),'dialog');
 assert.equal(screen.getByRole('link',{name:'Download source PDF'}).getAttribute('href'), result+'/paper');
 assert.equal(screen.getByRole('link', { name: 'View results' }).getAttribute('href'), result+'/step/5');
 assert.deepEqual(destinations, [progressPath]);
 assert.ok(screen.getByRole('region',{name:'Assessment timeline'}));
 assert.ok(within(workerHistory).getByText('Saved the assessment'));
 await act(async () => fireEvent.click(previousHistory));
 assert.ok(within(workerHistory).getByText('Started the Generator'));
 assert.equal(screen.queryByRole('complementary', { name: 'Worker heartbeat' }), null);
 assert.equal(polls.size, 0);
 view.rerender(page(React.createElement('p', {}, 'Opened the assessment')));
 assert.ok(screen.getByRole('heading',{name:'Step 5 · Experiment Results'}));
 assert.ok(within(notice).getByText('Saved paper'));
 assert.equal(screen.getByRole('link',{name:'View results',exact:true}).getAttribute('href'), result+'/step/5');
 assert.equal(titleReads, 1);
 await click('Dismiss Step 5 notification for Saved paper');
 assert.equal(screen.queryByRole('heading',{name:'Step 5 · Experiment Results'}), null);
});

test('opening Step 1 for an already completed assessment shows its history without a notification', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const requested = '2026-12-15T12:00:00Z';
 const finished = '2026-12-15T12:05:00Z';
 globalThis.__uploadRouter = { refresh() {} };
 t.mock.method(globalThis, 'fetch', async path => {
   const params = new URL(path, window.location.origin).searchParams;
   const action = params.get('action');
   if (action === 'worker-history') {
     assert.equal(params.get('page'), 'last');
     return Response.json({ page: 0, entries: [
       { id: 1, status: 'dependency_staging_unavailable', at: '2026-12-15T12:00:15Z' },
       { id: 2, status: 'completed', at: finished },
     ], hasMore: false });
   }
   assert.equal(action, 'progress');
   return Response.json({ status: 'completed', requested_at: requested, started_at: requested,
     finished_at: finished, milestones: { generating: requested } });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, status: 'completed', hosted: true, paper: { title: 'Previously completed paper' },
 })));
 assert.ok(screen.getByText('Assessment complete.'));
 assert.equal(Boolean(screen.queryByRole('complementary', { name: 'Paper notifications' })), false);
 const timeline = await screen.findByRole('region', { name: 'Assessment timeline' });
 assert.ok(await within(timeline).findByText('5 minutes 0 seconds elapsed'));
 const history = screen.getByRole('region', { name: 'Worker activity history' });
 assert.ok(await within(history).findByText('Public dependency staging unavailable'));
 assert.ok(await within(history).findByText('Saved the assessment'));
 assert.equal(Boolean(screen.queryByRole('complementary', { name: 'Paper notifications' })), false);
});

test('Step 1 submits the extra time selected on the slider within the remaining limit', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const requestedAt = '2026-12-15T12:05:00Z';
 const decisions = [];
 globalThis.__uploadRouter = { refresh() {} };
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   if (options?.method === 'POST') {
     assert.equal(path, '/research-verification/api/assessment-source');
     assert.equal(options.headers.Authorization, 'Bearer test-access-token');
     decisions.push(JSON.parse(options.body));
     return Response.json({ status: 'accepted' });
   }
   if (String(path).includes('action=progress')) {
     return Response.json({
       status: 'awaiting_extension', requested_at: '2026-12-13T13:00:00Z', milestones: {},
       max_experiment_minutes: 2825, experiment_extension_requested_at: requestedAt,
     });
   }
   return Response.json({ entries: [], hasMore: false, page: 0 });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, status: 'awaiting_extension', hosted: true, paper: { title: 'Paused paper' },
 })));
 const extension = within(await screen.findByRole('region', { name: 'Extend the experiment time?' }));
 const slider = extension.getByRole('slider', { name: 'Additional experiment time' });
 assert.equal(slider.value, '30');
 assert.equal(slider.getAttribute('aria-valuetext'), '30 minutes');
 assert.equal(slider.min, '1');
 assert.equal(slider.max, '55');
 fireEvent.change(slider, { target: { value: '55' } });
 assert.equal(slider.getAttribute('aria-valuetext'), '55 minutes');
 assert.equal(decisions.length, 0);
 await act(async () => fireEvent.click(extension.getByRole('button', { name: 'Extend time' })));
 assert.deepEqual(decisions, [{
   action: 'answer_time_extension', assessment_id: assessmentId, requested_at: requestedAt, additional_minutes: 55,
 }]);
 assert.ok(extension.getByText('Decision saved. Waiting for a worker.'));
 assert.equal(slider.disabled, true);
});

test('each hosted wizard question has its own reply and progress stays on the current step', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const askedAt = '2026-12-31T12:00:00Z';
 const questions = {
   'paper-setup': { id: 'paper-setup', step: 2, prompt: 'Which version was evaluated?', why: 'The version identifies the right result.',
     claim_ids: ['C1'], experiment_ids: [] },
   'paper-control': { id: 'paper-control', step: 2, prompt: 'What was the control?', why: 'The paper omits the baseline setting.',
     claim_ids: ['C1'], experiment_ids: [] },
   'experiment-input': { id: 'experiment-input', step: 3, prompt: 'What trace should the test use?', why: 'The comparison needs paired observations.',
     claim_ids: ['C1'], experiment_ids: ['E1'] },
   'experiment-retry': { id: 'experiment-retry', step: 4, prompt: 'Can you identify the missing sample?', why: 'One experiment is waiting for that sample.',
     claim_ids: ['C1'], experiment_ids: ['E1'] },
 };
 const submitted = [], navigations = [];
 const answers = {};
 globalThis.__uploadRouter = { refresh() {}, replace: path => navigations.push(path) };
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   const url = new URL(path, window.location.origin);
   if (url.pathname.endsWith('/assessment-wizard')) {
     assert.equal(options.headers.Authorization, 'Bearer test-access-token');
     if (options.method === 'POST') {
       const reply = JSON.parse(options.body);
       submitted.push(reply);
       return Response.json({ answer: answers[reply.question_id] = { text: reply.text, answered_at: askedAt } });
     }
     return Response.json({ state: { questions, answers, overview: { text: 'The paper compares latency on a local path.', pages: [2] },
       activity: { E1: 'waiting_for_input' }, experiments: [
       { id: 'E1', title: 'Paired latency experiment', claim_ids: ['C1'], procedure: 'Test the same route twice.',
         decision_rule: 'Compare the paired medians.', environment: 'worker' },
     ] }, claims: [{ id: 'C1', page: 2, claim: 'The baseline reduces delay.',
       criterion: 'Compare the paired medians.', scope: 'The local path.' }] });
   }
   if (url.pathname.endsWith('/paper')) return new Response(null, { status: 404 });
   if (url.searchParams.get('action') === 'progress') {
     return Response.json({ status: 'running', requested_at: askedAt, started_at: askedAt, milestones: {} });
   }
   return Response.json({ entries: [], hasMore: false, page: 0 });
 });
 function page(current) {
   return React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
     key: current, assessmentId, ownerId, current, status: 'running', hosted: true, pdfHref: '/fixture/paper',
     paper: { title: 'Paper with an unspecified baseline' },
   }));
 }
 const view = render(page('breakdown'));
 const threads = within(await screen.findByRole('region', { name: 'Questions from JumpServe' }));
 assert.ok(screen.getByRole('region', { name: 'Annotated paper' }));
 assert.equal(threads.getAllByRole('textbox').length, 2);
 assert.equal(screen.queryByRole('region', { name: 'Paper breakdown' }), null);
 const setup = within(threads.getByRole('region', { name: questions['paper-setup'].prompt }));
 assert.equal(setup.getByRole('link', { name: 'Claim C1' }).getAttribute('href'), '#claim-C1');
 fireEvent.change(setup.getByRole('textbox'), { target: { value: 'The artifact tagged v2.' } });
 await act(async () => fireEvent.keyDown(setup.getByRole('textbox'), { key: 'Enter' }));
 assert.deepEqual(submitted, [{ assessment_id: assessmentId, question_id: 'paper-setup', text: 'The artifact tagged v2.' }]);
 assert.ok(setup.getByText('The artifact tagged v2.'));
 const control = within(threads.getByRole('region', { name: questions['paper-control'].prompt }));
 assert.equal(control.getByRole('textbox').value, '');
 await act(async () => fireEvent.click(control.getByRole('button', { name: 'I can’t provide this' })));
 assert.equal(submitted[1].text, null);
 const breakdown = within(await screen.findByRole('region', { name: 'Paper breakdown' }));
 assert.ok(breakdown.getByText('The paper compares latency on a local path.'));
 assert.equal(breakdown.queryByText('Claims and decision rules'), null);
 assert.equal(breakdown.queryByText('Compare the paired medians.'), null);
 assert.equal(screen.getByRole('button', { name: 'Continue' }).getAttribute('href'),
   `/research-verification/assessment/${assessmentId}/step/3`);
 assert.deepEqual(navigations, []);
 view.rerender(page('implementation'));
 assert.ok(await screen.findByRole('textbox', { name: 'Reply to What trace should the test use?' }));
 assert.equal(screen.queryByText('Which version was evaluated?'), null);
 assert.equal(screen.queryByRole('region', { name: 'Experiment plan' }), null);
 fireEvent.change(screen.getByRole('textbox', { name: 'Reply to What trace should the test use?' }), {
   target: { value: 'Use the public trace listed in the supplement.' },
 });
 await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send reply' })));
 assert.ok(await screen.findByRole('region', { name: 'Experiment plan' }));
 assert.equal(screen.getByRole('button', { name: 'Continue' }).getAttribute('href'),
   `/research-verification/assessment/${assessmentId}/step/4`);
 view.rerender(page('execution'));
 const activity = within(await screen.findByRole('region', { name: 'Experiment activity' }));
 assert.ok(activity.getByText('Waiting for your reply'));
 assert.ok(screen.getByRole('textbox', { name: 'Reply to Can you identify the missing sample?' }));
});

test('Step 2 waits for Continue and shows a compact status instead of worker history', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const at = '2026-12-31T12:00:00Z';
 const approvals = [], destinations = [];
 globalThis.__uploadRouter = { refresh() {}, push: path => destinations.push(path) };
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   const request = new URL(path, window.location.origin);
   if (request.pathname.endsWith('/assessment-wizard')) {
     if (options.method === 'POST') {
       approvals.push(JSON.parse(options.body));
       return Response.json({ status: 'accepted' });
     }
     return Response.json({ state: { answers: {}, overview: { text: 'The paper compares two network paths.', pages: [1] } },
       claims: [{ id: 'C1', page: 1, claim: 'The paths have different delay.', criterion: 'Compare medians.', scope: 'Local paths.' }] });
   }
   if (request.pathname === '/fixture/paper') return new Response(null, { status: 404 });
   assert.equal(request.searchParams.get('action'), 'progress');
   return Response.json({ status: 'awaiting_continue', wizard_step: 2, requested_at: at, started_at: at, milestones: {} });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, current: 'breakdown', status: 'awaiting_continue', hosted: true,
   pdfHref: '/fixture/paper', paper: { title: 'Paper awaiting review' },
 })));
 const approval = await screen.findByRole('button', { name: 'Continue', exact: true });
 assert.ok(screen.getByText('Paper breakdown ready. Worker stopped.'));
 assert.equal(screen.queryByRole('region', { name: 'Assessment progress' }), null);
 assert.equal(screen.queryByRole('region', { name: 'Worker activity history' }), null);
 assert.equal(screen.getByRole('button', { name: 'Step 3: Experiment Steps' }).disabled, true);
 assert.deepEqual(approvals, []);
 await act(async () => fireEvent.click(approval));
 assert.deepEqual(approvals, [{ action: 'continue', assessment_id: assessmentId, step: 2 }]);
 assert.deepEqual(destinations, [`/research-verification/assessment/${assessmentId}/step/3`]);
});

test('a verified PDF has a disabled start and no device handoff when hosted starts are unavailable', () => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, source:{sha256:'c'.repeat(64),byte_count:9276}, status:null, unavailable:true, hosted:false,
 })));
 assert.equal(screen.queryByLabelText('assessment prompt'), null);
 assert.equal(screen.getByRole('button',{name:'Start assessment',exact:true}).disabled, true);
 assert.ok(screen.getByRole('link',{name:'Download source PDF'}));
});

test('a saved experiment dependency starts a private follow-up only at the owner’s request', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const followUpId = '22222222-2222-4222-8222-222222222222';
 const studyData = {title:'Data from the study',guidance:'Upload the measurements or files needed to check the paper’s results.'};
 const { FormData: OriginalFormData, File: OriginalFile } = globalThis;
 globalThis.FormData = window.FormData;
 globalThis.File = window.File;
 t.after(() => { globalThis.FormData = OriginalFormData; globalThis.File = OriginalFile; });
 const sent = [];
 const uploads = [];
 t.mock.method(globalThis, 'fetch', async (url, options) => {
   if (options?.method === 'POST') {
     assert.equal(url,'/research-verification/api/assessment-materials');
     assert.equal(options.headers.Authorization,'Bearer test-access-token');
     const body = JSON.parse(options.body);
     if (body.action === 'upload') {
       uploads.push(body);
       return Response.json({ status: 'verified' });
     }
     sent.push(body);
     return sent.length === 1 ? Response.json({error:'Try starting the follow-up again.'},{status:503}) :
       Response.json({status:'queued'},{status:202});
   }
   if (String(url).includes('action=progress')) {
     return Response.json({status:'completed',requested_at:'2026-12-15T12:00:00Z',milestones:{},needs_inputs:true});
   }
   return Response.json({ entries: [], hasMore: false, page: 0 });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(AssessmentInputChat, {
   assessmentId, ownerId, canProvide: true, followUpId, claims: [
     {id:'C1',claim:'About 80% of sampled page loads have absolute relative PLT error below 0.25.',
       summary:'The load times for the original websites are missing.', ...studyData},
     {id:'C2',claim:'The emulator matches each transaction phase.', ...studyData},
   ],
 })));
 const inputs = within(screen.getByRole('region', {name:'Waiting for required inputs'}));
 const conversation = within(inputs.getByRole('log',{name:'Conversation with JumpServe'}));
 assert.ok(conversation.getByText('JumpServe'));
 assert.equal(inputs.getAllByText(studyData.title).length, 1);
 assert.ok(inputs.getByText(studyData.guidance));
 assert.ok(inputs.getByText('The load times for the original websites are missing.'));
 assert.equal(inputs.queryByText('Technical details'),null);
 assert.equal(inputs.queryByText(/absolute relative PLT error/),null);
 assert.equal(screen.getByRole('link', {name:'View follow-up assessment'}).getAttribute('href'),
   `/research-verification/assessment/${followUpId}/step/1`);
 const form = inputs.getByRole('form',{name:'Reply to JumpServe'});
 const composer = within(form);
 assert.equal(composer.queryByText('Add a code link'),null);
 assert.equal(composer.queryByText(/Follow-up options/),null);
 const send = composer.getByRole('button',{name:'Send reply'});
 await act(async () => fireEvent.click(send));
 assert.equal(composer.getByRole('alert').textContent,'Write a reply or attach a file.');
 assert.equal(sent.length,0);
 const observations = new TextEncoder().encode('day,ms\n1,20');
 const supportingFile = new File([observations],'observations.csv');
 supportingFile.arrayBuffer = async () => observations.buffer;
 const chooseFile = () => fireEvent.change(composer.getByLabelText('Supporting file'),{target:{files:[supportingFile]}});
 chooseFile();
 assert.ok(composer.getByText('observations.csv'));
 fireEvent.click(composer.getByRole('button',{name:'Remove attachment'}));
 assert.equal(composer.queryByText('observations.csv'),null);
 const note = 'Use the same page version for both measurements.';
 const replyInput = composer.getByRole('textbox',{name:'Your reply'});
 fireEvent.change(replyInput,{target:{value:'Start the follow-up assessment'}});
 await act(async () => fireEvent.click(send));
 assert.equal(composer.getByRole('alert').textContent,'Send a note or attach a file before starting the follow-up.');
 assert.equal(sent.length,0);
 chooseFile();
 await act(async () => fireEvent.click(send));
 assert.ok(conversation.getByText('observations.csv'));
 fireEvent.change(replyInput,{target:{value:note}});
 await act(async () => {
   assert.equal(fireEvent.keyDown(replyInput,{key:'Enter',shiftKey:true}),true);
   assert.equal(fireEvent.keyDown(replyInput,{key:'Enter',isComposing:true}),true);
 });
 assert.equal(conversation.queryByText(note),null);
 await act(async () => {
   assert.equal(fireEvent.keyDown(replyInput,{key:'Enter'}),false);
 });
 assert.ok(conversation.getByText(note));
 assert.equal(replyInput.value,'');
 const otherReplies = ['Start a follow-up?', 'Do not start a follow-up.', 'The paper says “start the follow-up assessment”.'];
 for (const message of otherReplies) {
   fireEvent.change(replyInput,{target:{value:message}});
   await act(async () => fireEvent.click(send));
   assert.ok(conversation.getByText(message));
 }
 assert.equal(uploads.length,0);
 assert.equal(sent.length,0);
 const command = 'Please start the follow-up assessment.';
 fireEvent.change(replyInput,{target:{value:command}});
 await act(async () => fireEvent.keyDown(replyInput,{key:'Enter'}));
 assert.equal((await composer.findByRole('alert')).textContent,'Try starting the follow-up again.');
 assert.equal(sent.length,1);
 assert.equal(uploads.length,1);
 await act(async () => fireEvent.click(composer.getByRole('button',{name:'Start the follow-up assessment'})));
 assert.ok(await conversation.findByText('I started a private follow-up assessment with your inputs.'));
 assert.equal(sent.length,2);
 assert.equal(uploads.length,2);
 assert.deepEqual(uploads[0],uploads[1]);
 assert.deepEqual(sent[0],sent[1]);
 assert.equal(sent[0].action,'start');
 assert.equal(sent[0].source_id,assessmentId);
 assert.deepEqual(sent[0].claim_ids,['C1','C2']);
 assert.equal(sent[0].clarification,[note,...otherReplies].join('\n\n'));
 assert.deepEqual(sent[0].file,uploads[0].file);
 assert.equal(sent[0].file.name,'observations.csv');
 assert.equal(sent[0].visibility,'private');
 assert.ok(conversation.getByText(note));
 const expectedPath = `/research-verification/assessment/${sent[0].assessment_id}/step/1`;
 assert.equal(inputs.getByRole('link',{name:'View follow-up assessment'}).getAttribute('href'),expectedPath);
 assert.equal((await screen.findByRole('link',{name:'Reply to JumpServe'})).getAttribute('href'),
   `/research-verification/assessment/${sent[0].assessment_id}/step/4`);
});

test('a public viewer sees live milestones and opens the completed assessment without uploader controls', async t => {
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const at = new Date(Date.now() - 6 * 60_000).toISOString();
 const viewerId = globalThis.__uploadPreferences.userId;
 let next = { status: 'running', requested_at: at, started_at: at, finished_at: null, milestones: { generating: at } };
 let poll;
 let refreshes = 0;
 globalThis.__uploadRouter = { refresh: () => { refreshes++; } };
 const schedule = window.setTimeout.bind(window);
 t.mock.method(window, 'setTimeout', (fn, delay) => {
   if (delay === 5000) { poll = fn; return -1; }
   return schedule(fn, delay);
 });
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   assert.equal(path, `/research-verification/api/assessment-source?action=progress&assessment_id=${assessmentId}&scope=public`);
   assert.equal(options.headers.Authorization, 'Bearer test-access-token');
   return Response.json(next);
 });
 render(React.createElement(PublicUploadedAssessmentProgress, {
   assessmentId, viewerId, initialProgress: { ...next, status: 'queued', started_at: null, milestones: {} }, title: 'Public networking paper',
 }));
 assert.ok(screen.getByRole('heading', { name: 'Public networking paper' }));
 const stage = screen.getByRole('heading', { name: 'Current stage' }).parentElement;
 assert.ok(within(stage).getByText('Queued for a worker'));
 assert.ok(await screen.findByText('Worker assignment is taking longer than usual. Your assessment is still in the queue.'));
 assert.equal(screen.queryByRole('complementary', { name: 'Worker heartbeat' }), null);
 assert.equal(screen.queryByRole('link', { name: 'Download source PDF' }), null);
 assert.equal(screen.queryByRole('button', { name: 'Start assessment' }), null);
 await act(async () => poll());
 assert.ok(within(stage).getByText('Running the Generator'));
 assert.equal(screen.queryByText(/Worker assignment is taking longer/), null);
 assert.ok(screen.getByRole('complementary', { name: 'Worker heartbeat' }));
 next = { ...next, status: 'completed', finished_at: at };
 await act(async () => poll());
 assert.ok(screen.getByText('Assessment complete.'));
 assert.equal(screen.queryByRole('complementary', { name: 'Worker heartbeat' }), null);
 assert.equal(refreshes, 1);
});

test('an already verified PDF can start on the hosted queue from Step 1', async t => {
 const OriginalFormData = globalThis.FormData;
 globalThis.FormData = window.FormData;
 t.after(() => { globalThis.FormData = OriginalFormData; });
 const assessmentId = '11111111-1111-4111-8111-111111111111';
 const ownerId = globalThis.__uploadPreferences.userId;
 const source = { sha256: 'c'.repeat(64), byte_count: 9276 };
 globalThis.__uploadRouter = { refresh() {} };
 const starts = [];
 t.mock.method(globalThis, 'fetch', async (path, options) => {
   if (options.method === 'POST') {
     starts.push(JSON.parse(options.body));
     return Response.json({ status: 'queued' });
   }
   const action = new URL(path, window.location.origin).searchParams.get('action');
   if (action === 'title') return Response.json({ title: 'Previously uploaded paper' });
   if (action === 'worker-history') return Response.json({ page: 0, entries: [], hasMore: false });
   return Response.json({ status: 'queued', requested_at: new Date().toISOString(), milestones: {} });
 });
 render(React.createElement(PaperUploadsProvider, {}, React.createElement(UploadedAssessmentProgress, {
   assessmentId, ownerId, source, status: null, hosted: true,
 })));
 fireEvent.click(screen.getByRole('radio', { name: /^Private/ }));
 await click('Start assessment');
 assert.deepEqual(starts, [{ action: 'start', assessment_id: assessmentId, ...source, visibility: 'private', max_experiment_minutes: 60 }]);
 assert.ok(await screen.findByRole('heading', { name: 'Step 2 · Paper Breakdown' }));
 assert.equal(screen.queryByLabelText('assessment prompt'), null);
});
