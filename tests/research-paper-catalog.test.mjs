import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
const auth='data:text/javascript,'+encodeURIComponent('export async function requireAccessToken(message,userId){globalThis.catalogAuthCalls.push({message,userId});return "synthetic-test-token";}');
globalThis.catalogAuthCalls=[];
const hook=registerHooks({resolve(s,c,next){return next(s==='@/lib/browser-auth'?auth:s.startsWith('@/lib/')?new URL('../lib/'+s.slice(6)+'.ts',import.meta.url).href:s,c);}});
const {validatePaperCatalog,loadPaperCatalog,loadMyPaperCatalog,loadPaperMetadata,loadPaperDetail,paperWorkflowLabel}=await import('../lib/research-paper-catalog.ts');
const {assessmentListPath,loadAssessmentList}=await import('../lib/research-assessment-list.ts');hook.deregister();
const {encodeAssessmentCursor,newestAssessmentFirst}=await import('../lib/research-assessment-cursor.ts');
const id='11111111-1111-4111-8111-111111111111';
function fixture(){return {version:'research-paper-catalog-v1',access:'public-read-only',papers:[{id,title:null,created_at:'2026-10-22T00:00:00Z',workflow_status:'budget',published:false}],coverage:{papers:1},next_cursor:null};}
const savedPath = '/research-verification/api/private-assessments';
const emptySaved = (access = 'public-read-only') => Response.json({ ...fixture(), access, papers: [], coverage: { papers: 0 } });

test('duplicate paper identities remain invalid even when the declared coverage count matches',()=>{
 const value=fixture();value.papers.push({...value.papers[0]});value.coverage.papers=2;assert.throws(()=>validatePaperCatalog(value),/invalid or incomplete/);
 for(const status of ['running','completed','completed-with-blockers','budget','deadline','cancelled',null])assert.ok(paperWorkflowLabel(status).length>0);
});

test('unconfigured and missing catalogue endpoints retain explicit diagnostics across configured API fallbacks',async t=>{
 const names=['NEXT_PUBLIC_RESEARCH_CATALOG_API_URL','NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL','NEXT_PUBLIC_BENCHMARK_API_URL'];const originals=names.map(name=>process.env[name]);t.after(()=>names.forEach((name,index)=>{if(originals[index]===undefined)delete process.env[name];else process.env[name]=originals[index];}));for(const name of names)delete process.env[name];
 await assert.rejects(()=>loadPaperCatalog(undefined,undefined,()=>assert.fail('No request permitted')),/not configured/);
 process.env.NEXT_PUBLIC_BENCHMARK_API_URL='https://fallback.example.test';
 await assert.rejects(()=>loadPaperCatalog(undefined,undefined,async()=>new Response('',{status:404})),/has not been released/);
 await assert.rejects(()=>loadPaperMetadata('invalid',undefined,()=>assert.fail('No request permitted')),/identity is invalid/);
});

test('personal lists reject repeated cross-page papers and a nonadvancing owner cursor',async t=>{
 const original=process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;t.after(()=>{if(original===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL=original;});process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL='https://catalog.example.test';
 const papers=Array.from({length:10},(_,index)=>({...fixture().papers[0],id:'40000000-0000-4000-8000-'+String(index).padStart(12,'0')}));
 const full={...fixture(),papers,coverage:{papers:10},next_cursor:'same'};
 await assert.rejects(()=>loadMyPaperCatalog(id,'same',undefined,async()=>Response.json({...full,access:'owner-read-only'})),/invalid or incomplete/);
 await assert.rejects(()=>loadMyPaperCatalog(id,undefined,undefined,async url=>new URL(url).pathname.endsWith('/studies')?Response.json({access:'owner-drafts',studies:[{id,study_kind:'paper'}]}):Response.json(full)),/invalid or incomplete/);
 const controller=new AbortController();await assert.rejects(()=>loadMyPaperCatalog(id,undefined,controller.signal,async()=>{controller.abort(new Error('Original personal-list cancellation'));return Response.json(full);}),/Original personal-list cancellation/);
});
test('legacy personal catalogues reject a repeated paper even when the public cursor keeps advancing',async t=>{
 const original=process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;t.after(()=>{if(original===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL=original;});process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL='https://catalog.example.test';let pages=0;const missing='60000000-0000-4000-8000-000000000001';await assert.rejects(loadMyPaperCatalog(id,undefined,undefined,async url=>new URL(url).pathname.endsWith('/studies')?Response.json({access:'owner-drafts',studies:[{id:missing,study_kind:'paper'}]}):Response.json({...fixture(),papers:Array.from({length:10},(_,index)=>({...fixture().papers[0],id:'80000000-0000-4000-8000-'+String(index).padStart(12,'0')})),coverage:{papers:10},next_cursor:'page-'+(++pages)})),/invalid or incomplete/);assert.equal(pages,2);
});

test('name search rejects repeated inventories and cursor cycles and relays in-flight cancellation',async t=>{
 const original=process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;t.after(()=>{if(original===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL=original;});process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL='https://catalog.example.test';
 let page=0;const catalogue=fresh=>{page++;return {...fixture(),papers:Array.from({length:10},(_,index)=>({...fixture().papers[0],id:'50000000-0000-4000-8000-'+String(index+(fresh?page*10:0)).padStart(12,'0'),title:'Other paper',authors:['Known Author']})),coverage:{papers:10},next_cursor:'cursor-'+(fresh?page%2:page)};};
 for(const fresh of [false,true]){page=0;await assert.rejects(()=>loadAssessmentList({name:'unmatched'},undefined,async url=>url.startsWith(savedPath)?emptySaved():Response.json(catalogue(fresh))),/repeated a page/);assert.equal(page,fresh?3:2);}
 page=0;await assert.rejects(()=>loadAssessmentList({name:'unmatched'},undefined,async url=>{if(url.startsWith(savedPath)) return emptySaved();const result=catalogue(true);result.next_cursor='page-'+page;return Response.json(result);}),/lookup limit/);assert.equal(page,100);
 assert.equal((await loadAssessmentList({name:'   '},undefined,async()=>Response.json(fixture()))).papers.length,1);
 const controller=new AbortController();await assert.rejects(()=>loadAssessmentList({name:'unmatched'},controller.signal,async(_url,options)=>{controller.abort(new Error('Original name-filter cancellation'));assert.equal(options.signal.aborted,true);throw options.signal.reason;}),/Original name-filter cancellation/);
});

test('legacy personal catalog scanning stops at its complete-page bound without claiming an empty owner list',async t=>{
 const previous=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;t.after(()=>{if(previous===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=previous;});process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://example.test';let pages=0;const fetcher=async url=>{if(new URL(url).pathname.endsWith('/studies'))return Response.json({access:'owner-drafts',studies:[{id,study_kind:'paper'}]});pages++;const papers=Array.from({length:10},(_,index)=>({...fixture().papers[0],id:'30000000-0000-4000-8000-'+String(pages*10+index).padStart(12,'0'),created_at:new Date(Date.UTC(2026,10,1)-(pages*10+index)*1000).toISOString()}));const paper=papers.at(-1);return Response.json({...fixture(),papers,coverage:{papers:10},next_cursor:Buffer.from(JSON.stringify({created_at:paper.created_at,id:paper.id})).toString('base64url')});};await assert.rejects(loadMyPaperCatalog(id,undefined,undefined,fetcher),/No partial list is shown/);assert.equal(pages,101);
});

test('assessment view, name and ownership filters survive page links and encode names safely',()=>{
 const path=assessmentListPath({mine:true,view:'card',name:'  A&B / ?  ',before:'abc'}),url=new URL(path,'https://example.org');
 assert.equal(url.pathname,'/research-verification/my-assessments');assert.equal(url.searchParams.has('mine'),false);assert.equal(url.searchParams.get('view'),'card');assert.equal(url.searchParams.get('name'),'A&B / ?');assert.equal(url.searchParams.get('before'),'abc');
 assert.equal(assessmentListPath(),'/research-verification/assessments');
 assert.equal(assessmentListPath({view:'table'}),'/research-verification/assessments');
});

test('the name filter can find an owned active assessment by its uploaded paper title', async t => {
  const previous = process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;
  t.after(() => { if (previous === undefined) delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL; else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL = previous; });
  process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL = 'https://catalog.example.test';
  const active = { ...fixture().papers[0], workflow_status:null, run_status:'running' };
  const activeCatalogue = { ...fixture(), papers:[active] };
  assert.throws(() => validatePaperCatalog(activeCatalogue), /invalid or incomplete/);
  let titlesRead = 0;
  const page = await loadAssessmentList({ userId:id, name:'in progress paper' }, undefined, async (url, options) => {
    const request = new URL(url,'https://jumpserve.example.test');
    assert.equal(options.headers.Authorization,'Bearer synthetic-test-token');
    if (request.searchParams.get('action') === 'title') {
      titlesRead++;
      assert.equal(request.searchParams.get('assessment_id'),id);
      return Response.json({ title:'In Progress Paper' });
    }
    return request.pathname === savedPath
      ? Response.json({ ...activeCatalogue, access:'owner-read-only' }) : emptySaved('owner-read-only');
  });
  assert.equal(titlesRead,1);
  assert.equal(page.papers[0].title,'In Progress Paper');
  assert.equal(page.papers[0].run_status,'running');
});

test('name filtering crosses catalogue pages without skipping matching lookahead or mixing owner scope',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 const papers=Array.from({length:49},(_,i)=>({...fixture().papers[0],id:`30000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,title:i%2===0?'Signal paper '+i:'Other paper '+i,authors:[i===31?'Ada Lovelace':'Generic Author'],initiated_by:i===33?'Zoë Researcher':null,created_at:new Date(Date.UTC(2026,10,1)-i*1000).toISOString()}));
 const encode=paper=>Buffer.from(JSON.stringify({created_at:paper.created_at,id:paper.id})).toString('base64url');
 const owned=new Set(papers.filter((_,i)=>i%3===0).map(p=>p.id));let reads=0;
 const fetcher=async(url,options)=>{
  if(url.startsWith(savedPath))return emptySaved(options.headers.Authorization?'owner-read-only':'public-read-only');
  const u=new URL(url);assert.equal(u.pathname,'/research/papers');reads++;
  const mine=u.searchParams.get('mine')==='1';assert.equal(options.headers.Authorization,mine?'Bearer synthetic-test-token':undefined);
  const before=u.searchParams.get('before'),boundary=before?JSON.parse(Buffer.from(before,'base64url').toString()):null;
  const remaining=papers.filter(p=>(!mine||owned.has(p.id))&&(!boundary||p.created_at<boundary.created_at));
  const selected=remaining.slice(0,10);return Response.json({...fixture(),access:mine?'owner-read-only':'public-read-only',papers:selected,coverage:{papers:selected.length},next_cursor:remaining.length>10?encode(selected.at(-1)):null});
 };
 try{
  let before,seen=[];
  do{const page=await loadAssessmentList({name:'sIgNaL',before},undefined,fetcher);seen.push(...page.papers.map(p=>p.id));before=page.next_cursor??undefined;}while(before);
  assert.deepEqual(seen,papers.filter((_,i)=>i%2===0).map(p=>p.id));assert.ok(reads>3);
  const author=await loadAssessmentList({name:'ada'},undefined,fetcher);assert.equal(author.papers[0].id,papers[31].id);
  const initiator=await loadAssessmentList({name:'zoe'},undefined,fetcher);assert.equal(initiator.papers[0].id,papers[33].id);
  const mine=await loadAssessmentList({name:'signal',userId:id},undefined,fetcher);assert.equal(mine.access,'owner-read-only');assert.ok(mine.papers.every(p=>owned.has(p.id)));assert.equal(mine.papers.length,9);
  assert.equal((await loadAssessmentList({name:'absent-name'},undefined,fetcher)).papers.length,0);
  const cancelled=new AbortController();cancelled.abort(new Error('Cancelled'));await assert.rejects(()=>loadAssessmentList({name:'signal'},cancelled.signal,()=>assert.fail('No request')),/Cancelled/);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});

test('sparse name matches use large saved pages and reuse the results for the next page',async t=>{
 const env = 'NEXT_PUBLIC_RESEARCH_CATALOG_API_URL';
 const old = process.env[env];
 process.env[env] = 'https://catalog.example.test';
 t.after(() => {if(old === undefined) delete process.env[env]; else process.env[env] = old;});
 const saved = Array.from({length:496},(_,index) => ({
   id:`60000000-0000-4000-8000-${String(index).padStart(12,'0')}`, title:`Saved assessment ${index}`,
   authors:['Fixture Author'], initiated_by:index >= 484 ? 'Bradley Example' : 'Different Initiator',
   created_at:new Date(Date.UTC(2026,11,9)-index*60000).toISOString(), workflow_status:null, visibility:'public',
 }));
 const legacy = {...saved[0],id,title:'Bradley fixture paper'};
 const listCache = {};
 let savedReads = 0, legacyReads = 0;
 const fetcher = async input => {
   const url = new URL(input,'https://jumpserve.example.test');
   const response = (papers,next_cursor = null) => Response.json({...fixture(),papers,coverage:{papers:papers.length},next_cursor});
   if (url.pathname === savedPath) {
     savedReads++;
     assert.equal(url.searchParams.get('page_size'),'150');
     const cursor = url.searchParams.get('before');
     const beginning = cursor ? saved.findIndex(paper => encodeAssessmentCursor(paper) === cursor) + 1 : 0;
     const papers = saved.slice(beginning,beginning+150);
     return response(papers,beginning+150 < saved.length ? encodeAssessmentCursor(papers.at(-1)) : null);
   }
   assert.ok(url.pathname.endsWith('/research/papers'));
   legacyReads++;
   return response([legacy]);
 };
 const search = before => loadAssessmentList({name:'bradley',before,listCache},undefined,fetcher);
 const first = await search();
 const next = await search(first.next_cursor);
 assert.deepEqual([...first.papers, ...next.papers].map(paper => paper.id),[id,...saved.slice(484).map(paper => paper.id)]);
 assert.equal(next.next_cursor,null);
 assert.deepEqual([savedReads,legacyReads],[4,1]);
});

test('sorting covers later catalogue pages and reuses the complete snapshot for the same viewer and filter',async t=>{
 const env = 'NEXT_PUBLIC_RESEARCH_CATALOG_API_URL';
 const old = process.env[env];
 process.env[env] = 'https://catalog.example.test';
 t.after(() => {if(old === undefined) delete process.env[env]; else process.env[env] = old;});
 const papers = Array.from({length:12}, (_, index) => ({
   ...fixture().papers[0], id:`60000000-0000-4000-8000-${String(index).padStart(12,'0')}`,
   title:`Paper ${12-index}`, authors:['A. Researcher'], initiated_by:'Léo Example',
   created_at:`2026-10-${String(22-index).padStart(2,'0')}T00:00:00Z`,
   claim_counts:{reproduced:index,discrepant:0,inconclusive:0,untested:0},
 }));
 const saved = {...papers[0],id,title:'Paper 0',claim_counts:null,visibility:'public'};
 const privatePaper = {...saved,id:'70000000-0000-4000-8000-000000000001',title:'Private paper',visibility:'private'};
 const legacyCursor = encodeAssessmentCursor(papers[9]);
 let legacyReads = 0, savedReads = 0;
 let now = Date.now();
 t.mock.method(Date,'now',()=>now);
 const listCache = {};
 const fetcher = async input => {
   const url = new URL(input, 'https://jumpserve.example.test');
   const response = (page, next_cursor = null, access = 'public-read-only') => Response.json({...fixture(),access,papers:page,coverage:{papers:page.length},next_cursor});
   if (url.pathname === savedPath) {
     assert.equal(url.searchParams.get('page_size'),'150');
     savedReads++;
     const rows = [saved, {...saved,id:papers[0].id}];
     return url.searchParams.get('scope') === 'all'
       ? response([...rows, privatePaper], null, 'authenticated-read-only') : response(rows);
   }
   assert.ok(url.pathname.endsWith('/research/papers'));
   legacyReads++;
   const cursor = url.searchParams.get('before');
   assert.ok(cursor === null || cursor === legacyCursor);
   return cursor ? response(papers.slice(10)) : response(papers.slice(0,10),legacyCursor);
 };
 const load = (column, direction, options = {}) => loadAssessmentList({name:'LEO',mine:false,listCache,sort:{column,direction},...options},undefined,fetcher);
 const titles = Array.from({length:13},(_,index) => `Paper ${index}`);
 assert.deepEqual((await load('title','ascending')).papers.map(paper => paper.title),titles);
 assert.deepEqual((await load('title','descending')).papers.map(paper => paper.title),[...titles].reverse());
 const byClaims = await load('reproduced','descending');
 assert.deepEqual(byClaims.papers.map(paper => paper.claim_counts?.reproduced ?? null),[11,10,9,8,7,6,5,4,3,2,1,0,null]);
 assert.deepEqual([legacyReads,savedReads],[2,1]);

 now += 31000;
 await load('reproduced','ascending');
 assert.deepEqual([legacyReads,savedReads],[4,2]);
 assert.equal((await load('title','ascending',{name:'Private',userId:id})).papers[0].id,privatePaper.id);
 assert.equal((await load('title','ascending',{name:'Private'})).papers.length,0);
 assert.deepEqual([legacyReads,savedReads],[8,4]);
});

test('personal catalogue interleaves private and shared results without leaks, duplicates or page gaps',async t=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;
 t.after(()=>{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL=old;});
 process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL='https://catalog.example.test';
 const papers=Array.from({length:24},(_,index)=>({
  ...fixture().papers[0],id:`40000000-0000-4000-8000-${String(24-index).padStart(12,'0')}`,
  title:`Paper ${index}`,authors:index%2?null:['Shared Author'],created_at:`2026-11-01T00:00:00.123${String(index).padStart(3,'0')}+00:00`,
  claim_counts:{reproduced:index,discrepant:0,inconclusive:1,untested:2},
 }));
 const shared=papers.filter((_,i)=>i%2===0), privateRows=[shared[0],...papers.filter((_,i)=>i%2===1)];
 const publicResult = { ...privateRows.at(-1), visibility: 'public' };
 delete publicResult.published;
 const calls=[];
 const fetcher=async(url,options)=>{
  const u=new URL(url,'https://jumpserve.example.test');calls.push(u.pathname);
  const local=u.hostname==='jumpserve.example.test';
  const publicSaved = local && u.searchParams.get('scope')==='public';
  const authenticated=(local && !publicSaved)||u.searchParams.get('mine')==='1';
  assert.equal(options.headers.Authorization,authenticated?'Bearer synthetic-test-token':undefined);
  const before=u.searchParams.get('before'),edge=before?JSON.parse(Buffer.from(before,'base64url').toString()):null;
  const rows=(publicSaved?[publicResult]:local?privateRows:shared).filter(p=>!edge||newestAssessmentFirst(p,edge)>0).sort(newestAssessmentFirst);
  const pageSize=local ? Number(u.searchParams.get('page_size') ?? 10) : 10;
  const page=rows.slice(0,pageSize);
  const access=u.searchParams.get('scope')==='all'?'authenticated-read-only':authenticated?'owner-read-only':'public-read-only';
  return Response.json({...fixture(),access,papers:page,coverage:{papers:page.length},next_cursor:rows.length>pageSize?encodeAssessmentCursor(page.at(-1)):null});
 };
 let before, results=[];
 do {
  const page=await loadAssessmentList({userId:id,before},undefined,fetcher);
  results.push(...page.papers);before=page.next_cursor??undefined;
 } while(before);
 assert.deepEqual(results.map(x=>x.id),[...papers].reverse().map(x=>x.id));
 assert.deepEqual(results.map(x=>x.claim_counts),[...papers].reverse().map(x=>x.claim_counts));
 assert.equal(results.find(x=>x.id===shared[0].id).private_preview,undefined);
 assert.deepEqual(results.filter(x=>x.private_preview).map(x=>x.id),[...privateRows.slice(1)].sort(newestAssessmentFirst).map(x=>x.id));
 const matches=await loadAssessmentList({userId:id,name:'Paper 23'},undefined,fetcher);
 assert.equal(matches.papers[0].private_preview,true);
 const all=await loadAssessmentList({userId:id,mine:false,name:'Paper 23'},undefined,fetcher);
 assert.equal(all.access,'authenticated-read-only');
 assert.deepEqual(all.papers,matches.papers);
 assert.deepEqual(all.papers[0].claim_counts,papers[23].claim_counts);
 assert.ok(calls.every(path=>path==='/research/papers'||path==='/research-verification/api/private-assessments'));
 calls.length=0;
 const anonymous = await loadAssessmentList({},undefined,fetcher);
 assert.deepEqual(calls,['/research/papers',savedPath]);
 assert.deepEqual(anonymous.papers.filter(paper=>paper.private_preview), [{ ...publicResult, private_preview: true }]);
});

test('name filtering resolves missing bibliography and reports failures instead of false empty results',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  const fetcher=async url=>url.startsWith(savedPath)?emptySaved():url.includes('/title?')?Response.json({version:'research-paper-catalog-v1',access:'public-read-only',id,title:'Legacy Latency Paper',authors:['Åda Source']}):Response.json(fixture());
  const result=await loadAssessmentList({name:'ada'},undefined,fetcher);assert.equal(result.papers[0].title,'Legacy Latency Paper');assert.deepEqual(result.papers[0].authors,['Åda Source']);
  await assert.rejects(()=>loadAssessmentList({name:'ada'},undefined,async url=>url.includes('/title?')?new Response('{}',{status:503}):Response.json(fixture())),/retrieval failed/);
  await assert.rejects(()=>loadAssessmentList({name:'x'.repeat(201)},undefined,()=>assert.fail('No request')),/200 characters/);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('paper metadata and null titles do not require or retain a publication state',()=>{
 const original=fixture(),q=validatePaperCatalog(original);assert.equal(q.papers[0].title,null);assert.equal('published' in q.papers[0],false);assert.equal(original.papers[0].published,false);
 const modern=fixture();delete modern.papers[0].published;assert.deepEqual(validatePaperCatalog(modern),q);
 const old=fixture();old.papers[0].published=true;assert.deepEqual(validatePaperCatalog(old),q);
 assert.equal(paperWorkflowLabel('budget'),'Spending limit reached');assert.equal(paperWorkflowLabel('completed-with-blockers'),'Finished with gaps');assert.equal(paperWorkflowLabel(null),'Submitted');
});
test('private fields, duplicate identities, invalid states and incorrect coverage fail closed',()=>{
 for(const change of [q=>q.owner_id='private',q=>q.papers[0].paper_upload='private',q=>q.papers.push(q.papers[0]),q=>q.coverage.papers=0,q=>q.papers[0].workflow_status='reproduced',q=>q.next_cursor='abc',q=>q.papers[0].created_at='bad',q=>q.papers[0].visibility='private']){
  const q=fixture();change(q);assert.throws(()=>validatePaperCatalog(q),/invalid or incomplete/);
 }
});
test('public catalogue reads never send credentials',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  const seen=[];const fetcher=async(url,options)=>{seen.push(url);assert.equal(options.method,'GET');assert.equal(options.credentials,'omit');assert.equal(options.cache,'no-store');assert.equal(options.headers.Authorization,undefined);return Response.json(fixture());};
  await loadPaperCatalog(undefined,undefined,fetcher);
  assert.deepEqual(seen,['https://api.example.org/research/papers?bibliography=1&initiator=1&claim_counts=1']);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});

test('author lists preserve source order and missing metadata remains missing across older services',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  const q=fixture();q.papers[0].authors=['Van Jacobson','Michael J. Karels'];assert.deepEqual(validatePaperCatalog(q).papers[0].authors,q.papers[0].authors);
  const response={version:'research-paper-catalog-v1',access:'public-read-only',id,title:'Congestion Avoidance and Control',authors:q.papers[0].authors};
  const result=await loadPaperMetadata(id,undefined,async url=>{assert.equal(url,`https://api.example.org/research/papers/${id}/title?bibliography=1`);return Response.json(response);});assert.deepEqual(result.authors,q.papers[0].authors);
  await assert.rejects(()=>loadPaperMetadata(id,undefined,async()=>Response.json({...response,id:'another-paper'})),/invalid or incomplete/);
  delete response.authors;assert.equal((await loadPaperMetadata(id,undefined,async()=>Response.json(response))).authors,null);
  for(const authors of [[],['private@example.org'],['line\nbreak'],['x'.repeat(201)],['Valid Name',null]]){q.papers[0].authors=authors;assert.throws(()=>validatePaperCatalog(q),/invalid or incomplete/);}
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});

test('initiator attribution accepts only a display name and keeps legacy or absent names unknown',()=>{
 const q=fixture();q.papers[0].initiated_by='Zoë O’Brien';assert.equal(validatePaperCatalog(q).papers[0].initiated_by,'Zoë O’Brien');
 q.papers[0].initiated_by=null;assert.equal(validatePaperCatalog(q).papers[0].initiated_by,null);
 delete q.papers[0].initiated_by;assert.equal(validatePaperCatalog(q).papers[0].initiated_by,undefined);
 for(const name of ['', 'name@example.org', {name:'Person',id:'private'},'line\nbreak','x'.repeat(202)]){q.papers[0].initiated_by=name;assert.throws(()=>validatePaperCatalog(q),/invalid or incomplete/);}
});
test('claim counts preserve zero and missing coverage across catalogue scopes', () => {
  const counts = { reproduced: 3, discrepant: 1, inconclusive: 0, untested: 4 };
  for (const access of ['public-read-only', 'owner-read-only', 'authenticated-read-only']) {
    const value = { ...fixture(), access };
    assert.equal(validatePaperCatalog(value, access).papers[0].claim_counts, undefined);
    value.papers[0].claim_counts = null;
    assert.equal(validatePaperCatalog(value, access).papers[0].claim_counts, null);
    value.papers[0].claim_counts = counts;
    assert.deepEqual(validatePaperCatalog(value, access).papers[0].claim_counts, counts);
    for (const malformed of [{ ...counts, untested: -1 }, { ...counts, untested: 1.2 },
      { ...counts, untested: '4' }, { ...counts, untested: 2_147_483_648 }, { ...counts, review: 1 }, {}]) {
      value.papers[0].claim_counts = malformed;
      assert.throws(() => validatePaperCatalog(value, access), /invalid or incomplete/);
    }
  }
});
test('invalid page and paper identities and aborted requests do not initiate reads',async()=>{
 const fetcher=()=>assert.fail('No request expected');
 await assert.rejects(()=>loadPaperCatalog('bad,cursor',undefined,fetcher),/invalid/);
 await assert.rejects(()=>loadPaperMetadata('bad-id',undefined,fetcher),/invalid/);
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{const c=new AbortController();c.abort(new Error('Cancelled'));await assert.rejects(()=>loadPaperCatalog(undefined,c.signal,fetcher),/Cancelled/);}finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('personal catalogue uses verified authentication and never accepts public metadata as proof of ownership',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  globalThis.catalogAuthCalls=[];
  const q={...fixture(),access:'owner-read-only'};
  const result=await loadMyPaperCatalog(id,undefined,undefined,async(url,options)=>{
   assert.equal(url,'https://api.example.org/research/papers?bibliography=1&initiator=1&claim_counts=1&mine=1');assert.equal(options.headers.Authorization,'Bearer synthetic-test-token');assert.equal(options.credentials,'omit');assert.equal(options.cache,'no-store');return Response.json(q);
  });
  assert.equal(result.access,'owner-read-only');assert.deepEqual(globalThis.catalogAuthCalls,[{message:'Sign in to view your assessments.',userId:id}]);
  await assert.rejects(()=>loadMyPaperCatalog(id,undefined,undefined,async()=>Response.json(fixture())),/invalid or incomplete/);
  assert.throws(()=>validatePaperCatalog(q),/invalid or incomplete/);
  const calls=globalThis.catalogAuthCalls.length;
  await assert.rejects(()=>loadMyPaperCatalog(id,'bad,cursor'),/invalid/);
  await assert.rejects(()=>loadMyPaperCatalog('invalid'),/invalid/);
  const c=new AbortController();c.abort(new Error('Cancelled'));await assert.rejects(()=>loadMyPaperCatalog(id,undefined,c.signal),/Cancelled/);
  assert.equal(globalThis.catalogAuthCalls.length,calls);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('legacy personal list verifies ownership and paginates beyond public pages containing other users papers',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  const papers=Array.from({length:126},(_,i)=>({...fixture().papers[0],id:`20000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,created_at:new Date(Date.UTC(2026,10,1)-i*1000).toISOString()}));
  const mine=papers.filter((_,i)=>i>=20&&i%3===2),owned=new Set(mine.map(p=>p.id)),seenRequests=[];
  const encode=paper=>Buffer.from(JSON.stringify({created_at:paper.created_at,id:paper.id})).toString('base64url');
  const fetcher=async(url,options)=>{
   const u=new URL(url);seenRequests.push(u.pathname+u.search);assert.equal(options.credentials,'omit');
   if(u.pathname.endsWith('/studies')){
    assert.equal(u.search,'?mine=1&status=1');assert.equal(options.headers.Authorization,'Bearer synthetic-test-token');
    return Response.json({access:'owner-drafts',studies:[...mine.map(p=>({id:p.id,study_kind:'paper'})),{id,study_kind:'idea'}]});
   }
   assert.equal(options.headers.Authorization,u.searchParams.get('mine')==='1'?'Bearer synthetic-test-token':undefined);
   const before=u.searchParams.get('before'),boundary=before?JSON.parse(Buffer.from(before,'base64url').toString()):null;
   const remaining=boundary?papers.filter(p=>p.created_at<boundary.created_at):papers;
   const selected=remaining.slice(0,10);
   return Response.json({...fixture(),papers:selected,coverage:{papers:selected.length},next_cursor:remaining.length>10?encode(selected.at(-1)):null});
  };
  let before,seen=[];
  do{
   const page=await loadMyPaperCatalog(id,before,undefined,fetcher);assert.equal(page.access,'owner-read-only');
   assert.ok(page.papers.every(p=>owned.has(p.id)));assert.equal(page.coverage.papers,page.papers.length);
   seen.push(...page.papers.map(p=>p.id));before=page.next_cursor??undefined;
  }while(before);
  assert.deepEqual(seen,mine.map(p=>p.id));assert.equal(new Set(seen).size,seen.length);assert.ok(seenRequests.length>12);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('legacy owner responses cannot substitute public membership partial lists duplicate IDs or invalid identities',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  for(const invalid of [{access:'published',studies:[{id}]},{access:'owner-drafts',has_more:true,studies:[{id}]},{access:'owner-drafts',studies:[{id},{id}]},{access:'owner-drafts',studies:[{id:'invalid'}]},{access:'owner-drafts',studies:Array(101).fill({id})}]){
   await assert.rejects(()=>loadMyPaperCatalog(id,undefined,undefined,async url=>Response.json(url.includes('/studies?')?invalid:fixture())),/invalid or incomplete/);
  }
  await assert.rejects(()=>loadMyPaperCatalog(id,undefined,undefined,async url=>url.includes('/studies?')?new Response('{}',{status:401}):Response.json(fixture())),/HTTP 401/);
  let calls=0;
  const empty=await loadMyPaperCatalog(id,undefined,undefined,async url=>{calls++;return Response.json(url.includes('/studies?')?{access:'owner-drafts',studies:[]}:fixture());});
  assert.deepEqual(empty.papers,[]);assert.equal(empty.next_cursor,null);assert.equal(calls,2);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('legacy pagination and cancellation failures never return a partial personal page',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  const page={...fixture(),papers:Array.from({length:10},(_,i)=>({...fixture().papers[0],id:`30000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`})),coverage:{papers:10},next_cursor:'next-page'};
  await assert.rejects(()=>loadMyPaperCatalog(id,undefined,undefined,async url=>Response.json(url.includes('/studies?')?{access:'owner-drafts',studies:[{id}]}:page)),/invalid or incomplete/);
  const controller=new AbortController();let calls=0;
  await assert.rejects(()=>loadMyPaperCatalog(id,undefined,controller.signal,async url=>{
   calls++;if(url.includes('/studies?')){controller.abort(new Error('Account changed'));return Response.json({access:'owner-drafts',studies:[{id}]});}return Response.json(page);
  }),/Account changed/);assert.equal(calls,2);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('transport and oversized responses are errors rather than empty successful lists',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 try{
  await assert.rejects(()=>loadPaperCatalog(undefined,undefined,async()=>new Response('{}',{status:503})),/counts are unknown/);
  await assert.rejects(()=>loadPaperCatalog(undefined,undefined,async()=>new Response('x'.repeat(200001))),/byte budget/);
  await assert.rejects(()=>loadPaperCatalog(undefined,undefined,async()=>new Response('<html>Error</html>')),/unreadable/);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
test('a separate catalogue origin leaves the general research API configuration alone',async()=>{
 const oldCatalog=process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL,oldResearch=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;
 process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL='http://127.0.0.1:4101';process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://cloud.example.org';
 try{
  await loadPaperCatalog(undefined,undefined,async(url,options)=>{assert.equal(new URL(url).origin,'http://127.0.0.1:4101');assert.equal(options.headers.Authorization,undefined);return Response.json(fixture());});
  assert.equal(process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL,'https://cloud.example.org');
 }finally{
  if(oldCatalog===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_CATALOG_API_URL=oldCatalog;
  if(oldResearch===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=oldResearch;
 }
});
test('individual assessment reads validate metadata identity preparation status and public projection',async()=>{
 const old=process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL='https://api.example.org';
 const detail={version:'research-paper-detail-v1',access:'public-read-only',paper:fixture().papers[0],preparation_status:'ready'};
 try{
  const result=await loadPaperDetail(id,undefined,async(url,options)=>{assert.equal(url,'https://api.example.org/research/papers/'+id);assert.equal(options.credentials,'omit');assert.equal(options.headers.Authorization,undefined);return Response.json(detail);});
  assert.equal(result.preparation_status,'ready');
  for(const value of [{...detail,access:'owner-private'},{...detail,preparation_status:'invented'}, {...detail,paper:{...detail.paper,id:'other'}},{...detail,paper:{...detail.paper,owner_id:'private'}}])await assert.rejects(()=>loadPaperDetail(id,undefined,async()=>Response.json(value)),/invalid or incomplete/);
  await assert.rejects(()=>loadPaperDetail('invalid',undefined,()=>assert.fail()),/invalid/);
 }finally{if(old===undefined)delete process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL;else process.env.NEXT_PUBLIC_RESEARCH_WORKFLOW_API_URL=old;}
});
