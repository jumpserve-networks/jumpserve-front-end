import './support/dom.mjs';
import assert from 'node:assert/strict';
import {afterEach,test} from 'node:test';
import {registerHooks} from 'node:module';
import React from 'react';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
globalThis.__assessmentStepsReact=React;
const hook=registerHooks({resolve(specifier,context,next){
 if(specifier==='next/link')return{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export default function Link({prefetch,scroll,...props}){return globalThis.__assessmentStepsReact.createElement("a",props);}')} ;
 if(specifier==='next/navigation')return{shortCircuit:true,url:'data:text/javascript,export const usePathname=()=>"/research-verification/new-assessment";export const useSearchParams=()=>new URLSearchParams();export const useRouter=()=>({push(){}});'};
 return next(specifier,context);
}});
const {PaperAssessmentSteps}=await import('../app/components/research-workflow/paper-assessment-steps.tsx');
const {SkillAssessment}=await import('../app/components/research-workflow/skill-assessment.tsx');
const {SharedLocalPaperAssessment}=await import('../app/components/research-workflow/shared-local-paper-assessment.tsx');hook.deregister();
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
 checkDisclosure(screen.getByText('Claims and decision rules',{selector:'summary'}));
 checkDisclosure(screen.getByText('One recorded claim.',{selector:'summary'}));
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
 const untested=details.getByText('Claims remained untested · 1 claim');
 fireEvent.click(untested);
 assert.equal(untested.parentElement.open,true);
 assert.ok(details.getByRole('region',{name:'Claims without an experiment link'}));
 assert.ok(details.getByText('Execution was outside scope.'));
 const limitations=details.getByText('Assessment-wide limitations · 1');
 fireEvent.click(limitations);
 assert.equal(limitations.parentElement.open,true);
 assert.ok(within(limitations.parentElement).getByText('Fixture limitation.'));
 assert.equal(within(screen.getByRole('navigation',{name:'Assessment steps'})).getAllByRole('listitem').length,5);
 assert.equal(screen.getByRole('button',{name:'Step 5: Experiment Results'}).getAttribute('aria-current'),'step');
 assert.equal(screen.queryByText('printf 0'),null);
 assert.ok(screen.getByText(bundle.summary));
 assert.ok(within(screen.getByRole('heading',{name:'Claim findings'}).closest('section')).getByText('Execution was outside scope.'));
 assert.ok(screen.getByText('No measurements were included in this assessment.'));
 assert.ok(screen.getByText('Fixture limitation.'));
});

test('the same experiment branches gain steps, commands and attributable results as the wizard advances',()=>{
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
 function checkOutline(includeExperimentSteps) {
   for (const [sectionTitle, subsectionTitles] of [
     ['1. Access',['Local shell']],
     ['2. Experiment',['Paper testbed','Calibrate the topology','Baseline',...(includeExperimentSteps ? ['Capture counters'] : [])]],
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
 let baseline=experiment('2.2 Baseline');
 checkOutline(false);
 assert.equal(baseline.queryByText('Record the baseline counters.'),null);

 view.rerender(page('implementation'));
 checkOutline(true);
 baseline=experiment('2.2 Baseline');
 const capture=()=>within(baseline.getByText('Capture counters',{exact:true}).closest('li'));
 assert.ok(capture().getByText('Record the baseline counters.'));
 assert.equal(capture().queryByText('printf 0'),null);
 assert.ok(screen.getByText('3. Data'));

 view.rerender(page('execution'));
 checkOutline(true);
 baseline=experiment('2.2 Baseline');
 assert.ok(capture().getByText('Record the baseline counters.'));
 assert.equal(capture().getByLabelText('Commands for step 2.2.1').textContent,'printf 0');
 checkDisclosure(baseline.getByText('Prerequisites',{selector:'summary'}));
 checkDisclosure(baseline.getByText('Experiment scripts',{selector:'summary'}));
 assert.ok(baseline.getByText('No commands were recorded for this step.'));
 assert.equal(screen.queryByRole('table'),null);

 view.rerender(page('results'));
 const experimentsSummary=screen.getByText('2. Experiment',{exact:true,selector:'summary'});
 assert.equal(experimentsSummary.parentElement.open,true);
 checkOutline(true);
 const overview=within(screen.getByRole('region',{name:'Reproducibility summary'}));
 assert.ok(overview.getByText('The assessment reproduced some of the recorded claims.'));
 assert.ok(overview.getByText('3 measurement runs recorded across 2 claims.'));
 const measured=within(overview.getByRole('region',{name:'Experiments that ran'}));
 assert.deepEqual(measured.getAllByRole('link').map(link=>link.textContent),['Baseline','Follow-up','Run ambiguous']);
 assert.equal(measured.getByRole('link',{name:'Run ambiguous'}).hash,'#skill-results-run-ambiguous');
 assert.ok(document.getElementById('skill-results-run-ambiguous'));
 const details=within(screen.getByRole('region',{name:'Limitations and discrepancies'}));
 const reason=details.getByText('Evidence was insufficient for a conclusion · 1 claim');
 assert.equal(overview.getByRole('link',{name:'1 inconclusive claim'}).hash,`#${reason.id}`);
 assert.equal(reason.parentElement.open,false);
 fireEvent.click(reason);
 assert.equal(reason.parentElement.open,true);
 const experimentReason=within(reason.parentElement).getByText('Follow-up');
 fireEvent.click(experimentReason);
 assert.equal(experimentReason.parentElement.open,true);
 const discussion=within(experimentReason.parentElement);
 assert.ok(discussion.getByText('The shared claim remains inconclusive.'));
 const evidenceLink=discussion.getByRole('link',{name:'View experiment evidence'});
 const evidenceTarget=document.getElementById(evidenceLink.hash.slice(1));
 assert.equal(evidenceTarget.parentElement.querySelector('summary').textContent.trim(),'2.3 Follow-up');
 assert.ok(evidenceTarget.textContent.includes('The shared claim remains inconclusive.'));
 const unrunSummary=within(overview.getByRole('region',{name:"Experiments that didn't run"}));
 const unrunLink=unrunSummary.getByRole('link',{name:'Unrun experiment'});
 assert.ok(document.querySelector(unrunLink.hash).textContent.includes('Unrun experiment'));
 assert.ok(unrunSummary.getByText('No reason was recorded.'));
 assert.equal(unrunSummary.queryByRole('link',{name:'Unassigned comparison'}),null);
 baseline=experiment('2.2 Baseline');
 const followUp=experiment('2.3 Follow-up');
 const unrun=experiment('2.4 Unrun experiment');
 assert.ok(capture().getByLabelText('Commands for step 2.2.1'));
 assert.ok(baseline.getByText('The baseline claim matched.'));
 assert.ok(baseline.getByText('Matched to this experiment by recorded claim references.'));
 assert.equal(within(baseline.getByRole('table',{name:'Measurements for run unique'})).getAllByRole('cell',{name:'0'}).length,2);
 assert.ok(followUp.getByRole('table',{name:'Measurements for run explicit'}));
 assert.equal(baseline.queryByRole('table',{name:'Measurements for run explicit'}),null);
 assert.equal(followUp.queryByRole('table',{name:'Measurements for run ambiguous'}),null);
 assert.ok(unrun.getByText('No measurement runs are linked to this experiment.'));
 const assessmentResults=screen.getByRole('heading',{name:'Assessment-level measurements'}).closest('section');
 assert.ok(within(assessmentResults).getByRole('table',{name:'Measurements for run ambiguous'}));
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
     prerequisites:[],steps:[{title:'Record throughput',instructions:'Measure both arms.'}]}]},
   runs:[{id:'r1',experiment_id:'guest',configuration:'Matched pair',started_at:'2026-11-20T00:00:00Z',finished_at:'2026-11-20T00:01:35Z',artifact_sha256:'a'.repeat(64),
     measurements:[{claim_id:'paired',metric:'Throughput',units:'Mbps',paper_value:1,observed_value:2},
       {claim_id:'partial',metric:'Throughput',units:'Mbps',paper_value:1,observed_value:1}]}],
 };
 render(React.createElement(SkillAssessment,{bundle,assessmentId:'fixture',current:'results',query:{},
   resumedFrom:'11111111-1111-4111-8111-111111111111',
   materialsReceipt:{fileName:'support.zip',snapshotReady:false,clarificationProvided:false}}));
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
 assert.equal(document.querySelector(measured.getByRole('link',{name:'Guest comparison'}).hash).tagName,'SUMMARY');
 assert.ok(measured.getByText('1 measurement run · Recorded run time 1 minute 35 seconds'));
 assert.ok(screen.getAllByText('paired · Discrepant · Recorded run time 1 minute 35 seconds').length);
 assert.ok(measured.getByText('A complete comparison requires the second workload.'));
 assert.equal(success.getByRole('link',{name:'View experiment results'}).hash,'#skill-results-evidence');
 const gaps=within(overview.getByRole('region',{name:'Discrepancies and open claims'}));
 for (const [outcome, label] of [['discrepant','Comparisons disagreed'],['inconclusive','Evidence was insufficient'],['untested','Claims remained untested']]) {
   const link=gaps.getByRole('link',{name:`1 ${outcome} claim`});
   assert.ok(document.querySelector(link.hash).textContent.startsWith(label));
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
 const row=name=>within(measured.getByRole('link',{name}).closest('li'));
 assert.deepEqual(measured.getAllByRole('link').map(link=>link.textContent),
   ['Isolated comparison','Rate comparison','Baseline','Repeatability check']);
 assert.ok(row('Isolated comparison').getByText('Use the original path and complete workload.'));
 assert.equal(row('Isolated comparison').queryByText('Network namespaces'),null);
 assert.ok(row('Rate comparison').getByText('Test all rate assignments.'));
 assert.ok(row('Rate comparison').getByText('Reserve six hours for the complete sweep.'));
 assert.ok(row('Baseline').getByText('No additional requirements were recorded.'));
 assert.ok(row('Repeatability check').getByText('No additional requirements were recorded.'));
 const unrun=within(screen.getByRole('region',{name:"Experiments that didn't run"}));
 assert.ok(unrun.getByRole('heading',{name:"Why they didn't run"}));
 assert.deepEqual(unrun.getAllByRole('link').map(link=>link.textContent),['Original comparison','Full rate sweep']);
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
