import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';

const sessionId=process.env.AGENTCODE_SESSION_ID;
assert.match(sessionId??'',/^[a-f0-9-]{36}$/i,'Set AGENTCODE_SESSION_ID to the live session with the cross-agent clarification.');
const base=process.env.AGENTCODE_WEB_BASE_URL??'http://127.0.0.1:3107';
const project=resolve(import.meta.dir,'..');
async function api(path:string,method='GET',value?:unknown) {
  const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(240000),...(value===undefined?{}:{body:JSON.stringify(value)})});
  return {response,data:await response.json() as any};
}

const turnsResult=await api('/api/sessions/'+sessionId+'/turns');
assert.equal(turnsResult.response.status,200,JSON.stringify(turnsResult.data));
const turns=turnsResult.data.turns.map((entry:any)=>entry.turn);
const reproduction=turns.findLast((turn:any)=>turn.phases?.phase5_execution_synthesis?.reason==='clarification');
assert.ok(reproduction,'The live session must retain the clarification failure.');
const selected=reproduction.phases.phase2_joint_inference.topicCandidates[0].topicId;
const active=reproduction.phases.phase3_state_transition.activeSubagentPostEvaluation;
const bundleResult=await api('/api/sessions/'+sessionId+'/bundle');
assert.equal(bundleResult.response.status,200);
const target=bundleResult.data.policy.subagents.find((agent:any)=>agent.topics.includes(selected));
assert.ok(target&&target.id!==active,'The real model must have selected a topic owned by another subagent.');
const activeRoute=bundleResult.data.nativeProgram.agents[active]?.tools.some((tool:any)=>tool.kind==='transition'&&tool.target===target.id);
const entryId=bundleResult.data.nativeProgram.start,entryRoute=bundleResult.data.nativeProgram.agents[entryId]?.tools.some((tool:any)=>tool.kind==='transition'&&tool.target===target.id);
assert.ok(activeRoute||entryRoute,'The active agent or source entry agent must declare a transition to the selected subagent.');
const session=await api('/api/sessions/'+sessionId);
assert.equal(session.data.mockWait,true,'The live session must pause before action output.');
assert.equal(session.data.bundle.actionMode,'console','The test must not execute an action result.');
assert.equal(typeof reproduction.clientInput,'string');

const result=await api('/api/sessions/'+sessionId+'/messages','POST',{id:crypto.randomUUID(),text:reproduction.clientInput});
assert.equal(result.response.status,200,JSON.stringify(result.data));
const turn=result.data.turn;
assert.equal(turn.failure,undefined,turn.failure);
assert.equal(turn.phases.phase4_action_gating.executed,true,'A clear cross-agent topic must proceed past ambiguity handling.');
assert.equal(turn.phases.phase5_execution_synthesis.executed,true,'The selected agent must receive the request.');
assert.ok(turn.executionTrace.steps.some((step:any)=>step.kind==='tool'&&step.name==='transition '+target.id&&step.status==='SUCCESS'),'The declared source transition must run.');
if(!activeRoute)assert.equal(turn.phases.phase3_state_transition.routedThrough?.via,entryId,'The source entry agent must route topics that the active agent cannot reach.');

const saved=await api('/api/sessions/'+sessionId);
assert.match(saved.data.workerSession,/^[a-f0-9-]{36}$/i);
const sql=`SELECT version FROM sessions WHERE id='${saved.data.workerSession}'`;
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
const command=['bun','run',project+'/node_modules/.bin/wrangler','d1','execute','agentcode-simulation','--local','--persist-to','.wrangler/state','--config','wrangler.web.jsonc','--command',sql,'--json'];
const child=Bun.spawn(['bash','-o','pipefail','-c',command.map(quote).join(' ')+' | jq -c "[.[].results[]]"'],{cwd:project,stdout:'pipe',stderr:'pipe'});
const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
assert.equal(code,0,stderr);
assert.equal(JSON.parse(stdout)[0].version,saved.data.revision,'The independent D1 query must confirm the live session write.');
console.log('The live model selected a supported cross-agent topic, the declared transition ran, and the saved session revision passed an independent D1 check.');
