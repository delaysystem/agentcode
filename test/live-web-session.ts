import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { loadSettings } from '../launcher.ts';
import { independentSession } from './live-prompts.ts';
import { verifyBrowser, verifySetupScenarios, type BrowserScenario } from './live-browser.ts';
import { assertTrace } from './trace-check.ts';
import { SOURCES } from '../web/corpora.gen.ts';

await loadSettings();
const project=resolve(import.meta.dir,'..'),out=await mkdtemp(join(tmpdir(),'agentcode-web-live-')),state=join(out,'state');
const tenant=userInfo().username+':'+crypto.randomUUID();
let child:ReturnType<typeof Bun.spawn>|undefined;
async function start() {
  child=Bun.spawn(['setsid','bun','run','web','--persist-to',state,'--port','0','--inspector-port','0'],{cwd:project,stdout:'pipe',stderr:'pipe',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  let logs='';
  const errors=new Response(child.stderr).text();
  const reader=(child.stdout as ReadableStream<Uint8Array>).getReader();
  const ready=(async()=>{while(true){const {value,done}=await reader.read();if(done)throw Error('WEB_EXITED: '+await errors);logs+=new TextDecoder().decode(value);const m=logs.match(/Ready on (http:\/\/[^\s\u001b]+)/);if(m){(async()=>{while(!(await reader.read()).done){}})();return m[1];}}})();
  return Promise.race([ready,new Promise<never>((_,reject)=>{setTimeout(()=>reject(Error('WEB_START_TIMEOUT')),45000).unref();})]);
}
async function stop(){if(child){try{process.kill(-child.pid,'SIGTERM');}catch{}const timer=setTimeout(()=>{try{process.kill(-child!.pid,'SIGKILL');}catch{}},5000);await child.exited;clearTimeout(timer);child=undefined;}}
async function migrate(){const p=Bun.spawn(['bun','run',join(project,'node_modules/.bin/wrangler'),'d1','migrations','apply','agentcode-simulation','--local','--persist-to',state,'--config','wrangler.web.jsonc'],{cwd:project,stdout:'pipe',stderr:'pipe'});const [output,error,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);assert.equal(code,0,error||output);}
let base='';
async function api(path:string,method='GET',value?:unknown){const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(180000),...(value===undefined?{}:{body:JSON.stringify(value)})});const body=await response.json() as any;assert.equal(response.status,200,JSON.stringify(body));return body;}
try {
  await migrate();base=await start();
  console.log('Live web worker started.');
  const sources=await api('/api/sources');
  const source=sources.sources.find((s:string)=>s.endsWith('/HelloWorld.agent'));assert.ok(source);
  const created=await api('/api/sessions','POST',{source,tenant,subject:userInfo().username,channel:'web',timeZone:'UTC',actionMode:'auto',mockWait:false});
  console.log('Encrypted web session created.');
  const prefix='/api/sessions/'+created.id;
  const persisted=await independentSession({project,state,tenant} as any,created.workerSession);assert.equal(persisted.trace.length,1);
  const message={id:crypto.randomUUID(),text:'Hello, what can you help me with?'};
  const sent=await api(prefix+'/messages','POST',message);assert.equal(sent.turn.failure,undefined);assert.equal(sent.turn.turnId,1);
  assertTrace(sent.turn);
  assert.ok(sent.turn.modelCalls.some((m:any)=>m.status==='SUCCESS'));assert.equal(sent.summary.conversation,undefined);
  const duplicate=await api(prefix+'/messages','POST',message);assert.equal(duplicate.turn.duplicate,true);
  const page=await api(prefix+'/turns?after=0');assert.equal(page.turns.length,1);assert.equal(page.cursor,1);
  await stop();base=await start();
  const restored=await api(prefix);assert.equal(restored.workerSession,created.workerSession);assert.equal(restored.sessionStatus,'OPEN');
  const history=await api(prefix+'/turns');assert.deepEqual(history.turns.map((t:any)=>t.turn.turnId),[0,1]);
  assert.equal((await independentSession({project,state,tenant} as any,created.workerSession)).variables.message_counter,1);
  const origin=await fetch(base+prefix,{headers:{Origin:'https://untrusted.example'}});assert.equal(origin.status,403);
  const invalid=await fetch(base+prefix+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:'{'});assert.equal(invalid.status,400);
  const conflict=await fetch(base+prefix+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...message,text:'Changed'})});assert.equal(conflict.status,409);
  if(process.argv.includes('--browser'))await verifyBrowser(base,created.id,out);
  if(process.argv.includes('--trace')) {
    const scenarios:BrowserScenario[]=[];
    for(const definition of SOURCES) {
      const source=definition.id;
      const actionMode=!definition.policy||definition.policy.actionMode==='console'?'console':'auto';
      let setup:any;try{setup=await api('/api/source-setup?source='+encodeURIComponent(source)+'&actionMode='+actionMode);}catch{continue;}
      if(setup.policyError||setup.linkedVariables.some((field:any)=>!field.hasDefault))continue;
      scenarios.push({source,actionMode,tenant:userInfo().username+':trace:'+crypto.randomUUID(),message:'Hello. Please briefly explain what you can help me with. I am not asking you to execute any action yet.'});
    }
    assert.ok(scenarios.length>=20,'The corpus must provide 20 real agent sources; found '+scenarios.length+'.');
    const conversations=await verifySetupScenarios(base,out,scenarios,20,false);
    assert.equal(conversations.reduce((count,conversation)=>count+conversation.stubCount,0),0,'Trace verification must not submit generated action outputs.');
    for(const conversation of conversations) {
      const persisted=await independentSession({project,state,tenant:conversation.tenant} as any,conversation.workerSession);
      const turn=persisted.trace.find((item:any)=>item.turnId===conversation.turnId);assert.ok(turn);assertTrace(turn);
    }
    console.log('20 distinct real SolidJS browser conversations: live model, timeline selection, nested spans, independent input/output toggles, and CLI-verified encrypted D1 traces passed. '+out);
  } else {
  const legacySource=sources.sources.find((s:string)=>s.endsWith('/Coral_Cloud_Employee_Agent.genAiPlannerBundle'));assert.ok(legacySource);
  const legacy=await api('/api/sessions','POST',{source:legacySource,tenant,subject:userInfo().username,channel:'web',timeZone:'UTC',actionMode:'console',mockWait:true});
  const legacyPrefix='/api/sessions/'+legacy.id;
  const paused=await api(legacyPrefix+'/messages','POST',{id:crypto.randomUUID(),text:'Use QueryRecords to find all Contact records.'});
  assert.equal(paused.sessionStatus,'AWAITING_STUB',JSON.stringify({failure:paused.turn.failure,reply:paused.turn.turnOutput}));assert.equal(paused.pendingAction.action,'QueryRecords');
  const calls=paused.turn.llmCallsThisTurn;
  const output={result:[],extraField:'covered by the permissive output setting'};
  const strictResponse=await fetch(base+legacyPrefix+'/continuations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pendingId:paused.pendingAction.id,output})});
  const strictFailure=await strictResponse.json() as any;assert.equal(strictResponse.status,400);assert.ok(String(strictFailure.error).startsWith('ACTION_MOCK_OUTPUT_SCHEMA_INVALID'));
  assert.equal((await api(legacyPrefix)).pendingAction.id,paused.pendingAction.id);
  await api(legacyPrefix,'PATCH',{allowExtraOutputKeys:true});
  await stop();base=await start();
  const continued=await api(legacyPrefix+'/continuations','POST',{pendingId:paused.pendingAction.id,output});
  assert.equal(continued.turn.failure,undefined);assert.equal(continued.sessionStatus,'OPEN');assert.equal(continued.turn.llmCallsThisTurn,calls+1);
  assert.equal(continued.turn.modelCalls[0].responseHash,paused.turn.modelCalls[0].responseHash);
  const legacyState=await independentSession({project,state,tenant} as any,legacy.workerSession);assert.equal(legacyState.variables.message_counter,1);assert.equal(legacyState.trace.length,2);
  assert.deepEqual(legacyState.trace[1].phases.phase5_execution_synthesis.toolRounds[0].invocation.result.outputs,output);
  console.log('Live Google action selection survived pause/restart without repeating the selection call.');
  }
  await api(prefix,'DELETE');assert.equal((await fetch(base+prefix)).status,404);
  console.log('Live web Worker: real model, compact turns, incremental reads, duplicate protection, encrypted D1, restart recovery, origin/input checks and close passed. '+out);
} finally {await stop();}
