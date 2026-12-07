import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {powershellEnvironment} from '../npm/cli.mjs';
import {make} from './fixtures/scoped-native-synthetic.mjs';
import {verifyKnownHoldNativeScopeFiles,KnownHoldEvidenceHold} from '../verification/distribution-qualification.mjs';
import {naturalProof} from './fixtures/natural-cycle-synthetic.mjs';
const moduleURL=new URL('../verification/distribution-qualification.mjs',import.meta.url);
function clearCurrent(x){
  for(const name of ['discovery','drain','status']){x.native.stages[name].status='passed';delete x.native.stages[name].error;}
  x.native.stages.discovery.result={unknown:0,failures:[],reconcileRequired:0,reconciliation:[],cycleComplete:true};
  x.native.stages.drain.result={unknown:0,failures:[],captureUnknown:0,requiresReconciliation:0,graphFailures:0,discovery:{unknown:0,reconcileRequired:0},captureCycleComplete:true};
  for (const [kind,stage] of [['discovery',x.native.stages.discovery],['capture',x.native.stages.drain]]) {
    stage.result.naturalCycleProof=naturalProof(kind,stage.result,{worker:x.native.workerIdentity,startedAt:stage.startedAt,completedAt:stage.completedAt});
  }
  x.native.stages.status.result={problems:[],nativeCapture:{readOnly:true,readAt:x.native.stages.status.startedAt,complete:true,issueCount:0,issues:[],nextOffset:null,uniqueSessionCount:0,uniqueEventCount:0,
    components:{unknownSessions:0,reconciliationSessions:0,failureSessions:0},
    currentGraph:{scope:'current_canonical_managed_sessions',project:null,complete:true,sessionCount:8,failureSessions:0,heldTransportHistorySessions:2,deferredSessions:3},
    pipeline:{scope:'server_discovery_and_graph',discoveryDetailsComplete:true,discoveryIssues:0,discoveryIssueCount:0,discoveryTargetCount:5,schedulerFailures:0,graphFailures:0,discoveryRecords:[],nextOffset:null},
    batch:{scope:'latest_drain',freshness:'current',workerStartedAt:x.native.workerIdentity,observedAt:x.native.stages.status.startedAt,lastCycleCompletedAt:x.native.stages.status.startedAt}}};
}
test('same-candidate originals close the clean current scope without claiming full qualification',async t=>{
  const x=await make(t,x=>{clearCurrent(x);delete x.config.query;});const checked=await verifyKnownHoldNativeScopeFiles(x.input);
  assert.equal(checked.current_issue_scope,'no_current_issues');assert.deepEqual(checked.known_holds,[]);assert.equal(checked.distribution_qualified,false);
  assert.equal(checked.production_qualified,false);assert.equal(checked.full_native_e2e,'not_qualified');
});
for(const [name,change,code]of[
  ['incomplete capture',x=>x.native.stages.status.result.nativeCapture.complete=false,'KNOWN_HOLD_CURRENT_CAPTURE_INCOMPLETE'],
  ['project-only graph',x=>x.native.stages.status.result.nativeCapture.currentGraph.project=x.config.project,'KNOWN_HOLD_CURRENT_GRAPH_INCOMPLETE'],
  ['current graph failure',x=>x.native.stages.status.result.nativeCapture.currentGraph.failureSessions=1,'KNOWN_HOLD_CURRENT_GRAPH_FAILURES'],
  ['missing before provenance',x=>{const c=x.native.stages.status.result.nativeCapture;c.issueCount=1;c.pipeline.discoveryIssueCount=1;},'KNOWN_HOLD_FAILURE_INPUT_PROVENANCE_MISSING'],
  ['drain snapshot observed after status completed',x=>{x.native.stages.status.result.nativeCapture.batch.observedAt='2099-01-01T00:00:00Z';},'KNOWN_HOLD_COLLECTION_CYCLE_UNVERIFIED'],
  ['capture cycle ended after status completed',x=>{x.native.stages.status.result.nativeCapture.batch.lastCycleCompletedAt='2099-01-01T00:00:00Z';},'KNOWN_HOLD_COLLECTION_CYCLE_UNVERIFIED'],
  ['unreported historical drain failure',x=>{x.native.stages.status.result.nativeCapture.pipeline.graphFailures=1;},'KNOWN_HOLD_UNMAPPED_CURRENT_DIAGNOSTIC'],
  ['missing natural coverage',x=>{delete x.native.stages.discovery.result.naturalCycleProof;},'KNOWN_HOLD_NATURAL_CYCLE_UNVERIFIED'],
  ['natural earlier page failure',x=>{x.native.stages.discovery.result.naturalCycleProof.failureCount=1;},'KNOWN_HOLD_NATURAL_CYCLE_UNVERIFIED'],
  ['natural missing page',x=>{x.native.stages.drain.result.naturalCycleProof.visited--;},'KNOWN_HOLD_NATURAL_CYCLE_UNVERIFIED'],
  ['natural old cycle',x=>{x.native.stages.discovery.result.naturalCycleProof.startedAt='2026-01-01T00:00:00Z';},'KNOWN_HOLD_NATURAL_CYCLE_UNVERIFIED'],
  ['natural other worker',x=>{x.native.stages.drain.result.naturalCycleProof.workerStartedAt='2026-01-01T00:00:00Z';},'KNOWN_HOLD_NATURAL_CYCLE_UNVERIFIED'],
])test('rejects '+name,async t=>{const x=await make(t,x=>{clearCurrent(x);change(x);});await assert.rejects(verifyKnownHoldNativeScopeFiles(x.input),e=>e instanceof KnownHoldEvidenceHold&&e.code===code);});
test('public scope selects fields instead of serializing private graph/result extras',async t=>{
  const x=await make(t,x=>{clearCurrent(x);x.native.stages.status.result.nativeCapture.currentGraph.privatePath='PRIVATE_PATH_SENTINEL';x.native.stages.discovery.result.privateDiagnostic='PRIVATE_DIAGNOSTIC_SENTINEL';x.native.stages.discovery.result.naturalCycleProof.result.privateDiagnostic='PRIVATE_DIAGNOSTIC_SENTINEL';});
  const checked=await verifyKnownHoldNativeScopeFiles(x.input);assert(!JSON.stringify(checked).includes('PRIVATE_'));
  assert.deepEqual(Object.keys(checked.current_graph).sort(),['scope','project','complete','sessionCount','failureSessions','heldTransportHistorySessions','deferredSessions'].sort());
  for(const stage of checked.global_stages)assert(Object.keys(stage).every(key=>['stage','status','resultSha256','errorSha256'].includes(key)));
});
test('confirmed target replacement and explicitly contaminated query remain rejected',async t=>{
  for(const change of [x=>x.native.target.sessionId='other-session',x=>x.config.query='PRIVATE_QUERY_SENTINEL']){
    const x=await make(t,x=>{clearCurrent(x);change(x);});await assert.rejects(verifyKnownHoldNativeScopeFiles(x.input));
  }
});
test('actual CLI returns nonzero structured HOLD for missing originals without emitting private input',()=>{
  const result=spawnSync(process.execPath,[fileURLToPath(moduleURL),'verify-with-known-holds',process.cwd(),process.cwd(),'ABSENT_PRIVATE_QUALIFICATION.json','a'.repeat(40)],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,2);assert.equal(JSON.parse(result.stdout).code,'KNOWN_HOLD_QUALIFICATION_ORIGINAL_UNAVAILABLE');assert(!result.stdout.includes('ABSENT_PRIVATE'));
});

test('actual verifier accepts a relative qualification path and supplies the Windows public scope',async t=>{
  const x = await make(t, clearCurrent, {trackedSource:true});
  const result = spawnSync(process.execPath, [fileURLToPath(moduleURL), 'verify-with-known-holds',
    x.sourceRoot, x.input.releaseRoot, 'qualification.json', x.manifest.source_commit],
    {cwd:x.root, encoding:'utf8', windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const admission = JSON.parse(result.stdout);
  assert.equal(admission.conversation_scope, 'single_completed_native_turn');
  const buildScript = fileURLToPath(new URL('../Build-NpmDistribution.ps1',import.meta.url));
  const script = `
    $ErrorActionPreference='Stop'
    Set-StrictMode -Version Latest
    $ast=[Management.Automation.Language.Parser]::ParseFile($env:AM_TEST_BUILD_SCRIPT,[ref]$null,[ref]$null)
    $function=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-PreviewScopeJson'},$false)
    . ([ScriptBlock]::Create($function.Extent.Text))
    $admission=[Console]::In.ReadToEnd() | ConvertFrom-Json
    Get-PreviewScopeJson $admission.validation $admission $admission.source_commit $env:AM_TEST_MANIFEST
  `;
  const shell=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const projected=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],
    {input:result.stdout,encoding:'utf8',windowsHide:true,timeout:15000,
      env:powershellEnvironment({...process.env, AM_TEST_BUILD_SCRIPT:buildScript, AM_TEST_MANIFEST:join(x.input.releaseRoot,'release-manifest.json')})});
  assert.ifError(projected.error);
  assert.equal(projected.status,0,projected.stderr);
  const scope=JSON.parse(projected.stdout);
  assert.equal(scope.conversation_scope,admission.conversation_scope);
  assert.equal(scope.manifest_sha256,admission.manifest_sha256);
  assert.equal(scope.windows4,'passed');
  assert.equal(scope.native_target,'passed');
  assert.equal(scope.full_native_e2e,'not_qualified');
  assert.deepEqual(scope.known_holds,[]);
  assert.equal(scope.production_qualified,false);
});
