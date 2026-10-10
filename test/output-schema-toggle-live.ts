const [sessionId,outputFile]=Bun.argv.slice(2);
if(!/^[0-9a-f-]{36}$/i.test(sessionId??'')||!outputFile)throw new Error('PASS a local session id and real output JSON file');
const base=new URL(process.env.AGENTCODE_BASE_URL??'http://127.0.0.1:3107');
if(!['localhost','127.0.0.1','[::1]'].includes(base.hostname))throw new Error('This test only runs against the local Worker');
const root=base.origin+'/api/sessions/'+sessionId;
const request=async(path:string,body?:any)=>{
  const response=await fetch(root+path,body?{method:path==='/continuations'?'POST':'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:undefined);
  const value=await response.json() as any;
  return {ok:response.ok,value};
};
const snapshot=await request(''),pending=snapshot.value.pendingAction;
if(!snapshot.ok||snapshot.value.bundle?.actionMode!=='console'||snapshot.value.mockWait!==true||!pending)throw new Error('SESSION_MUST_BE_PAUSED_AT_A_CONSOLE_ACTION');
if(pending.action==='AnswerQuestionsWithKnowledge'&&pending.outputSchema?.properties?.knowledgeSummary?.type!=='string')throw new Error('RICH_TEXT_OUTPUT_TYPE_NOT_RESOLVED');
const outputs=await Bun.file(outputFile).json() as Record<string,unknown>;
if(!outputs||typeof outputs!=='object'||Array.isArray(outputs))throw new Error('REAL_ACTION_OUTPUT_MUST_BE_AN_OBJECT');
const declared=new Set(Object.keys(pending.outputSchema?.properties??{}));
if(!Object.keys(outputs).some(key=>!declared.has(key)))throw new Error('REAL_ACTION_OUTPUT_HAS_NO_EXTRA_KEYS');
if(snapshot.value.allowExtraOutputKeys!==false) {
  const strict=await request('',{allowExtraOutputKeys:false});
  if(!strict.ok)throw new Error('COULD_NOT_SET_STRICT_OUTPUT_MODE');
}
const rejected=await request('/continuations',{pendingId:pending.id,output:outputs});
if(rejected.ok||!String(rejected.value.error).startsWith('ACTION_MOCK_OUTPUT_SCHEMA_INVALID'))throw new Error('STRICT_MODE_DID_NOT_REJECT_EXTRA_OUTPUT_KEYS');
const stillPaused=await request('');if(stillPaused.value.pendingAction?.id!==pending.id)throw new Error('INVALID_OUTPUT_RELEASED_PENDING_ACTION');
const enabled=await request('',{allowExtraOutputKeys:true});
if(!enabled.ok||enabled.value.allowExtraOutputKeys!==true)throw new Error('PERMISSIVE_OUTPUT_MODE_NOT_SAVED');
const continued=await request('/continuations',{pendingId:pending.id,output:outputs});
if(!continued.ok||continued.value.turn?.failure)throw new Error('SAME_SESSION_CONTINUATION_FAILED_'+String(continued.value.turn?.failure??continued.value.error??'UNKNOWN'));
console.log('PASS: strict mode rejected the extra key; enabled mode accepted the real output and resumed the exact pending dependency.');
