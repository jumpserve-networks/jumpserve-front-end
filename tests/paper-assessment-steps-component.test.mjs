import './support/dom.mjs';
import assert from 'node:assert/strict';
import {afterEach,test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {act,cleanup,fireEvent,render,screen,within} from '@testing-library/react';
globalThis.__assessmentStepsReact=React;
const hook=registerHooks({resolve(specifier,context,next){
 if(specifier==='next/link')return{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export default function Link({prefetch,scroll,...props}){return globalThis.__assessmentStepsReact.createElement("a",props);}')} ;
 if(specifier==='next/navigation')return{shortCircuit:true,url:'data:text/javascript,export const usePathname=()=>"/research-verification/new-assessment";export const useSearchParams=()=>new URLSearchParams();export const useRouter=()=>({push(){}});'};
 if(specifier==='@/app/components/user-preferences')return{shortCircuit:true,url:'data:text/javascript,export const useUserPreferences=()=>globalThis.__claimChatUser??null;'};
 if(specifier==='@/lib/browser-auth')return{shortCircuit:true,url:'data:text/javascript,export const requireAccessToken=async()=>"claim-chat-fixture";'};
 return next(specifier,context);
}});
const {PaperAssessmentSteps}=await import('../app/components/research-workflow/paper-assessment-steps.tsx');
const {SkillAssessment}=await import('../app/components/research-workflow/skill-assessment.tsx');
const {SharedLocalPaperAssessment}=await import('../app/components/research-workflow/shared-local-paper-assessment.tsx');
await import('../app/components/chat-panel.tsx');
hook.deregister();
afterEach(cleanup);

function checkDisclosure(summary) {
 const details=summary.parentElement;
 assert.equal(details.tagName,'DETAILS');
 const wasOpen=details.open;
 fireEvent.click(summary);
 assert.equal(details.open,!wasOpen);
 fireEvent.click(summary);
 assert.equal(details.open,wasOpen);
}

function mockSourcePdf(t, chatRequest) {
 const destroy=t.mock.fn(async()=>{});
 globalThis.__assessmentFigurePdf={
   numPages:4,
   loadingTask:{destroy},
   async getPage(page){
     assert.ok(page>=1 && page<=4);
     return {
       getViewport:({scale})=>({width:600*scale,height:800*scale}),
       render(){return{promise:Promise.resolve(),cancel(){}};},
     };
   },
 };
 const pdfModule=registerHooks({resolve(specifier,context,next){
   if(specifier==='unpdf') return{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(
     'export function registerImageDecoders() {} export async function getDocumentProxy() {return globalThis.__assessmentFigurePdf;}')};
   return next(specifier,context);
 }});
 t.after(()=>{pdfModule.deregister();delete globalThis.__assessmentFigurePdf;});
 const download=t.mock.method(globalThis,'fetch',async (path, options)=>{
   if(chatRequest && path==='/research-verification/api/assessment-chat') return chatRequest(path, options);
   assert.equal(path,'/research-verification/assessment/fixture/paper');
   return new Response(new Uint8Array([37,80,68,70]));
 });
 return { destroy, download };
}

test('upload starts at step one with five stages visible and later stages disabled',()=>{
 const selected=[];render(React.createElement(PaperAssessmentSteps,{}));
 const upload=screen.getByRole('button',{name:'Step 1: Paper Upload'});assert.equal(upload.getAttribute('href'),'/research-verification/new-assessment');assert.equal(upload.getAttribute('aria-current'),'step');
 assert.equal(within(screen.getByRole('navigation',{name:'Assessment steps'})).getAllByRole('listitem').length,5);
 for(const name of ['Step 2: Paper Breakdown','Step 3: Experiment Steps','Step 4: Experiment Setup','Step 5: Experiment Results']){const button=screen.getByRole('button',{name});assert.equal(button.disabled,true);fireEvent.click(button);}
 assert.equal(screen.queryByText('Chat with AI'),null);
 assert.deepEqual(selected,[]);
});
test('a ready plan can navigate to step four or return to step one',()=>{
 const selected=[];render(React.createElement(PaperAssessmentSteps,{current:'implementation',assessment:true,implementation:true,execution:true,onStep:step=>selected.push(step)}));
 assert.equal(screen.getByRole('button',{name:'Step 3: Experiment Steps'}).getAttribute('aria-current'),'step');fireEvent.click(screen.getByRole('button',{name:'Step 4: Experiment Setup'}));assert.deepEqual(selected,['execution']);
 fireEvent.click(screen.getByRole('button',{name:'Step 1: Paper Upload'}));
 assert.deepEqual(selected,['execution','upload']);
});

test('legacy JumpServe bundles show their saved claims, methods and excerpts in the wizard',()=>{
 const assessmentId='fixture';
 const path='/research-verification/assessment/'+assessmentId;
 const bundle={
   paper:{title:'Legacy assessment',authors:[],domain:'Networking',sha256:'a'.repeat(64),byte_count:20},
   summary:'A retained assessment.',
   claims:[{id:'C1',page:2,claim:'One recorded claim.',criterion:'Compare matched conditions.',outcome:'untested',finding:'Execution was outside scope.'}],
   methods:[{title:'Legacy method',procedure:'Use a quiet local environment.',commands:'printf 0'}],
   runs:[],limitations:['Fixture limitation.'],
 };
 const view=render(React.createElement(SkillAssessment,{bundle,assessmentId,current:'breakdown',query:{}}));
 const chatTrigger = () => screen.getByRole('button',{name:'Chat with AI'});
 assert.equal(chatTrigger().getAttribute('aria-haspopup'),'dialog');
 assert.equal(screen.queryByText('Claims and decision rules'),null);
 assert.equal(screen.queryByText('One recorded claim.'),null);
 const steps = screen.getByRole('navigation',{name:'Assessment steps'});
 assert.equal(steps.nextElementSibling,screen.getByRole('heading',{name:'Legacy assessment'}).closest('header'));
 const stepLinks = within(steps).getAllByRole('button');
 assert.deepEqual(stepLinks.map(link=>link.getAttribute('href')),[1,2,3,4,5].map(step=>`${path}/step/${step}`));
 const stepThree=screen.getByRole('button',{name:'Step 3: Experiment Steps'});
 assert.equal(stepThree.getAttribute('href'),`${path}/step/3`);
 view.rerender(React.createElement(SkillAssessment,{bundle,assessmentId,current:'implementation',query:{}}));
 assert.equal(chatTrigger().getAttribute('aria-haspopup'),'dialog');
 assert.ok(screen.getByText('Use a quiet local environment.'));
 checkDisclosure(screen.getByText('Experiment methods',{selector:'summary'}));
 checkDisclosure(screen.getByText('Legacy method',{selector:'summary'}));
 assert.equal(screen.getByRole('button',{name:'Step 3: Experiment Steps'}).getAttribute('aria-current'),'step');
 view.rerender(React.createElement(SkillAssessment,{bundle,assessmentId,current:'execution',query:{}}));
 assert.equal(chatTrigger().getAttribute('aria-haspopup'),'dialog');
 assert.ok(screen.getByText('printf 0'));
 checkDisclosure(screen.getByText('Legacy method',{selector:'summary'}));
 assert.equal(screen.queryByText('Execution was outside scope.'),null);
 assert.equal(screen.queryByText(bundle.summary),null);
 assert.equal(screen.getByRole('button',{name:'Step 5: Experiment Results'}).getAttribute('href'),`${path}/step/5`);
 view.rerender(React.createElement(SkillAssessment,{bundle,assessmentId,current:'results',query:{}}));
 assert.equal(chatTrigger().getAttribute('aria-haspopup'),'dialog');
 const overview=within(screen.getByRole('region',{name:'Reproducibility summary'}));
 assert.ok(overview.getByText('All recorded claims remain untested.'));
 const details=within(screen.getByRole('region',{name:'Limitations and discrepancies'}));
 const untested=details.getByText('1 untested claim',{selector:'summary'});
 fireEvent.click(untested);
 assert.equal(untested.parentElement.open,true);
 const claim=within(details.getByRole('region',{name:'One recorded claim.'}));
 assert.equal(claim.getByRole('listitem').textContent,'Execution was outside scope.');
 const limitations=details.getByText('Assessment-wide limitations · 1');
 fireEvent.click(limitations);
 assert.equal(limitations.parentElement.open,true);
 assert.ok(within(limitations.parentElement).getByText('Fixture limitation.'));
 assert.equal(within(screen.getByRole('navigation',{name:'Assessment steps'})).getAllByRole('listitem').length,5);
 assert.equal(screen.getByRole('button',{name:'Step 5: Experiment Results'}).getAttribute('aria-current'),'step');
 assert.equal(screen.queryByText('printf 0'),null);
 assert.ok(screen.getByText(bundle.summary));
 assert.equal(screen.getByRole('region',{name:'Limitations and discrepancies'}).nextElementSibling,null);
 assert.equal(screen.queryByRole('region',{name:'Experiment measurements'}),null);
 assert.ok(screen.getByText('Fixture limitation.'));
});

test('Step 2 opens a linked claim in the annotated paper', async t => {
 mockSourcePdf(t);
 const url = window.location.href;
 t.after(() => window.history.replaceState(null, '', url));
 window.history.replaceState(null, '', '#claim-C2');
 const bundle = {
   paper: { title: 'Annotated breakdown', authors: [], domain: 'Networking', pdf_copy: true },
   claims: [
     { id: 'C1', page: 2, claim: 'The baseline reduces delay.', criterion: 'Compare delays.', outcome: 'untested' },
     { id: 'C2', page: 4, claim: 'The second test uses another route.', criterion: 'Compare the observed routes.', outcome: 'untested' },
   ],
 };
 render(React.createElement(SkillAssessment, { bundle, assessmentId: 'fixture', current: 'breakdown', query: {} }));
 const paper = within(screen.getByRole('region', { name: 'Annotated paper' }));
 assert.ok(await paper.findByRole('img', { name: 'Source paper, PDF page 4' }));
 assert.ok(paper.getByRole('heading', { name: 'Claim C2 · PDF page 4' }));
 assert.ok(paper.getByText('Compare the observed routes.'));
 assert.equal(screen.queryByText('Claims and decision rules'), null);
 await act(async () => {
   window.history.replaceState(null, '', '#pdf-claim-C1');
   window.dispatchEvent(new window.Event('hashchange'));
 });
 assert.ok(await paper.findByRole('img', { name: 'Source paper, PDF page 2' }));
 assert.ok(paper.getByRole('heading', { name: 'Claim C1 · PDF page 2' }));
});

test('Step 2 claim buttons open the shared drawer and prefill editable questions without sending them', async t => {
 globalThis.__claimChatUser = { userId: 'fixture-owner' };
 const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
 Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value() {} });
 t.after(() => {
   delete globalThis.__claimChatUser;
   if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll);
   else delete HTMLElement.prototype.scrollIntoView;
 });
 const send = t.mock.fn(async (_path, options) => {
   assert.equal(options.method, 'POST');
   assert.equal(options.headers.Authorization, 'Bearer claim-chat-fixture');
   return Response.json({ response: 'Explanation of the saved claim.' });
 });
 mockSourcePdf(t, send);
 const bundle = {
   paper: { title: 'Claims and evidence', authors: [], pdf_copy: true },
   claims: [
     { id: 'C1', page: 1, claim: 'Pipelining reduces delay.', criterion: 'Compare paired delays.', outcome: 'untested' },
     { id: 'C2', page: 2, claim: 'The result holds across placements.', criterion: 'Compare both placements.', outcome: 'untested' },
   ],
 };
 render(React.createElement(SkillAssessment, { bundle, assessmentId: 'fixture', current: 'breakdown', query: {} }));
 fireEvent.click(await screen.findByRole('button', { name: 'Ask AI about claim C2' }));
 const dialog = await screen.findByRole('dialog', { name: 'Chat with AI' });
 assert.equal(dialog.getAttribute('data-side'), 'right');
 const chat = within(dialog);
 const input = await chat.findByRole('textbox', { name: 'Chat message' });
 assert.match(input.value, /claim C2 on PDF page 2.*\n\nClaim: The result holds across placements\./s);
 assert.equal(send.mock.callCount(), 0);
 fireEvent.change(input, { target: { value: 'What supports this claim?' } });
 await act(async () => fireEvent.click(chat.getByRole('button', { name: 'Send message' })));
 assert.deepEqual(JSON.parse(send.mock.calls[0].arguments[1].body), { assessment_id: 'fixture', step: 'breakdown',
   claim_id: 'C2', messages: [{ role: 'user', content: 'What supports this claim?' }] });
 fireEvent.click(chat.getByRole('button', { name: 'Close' }));
 fireEvent.click(await screen.findByRole('button', { name: 'Ask AI about claim C1' }));
 assert.match((await chat.findByRole('textbox', { name: 'Chat message' })).value, /Pipelining reduces delay/);
 assert.ok(chat.getByText('Explanation of the saved claim.'));
 assert.equal(send.mock.callCount(), 1);
});

test('Step 5 displays the annotated PDF automatically and browses all saved outcomes',async t=>{
 const {download,destroy}=mockSourcePdf(t);
 const claims=[
   {id:'C1',page:2,outcome:'reproduced',claim:'The baseline transfer improves.',finding:'Matched the saved baseline.'},
   {id:'C2',page:4,outcome:'discrepant',claim:'The last placement is faster.',finding:'The live comparison differed.'},
   {id:'C3',page:2,outcome:'inconclusive',claim:'A short burst improves throughput.',finding:'Too few samples qualified.'},
   {id:'C4',page:1,outcome:'untested',claim:'The initial route remains stable.',finding:'The route was outside the test window.'},
   {id:'C5',page:99,outcome:'untested',claim:'A missing appendix reports the control.',finding:'The source page is missing.'},
 ].map(claim=>({...claim,criterion:'Compare matched settings.'}));
 const bundle={
   paper:{title:'Annotated paper fixture',authors:[],domain:'Networking',pdf_copy:true,
     figures:[{id:'baseline-figure',label:'Figure 1',page:2,crop:[0.1,0.2,0.6,0.7]}]},summary:'Recorded assessment outcomes.',
   methods:[],claims,limitations:['One control was unavailable.'],
   runs:[{id:'baseline',configuration:'Matched settings',started_at:'2026-11-20T00:00:00Z',artifact_sha256:'a'.repeat(64),
     measurements:[{claim_id:'C1',metric:'Time',units:'ms',observed_value:5,paper_value:5,paper_figure_id:'baseline-figure'}]}],
 };
 const props={bundle,assessmentId:'fixture',current:'results',query:{}};
 const view=render(React.createElement(SkillAssessment,props));
 const section=screen.getByRole('region',{name:'Annotated paper'});
 const summary=screen.getByRole('region',{name:'Reproducibility summary'});
 const limitations=screen.getByRole('region',{name:'Limitations and discrepancies'});
 assert.equal(summary.nextElementSibling,section);
 assert.equal(section.nextElementSibling,limitations);
 assert.equal(limitations.nextElementSibling,null);
 assert.equal(screen.queryByRole('region',{name:'Experiment measurements'}),null);
 const viewer=within(section);
 assert.equal(viewer.queryByRole('button',{name:/Ask AI about claim/}),null);
 assert.ok(await viewer.findByRole('img',{name:'Source paper, PDF page 1'}));
 assert.equal(viewer.queryByRole('button',{name:/^(Open|Close) annotated paper$/i}),null);
 const pageOne=within(viewer.getByRole('region',{name:'Annotations on PDF page 1'}));
 assert.ok(pageOne.getByRole('button',{name:'C4 · Untested'}));
 assert.equal(viewer.getByRole('button',{name:'Previous page'}).disabled,true);
 fireEvent.click(viewer.getByRole('button',{name:'Next page'}));
 assert.ok(await viewer.findByRole('img',{name:'Source paper, PDF page 2'}));
 const pageTwo=within(viewer.getByRole('region',{name:'Annotations on PDF page 2'}));
 fireEvent.click(pageTwo.getByRole('button',{name:'C1 · Reproduced'}));
 const sidebar=within(viewer.getByRole('complementary',{name:'Claim annotations'}));
 assert.ok(sidebar.getByText('Matched the saved baseline.'));
 assert.equal(within(sidebar.getByRole('list',{name:'Run evidence'})).getByRole('listitem').textContent,'Run baseline');
 assert.equal(sidebar.queryByRole('link',{name:'Run baseline'}),null);
 fireEvent.click(pageTwo.getByRole('button',{name:'C3 · Inconclusive'}));
 assert.ok(sidebar.getByText('Too few samples qualified.'));
 fireEvent.click(viewer.getByRole('button',{name:'Zoom in'}));
 assert.equal(viewer.getByRole('button',{name:'Fit width'}).getAttribute('aria-pressed'),'true');

 const filter=sidebar.getByRole('combobox',{name:'Filter claims by outcome'});
 async function chooseOutcome(outcome){
   await act(async()=>{fireEvent.click(filter);});
   await act(async()=>{
     const option=screen.getByRole('option',{name:outcome,exact:true});
     fireEvent.pointerDown(option,{pointerType:'mouse',button:0});
     fireEvent.click(option);
   });
 }
 await chooseOutcome('Discrepant');
 assert.ok(pageTwo.getByText('No matching annotations on this page.'));
 fireEvent.click(sidebar.getByRole('button',{name:/The last placement is faster/}));
 assert.ok(await viewer.findByRole('img',{name:'Source paper, PDF page 4'}));
 assert.ok(sidebar.getByText('The live comparison differed.'));
 assert.equal(viewer.getByRole('button',{name:'Next page'}).disabled,true);
 const pageInput=viewer.getByRole('spinbutton',{name:'Go to PDF page'});
 fireEvent.change(pageInput,{target:{value:'1'}});
 fireEvent.submit(pageInput.closest('form'));
 assert.ok(await viewer.findByRole('img',{name:'Source paper, PDF page 1'}));

 await chooseOutcome('Untested');
 fireEvent.click(sidebar.getByRole('button',{name:/A missing appendix reports the control/}));
 assert.ok(sidebar.getByText('The recorded page is outside this PDF.'));
 assert.ok(viewer.getByRole('img',{name:'Source paper, PDF page 1'}));
 assert.equal(download.mock.callCount(),1);
 view.rerender(React.createElement(SkillAssessment,{...props,pdfReady:false}));
 assert.equal(screen.queryByRole('region',{name:'Annotated paper'}),null);
 assert.equal(summary.nextElementSibling,limitations);
 assert.equal(destroy.mock.callCount(),1);
});

test('the wizard keeps setup details on earlier steps and summarizes attributable results on Step 5',()=>{
 const assessmentId='fixture';
 const bundle={
   paper:{title:'Assessment outline',authors:[],domain:'Networking'},
   summary:'Recorded observations.',
   wizard:{
     breakdown:[
       {section:'access',title:'Local shell',description:'Open a local shell.',pages:[1]},
       {section:'experiment',id:'testbed',title:'Paper testbed',description:'Use the topology in the paper.',pages:[2]},
       {section:'experiment',parent_id:'testbed',title:'Calibrate the topology',description:'Check the control links.',pages:[2]},
       {section:'data',title:'Reported counters',description:'The paper reports event counts.',pages:[3]},
       {section:'validate',title:'Match the controls',description:'Check the baseline.',pages:[4]},
     ],
     experiments:[
       {id:'baseline',title:'Baseline',claim_ids:['shared','baseline'],prerequisites:['Use a quiet testbed.'],scripts:[{path:'capture.sh',content:'printf 0'}],steps:[
         {title:'Capture counters',instructions:'Record the baseline counters.',commands:'printf 0'},
         {title:'Review logs',instructions:'Check each record.'},
       ]},
       {id:'follow-up',title:'Follow-up',claim_ids:['shared'],prerequisites:[],steps:[
         {title:'Repeat the measurement',instructions:'Record the follow-up counters.',commands:'printf 1'},
       ]},
       {title:'Unrun experiment',claim_ids:['pending'],prerequisites:[],steps:[
         {title:'Set up the condition',instructions:'Prepare the final condition.'},
       ]},
       {title:'Unassigned comparison',claim_ids:['shared'],prerequisites:[],steps:[
         {title:'Collect measurements',instructions:'Record the shared metric.'},
       ]},
     ],
   },
   claims:[
     {id:'shared',outcome:'inconclusive',finding:'The shared claim remains inconclusive.'},
     {id:'baseline',outcome:'reproduced',finding:'The baseline claim matched.'},
     {id:'pending',outcome:'untested',finding:'This claim was untested.'},
   ],
   methods:[],
   runs:[
     {id:'explicit',experiment_id:'follow-up',measurements:[{claim_id:'shared',metric:'Counter',units:'count',paper_value:null,observed_value:1}]},
     {id:'unique',measurements:[{claim_id:'baseline',metric:'Counter',units:'count',paper_value:0,observed_value:0}]},
     {id:'ambiguous',measurements:[{claim_id:'shared',metric:'Counter',units:'count',paper_value:2,observed_value:2}]},
   ].map(run=>({...run,configuration:'Fixture',started_at:'2026-11-20T00:00:00Z',artifact_sha256:'a'.repeat(64)})),
   limitations:[],
 };
 const page=step=>React.createElement(SkillAssessment,{bundle,assessmentId,current:step,query:{}});
 const view=render(page('breakdown'));
 const experiment=name=>within(screen.getByRole('region',{name}));
 function checkOutline() {
   for (const [sectionTitle, subsectionTitles] of [
     ['1. Access',['Local shell']],
     ['2. Experiment',['Paper testbed','Calibrate the topology','Baseline','Capture counters']],
     ['3. Data',['Reported counters']],
     ['4. Validate',['Match the controls']],
   ]) {
     const summary=screen.getByText(sectionTitle,{exact:true,selector:'summary'});
     const section=summary.parentElement;
     checkDisclosure(summary);
     const wasOpen=section.open;
     if (!wasOpen) fireEvent.click(summary);
     for (const title of subsectionTitles) checkDisclosure(within(section).getByText(title,{exact:true,selector:'summary'}));
     if (!wasOpen) fireEvent.click(summary);
   }
 }
 function checkNoOutline() {
   for (const title of ['1. Access','2. Experiment','3. Data','4. Validate','Paper testbed']) {
     assert.equal(screen.queryByText(title,{exact:true,selector:'summary'}),null);
   }
 }
 checkNoOutline();
 assert.equal(screen.queryByRole('heading',{name:'Paper Breakdown'}),null);
 assert.equal(screen.getByRole('button',{name:'Continue',exact:true}).getAttribute('href'),'/research-verification/assessment/fixture/step/3');

 view.rerender(page('implementation'));
 checkOutline();
 let baseline=experiment('2.2 Baseline');
 const capture=()=>within(baseline.getByText('Capture counters',{exact:true}).closest('li'));
 assert.ok(capture().getByText('Record the baseline counters.'));
 assert.equal(capture().queryByText('printf 0'),null);
 assert.ok(screen.getByText('3. Data'));

 view.rerender(page('execution'));
 checkOutline();
 baseline=experiment('2.2 Baseline');
 assert.ok(capture().getByText('Record the baseline counters.'));
 assert.equal(capture().getByLabelText('Commands for step 2.2.1').textContent,'printf 0');
 checkDisclosure(baseline.getByText('Prerequisites',{selector:'summary'}));
 checkDisclosure(baseline.getByText('Experiment scripts',{selector:'summary'}));
 assert.ok(baseline.getByText('No commands were recorded for this step.'));
 assert.equal(screen.queryByRole('table'),null);

 view.rerender(page('results'));
 checkNoOutline();
 const overview=within(screen.getByRole('region',{name:'Reproducibility summary'}));
 assert.ok(overview.getByText('The assessment reproduced some of the recorded claims.'));
 assert.ok(overview.getByText('3 measurement runs recorded across 2 claims.'));
 const measured=within(overview.getByRole('region',{name:'Experiments that ran'}));
 for (const title of ['Baseline','Follow-up','Run ambiguous']) assert.ok(measured.getByText(title));
 assert.equal(measured.queryByRole('link'),null);
 const details=within(screen.getByRole('region',{name:'Limitations and discrepancies'}));
 const reason=details.getByText('1 inconclusive claim',{selector:'summary'});
 assert.equal(overview.getByRole('link',{name:'1 inconclusive claim'}).hash,`#${reason.nextElementSibling.id}`);
 assert.equal(reason.parentElement.open,false);
 fireEvent.click(reason);
 assert.equal(reason.parentElement.open,true);
 const discussion=within(details.getByRole('region',{name:'shared'}));
 assert.deepEqual(discussion.getAllByRole('listitem').map(item=>item.textContent),[
   'Baseline. No measurements saved for this claim.',
   'Follow-up. No paper numbers were saved for comparison.',
   'Unassigned comparison. No measurements saved for this claim.',
   'Run ambiguous. Measured 2 versus 2 in the paper.',
 ]);
 const finding=discussion.getByText('Read the full finding',{selector:'summary'});
 assert.equal(finding.parentElement.open,false);
 fireEvent.click(finding);
 assert.ok(discussion.getByText('The shared claim remains inconclusive.'));
 assert.equal(discussion.queryByRole('link',{name:/^Follow-up\./}),null);
 const unrunSummary=within(overview.getByRole('region',{name:"Experiments that didn't run"}));
 assert.ok(unrunSummary.getByText('Unrun experiment'));
 assert.ok(unrunSummary.getByText('No reason was recorded.'));
 assert.equal(unrunSummary.queryByText('Unassigned comparison'),null);
 assert.ok(overview.getByText('The baseline claim matched.'));
 assert.equal(screen.getByRole('region',{name:'Limitations and discrepancies'}).nextElementSibling,null);
});

test('reproducibility summary distinguishes no recorded verdicts from reproduction within tested conditions',()=>{
 const assessmentId='fixture';
 const bundle={
   paper:{title:'Recorded scope',authors:[],domain:'Networking'},
   summary:'Fixture summary.',
   claims:[], methods:[], runs:[], limitations:[],
 };
 const page=value=>React.createElement(SkillAssessment,{bundle:value,assessmentId,current:'results',query:{}});
 const view=render(page(bundle));
 assert.ok(screen.getByText('The saved assessment has no recorded claim outcomes.'));
 assert.equal(screen.queryByText('Limitations and discrepancies'),null);
 view.rerender(page({...bundle,claims:[{id:'c1',outcome:'reproduced',finding:'The comparison matched.'}],
   runs:[{id:'r1',configuration:'Matched pair',started_at:'2026-11-20T00:00:00Z',artifact_sha256:'a'.repeat(64),
     measurements:[{claim_id:'c1',metric:'Count',units:'count',paper_value:0,observed_value:0}]}]}));
 assert.ok(screen.getByText('All recorded claims were reproduced under the tested conditions.'));
 assert.equal(screen.queryByText('Limitations and discrepancies'),null);
});

test('assessment-wide limitations surface short next steps and retain the full notes on demand',()=>{
 const original='Only a small test ran. The network topology was unavailable; obtain the author artifacts before rebuilding the testbed.';
 const longNote='The timing differences between the published measurements and the measurements in this assessment leave several possible explanations open across the tested environments.';
 const bundle={
   paper:{title:'Recorded limitations',authors:[],domain:'Networking'},
   summary:'Recorded observations.',claims:[],methods:[],runs:[],limitations:[original,longNote],
 };
 const page=value=>React.createElement(SkillAssessment,{bundle:value,assessmentId:'fixture',current:'results',query:{}});
 const view=render(page(bundle));
 const section=()=>screen.getByText(/^Assessment-wide limitations/,{selector:'summary'}).parentElement;
 fireEvent.click(section().querySelector('summary'));
 assert.deepEqual(within(section()).getAllByRole('listitem').map(item=>item.textContent),[
   'The network layout was unavailable.',
   'Get the files from the authors before rebuilding the test setup.',
 ]);
 const notes=within(section()).getByText('Read the original limitation notes',{selector:'summary'});
 assert.equal(notes.parentElement.open,false);
 fireEvent.click(notes);
 assert.ok(within(notes.parentElement).getByText(original));
 assert.ok(within(notes.parentElement).getByText(longNote));

 const authored='Ask the authors for their test settings, then repeat the comparison.';
 view.rerender(page({...bundle,limitation_summaries:[authored]}));
 assert.deepEqual(within(section()).getAllByRole('listitem').map(item=>item.textContent),[authored]);
 assert.ok(within(section()).getByText('Read the original limitation notes',{selector:'summary'}));
});

test('Step 5 starts with a concise summary of measured work and unresolved claims',()=>{
 const short='The guest recorded two matched comparisons.';
 const full=short+' '+ 'The complete report describes the scope of each comparison. '.repeat(10).trim();
 const bundle={
   paper:{title:'Scoped measurements',authors:[],domain:'Networking'},
   summary:full,
   claims:[
     {id:'paired',claim:'The paired arms have the same throughput.',outcome:'discrepant',finding:'Throughput differed.',execution_time_ms:95_000},
     {id:'partial',claim:'The effect holds across all workloads.',outcome:'inconclusive',
       finding:'Only one workload was measured. A complete comparison requires the second workload.'},
     {id:'wan',claim:'The effect holds on all original routes.',outcome:'untested',finding:'The original routes were unavailable.'},
   ],
   methods:[],limitations:[],
   wizard:{breakdown:[],experiments:[{id:'guest',title:'Guest comparison',claim_ids:['paired','partial'],execution_time_ms:95_000,
     claim_evidence:[{claim_id:'paired',summary:'Our speed test came out twice as fast as the paper reported.'},
       {claim_id:'partial',summary:'The speed test covered only one of the two workloads.'}],
     prerequisites:[],steps:[{title:'Record throughput',instructions:'Measure both arms.'}]}]},
   runs:[{id:'r1',experiment_id:'guest',configuration:'Matched pair',started_at:'2026-11-20T00:00:00Z',finished_at:'2026-11-20T00:01:35Z',artifact_sha256:'a'.repeat(64),
     measurements:[{claim_id:'paired',metric:'Throughput',units:'Mbps',paper_value:1,observed_value:2},
       {claim_id:'partial',metric:'Throughput',units:'Mbps',paper_value:1,observed_value:1}]}],
 };
 render(React.createElement(SkillAssessment,{bundle,assessmentId:'fixture',current:'results',query:{}}));
 const summary=screen.getByRole('region',{name:'Reproducibility summary'});
 assert.equal(screen.getByRole('heading',{name:'Experiment Results'}).nextElementSibling,summary);
 const overview=within(summary);
 const preview=overview.getByText(text=>text.startsWith(short)&&text!==full);
 assert.ok(preview.textContent.length<=480 && preview.textContent.endsWith('.'));
 const fullSummary=overview.getByText('Read the full assessment summary',{selector:'summary'});
 assert.equal(fullSummary.parentElement.open,false);
 checkDisclosure(fullSummary);
 assert.ok(within(fullSummary.parentElement).getByText(full));
 const success=within(overview.getByRole('region',{name:'What worked'}));
 assert.ok(success.getByText('1 measurement run recorded across 2 claims.'));
 const measured=within(overview.getByRole('region',{name:'Experiments that ran'}));
 assert.ok(measured.getByText('Guest comparison'));
 assert.ok(measured.getByText('1 measurement run · Recorded run time 1 minute 35 seconds'));
 assert.ok(measured.getByText('A complete comparison requires the second workload.'));
 assert.equal(success.queryByRole('link',{name:'View experiment results'}),null);
 const gaps=within(overview.getByRole('region',{name:'Discrepancies and open claims'}));
 for (const { id, outcome, claim } of bundle.claims) {
   const label=`1 ${outcome} claim`;
   const link=gaps.getByRole('link',{name:label});
   assert.equal(overview.getByRole('link',{name:`View ${label}`}).hash,link.hash);
   const target=document.querySelector(link.hash);
   assert.equal(target.previousElementSibling.textContent,label);
   fireEvent.click(target.previousElementSibling);
   const evidence=within(within(target).getByRole('region',{name:claim})).getAllByRole('listitem');
   assert.equal(evidence.length,1);
   assert.ok(evidence[0].textContent.trim().split(/\s+/).length<=15);
   const saved=bundle.wizard.experiments[0].claim_evidence.find(item=>item.claim_id===id);
   if (saved) assert.equal(evidence[0].textContent,saved.summary);
   else assert.equal(evidence[0].textContent,'The original routes were unavailable.');
 }
 assert.ok(gaps.getByText('The effect holds on all original routes.'));
});

test('the Step 5 summary lists every measured experiment with its recorded completion requirements',()=>{
 const claims=[
   {id:'one',claim:'The result holds in both environments.',outcome:'inconclusive',finding:'The isolated test measured one environment.'},
   {id:'two',claim:'The reported trend holds at each rate.',outcome:'inconclusive',finding:'One rate was measured.'},
   {id:'three',claim:'The baseline matches.',outcome:'reproduced',finding:'The baseline matched.'},
   {id:'four',claim:'The pattern holds across all runs.',outcome:'inconclusive',finding:'The report leaves the outcome open.'},
 ];
 const experiment=(id, title, claim, prerequisites=[])=>({id,title,claim_ids:[claim],prerequisites,
   steps:[{title:'Measure',instructions:'Measure the comparison.'}]});
 const bundle={
   paper:{title:'Multiple recorded experiments',authors:[],domain:'Networking'},
   summary:'Four comparisons were recorded.',
   claims,methods:[],limitations:[],
   wizard:{breakdown:[],experiments:[
     experiment('ran-one','Isolated comparison','one',['Network namespaces']),
     experiment('unrun-one','Original comparison','one',['Use the original path and complete workload.']),
     experiment('ran-two','Rate comparison','two'),
     experiment('unrun-two','Full rate sweep','two',['Test all rate assignments.','Reserve six hours for the complete sweep.']),
     experiment('ran-three','Baseline','three'),
     experiment('ran-four','Repeatability check','four'),
   ]},
   runs:claims.map(({ id })=>({id:`run-${id}`,experiment_id:`ran-${id}`,configuration:'Example',started_at:'2026-11-20T00:00:00Z',
     artifact_sha256:'a'.repeat(64),measurements:[{claim_id:id,metric:'Rate',units:'Mbps',paper_value:1,observed_value:1}]})),
 };
 render(React.createElement(SkillAssessment,{bundle,assessmentId:'fixture',current:'results',query:{}}));
 const measured=within(screen.getByRole('region',{name:'Experiments that ran'}));
 const row=name=>within(measured.getByText(name).closest('li'));
 assert.ok(row('Isolated comparison').getByText('Use the original path and complete workload.'));
 assert.equal(row('Isolated comparison').queryByText('Network namespaces'),null);
 assert.ok(row('Rate comparison').getByText('Test all rate assignments.'));
 assert.ok(row('Rate comparison').getByText('Reserve six hours for the complete sweep.'));
 assert.ok(row('Baseline').getByText('No additional requirements were recorded.'));
 assert.ok(row('Repeatability check').getByText('No additional requirements were recorded.'));
 const unrun=within(screen.getByRole('region',{name:"Experiments that didn't run"}));
 assert.ok(unrun.getByRole('heading',{name:"Why they didn't run"}));
 assert.ok(unrun.getByText('Original comparison'));
 assert.ok(unrun.getByText('Full rate sweep'));
 assert.ok(unrun.getByText('Use the original path and complete workload.'));
 assert.ok(unrun.getByText('Reserve six hours for the complete sweep.'));
});

test('older shared imports render the hierarchy from their saved detail dependencies',()=>{
 const sharedCommand={redacted_preview:'printf 1',notes:'Redacted fixture.'};
 const value={
  study_id:'11111111-1111-4111-8111-111111111111',
  projection:{note:'Public copy.',redacted:0},
  sections:{access:[
   {id:'host',label:'Prepare the host',description:'Use an isolated host.',pages:[1]},
   {id:'interfaces',label:'Set up interfaces',description:'Use two interfaces.',pages:[2],depends_on:['host']},
  ],experiment:[],data:[],validate:[]},
  implementation_choices:[],limitation:'Limited to the saved source pages.',
  plan:{experiments:[{title:'Fixture experiment',open_questions:[],stages:[{title:'Prepare',steps:[{title:'Check the interfaces',instructions:'Inspect both interfaces.'}]}]}]},
  scripts:[{inputs:[],setup:sharedCommand,actions:{'1.1.1':sharedCommand},cleanup:sharedCommand}],
 };
 const header=React.createElement('h1',{},'Shared paper');
 const page=requested=>React.createElement(SharedLocalPaperAssessment,{value,requested,header});
 const view=render(page('breakdown'));
 assert.equal(screen.getByRole('navigation',{name:'Shared assessment steps'}).nextElementSibling,screen.getByRole('heading',{name:'Shared paper'}));
 const access=within(screen.getByRole('region',{name:'1. Access'}));
 const parentSummary=access.getByText('Prepare the host',{selector:'summary'});
 const childSummary=access.getByText('Set up interfaces',{selector:'summary'});
 const parent=parentSummary.closest('li');
 const child=childSummary.closest('li');
 assert.equal(child.parentElement.closest('li'),parent);
 assert.ok(within(parent).getByText('1.1',{exact:true}));
 assert.ok(within(child).getByText('1.1.1',{exact:true}));
 assert.ok(within(child).getByText(/^Source PDF page 2\./));
 checkDisclosure(parentSummary);
 checkDisclosure(childSummary);
 for (const step of ['implementation','execution']) {
   view.rerender(page(step));
   for (const name of ['1. Fixture experiment','1.1 Prepare','1.1.1 Check the interfaces']) {
     checkDisclosure(screen.getByRole('heading',{name}).closest('summary'));
   }
   assert.equal(Boolean(screen.queryByText('Shared setup script')),step === 'execution');
 }
});
