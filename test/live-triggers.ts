import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  live.metadata[live.source]+=`
trigger:
  runtime_requested:
    event: "runtime.requested"
    target: @workflows.status_report
    inputs: {"question": @event.payload.request}
  runtime_schedule:
    schedule: "* * * * *"
    target: @workflows.status_report
    inputs: {"question": "Report current runtime status."}
`;
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const event={id:crypto.randomUUID(),type:'runtime.requested',occurredAt:new Date().toISOString(),payload:{request:'Report actual runtime status.'}};
  const args={bundle:compiled.bundle,tenant:live.tenant,context:live.context,event};
  const delivered=await live.harness.command('event',args);assert.equal(delivered.matched,1);assert.equal(delivered.deliveries[0].turn.failure,undefined);
  const session=await independentSession(live,delivered.deliveries[0].sessionId);assert.equal(session.variables.procedure_counter,1);assert.equal(session.trace.at(-1).phases.phase5_execution_synthesis.trigger.kind,'event');
  const repeat=await live.harness.command('event',args);assert.equal(repeat.deliveries[0].turn.duplicate,true);assert.equal((await independentSession(live,session.id)).variables.procedure_counter,1);
  const scheduled=await live.harness.command('cron',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,trigger:'runtime_schedule'});assert.equal(scheduled.matched,1);assert.equal(scheduled.deliveries[0].turn.failure,undefined);
  const cron=await independentSession(live,scheduled.deliveries[0].sessionId);assert.equal(cron.variables.procedure_counter,1);assert.equal(cron.trace.at(-1).phases.phase5_execution_synthesis.trigger.kind,'cron');
  await live.harness.close();await live.harness.start(live.state,{hosted:true});
  const restarted=await live.harness.command('event',args);assert.equal(restarted.deliveries[0].turn.duplicate,true);assert.equal((await independentSession(live,session.id)).variables.procedure_counter,1);
  await assert.rejects(live.harness.command('event',{...args,event:{...event,payload:{request:'Changed delivery'}}}),/TRIGGER_EVENT_CONTENT_MISMATCH/);
  console.log('Real event binding, UTC cron delivery, cross-restart deduplication and independent D1 verification passed. '+live.out);
} finally {await live.harness.close();}
