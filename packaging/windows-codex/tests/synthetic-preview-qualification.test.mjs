import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROFILE,EVENT_PROFILE,verifyPreviewRecordContract,verifyPreviewEvidenceFiles,readEvidenceRef,verifySuiteEvidence} from '../verification/preview-qualification.mjs';
import {hash,payloadDigest,verifyQualificationRecordContract} from '../verification/distribution-qualification.mjs';
import {readNativeEvent,boundedEventJson,readPinnedNativeEventInput} from '../verification/native-event-read.mjs';
const ROOT=dirname(fileURLToPath(import.meta.url));
const temporary=[];
const fixtureRoot=async prefix=>{assert(process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT,'Owned synthetic scratch is required');const dir=await mkdtemp(join(process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT,prefix));temporary.push(dir);return dir;};
test.after(async()=>{for(const dir of temporary)await rm(dir,{recursive:true,force:true});});
const SHA='2'.repeat(64),INPUT='3'.repeat(64),INSTALL='4'.repeat(64),TARGET='9'.repeat(64);
function fixture(){
 const manifest={product_id:'agentmemory-codex-windows',downstream_version:'0.0.0-preview.999999',build_kind:'release_candidate',tests_skipped:false,source_commit:'1'.repeat(40),source_input_digest:INPUT,release_revision:'rSynthetic',immutable_files:[]};
 const suites=Object.fromEntries(['source','adapter','packaging'].map(n=>[n,{status:'passed',passed:1,failed:0,cancelled:0,skipped:0,total:1}]));
 const qualification={schema_version:1,tests_skipped:false,source_commit:manifest.source_commit,source_input_digest:INPUT,manifest_sha256:SHA,payload_digest:payloadDigest(manifest),environment:{node:'synthetic',pnpm:'synthetic',powershell:'synthetic',platform:'synthetic'},suites,preview:{profile:PROFILE,windows4:'not_run',full_native_e2e:'not_run',target_session_id_sha256:TARGET}};
 const receipt={exit:0,pid:123,creation_filetime_text:'130000000000000000',stdout_sha256:'5'.repeat(64),stderr_sha256:'6'.repeat(64)};
 const common={source_commit:manifest.source_commit,source_input_digest:INPUT,manifest_sha256:SHA,payload_digest:payloadDigest(manifest),runtime:manifest.release_revision,synthetic:false,run_id:'20260101T000000000Z',install_manifest_sha256:INSTALL};
 const identity={status:'passed',revision:manifest.release_revision,manifest:SHA,install_manifest_sha256:INSTALL,run_id:common.run_id,official_worktree_ownership:true,source_registration_unchanged:true,root:'synthetic-root',nonce:'synthetic-owner',processes:[{pid:123}],tasks:[{kind:'synthetic-daemon'},{kind:'synthetic-watchdog'}]};
 const operating={...common,kind:'local-operating-record-v1',installer:structuredClone(receipt),identity_before_after_equal:true,identity_before:structuredClone(identity),identity_after:structuredClone(identity),health:{http_status:200,status:'healthy',connection:'connected',kv:'ok',graph:'ready',shutdown:'running'}};
 const conversation={...common,kind:'existing-conversation-record-v1',session_id_sha256:TARGET,reader:structuredClone(receipt),producer_sha256:'7'.repeat(64),request_counts:{sessions:1,observations:1,search:1},http_statuses:[200,200,200],observations:{total:2,rows:2,unique:2,cursor_empty:true,user:1,assistant:1},search:{mode:'keyword',format:'compact',track_access:false,truncated:false,session_id_sha256:TARGET,selected_observation_sha256:'8'.repeat(64),matched_observation_sha256:'8'.repeat(64)},raw_body_exported:false,authentication_exported:false};
 return {manifest,manifestHash:SHA,inputDigest:INPUT,qualification,operating,conversation,buildReceipt:structuredClone(receipt)};
}
function eventFixture(){
 const x=fixture(),c=x.conversation;
 x.qualification.preview.profile=EVENT_PROFILE;
 x.operating.activated_at='2026-01-01T00:00:00.000Z';
 c.kind='existing-native-event-record-v1';
 c.request_counts={native_original:1,sessions:1,observations:1,canonical_observation:1,search:1};
 c.whole_conversation_verified=false;delete c.observations;
 c.native_original={provider:'codex-app-read-thread',session_id_sha256:TARGET,kind:'assistant_final',synthetic:false,complete:true,message_id_sha256:'a'.repeat(64),turn_id_sha256:'b'.repeat(64),body_sha256:'c'.repeat(64),source_key:'d'.repeat(64),turn_started_at:'2026-01-01T00:00:01Z',turn_completed_at:'2026-01-01T00:00:02Z'};
 c.observation={id_sha256:c.search.selected_observation_sha256,session_id_sha256:TARGET,kind:'assistant_final',native_message_id_sha256:c.native_original.message_id_sha256,source_text_sha256:c.native_original.body_sha256,body_sha256:c.native_original.body_sha256,source_key:'d'.repeat(64),deleted:false,timestamp:'2026-01-01T00:00:02.500Z'};
 c.automatic_collection={observed_at:'2026-01-01T00:00:03.000Z',triggered_capture:false,triggered_drain:false};
 c.search.query_sha256='e'.repeat(64);
 return x;
}

test('explicit single-event mode does not require a full inventory or qualify the whole conversation',()=>{
 const x=eventFixture(),r=verifyPreviewRecordContract(x);
 assert.equal(r.profile,EVENT_PROFILE);assert.equal(r.conversation_scope,'single_native_event');
 assert.equal(r.whole_conversation_verified,false);assert.equal(r.production_qualified,false);
 assert.equal(r.windows4,'not_run');assert.equal(r.full_native_e2e,'not_run');
 assert.throws(()=>verifyQualificationRecordContract(x));
});
test('complete-inventory mode cannot admit the event record and event mode cannot relabel an old partial page',()=>{
 const x=eventFixture();x.qualification.preview.profile=PROFILE;assert.throws(()=>verifyPreviewRecordContract(x));
 const y=fixture();y.qualification.preview.profile=EVENT_PROFILE;y.conversation.observations={total:813,rows:100,unique:100,cursor_empty:false,user:50,assistant:50};assert.throws(()=>verifyPreviewRecordContract(y));
});
const eventMutations={
 'unconfirmed native source':x=>x.conversation.native_original.provider='canonical-observation',
 'native target mismatch':x=>x.conversation.native_original.session_id_sha256='f'.repeat(64),
 'missing message identity':x=>delete x.conversation.native_original.message_id_sha256,
 'missing turn identity':x=>delete x.conversation.native_original.turn_id_sha256,
 'synthetic example':x=>x.conversation.native_original.synthetic=true,
 'partial original':x=>x.conversation.native_original.complete=false,
 'nonfinal traffic':x=>x.conversation.native_original.kind='assistant_commentary',
 'missing activation':x=>delete x.operating.activated_at,
 'old candidate event':x=>x.operating.activated_at='2026-01-01T00:00:04Z',
 'unknown original time':x=>x.conversation.native_original.turn_started_at=null,
 'reversed turn':x=>x.conversation.native_original.turn_started_at='2026-01-01T00:00:04Z',
 'source before turn':x=>x.conversation.observation.timestamp='2026-01-01T00:00:00Z',
 'source past turn bound':x=>x.conversation.observation.timestamp='2026-01-01T00:00:03Z',
 'read before source event':x=>x.conversation.automatic_collection.observed_at='2026-01-01T00:00:01Z',
 'canonical target mismatch':x=>x.conversation.observation.session_id_sha256='f'.repeat(64),
 'canonical role mismatch':x=>x.conversation.observation.kind='user',
 'canonical native ID mismatch':x=>x.conversation.observation.native_message_id_sha256='f'.repeat(64),
 'source body mismatch':x=>x.conversation.observation.source_text_sha256='f'.repeat(64),
 'stored body mismatch':x=>x.conversation.observation.body_sha256='f'.repeat(64),
 'source key absent':x=>delete x.conversation.observation.source_key,
 'source key mismatch':x=>x.conversation.observation.source_key='f'.repeat(64),
 'deleted observation':x=>x.conversation.observation.deleted=true,
 'search selected different row':x=>x.conversation.observation.id_sha256='f'.repeat(64),
 'forced capture':x=>x.conversation.automatic_collection.triggered_capture=true,
 'forced drain':x=>x.conversation.automatic_collection.triggered_drain=true,
 'whole conversation claim':x=>x.conversation.whole_conversation_verified=true,
 'duplicate native read':x=>x.conversation.request_counts.native_original=2,
 'missing canonical read':x=>delete x.conversation.request_counts.canonical_observation,
 'literal filter as search':x=>x.conversation.search.mode='literal-q',
 'raw body export':x=>x.conversation.raw_body_exported=true,
 'authentication export':x=>x.conversation.authentication_exported=true,
 'unknown top-level body':x=>x.conversation.raw='FAKE_SYNTHETIC_BODY_SENTINEL',
 'unknown original body':x=>x.conversation.native_original.text='FAKE_SYNTHETIC_BODY_SENTINEL',
 'unknown canonical body':x=>x.conversation.observation.narrative='FAKE_SYNTHETIC_BODY_SENTINEL',
 'unknown search query':x=>x.conversation.search.query='FAKE_SYNTHETIC_QUERY_SENTINEL',
 'unknown receipt content':x=>x.conversation.reader.body='FAKE_SYNTHETIC_BODY_SENTINEL',
};
for(const [name,mutate] of Object.entries(eventMutations))test('event mode rejects '+name,()=>{const x=eventFixture();mutate(x);assert.throws(()=>verifyPreviewRecordContract(x));});
test('later log append does not change proof of the pinned event',()=>{
 const x=eventFixture();x.operating.activated_at='2026-01-01T00:00:01.500Z';
 assert.equal(verifyPreviewRecordContract(x).conversation_scope,'single_native_event');
});
test('a turn may start before activation when its selected final event is after activation',()=>{
 const x=eventFixture();x.conversation.native_original.turn_started_at='2025-12-31T23:59:00Z';
 assert.equal(verifyPreviewRecordContract(x).conversation_scope,'single_native_event');
});

function readerFixture(){
 const sessionId='00000000-0000-4000-8000-000000000001',project='synthetic-project',agentId='synthetic-agent',query='SYNTHETIC_QUERY';
 const native={provider:'codex-app-read-thread',sessionId,synthetic:false,maxOutputCharsPerItem:3500,turn:{id:'synthetic-turn',status:'completed',startedAt:1767225599,completedAt:1767225602},message:{id:'synthetic-message',phase:'final_answer',text:'FAKE_SYNTHETIC_BODY_SENTINEL SYNTHETIC_QUERY'}};
 const key=hash(JSON.stringify(['codex-native-v1',sessionId,'assistant_final',native.message.id])),id='obs_codex_'+key;
 const row={id,sessionId,project,agentId,narrative:native.message.text,timestamp:'2026-01-01T00:00:02.500Z',codexSource:{version:1,key,nativeMessageId:native.message.id,kind:'assistant_final',timestamp:'2026-01-01T00:00:02.500Z',textDigest:hash(native.message.text)}};
 const session={id:sessionId,project,agentId};let appended=0;const calls=[];
 const effects={canonicalGet:async(scope,wanted)=>{calls.push({stage:'canonical',scope,key:wanted});assert.equal(wanted,id);return structuredClone(row);},request:async spec=>{
  calls.push(structuredClone(spec));let data;
  if(spec.stage==='sessions')data={total:1,sessions:[session],nextCursor:null};
  if(spec.stage==='observations')data={total:813+appended,observations:[{...row,raw:'FAKE_SYNTHETIC_BODY_SENTINEL'}],nextCursor:'incomplete-inventory'};
  if(spec.stage==='search')data={format:'compact',truncated:false,results:[{obsId:id,sessionId,project,sourceKind:'assistant',query:'FAKE_SYNTHETIC_QUERY_SENTINEL'}]};
  return {status:200,data};
 }};
 return {input:{native,sessionId,project,agentId,query,activatedAt:'2026-01-01T00:00:01Z'},effects,calls,row,append:()=>appended++};
}
test('actual reader implementation uses only scoped reads and projects body/query out of evidence',async()=>{
 const f=readerFixture(),result=await readNativeEvent(f.input,f.effects),serialized=JSON.stringify(result);
 assert(!serialized.includes('FAKE_SYNTHETIC')&&!serialized.includes(f.input.query)&&!serialized.includes(f.input.native.message.text));
 assert.deepEqual(result.request_counts,{native_original:1,sessions:1,observations:1,canonical_observation:1,search:1});
 const search=f.calls.find(x=>x.stage==='search');assert.equal(search.method,'POST');assert.equal(search.path,'/agentmemory/search');assert.equal(search.body.searchMode,'keyword');assert.equal(search.body.trackAccess,false);assert.equal(search.body.format,'compact');
 assert.equal(f.calls.length,4);assert(f.calls.every(x=>!x.path||!/(capture|drain)/.test(x.path)));
 const x=eventFixture();Object.assign(x.conversation,result);x.qualification.preview.target_session_id_sha256=result.session_id_sha256;
 assert.equal(verifyPreviewRecordContract(x).profile,EVENT_PROFILE);
 f.append();assert.deepEqual((await readNativeEvent(f.input,f.effects)).observation,result.observation);
});
test('reader refuses native/canonical mismatch before searching and never retries a failing transport',async()=>{
 const f=readerFixture();f.row.codexSource.nativeMessageId='other-message';await assert.rejects(()=>readNativeEvent(f.input,f.effects));assert(!f.calls.some(x=>x.stage==='search'));
 const g=readerFixture();let requests=0;g.effects.request=async()=>{requests++;throw Error('FAKE_PRIVATE_TRANSPORT_DETAIL');};await assert.rejects(()=>readNativeEvent(g.input,g.effects));assert.equal(requests,1);
});
test('reader bounds the decoded response and rejects invalid UTF-8 or JSON',async()=>{
 await assert.rejects(()=>boundedEventJson(new Response(new Uint8Array(2097153))));
 await assert.rejects(()=>boundedEventJson(new Response(new Uint8Array([255]))));
 await assert.rejects(()=>boundedEventJson(new Response('not json')));
 assert.deepEqual(await boundedEventJson(new Response('{"safe":true}',{status:200})),{status:200,data:{safe:true}});
});
test('native input retains Korean across every byte boundary and binds actual turn times',async()=>{
 const f=readerFixture();f.input.native.message.text+=' 한글 분할 입력';
 const native=f.input.native,value={native,query:f.input.query};
 const pin={session_id:native.sessionId,native_message_id:native.message.id,native_turn_id:native.turn.id,turn_started_at_epoch_seconds:native.turn.startedAt,turn_completed_at_epoch_seconds:native.turn.completedAt,body_sha256:hash(native.message.text),query_sha256:hash(value.query)};
 const bytes=Buffer.from(JSON.stringify(value));
 const stream=async function*(){for(let i=0;i<bytes.length;i++)yield bytes.subarray(i,i+1);};
 assert.deepEqual(await readPinnedNativeEventInput(stream(),pin),value);
 for(const field of ['turn_started_at_epoch_seconds','turn_completed_at_epoch_seconds'])await assert.rejects(()=>readPinnedNativeEventInput(stream(),{...pin,[field]:pin[field]+1}));
 const raw=async function*(buffer){yield buffer;};
 await assert.rejects(()=>readPinnedNativeEventInput(raw(new Uint8Array([255])),pin));
 await assert.rejects(()=>readPinnedNativeEventInput(raw(new Uint8Array(65537)),pin));
 await assert.rejects(()=>readPinnedNativeEventInput(raw(Buffer.from('{')),pin));
});
test('in-memory fake records validate grammar only, never formal distribution qualification',()=>{
 const r=verifyPreviewRecordContract(fixture());assert.equal(r.validation,'preview_record_contract');assert.equal(r.production_qualified,false);assert.equal(r.windows4,'not_run');assert.equal(r.full_native_e2e,'not_run');assert(!Object.hasOwn(r,'distribution_evidence'));assert.equal(r.whole_database_or_original_equivalence_verified,false);
});
const mutations={
 'missing build receipt':x=>delete x.buildReceipt,
 'nonzero build exit':x=>x.buildReceipt.exit=1,
 'unknown build exit':x=>x.buildReceipt.exit=null,
 'missing build stream digest':x=>delete x.buildReceipt.stdout_sha256,
 'source commit mismatch':x=>x.qualification.source_commit='a'.repeat(40),
 'manifest mismatch':x=>x.qualification.manifest_sha256='a'.repeat(64),
 'payload mismatch':x=>x.qualification.payload_digest='a'.repeat(64),
 'input digest mismatch':x=>x.qualification.source_input_digest='a'.repeat(64),
 'stable version':x=>x.manifest.downstream_version='1.0.0',
 'unknown profile':x=>x.qualification.preview.profile='unknown',
 'private property even null':x=>x.qualification.storage_lifecycle=null,
 'skipped build':x=>x.manifest.tests_skipped=true,
 'skipped qualification':x=>x.qualification.tests_skipped=true,
 'full Windows claim':x=>x.qualification.windows_e2e={fresh_install:'passed'},
 'full native claim':x=>x.qualification.operating_e2e={success:true},
 'formal production claim':x=>x.qualification.production_qualified=true,
 'formal evidence claim':x=>x.qualification.distribution_evidence=true,
 'nested production claim':x=>x.qualification.preview.production_qualified=false,
 'Windows changed to passed':x=>x.qualification.preview.windows4='passed',
 'native changed to passed':x=>x.qualification.preview.full_native_e2e='passed',
 'target absent':x=>delete x.qualification.preview.target_session_id_sha256,
 'operating proof absent':x=>delete x.operating,
 'operating source stale':x=>x.operating.source_commit='a'.repeat(40),
 'operating manifest stale':x=>x.operating.manifest_sha256='a'.repeat(64),
 'operating install absent':x=>delete x.operating.install_manifest_sha256,
 'operating runtime stale':x=>x.operating.runtime='rOther',
 'operating fake marker':x=>x.operating.synthetic=true,
 'installer nonzero':x=>x.operating.installer.exit=1,
 'installer no PID':x=>x.operating.installer.pid=null,
 'installer no birth':x=>x.operating.installer.creation_filetime_text='',
 'identity incomplete':x=>x.operating.identity_before.processes=[],
 'identity tasks absent':x=>x.operating.identity_after.tasks=[],
 'identity process changed':x=>x.operating.identity_after.processes[0].pid=124,
 'identity ownership absent':x=>x.operating.identity_after.official_worktree_ownership=false,
 'identity source preservation absent':x=>x.operating.identity_after.source_registration_unchanged=false,
 'health non200':x=>x.operating.health.http_status=503,
 'health degraded':x=>x.operating.health.status='degraded',
 'health missing shutdown':x=>delete x.operating.health.shutdown,
 'conversation absent':x=>delete x.conversation,
 'conversation fake marker':x=>x.conversation.synthetic=true,
 'conversation stale run':x=>x.conversation.run_id='20260101T000000001Z',
 'conversation stale install':x=>x.conversation.install_manifest_sha256='a'.repeat(64),
 'conversation wrong target':x=>x.conversation.session_id_sha256='a'.repeat(64),
 'conversation no producer':x=>delete x.conversation.producer_sha256,
 'conversation nonzero exit':x=>x.conversation.reader.exit=1,
 'reader missing stdout digest':x=>delete x.conversation.reader.stdout_sha256,
 'reader invalid stdout digest':x=>x.conversation.reader.stdout_sha256='FAKE_CONTENT_SENTINEL',
 'reader missing stderr digest':x=>delete x.conversation.reader.stderr_sha256,
 'reader invalid stderr digest':x=>x.conversation.reader.stderr_sha256='1'.repeat(63),
 'conversation extra search':x=>x.conversation.request_counts.search=2,
 'conversation non200':x=>x.conversation.http_statuses[1]=404,
 'observation page partial':x=>x.conversation.observations.cursor_empty=false,
 'observation count mismatch':x=>x.conversation.observations.rows=1,
 'observation duplicate':x=>x.conversation.observations.unique=1,
 'observation no user':x=>x.conversation.observations.user=0,
 'observation no assistant':x=>x.conversation.observations.assistant=0,
 'search hybrid':x=>x.conversation.search.mode='hybrid',
 'search full output':x=>x.conversation.search.format='full',
 'search tracking enabled':x=>x.conversation.search.track_access=true,
 'search partial':x=>x.conversation.search.truncated=true,
 'search ID mismatch':x=>x.conversation.search.matched_observation_sha256='a'.repeat(64),
 'search session mismatch':x=>x.conversation.search.session_id_sha256='a'.repeat(64),
 'body export':x=>x.conversation.raw_body_exported=true,
 'auth export':x=>x.conversation.authentication_exported=true,
};
for(const [name,mutate] of Object.entries(mutations))test('reject '+name,()=>{const x=fixture();mutate(x);assert.throws(()=>verifyPreviewRecordContract(x));});
for(const name of ['source','adapter','packaging']){
 test('reject missing suite '+name,()=>{const x=fixture();delete x.qualification.suites[name];assert.throws(()=>verifyPreviewRecordContract(x));});
 test('reject failing suite '+name,()=>{const x=fixture();x.qualification.suites[name].failed=1;assert.throws(()=>verifyPreviewRecordContract(x));});
}
test('reject packaging skip even with reason',()=>{const x=fixture();Object.assign(x.qualification.suites.packaging,{skipped:1,total:2,skip_reason:'synthetic'});assert.throws(()=>verifyPreviewRecordContract(x));});
test('unchanged full verifier still rejects this incomplete full qualification',()=>{assert.throws(()=>verifyQualificationRecordContract(fixture()));});
test('formal verifier baseline includes the reviewed scoped natural collection checks', async () => {
 const script = await readFile(join(ROOT, '../verification/distribution-qualification.mjs'), 'utf8');
 assert.equal(hash(Buffer.from(script.replaceAll('\r\n', '\n'))), '5ba0856fb3b1a89ff992e90ebbf7d4a9253ba71dcedffd89873ab7c32898b01e');
});
test('packager default/full validation guards remain literal, preview is explicit and separately labelled',async()=>{
 const candidate=(await readFile(join(ROOT,'../Build-NpmDistribution.ps1'),'utf8')).replaceAll('\r\n','\n');
 const start=candidate.indexOf('$sourceRoot ='),end=candidate.indexOf('$node =');
 assert(start>=0&&end>start);assert.equal(hash(Buffer.from(candidate.slice(start,end))),'94304e1145554d84e89b61c2e9344e7def1d4cfc3e7dd15069e11543f4a908f7');
 const command="& $node (Join-Path $PSScriptRoot 'verification\\distribution-qualification.mjs') verify $sourceRoot $release $QualificationPath $head";
 assert.equal(candidate.split(command).length-1,1);assert(candidate.includes("[string]$QualificationProfile = 'full'"));
 assert(candidate.includes("if ($QualificationProfile -eq 'full') {\n"+command));
 assert(candidate.includes('verify-bounded-preview'));assert(candidate.includes("'PREVIEW-SCOPE.json'"));
 assert(candidate.indexOf('[void][IO.Directory]::CreateDirectory($output)')>candidate.indexOf("Bounded preview returned an invalid qualification scope."));
 assert(candidate.includes("production_qualified = $false"));assert(!candidate.includes('-Skip')&&!candidate.includes('ExecutionPolicy'));
});
test('original-evidence reference rejects absent, traversal, absolute and changed bytes',async()=>{
 const root=await fixtureRoot('fixture-ref-'),bytes=Buffer.from(JSON.stringify({test_fixture_only:true}));
 await writeFile(join(root,'proof.json'),bytes,{flag:'wx'});
 assert.deepEqual(await readEvidenceRef(root,{path:'proof.json',sha256:hash(bytes)}),{test_fixture_only:true});
 for(const ref of [{path:'../proof.json',sha256:hash(bytes)},{path:join(root,'proof.json'),sha256:hash(bytes)},{path:'proof.json',sha256:'a'.repeat(64)},{path:'missing.json',sha256:hash(bytes)}])await assert.rejects(()=>readEvidenceRef(root,ref));
});
test('suite summaries must match original fake log bytes; no real suite is claimed',async()=>{
 const root=await fixtureRoot('fixture-suites-'),x=fixture();
 const logs={source:'Tests  1 passed (1)\n',adapter:'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',packaging:'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'};
 for(const [name,text] of Object.entries(logs)){const file=join(root,name+'.txt');await writeFile(file,text,{flag:'wx'});Object.assign(x.qualification.suites[name],{log_path:file,log_sha256:hash(Buffer.from(text))});}
 await verifySuiteEvidence(root,x.qualification);
 x.qualification.suites.source.passed=2;await assert.rejects(()=>verifySuiteEvidence(root,x.qualification));x.qualification.suites.source.passed=1;
 x.qualification.suites.source.log_sha256='a'.repeat(64);await assert.rejects(()=>verifySuiteEvidence(root,x.qualification));
});
test('missing actual logs/records fail file-level admission; no preview assets created',async()=>{
 const x=fixture();x.qualification.preview.original_records={};const root=await fixtureRoot('fixture-missing-');await assert.rejects(()=>verifyPreviewEvidenceFiles({...x,evidenceRoot:root}));
});
test('file admission retains the selected event scope and checks every original byte binding',async()=>{
 const x=eventFixture(),root=await fixtureRoot('fixture-event-files-');
 const logs={source:'Tests  1 passed (1)\n',adapter:'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',packaging:'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'};
 for(const [name,text] of Object.entries(logs)){const file=join(root,name+'.txt');await writeFile(file,text,{flag:'wx'});Object.assign(x.qualification.suites[name],{log_path:file,log_sha256:hash(Buffer.from(text))});}
 x.qualification.preview.original_records={};
 for(const [name,value] of Object.entries({build:x.buildReceipt,operating:x.operating,conversation:x.conversation})){
  const path=name+'.json',bytes=Buffer.from(JSON.stringify(value));await writeFile(join(root,path),bytes,{flag:'wx'});
  x.qualification.preview.original_records[name]={path,sha256:hash(bytes)};
 }
 const result=await verifyPreviewEvidenceFiles({...x,evidenceRoot:root});
 assert.equal(result.validation,EVENT_PROFILE);assert.equal(result.conversation_scope,'single_native_event');assert.equal(result.whole_conversation_verified,false);
 await writeFile(join(root,'conversation.json'),JSON.stringify({...x.conversation,whole_conversation_verified:true}));
 await assert.rejects(()=>verifyPreviewEvidenceFiles({...x,evidenceRoot:root}));
});
