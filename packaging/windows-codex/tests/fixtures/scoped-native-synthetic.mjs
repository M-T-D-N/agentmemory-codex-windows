import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {spawnSync} from 'node:child_process';
import {hash,payloadDigest,sourceInputDigest} from '../../verification/distribution-qualification.mjs';
import {fixture} from './windows-evidence-synthetic.mjs';
import {saveUnconfirmedEvidence,confirmNativeEvidence} from '../../verification/native-evidence-store.mjs';
const repoURL=new URL('../../../../',import.meta.url);
const t0 = Date.parse('2026-01-02T00:00:00Z'), time = seconds => new Date(t0 + seconds * 1000).toISOString();
const json = value => Buffer.from(JSON.stringify(value));

async function make(t, change = () => {}, {trackedSource = false} = {}) {
  const parent = await realpath(process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT);
  const root = await mkdtemp(join(parent, 'scoped-binding-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    assert.equal(await realpath(root), root);
    await rm(root, {recursive: true});
  });
  let sourceRoot, inputDigest;
  if (trackedSource) {
    sourceRoot = join(root, 'synthetic-source');
    await mkdir(sourceRoot);
    await writeFile(join(sourceRoot, 'fixture.txt'), 'synthetic source', {flag:'wx'});
    for (const args of [['init', '--quiet'], ['add', '--', 'fixture.txt']]) {
      const git = spawnSync('git', args, {cwd: sourceRoot, encoding:'utf8', windowsHide:true});
      assert.ifError(git.error);
      assert.equal(git.status, 0, git.stderr);
    }
    inputDigest = (await sourceInputDigest(sourceRoot, ['fixture.txt'])).sha256;
  }
  const w = fixture(false, root, 'rollback_failed', false, true, inputDigest), manifest = JSON.parse(w.context.manifestBytes);
  const project = 'synthetic-project', sessionId = 'synthetic-session', agentId = 'synthetic-agent', wire = 'native-final-wire', turn = 'native-turn';
  const sourceKey = hash(JSON.stringify(['codex-native-v1',sessionId,'assistant_final',wire])), observationId = 'obs_codex_' + sourceKey;
  const userKey = hash(JSON.stringify(['codex-native-v1',sessionId,'user','native-user-wire']));
  const query = 'synthetic', body = 'synthetic final body', userBody = 'synthetic user question', executionId = '22222222-2222-4222-8222-222222222222';
  const selected = { rows:[39,1,11,34].map((count,n)=>({ id:'protected-session-'+n, identities:Array.from({length:count},(_,i)=>({id:'protected-'+n+'-'+i})) })) };
  const selectionBytes = json(selected), selectionSha = hash(selectionBytes);
  const baseline = { at:time(-100), release:'predecessor', manifestSha256:'d'.repeat(64), protectedPreservation:{ version:1, selectionSha256:selectionSha, authCiphertextSha256:hash('inert encrypted fixture'),
    sessions:selected.rows.map(row=>({id:row.id,identitySha256:hash(row.id),archiveSha256:hash('session archive '+row.id),observations:row.identities.map(item=>({id:item.id,rowSha256:hash(item.id),archiveSha256:hash('archive '+item.id)}))})) } };
  const baselineBytes = json(baseline);
  const config = { profile:'native-target-with-pretransition-holds-v1', requireFreshGraph:true, expectedRevision:manifest.release_revision, project,sessionId,query,
    existingGraphObservationId:'existing-observation', selectionPath:join(root,'selection.json'),preservationSelectionSha256:selectionSha,
    baselinePath:join(root,'baseline.json'),preservationBaselineSha256:hash(baselineBytes),preservationPredecessorManifestSha256:baseline.manifestSha256,
    nativeEventPin:{ executionId,session_id:sessionId,project,agent_id:agentId,activated_at:time(-20),observation_id:observationId,native_message_id:wire,native_turn_id:turn,
      turn_started_at_epoch_seconds:t0/1000,turn_completed_at_epoch_seconds:t0/1000+6,body_sha256:hash(body),query_sha256:hash(query),
      recall:{ui_message_id:'app-user-item-distinct',observation_id:'obs_codex_'+userKey,body_sha256:hash(userBody),source_identity_sha256:hash('native header')} } };
  const target = {project,sessionId,observationId,sourceKey,narrativeDigest:hash(JSON.stringify(body)),queryDigest:hash(query)};
  const extraction = {version:1,id:observationId,sessionId,project,outcome:'extracted',completedAt:time(4),analyzer:hash('Qwen analyzer'),graphEpoch:'generation:test',inputDigest:hash('typed full input'),sourceKeyDigest:hash(sourceKey),extractionRunId:'33333333-3333-4333-8333-333333333333'};
  const natural = {kind:'existing-native-event-record-v1',session_id_sha256:hash(sessionId),request_counts:{native_original:1,sessions:1,observations:1,canonical_observation:1,search:1},http_statuses:[200,200,200],whole_conversation_verified:false,
    native_original:{provider:'codex-app-read-thread',session_id_sha256:hash(sessionId),kind:'assistant_final',synthetic:false,complete:true,message_id_sha256:hash(wire),turn_id_sha256:hash(turn),body_sha256:hash(body),source_key:sourceKey,turn_started_at:time(0),turn_completed_at:time(6)},
    observation:{id_sha256:hash(observationId),session_id_sha256:hash(sessionId),kind:'assistant_final',native_message_id_sha256:hash(wire),source_text_sha256:hash(body),body_sha256:hash(body),source_key:sourceKey,deleted:false,timestamp:time(3)},
    automatic_collection:{observed_at:time(8),triggered_capture:false,triggered_drain:false},
    search:{mode:'keyword',format:'compact',track_access:false,truncated:false,session_id_sha256:hash(sessionId),selected_observation_sha256:hash(observationId),matched_observation_sha256:hash(observationId),query_sha256:hash(query)},raw_body_exported:false,authentication_exported:false};
  const recall = {kind:'codex-native-recall-prefix-v1',sessionIdSha256:hash(sessionId),projectSha256:hash(project),agentIdSha256:hash(agentId),turnIdSha256:hash(turn),
    uiItemIdSha256:hash(config.nativeEventPin.recall.ui_message_id),userMessageIdSha256:hash('native-user-wire'),sourceIdentityDigest:config.nativeEventPin.recall.source_identity_sha256,userSourceKey:userKey,
    userTextDigest:hash(userBody),userBodyDigest:hash(userBody),promptDigest:hash(userBody),querySha256:hash('independent hook query'),hookRecordSha256:hash('developer hook'),sourceSnapshotSha256:hash('file snapshot'),
    userOrdinalVerified:false,coverage:'bounded-pre-model-prefix',hookStatus:'candidates',wholeTurnVerified:false,retrievalExecutionVerified:false,semanticVerification:false,rawBodyExported:false,authenticationExported:false};
  const result = {preserved:85,authenticationPreserved:true,natural,automaticRecall:recall,
    protectedPreservation:{scope:'selected-canonical-observations-and-archive-markers',observations:85,sessionCount:4,perSessionCounts:[39,1,11,34],selectionSha256:selectionSha,baselineSha256:hash(baselineBytes),selectionPinMatched:true,authenticationPreserved:true,observationRowsPreserved:true,selectedArchiveMarkersPreserved:true,wholeDatabaseEquivalence:false},
    freshGraph:{status:'verified-extraction',sourceId:observationId,sourceKey,graphEpoch:extraction.graphEpoch,graphRevision:hash('active graph'),nodes:['new-node'],queried:1,extraction},
    existingGraph:{status:'current-linked-node',sourceId:config.existingGraphObservationId,sourceKey:hash('existing-key'),graphEpoch:extraction.graphEpoch,graphRevision:hash('active graph'),nodes:['old-node'],queried:1},
    localQwen:{provider:'local-qwen',analyzer:extraction.analyzer,model:'Qwen synthetic metadata',auditedAt:time(5),completedAt:extraction.completedAt,observationId,extractionRunId:extraction.extractionRunId} };
  const worker = manifest.immutable_files.find(file=>file.path.endsWith('/dist/index.mjs'));
  const native = {executionId,startedAt:time(10),completedAt:time(20),success:false,verificationPassed:true,profile:config.profile,verificationScope:'scoped_profile_execution',full_native_e2e:'not_qualified',targetVerified:true,target,
    identity:{sourceCommit:manifest.source_commit,releaseManifestHash:hash(w.context.manifestBytes),runtime:manifest.release_revision,runtimeHash:worker.sha256,activationAt:config.nativeEventPin.activated_at,
      verifierHash:hash(await readFile(new URL('packaging/windows-codex/verification/native-capture-e2e.mjs',repoURL))),
      operatingWrapperHash:hash(await readFile(new URL('packaging/windows-codex/verification/native-operating-e2e.mjs',repoURL)))},
    workerIdentity:time(-10),workerChecks:Array.from({length:7},(_,n)=>({worker:time(-10),at:time(10+n/10)})), stages:{} };
  for (const [n,name] of ['worker-start','capture','discovery','drain','search','status','qualification'].entries()) native.stages[name]={status:'passed',startedAt:time(10+n/10),completedAt:time(10+n/10+.05),result:{}};
  native.stages['worker-start'].result={body:{nativeCapture:{batch:{workerStartedAt:native.workerIdentity}}}};
  native.stages.capture.result={sessionId,status:'caught_up',bytesReadThrough:100,snapshotBytes:100,issue:null,sourceHoldCount:0,unresolvedCaptureCount:0,indexPending:false,inserted:0,captured:0};
  native.stages.search.result={observationId,sourceKey}; native.stages.qualification.result=result;
  native.stages.discovery={...native.stages.discovery,status:'failed',error:'Existing discovery issues',result:{unknown:7,failures:[],cycleComplete:true}};
  native.stages.drain={...native.stages.drain,status:'failed',error:'Existing discovery issues',result:{captureUnknown:3,graphFailures:0}};
  native.stages.status={...native.stages.status,status:'failed',error:'Actionable diagnostic failure',result:{nativeCapture:{issueCount:3},problems:[{level:'warn',id:'native-discovery-attention'}]}};
  const x = {root,sourceRoot,w,manifest,config,selected,baseline,native,result,qualification:{...w.qualification}};
  await change(x);
  for (const [path,bytes] of w.files) {
    assert(resolve(path).toLowerCase().startsWith(resolve(root).toLowerCase()+'\\'),'Fixture write escaped its owned root');
    await mkdir(resolve(path,'..'),{recursive:true}); await writeFile(path,bytes,{flag:'wx'});
  }
  await writeFile(join(w.context.releaseRoot,'release-manifest.json'),w.context.manifestBytes,{flag:'wx'});
  const put = async (path,bytes) => {await writeFile(path,bytes,{flag:'wx'});return {path,sha256:hash(bytes)};};
  await put(config.selectionPath,json(x.selected)); await put(config.baselinePath,json(x.baseline));
  const configRef = await put(join(root,'native-config.json'),json(config));
  const evidenceRoot=join(root,'native'); const ack=await saveUnconfirmedEvidence(evidenceRoot,native); await confirmNativeEvidence(evidenceRoot,{...ack,exitCode:0});
  const q=x.qualification;
  Object.assign(q,{schema_version:1,tests_skipped:false,payload_digest:payloadDigest(manifest),environment:{node:process.version,pnpm:'synthetic',powershell:'synthetic',platform:'win32'},suites:{}});
  for(const name of ['source','adapter','packaging']){
    const bytes=Buffer.from(name==='source'?'Tests 1 passed (1)\n':'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n');
    const ref=await put(join(root,name+'.log'),bytes);q.suites[name]={status:'passed',passed:1,failed:0,cancelled:0,skipped:0,total:1,log_path:ref.path,log_sha256:ref.sha256};
  }
  for(const name of ['fresh_install','restart','managed_update','failure_recovery']) q.windows_e2e[name]='passed';
  q.windows_e2e.source_commit=q.source_commit;q.windows_e2e.manifest_sha256=q.manifest_sha256;
  q.windows_e2e.evidence=await put(join(root,'windows.json'),json(w.result));
  q.scoped_operating_e2e={config:configRef,evidence_root:evidenceRoot,process_outcome:{executionId,resultHash:ack.resultHash,exitCode:0}};
  const qRef=await put(join(root,'qualification.json'),json(q));
  x.input={releaseRoot:w.context.releaseRoot,qualificationPath:qRef.path,qualificationSha256:qRef.sha256,inputDigest:manifest.source_input_digest};
  x.evidenceRoot=evidenceRoot; return x;
}


export {make};
