import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const sha=value=>createHash('sha256').update(value).digest('hex');
const exact=value=>typeof value==='string'&&value.length>0&&value.length<=128&&value!=='*'&&!/[\x00-\x1f]/.test(value);

export async function readPinnedNativeEventInput(stream,pin){
 const chunks=[];let bytes=0;
 for await(const chunk of stream){assert(chunk instanceof Uint8Array,'Byte input required');bytes+=chunk.byteLength;assert(bytes<=65536,'Native input exceeds byte limit');chunks.push(chunk);}
 let value;
 try { value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
 catch { throw Error('Invalid native event JSON'); }
 const {native,query}=value ?? {};
 assert(native?.sessionId===pin.session_id && native?.message?.id===pin.native_message_id && native?.turn?.id===pin.native_turn_id &&
   native?.turn?.startedAt===pin.turn_started_at_epoch_seconds && native?.turn?.completedAt===pin.turn_completed_at_epoch_seconds &&
   typeof native?.message?.text==='string' && typeof query==='string' &&
   sha(native.message.text)===pin.body_sha256 && sha(query)===pin.query_sha256, 'Native input differs from its event pin');
 return {native,query};
}

export async function readNativeEvent({native,sessionId,project,agentId,query,activatedAt},effects){
 assert(exact(sessionId)&&exact(project)&&exact(agentId),'Invalid exact event scope');
 assert(native.provider==='codex-app-read-thread'&&native.sessionId===sessionId&&native.synthetic===false,'Independent native original required');
 const {turn,message,maxOutputCharsPerItem}=native;
 assert(turn.status==='completed'&&exact(turn.id)&&Number.isSafeInteger(turn.startedAt)&&Number.isSafeInteger(turn.completedAt),'Completed native turn required');
 assert(exact(message.id)&&message.phase==='final_answer'&&typeof message.text==='string'&&message.text.length>0&&message.text.length<maxOutputCharsPerItem&&maxOutputCharsPerItem<=65536&&!message.textTruncated,'Complete native final required');
 assert(typeof query==='string'&&/^[\p{L}\p{N}_-]{3,80}$/u.test(query)&&message.text.includes(query),'Query must be a word from the pinned actual event');
 const sourceKey=sha(JSON.stringify(['codex-native-v1',sessionId,'assistant_final',message.id]));
 const id='obs_codex_'+sourceKey,bodyDigest=sha(message.text),sessionDigest=sha(sessionId);
 const statuses=[],counts={native_original:1,sessions:0,observations:0,canonical_observation:0,search:0};
 async function request(stage,method,path,body){
  assert.equal(counts[stage],0,'No automatic request retry');counts[stage]++;
  const r=await effects.request({stage,method,path,...(body?{body}:{})});statuses.push(r.status);
  assert.equal(r.status,200,'Event read HTTP failure');return r.data;
 }
 const sessionQuery=new URLSearchParams({sessionId,project,agentId,limit:'1'});
 const sessions=await request('sessions','GET','/agentmemory/sessions?'+sessionQuery);
 assert(sessions.total===1&&sessions.sessions?.length===1&&!sessions.nextCursor,'Exact canonical session missing');
 const session=sessions.sessions[0];assert(session.id===sessionId&&session.project===project&&session.agentId===agentId,'Session scope mismatch');
 counts.canonical_observation++;
 const row=await effects.canonicalGet('mem:obs:'+sessionId,id),source=row?.codexSource;
 assert(row?.id===id&&row.sessionId===sessionId&&row.project===project&&row.agentId===agentId&&!row.emptyDeletion,'Canonical observation scope/state mismatch');
 assert(source?.version===1&&source.key===sourceKey&&source.nativeMessageId===message.id&&source.kind==='assistant_final'&&!source.duplicateOfObservationId&&!source.legacyExcludedReason,'Native source identity mismatch');
 assert(source.textDigest===bodyDigest&&sha(row.narrative)===bodyDigest&&row.timestamp===source.timestamp,'Stored original bytes/time mismatch');
 const at=Date.parse(source.timestamp),start=turn.startedAt*1000,end=turn.completedAt*1000;
 assert(Number.isFinite(at)&&Date.parse(activatedAt)<=at&&start<=at&&at<end+1000&&start<=end,'Source event outside activation/turn');
 const observedAt=new Date().toISOString();assert(at<=Date.parse(observedAt),'Future source event');
 const observationQuery=new URLSearchParams({sessionId,project,agentId,limit:'100',q:query});
 const inventory=await request('observations','GET','/agentmemory/observations?'+observationQuery);
 assert(Array.isArray(inventory.observations),'Missing targeted observations');
 const selected=inventory.observations.filter(value=>value?.id===id);
 assert(selected.length===1&&selected[0].sessionId===sessionId&&selected[0].project===project&&selected[0].agentId===agentId&&sha(selected[0].narrative)===bodyDigest,'Targeted API original mismatch');
 const search=await request('search','POST','/agentmemory/search',{query,project,agentId,searchMode:'keyword',format:'compact',trackAccess:false,limit:20,token_budget:4096});
 assert(search.format==='compact'&&search.truncated===false&&Array.isArray(search.results),'Incomplete keyword response');
 const matched=search.results.filter(value=>value?.obsId===id&&value.sessionId===sessionId&&value.project===project&&value.sourceKind==='assistant');
 assert.equal(matched.length,1,'Exact observation absent from keyword search');
 return {
  kind:'existing-native-event-record-v1',session_id_sha256:sessionDigest,
  request_counts:counts,http_statuses:statuses,whole_conversation_verified:false,
  native_original:{provider:native.provider,session_id_sha256:sessionDigest,kind:'assistant_final',synthetic:false,complete:true,message_id_sha256:sha(message.id),turn_id_sha256:sha(turn.id),body_sha256:bodyDigest,source_key:sourceKey,turn_started_at:new Date(start).toISOString(),turn_completed_at:new Date(end).toISOString()},
  observation:{id_sha256:sha(id),session_id_sha256:sessionDigest,kind:'assistant_final',native_message_id_sha256:sha(source.nativeMessageId),source_text_sha256:source.textDigest,body_sha256:bodyDigest,source_key:source.key,deleted:false,timestamp:source.timestamp},
  automatic_collection:{observed_at:observedAt,triggered_capture:false,triggered_drain:false},
  search:{mode:'keyword',format:'compact',track_access:false,truncated:false,session_id_sha256:sessionDigest,selected_observation_sha256:sha(id),matched_observation_sha256:sha(matched[0].obsId),query_sha256:sha(query)},
  raw_body_exported:false,authentication_exported:false,
 };
}

export async function boundedEventJson(response){
 const reader=response.body?.getReader();assert(reader,'Missing response stream');
 const chunks=[];let bytes=0;
 try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;assert(bytes<=2097152,'Event response exceeds byte limit');chunks.push(part.value);}}
 catch(error){try{await reader.cancel();}catch{}throw error;}
 return {status:response.status,data:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))};
}
