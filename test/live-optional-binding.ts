import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { traceValue } from '../cli/trace.ts';

const sessionId=process.env.AGENTCODE_SESSION_ID;
assert.match(sessionId??'',/^[a-f0-9-]{36}$/i,'Set AGENTCODE_SESSION_ID to the live session that recorded ARGUMENT_REQUIRED.');
const base=process.env.AGENTCODE_WEB_BASE_URL??'http://127.0.0.1:3107';
const project=resolve(import.meta.dir,'..');
async function api(path:string,method='GET',value?:unknown) {
  const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(240000),...(value===undefined?{}:{body:JSON.stringify(value)})});
  return {response,data:await response.json() as any};
}
const turnsResult=await api('/api/sessions/'+sessionId+'/turns');
assert.equal(turnsResult.response.status,200,JSON.stringify(turnsResult.data));
const priorTurns=turnsResult.data.turns.map((entry:any)=>entry.turn);
const failure=priorTurns.findLast((turn:any)=>turn.failure?.startsWith('ARGUMENT_REQUIRED:'));
assert.ok(failure,'The supplied real conversation must retain its original missing-argument failure.');
const previous=failure.executionTrace.steps.find((step:any)=>step.kind==='binding'&&step.status==='FAILURE'&&step.error?.startsWith('ARGUMENT_REQUIRED:'));
assert.ok(previous,'The original failure must be recorded at the binding boundary.');
const previousInput=traceValue(failure.executionTrace,failure,previous.input) as any;
const missing=Object.keys(previousInput.bindings).filter(name=>previousInput.bindings[name]?.model===true&&!Object.hasOwn(previousInput.model,name));
assert.ok(missing.length,'The recorded model output must omit a source bound argument.');
const bundleResult=await api('/api/sessions/'+sessionId+'/bundle');
assert.equal(bundleResult.response.status,200);
const matchingActions=Object.entries(bundleResult.data.policy.actions).filter(([,action]:any)=>Object.keys(previousInput.bindings).every(name=>Object.hasOwn(action.inputs??{},name)));
assert.equal(matchingActions.length,1,'The source binding fields must identify exactly one compiled action.');
const [actionId,action]:any=matchingActions[0];
const schema=action.inputs;assert.ok(schema);
const optionalMissing=missing.filter(name=>schema[name]?.required===false);
assert.ok(optionalMissing.length,'At least one omitted source argument must be optional in the compiled live schema.');
let sessionResult=await api('/api/sessions/'+sessionId);
assert.equal(sessionResult.data.mockWait,true,'This live session must pause before action output.');
assert.equal(sessionResult.data.bundle.actionMode,'console','The test must stop before console action logging or output handling.');
const originalInput=traceValue(failure.executionTrace,failure,failure.executionTrace.steps[0].input) as any;
assert.equal(typeof originalInput?.message,'string');
let turn:any,pendingAction:any;
if(sessionResult.data.summary.sessionStatus==='AWAITING_STUB') {
  assert.equal(sessionResult.data.pendingAction?.action,actionId,'The live conversation is paused at the action exercised by this regression.');
  turn=priorTurns.findLast((candidate:any)=>candidate.executionTrace.steps.some((step:any)=>step.kind==='binding'&&step.name==='Resolve tool inputs'&&step.status==='SUCCESS'));
  pendingAction=sessionResult.data.pendingAction;
} else {
  const result=await api('/api/sessions/'+sessionId+'/messages','POST',{id:crypto.randomUUID(),text:originalInput.message});
  assert.equal(result.response.status,200,JSON.stringify(result.data));
  turn=result.data.turn;pendingAction=result.data.pendingAction;
}
assert.ok(turn,'The live conversation must contain its resolved action turn.');
assert.equal(turn.failure,undefined,turn.failure);
assert.equal(pendingAction.action,actionId);
const expected=turn.executionTrace.steps.find((step:any)=>step.kind==='binding'&&step.name==='Resolve tool inputs'&&step.status==='SUCCESS');
assert.ok(expected,'The same source tool must now resolve its arguments.');
const resolved=traceValue(turn.executionTrace,turn,expected.output) as Record<string,unknown>;
for(const name of optionalMissing)assert.equal(Object.hasOwn(resolved,name),false,'Optional model input must remain omitted: '+name);
const required=Object.keys(schema).filter(name=>schema[name]?.required===true);
assert.ok(required.length,'The live action schema must retain a required input.');
for(const name of required)assert.ok(Object.hasOwn(pendingAction.arguments,name),'Required action argument missing: '+name);
assert.equal(pendingAction.arguments[required[0]],previousInput.model[required[0]],'The real model argument must reach the pending action.');
assert.ok(!turn.executionTrace.steps.some((step:any)=>step.error?.startsWith('ARGUMENT_REQUIRED:')));

// Independently verify the paused session revision in local D1. Awaiting turns
// remain encrypted in sessions until the action receives its real result.
sessionResult=await api('/api/sessions/'+sessionId);
assert.equal(sessionResult.data.summary.sessionStatus,'AWAITING_STUB');
assert.equal(sessionResult.data.pendingAction.action,actionId);
assert.match(sessionResult.data.workerSession,/^[a-f0-9-]{36}$/i);
const sql=`SELECT version,schema_version FROM sessions WHERE id='${sessionResult.data.workerSession}'`;
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
const command=['bun','run',project+'/node_modules/.bin/wrangler','d1','execute','agentcode-simulation','--local','--persist-to','.wrangler/state','--config','wrangler.web.jsonc','--command',sql,'--json'];
const child=Bun.spawn(['bash','-o','pipefail','-c',command.map(quote).join(' ')+' | jq -c "[.[].results[]]"'],{cwd:project,stdout:'pipe',stderr:'pipe'});
const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
assert.equal(code,0,stderr);const persisted=JSON.parse(stdout)[0];
assert.equal(persisted.version,sessionResult.data.revision,'The independent D1 query must confirm the live session write.');
assert.equal(persisted.schema_version,1);
console.log('Live conversation resolved optional source bindings, preserved required model inputs, paused before action output, and passed an independent D1 persistence check.');
