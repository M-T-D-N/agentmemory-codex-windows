import assert from 'node:assert/strict';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {resolve,relative,isAbsolute,dirname,join,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {hash,payloadDigest,sourceInputDigest,parseSuiteLog} from './distribution-qualification.mjs';

export const PROFILE='bounded-operating-preview-v1';
export const EVENT_PROFILE='bounded-native-event-preview-v1';
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const count=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>Number.isSafeInteger(x)&&x>0;
const receipt=x=>obj(x)&&x.exit===0&&positive(x.pid)&&typeof x.creation_filetime_text==='string'&&/^\d{17,20}$/.test(x.creation_filetime_text);
const field=(x,k,v)=>assert.equal(x?.[k],v,'Preview evidence '+k+' mismatch');
const timestamp=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(x)&&Number.isFinite(Date.parse(x));
function onlyFields(value,names){assert(obj(value)&&Object.keys(value).every(key=>names.includes(key)),'Unexpected event record field');}
function verifyNativeEvent(conversation,operating,target){
 onlyFields(conversation,['source_commit','source_input_digest','manifest_sha256','payload_digest','runtime','synthetic','run_id','install_manifest_sha256','kind','session_id_sha256','reader','producer_sha256','request_counts','http_statuses','whole_conversation_verified','native_original','observation','automatic_collection','search','raw_body_exported','authentication_exported']);
 field(conversation,'kind','existing-native-event-record-v1');
 assert.deepEqual(conversation.request_counts,{native_original:1,sessions:1,observations:1,canonical_observation:1,search:1},'Unexpected event read request counts');
 field(conversation,'whole_conversation_verified',false);
 const original=conversation.native_original,row=conversation.observation,automatic=conversation.automatic_collection;
 onlyFields(original,['provider','session_id_sha256','kind','synthetic','complete','message_id_sha256','turn_id_sha256','body_sha256','source_key','turn_started_at','turn_completed_at']);
 onlyFields(row,['id_sha256','session_id_sha256','kind','native_message_id_sha256','source_text_sha256','body_sha256','source_key','deleted','timestamp']);
 onlyFields(automatic,['observed_at','triggered_capture','triggered_drain']);
 onlyFields(conversation.search,['mode','format','track_access','truncated','session_id_sha256','selected_observation_sha256','matched_observation_sha256','query_sha256']);
 onlyFields(conversation.reader,['exit','pid','creation_filetime_text','stdout_sha256','stderr_sha256']);
 field(original,'provider','codex-app-read-thread');field(original,'session_id_sha256',target);
 field(original,'kind','assistant_final');field(original,'synthetic',false);field(original,'complete',true);
 for(const key of ['message_id_sha256','turn_id_sha256','body_sha256','source_key'])assert(hex(original?.[key]),'Missing native event identity');
 for(const time of [operating.activated_at,original.turn_started_at,original.turn_completed_at,row?.timestamp,automatic?.observed_at])assert(timestamp(time),'Missing event time');
 const start=Date.parse(original.turn_started_at),end=Date.parse(original.turn_completed_at),at=Date.parse(row.timestamp),observed=Date.parse(automatic.observed_at);
 assert(Date.parse(operating.activated_at)<=at&&start<=end&&start<=at&&at<end+1000&&at<=observed,'Native event time outside activated turn');
 field(row,'session_id_sha256',target);field(row,'kind',original.kind);
 field(row,'native_message_id_sha256',original.message_id_sha256);
 field(row,'source_text_sha256',original.body_sha256);field(row,'body_sha256',original.body_sha256);
 assert(hex(row.id_sha256),'Missing canonical observation identity');
 field(row,'source_key',original.source_key);field(row,'deleted',false);
 field(automatic,'triggered_capture',false);field(automatic,'triggered_drain',false);
 field(conversation.search,'selected_observation_sha256',row.id_sha256);
 assert(hex(conversation.search.query_sha256),'Missing query digest');
}
function binding(x,manifest,manifestHash,inputDigest){
 assert(obj(x),'Missing preview evidence object');
 field(x,'source_commit',manifest.source_commit);field(x,'manifest_sha256',manifestHash);
 field(x,'payload_digest',payloadDigest(manifest));field(x,'source_input_digest',inputDigest);
 field(x,'runtime',manifest.release_revision);field(x,'synthetic',false);
 assert(typeof x.run_id==='string'&&/^\d{8}T\d{9}Z$/.test(x.run_id),'Missing run identity');
 assert(hex(x.install_manifest_sha256),'Missing installation manifest binding');
}
export function verifyPreviewRecordContract({manifest,manifestHash,inputDigest,qualification,operating,conversation,buildReceipt}){
 assert(obj(manifest)&&obj(qualification),'Missing build records');
 assert(!Object.hasOwn(qualification,'storage_lifecycle'),'Private candidates cannot be published');
 assert(/^\d+\.\d+\.\d+-preview\.\d+$/.test(manifest.downstream_version),'Bounded profile requires a preview version');
 field(manifest,'product_id','agentmemory-codex-windows');field(manifest,'build_kind','release_candidate');
 field(manifest,'tests_skipped',false);field(qualification,'schema_version',1);field(qualification,'tests_skipped',false);
 field(qualification,'source_commit',manifest.source_commit);field(qualification,'source_input_digest',inputDigest);
 field(manifest,'source_input_digest',inputDigest);field(qualification,'manifest_sha256',manifestHash);
 field(qualification,'payload_digest',payloadDigest(manifest));
 field(qualification,'library_input_digest',manifest.custom_libraries?.input_digest);
 assert(/^[a-f0-9]{40}$/.test(manifest.source_commit)&&hex(manifestHash)&&hex(inputDigest),'Invalid final identity');
 for(const name of ['node','pnpm','powershell','platform'])assert(qualification.environment?.[name],'Missing build environment');
 for(const name of ['source','adapter','packaging']){
  const suite=qualification.suites?.[name];field(suite,'status','passed');
  for(const k of ['passed','failed','skipped','cancelled','total'])assert(count(suite?.[k]),'Invalid suite counts');
  assert(suite.passed>0&&suite.failed===0&&suite.cancelled===0&&suite.total===suite.passed+suite.skipped,'Unsuccessful mandatory suite');
  if(suite.skipped)assert(typeof suite.skip_reason==='string'&&suite.skip_reason.trim(),'Unexplained suite skips');
  if(name==='packaging')assert.equal(suite.skipped,0,'Packaging tests cannot be skipped');
 }
 for(const key of ['windows_e2e','operating_e2e','production_qualified','distribution_evidence'])assert(!Object.hasOwn(qualification,key),'Full-profile claims do not belong in a bounded preview record');
 assert(receipt(buildReceipt)&&hex(buildReceipt.stdout_sha256)&&hex(buildReceipt.stderr_sha256),'Original successful build terminal receipt required');
 const preview=qualification.preview;
 assert([PROFILE,EVENT_PROFILE].includes(preview?.profile),'Unknown bounded preview profile');
 const eventMode=preview.profile===EVENT_PROFILE;
 field(preview,'windows4','not_run');field(preview,'full_native_e2e','not_run');
 assert(!Object.hasOwn(preview,'production_qualified')&&!Object.hasOwn(preview,'distribution_evidence'),'Full qualification labels are forbidden');
 assert(hex(preview.target_session_id_sha256),'User-designated target pin required');
 binding(operating,manifest,manifestHash,inputDigest);field(operating,'kind','local-operating-record-v1');
 assert(receipt(operating.installer),'Missing successful installer terminal receipt');
 assert(operating.installer.stdout_sha256&&hex(operating.installer.stdout_sha256)&&hex(operating.installer.stderr_sha256),'Missing original installer stream digests');
 field(operating,'identity_before_after_equal',true);
 for(const identity of [operating.identity_before,operating.identity_after]){
  field(identity,'status','passed');field(identity,'revision',manifest.release_revision);field(identity,'manifest',manifestHash);
  field(identity,'install_manifest_sha256',operating.install_manifest_sha256);field(identity,'run_id',operating.run_id);
  field(identity,'official_worktree_ownership',true);field(identity,'source_registration_unchanged',true);
  assert(Array.isArray(identity.processes)&&identity.processes.length>0&&Array.isArray(identity.tasks)&&identity.tasks.length===2,'Incomplete process/task evidence');
 }
 for(const key of ['root','nonce']){assert(typeof operating.identity_before[key]==='string'&&operating.identity_before[key].length>0,'Missing physical installation identity');field(operating.identity_after,key,operating.identity_before[key]);}
 assert.deepEqual(operating.identity_before.processes,operating.identity_after.processes,'Operating process identity changed');
 assert.deepEqual(operating.identity_before.tasks,operating.identity_after.tasks,'Operating task identity changed');
 const health=operating.health;
 for(const [k,v] of Object.entries({http_status:200,status:'healthy',connection:'connected',kv:'ok',graph:'ready',shutdown:'running'}))field(health,k,v);
 binding(conversation,manifest,manifestHash,inputDigest);
 field(conversation,'run_id',operating.run_id);field(conversation,'install_manifest_sha256',operating.install_manifest_sha256);
 field(conversation,'session_id_sha256',preview.target_session_id_sha256);
 assert(receipt(conversation.reader)&&hex(conversation.reader.stdout_sha256)&&hex(conversation.reader.stderr_sha256),'Missing actual reader terminal receipt or stream digests');
 assert(hex(conversation.producer_sha256),'Missing reviewed reader byte identity');
 assert.deepEqual(conversation.http_statuses,[200,200,200],'Read requests incomplete');
 if(eventMode)verifyNativeEvent(conversation,operating,preview.target_session_id_sha256);
 else{
  field(conversation,'kind','existing-conversation-record-v1');
  assert.deepEqual(conversation.request_counts,{sessions:1,observations:1,search:1},'Unexpected read request counts');
  const observations=conversation.observations;
  assert(positive(observations?.total)&&observations.total<=100&&observations.rows===observations.total&&observations.unique===observations.total,'Incomplete observation page');
  field(observations,'cursor_empty',true);
  assert(positive(observations.user)&&positive(observations.assistant)&&observations.user+observations.assistant<=observations.total,'Missing user/assistant evidence');
 }
 const search=conversation.search;
 field(search,'mode','keyword');field(search,'format','compact');field(search,'track_access',false);field(search,'truncated',false);
 field(search,'session_id_sha256',preview.target_session_id_sha256);
 assert(hex(search.selected_observation_sha256)&&search.selected_observation_sha256===search.matched_observation_sha256,'Search observation mismatch');
 field(conversation,'raw_body_exported',false);field(conversation,'authentication_exported',false);
 return {success:true,validation:'preview_record_contract',profile:preview.profile,conversation_scope:eventMode?'single_native_event':'complete_observation_inventory',whole_conversation_verified:false,production_qualified:false,source_commit:manifest.source_commit,manifest_sha256:manifestHash,source_input_digest:inputDigest,
  windows4:'not_run',full_native_e2e:'not_run',whole_database_or_original_equivalence_verified:false,evidence_authenticity:'hash-bound record contract; operator review required; not independent attestation'};
}

export async function readEvidenceRef(base,ref){
 assert(obj(ref)&&typeof ref.path==='string'&&hex(ref.sha256),'Missing original evidence reference');
 assert(!isAbsolute(ref.path)&&!ref.path.includes('\\')&&!ref.path.includes(':')&&!ref.path.split('/').some(x=>x==='..'||!x),'Invalid evidence-relative path');
 const root=resolve(base),file=resolve(root,ref.path),within=relative(root,file);
 assert(within&&!within.startsWith('..')&&!isAbsolute(within),'Evidence escapes root');
 const rootReal=await realpath(root);assert(rootReal===root,'Redirected evidence root');
 const stat=await lstat(file);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=262144,'Unsafe evidence file');
 assert(await realpath(file)===file,'Redirected evidence file');
 const bytes=await readFile(file);assert.equal(hash(bytes),ref.sha256,'Original evidence digest changed');
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));assert(obj(value),'Invalid evidence object');return value;
}
export async function verifySuiteEvidence(evidenceRoot,qualification){
 const root=resolve(evidenceRoot);
 for(const name of ['source','adapter','packaging']){
  const suite=qualification.suites?.[name];
  assert(typeof suite?.log_path==='string'&&isAbsolute(suite.log_path)&&hex(suite.log_sha256),'Original suite log reference required');
  const file=resolve(suite.log_path),inside=relative(root,file);
  assert(inside&&!inside.startsWith('..')&&!isAbsolute(inside),'Suite log outside approved evidence root');
  assert(await realpath(root)===root&&await realpath(file)===file,'Redirected suite evidence');
  const stat=await lstat(file);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=64*1024*1024,'Unsafe suite log');
  const raw=await readFile(file);assert.equal(hash(raw),suite.log_sha256,'Suite log bytes changed');
  const parsed=parseSuiteLog(name,new TextDecoder('utf-8',{fatal:true}).decode(raw));
  for(const key of ['status','passed','failed','skipped','cancelled','total'])assert.equal(suite[key],parsed[key],'Suite outcome differs from original log');
 }
}

export async function verifyPreviewEvidenceFiles({manifest,manifestHash,inputDigest,qualification,evidenceRoot}){
 const p=qualification.preview;
 assert(obj(p)&&obj(p.original_records),'Original operating and conversation records required');
 await verifySuiteEvidence(evidenceRoot,qualification);
 const buildReceipt=await readEvidenceRef(evidenceRoot,p.original_records.build);
 const operating=await readEvidenceRef(evidenceRoot,p.original_records.operating);
 const conversation=await readEvidenceRef(evidenceRoot,p.original_records.conversation);
 const result=verifyPreviewRecordContract({manifest,manifestHash,inputDigest,qualification,operating,conversation,buildReceipt});
 return {...result,validation:result.profile,original_record_hashes_checked:true};
}
function git(root,args){const r=spawnSync('git',['--no-optional-locks','-C',root,...args],{timeout:10000,maxBuffer:16*1024*1024,windowsHide:true});assert.ifError(r.error);assert.equal(r.status,0,'Source Git read failed');return r.stdout;}
async function main(){
 const [mode,sourceRoot,releaseRoot,qualificationPath,expectedCommit]=process.argv.slice(2);assert.equal(mode,'verify-bounded-preview');
 assert.equal(git(sourceRoot,['rev-parse','HEAD']).toString().trim(),expectedCommit,'Final source HEAD differs');
 assert.equal(git(sourceRoot,['status','--porcelain','--untracked-files=normal']).length,0,'Final source is dirty');
 const paths=git(sourceRoot,['ls-files','-z','--','.']).toString().split('\0').filter(Boolean);
 const snapshot=await sourceInputDigest(sourceRoot,paths),raw=await readFile(join(releaseRoot,'release-manifest.json')),manifest=JSON.parse(raw);
 assert.equal(manifest.source_commit,expectedCommit,'Final source commit mismatch');
 const location=relative(resolve(releaseRoot),resolve(qualificationPath));assert(location==='..'||location.startsWith('..'+sep)||isAbsolute(location),'Qualification must be outside immutable payload');
 const qualification=JSON.parse(await readFile(qualificationPath,'utf8'));
 const result=await verifyPreviewEvidenceFiles({manifest,manifestHash:hash(raw),inputDigest:snapshot.sha256,qualification,evidenceRoot:dirname(resolve(qualificationPath))});
 const baseline=resolve(dirname(fileURLToPath(import.meta.url)),'distribution-qualification.mjs');
 const payload=spawnSync(process.execPath,[baseline,'payload',releaseRoot],{timeout:120000,maxBuffer:1024*1024,windowsHide:true});
 assert.ifError(payload.error);assert.equal(payload.status,0,'Existing native-source/library verification failed');
 assert.equal(JSON.parse(payload.stdout.toString()).sha256,payloadDigest(manifest),'Payload digest mismatch');
 console.log(JSON.stringify(result));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{await main();}catch{console.error('Bounded preview evidence rejected; no asset admission.');process.exitCode=1;}}
