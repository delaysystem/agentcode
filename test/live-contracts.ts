import { strict as assert } from 'node:assert';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from '../cli/common.ts';
import { Harness } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive(),receiver=new Harness();
try {
  live.metadata[live.source]+=`
workflows:
  file_index:
    inputs:
      names: list[string]
        is_required: True
    outputs:
      names: list[string]
        is_required: True
    procedure:
      set @outputs.names = @inputs.names
`;
  // Merge the second workflow collection into the original source collection.
  live.metadata[live.source]=live.metadata[live.source].replace('\nworkflows:\n  file_index:', '\n  file_index:');
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const names=await readdir(live.root);
  const good=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Return the actual application file index.',entry:{kind:'workflow',target:'file_index',inputs:{names}}}]});assert.equal(good.turns[0].failure,undefined);assert.deepEqual(good.turns[0].entryOutputs.names,names);
  const persisted=await independentSession(live,good.sessionId);assert.deepEqual(persisted.trace.at(-1).entryOutputs.names,names);
  const bad=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Reject a numeric process id in a string list.',entry:{kind:'workflow',target:'file_index',inputs:{names:[process.pid]}}}]});assert.equal(bad.turns[0].failure,'WORKFLOW_INPUT_SCHEMA_INVALID');assert.equal((await independentSession(live,bad.sessionId)).trace.at(-1).llmCallsThisTurn,0);
  const secret=crypto.randomUUID()+crypto.randomUUID(),state=join(live.out,'budget-receiver'),target='agent://runtime-status';
  await receiver.start(state,{hosted:true,connectionSecret:secret,connection:{target,tenant:live.tenant,bundle:compiled.bundle,context:live.context,entry:{kind:'workflow',target:'status_report'}}});
  const response=await fetch(receiver.url+'/invoke',{method:'POST',headers:{Authorization:'Bearer '+secret,'X-Tenant':live.tenant,'X-Agent-Target':target,'Idempotency-Key':hash([process.pid,crypto.randomUUID()]),'X-Model-Budget':'0'},body:JSON.stringify({question:'Report actual runtime status.'})});assert.equal(response.status,200);
  const result=await response.json() as any;assert.equal(result.status,'FAILURE');assert.equal(result.modelCalls,0);assert.equal(result.errorCode,'MODEL_BUDGET_EXHAUSTED');
  const blocked=await independentSession({...live,state},result.sessionId);assert.equal(blocked.variables.procedure_counter,0);assert.equal(blocked.trace.at(-1).llmCallsThisTurn,0);
  console.log('Real CEL typed-list contracts and zero-budget remote rejection independently verified in D1. '+live.out);
} finally {await receiver.close();await live.harness.close();}
