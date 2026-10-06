import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const message={id:crypto.randomUUID(),text:'Report actual runtime status.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report actual runtime status.'}}};
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[message]});
  const turn=result.turns[0];assert.equal(turn.failure,undefined);assert.ok(turn.phases.phase5_execution_synthesis.workflow.outputs.summary.length>0);
  const session=await independentSession(live,result.sessionId);assert.equal(session.variables.procedure_counter,1);assert.equal(session.variables.status_text,turn.phases.phase5_execution_synthesis.workflow.outputs.summary);
  const duplicate=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},resume:result.sessionId,messages:[message]});assert.equal(duplicate.turns[0].duplicate,true);
  assert.equal((await independentSession(live,result.sessionId)).variables.procedure_counter,1);
  const invalid=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},resume:result.sessionId,messages:[{...message,id:crypto.randomUUID(),entry:{kind:'workflow',target:'status_report',inputs:{}}}]});
  assert.equal(invalid.turns[0].failure,'WORKFLOW_INPUT_SCHEMA_INVALID');assert.equal(invalid.turns[0].llmCallsThisTurn,0);
  assert.equal((await independentSession(live,result.sessionId)).variables.procedure_counter,1);
  console.log('Live typed procedure, CEL input binding, hosted prompt, ordered writes, output binding, deduplication and independent D1 verification passed. '+live.out);
} finally {await live.harness.close();}
