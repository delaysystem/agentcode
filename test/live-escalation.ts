import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { Harness } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive(),receiver=new Harness();
try {
  live.metadata[live.source]+=`
  request_handoff:
    outputs:
      summary: string
        is_required: True
    procedure:
      escalate
`;
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const direct=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Request a handoff.',entry:{kind:'workflow',target:'request_handoff',inputs:{}}}]});
  assert.equal(direct.turns[0].failure,undefined);assert.equal(direct.turns[0].escalation.kind,'escalate');
  assert.equal((await independentSession(live,direct.sessionId)).trace.at(-1).phases.phase5_execution_synthesis.workflow.status,'INTERRUPTED');
  const secret=crypto.randomUUID()+crypto.randomUUID(),target='agent://runtime-handoff',state=join(live.out,'receiver');
  await receiver.start(state,{hosted:true,connectionSecret:secret,connection:{target,tenant:live.tenant,bundle:compiled.bundle,context:live.context,entry:{kind:'workflow',target:'request_handoff'}}});
  live.policy.connections={[target]:{kind:'http',endpoint:receiver.url+'/invoke',secret:'LIVE_CONNECTION_SECRET',tenants:[live.tenant],inputSchema:{type:'object',additionalProperties:false},outputSchema:{type:'object',required:['status','outputs','reply','sessionId','modelCalls','escalation'],properties:{status:{enum:['SUCCESS']},outputs:{type:'object'},reply:{type:'string'},sessionId:{type:'string'},modelCalls:{type:'integer'},escalation:{type:'object'}},additionalProperties:false}}};
  await live.harness.close();await live.harness.start(live.state,{hosted:true,connectionSecret:secret});
  for(const delegate of [true,false]) {
    const source=live.metadata[live.source]+`
connected_subagent RemoteHandoff:
  target: "${target}"
  delegate_escalation: ${delegate?'True':'False'}
  outputs:
    summary: string
      is_required: True
`;
    const caller=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:{...live.metadata,[live.source]:source},policy:live.policy});assert.ok(caller.bundle,JSON.stringify(caller.diagnostics));
    const result=await live.harness.command('run',{bundle:caller.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Request the remote handoff.',entry:{kind:'connected',target:'RemoteHandoff',inputs:{}}}]});
    assert.equal(result.turns[0].failure,undefined);assert.equal(result.turns[0].escalation.owner,delegate?'connected':'caller');
    const persisted=await independentSession(live,result.sessionId),remote=await independentSession({...live,state},result.turns[0].escalation.receipt);
    assert.equal(persisted.trace.at(-1).escalation.owner,delegate?'connected':'caller');assert.equal(remote.trace.at(-1).escalation.kind,'escalate');assert.equal(remote.trace.at(-1).llmCallsThisTurn,0);
  }
  console.log('Workflow and authenticated remote escalation signals and ownership independently verified in D1. '+live.out);
} finally {await receiver.close();await live.harness.close();}
