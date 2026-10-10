const sessionId=Bun.argv[2];
if(!/^[0-9a-f-]{36}$/i.test(sessionId??''))throw new Error('PASS a local session id as the first argument');
const base=new URL(process.env.AGENTCODE_BASE_URL??'http://127.0.0.1:3107');
if(!['localhost','127.0.0.1','[::1]'].includes(base.hostname))throw new Error('This regression test only runs against the local Worker');
const root=base.origin+'/api/sessions/'+sessionId;
const request=async(path:string,init?:RequestInit)=>{
  const response=await fetch(root+path,init);
  const body=await response.json() as any;
  if(!response.ok)throw new Error('LOCAL_WORKER_HTTP_'+response.status+'_'+String(body.error??'REQUEST_FAILED'));
  return body;
};
const snapshot=await request('');
if(snapshot.bundle?.actionMode!=='console'||snapshot.mockWait!==true||snapshot.pendingAction)throw new Error('LIVE_SESSION_NOT_PAUSED_FOR_ACTIONS');
const page=await request('/turns');
const turns=(page.turns??[]).map((entry:any)=>entry.turn??entry).sort((a:any,b:any)=>a.turnId-b.turnId);
const failed=turns.at(-1);
if(failed?.failure!=='REASONING_SCHEMA_INVALID'||typeof failed.messageId!=='string')throw new Error('LATEST_TURN_IS_NOT_THE_SCHEMA_FAILURE');
const raw=[...(failed.modelCalls??[])].reverse().find((call:any)=>call.errorCode==='REASONING_SCHEMA_INVALID')?.exchange?.raw?.choices?.[0]?.message?.content;
let decision:any;
try{decision=JSON.parse(raw);}catch{throw new Error('FAILED_TURN_HAS_NO_CAPTURED_REASONING_DECISION');}
if(decision?.kind!=='action'||Object.hasOwn(decision,'reply')||typeof decision.action!=='string'||!decision.arguments||typeof decision.arguments!=='object'||Array.isArray(decision.arguments))throw new Error('FAILED_TURN_DOES_NOT_MATCH_OMITTED_INACTIVE_FIELD_REGRESSION');
const result=await request('/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),text:failed.clientInput,retryOf:failed.messageId})});
if(result.turn?.failure==='REASONING_SCHEMA_INVALID')throw new Error('REASONING_SCHEMA_INVALID_REPRODUCED_AFTER_RETRY');
if(result.turn?.failure)throw new Error('RETRY_FAILED_'+result.turn.failure);
console.log('PASS: live same-session retry accepted the action decision with its omitted inactive reply field.');
