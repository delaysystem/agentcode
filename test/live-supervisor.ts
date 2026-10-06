import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  const source=live.metadata[live.source];
  live.metadata[live.source]=source.replace(/start_agent status:[\s\S]*?variables:/,'variables:')+`
connected_subagent Unavailable:
  target: "agent://unavailable-runtime"
orchestrator supervisor:
  reasoning:
    instructions: ->
      | Plan exactly two independent tasks: call unavailable_check and status_check. Do not make either depend on the other. Join the observed result and report failures explicitly.
    actions:
      unavailable_check: @connected_subagent.Unavailable
        description: "Check the unavailable connected runtime"
      status_check: @workflows.status_report
        description: "Read and explain the actual runtime database status"
        with question="Report actual runtime status."
`;
  live.policy.subagents[0].id='supervisor';live.policy.budgets={maxLlmCalls:24,maxToolRounds:12,phaseTimeoutMs:180000};
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.bundle.nativeProgram.orchestrator,'supervisor');
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Check both runtime services and give me the available status. Continue the status check if the connection is unavailable.'}]});
  const turn=result.turns[0];assert.equal(turn.failure,undefined);
  const session=await independentSession(live,result.sessionId);assert.equal(session.goal.status,'PARTIAL');
  assert.ok(session.goal.tasks.some((t:any)=>t.status==='FAILED'));assert.ok(session.goal.tasks.some((t:any)=>t.status==='COMPLETED'));
  assert.equal(session.variables.procedure_counter,1);assert.equal(session.variables.message_counter,1);
  assert.ok(turn.turnOutput.conversationalText.includes('LIVE_TARGET_NOT_FOUND'));assert.equal(turn.modelCalls[0].operation,'plan');assert.ok(turn.modelCalls.every((c:any)=>c.usage.inputTokens>0));
  console.log('Real supervisor planning, independent delegation after failure, joined synthesis and independent encrypted goal/state verification passed. '+live.out);
} finally {await live.harness.close();}
