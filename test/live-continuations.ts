// The console stub is the product feature under test, not a substituted backend.
// Every command runs in workerd with actual D1/CEL and configured live reasoning.
import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
import { metadataFiles } from '../launcher.ts';
import { join } from 'node:path';
const live=await prepareLive();
try {
  const described=await live.harness.command('describe-source',{source:live.source,metadataRoot:live.root,metadata:live.metadata,actionMode:'console'});
  live.policy.actionMode='console';live.policy.synthetic=true;
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const request={bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',actionMode:'console'},responseMode:'turn'};
  const message={id:crypto.randomUUID(),text:'Report the current database status.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report the current database status.'}}};
  const result=await live.harness.command('run',{...request,mockWait:true,messages:[message]});
  const sessionId=result.sessionId,pending=result.pendingAction;
  assert.equal(result.sessionStatus,'AWAITING_STUB');assert.equal(pending.kind,'provider');assert.equal(pending.target,'d1://runtime-status');assert.equal(result.turns[0].failure,undefined);
  const paused=await independentSession(live,sessionId);
  assert.equal(paused.variables.message_counter,1);assert.equal(paused.variables.procedure_counter,0);assert.equal(paused.working.awaiting.id,pending.id);assert.equal(paused.trace.length,1);
  const outputs=[{sessions:1,latest_version:paused.version}];
  await assert.rejects(live.harness.command('continue',{...request,resume:sessionId,pendingId:pending.id,output:{sessions:'invalid'}}),/PROMPT_PROVIDER_OUTPUT_SCHEMA_INVALID/);
  assert.equal((await live.harness.command('turns',{tenant:live.tenant,resume:sessionId,after:-1})).pendingAction.id,pending.id);
  await live.harness.close();await live.harness.start(live.state,{hosted:true});
  await assert.rejects(live.harness.command('continue',{...request,resume:sessionId,pendingId:crypto.randomUUID()}),/CONTINUATION_STALE/);
  const resumed=await live.harness.command('continue',{...request,resume:sessionId,pendingId:pending.id,output:outputs});
  assert.equal(resumed.turns[0].failure,undefined,JSON.stringify(resumed.turns[0]));assert.equal(resumed.sessionStatus,'OPEN');
  assert.equal(typeof resumed.turns[0].entryOutputs.summary,'string');assert.ok(resumed.turns[0].entryOutputs.summary.length>0);
  const persisted=await independentSession(live,sessionId);assert.equal(persisted.variables.message_counter,1);assert.equal(persisted.variables.procedure_counter,1);assert.equal(persisted.variables.status_text,resumed.turns[0].entryOutputs.summary);assert.deepEqual(persisted.dependencyOutputs[pending.outputKey],outputs);assert.equal(persisted.working,null);assert.equal(persisted.trace.length,2);
  const duplicate=await live.harness.command('continue',{...request,resume:sessionId,pendingId:pending.id});assert.equal(duplicate.turns[0].duplicate,true);
  const duplicateMessage=await live.harness.command('run',{...request,resume:sessionId,messages:[message]});assert.equal(duplicateMessage.turns[0].duplicate,true);
  await assert.rejects(live.harness.command('run',{...request,resume:sessionId,messages:[{...message,text:'Different content'}]}),/MESSAGE_CONTENT_MISMATCH/);
  assert.equal((await independentSession(live,sessionId)).variables.procedure_counter,1);
  console.log('Nested workflow continuation, restart and duplicate checks passed.');
  const initPolicy=structuredClone(live.policy);initPolicy.initActions=['Status'];
  const initCompiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:initPolicy});
  assert.ok(initCompiled.bundle);
  const initRequest={...request,bundle:initCompiled.bundle};
  const initialized=await live.harness.command('run',{...initRequest,mockWait:true,messages:[]});assert.equal(initialized.initTurn.status,'AWAITING_STUB');
  assert.equal((await independentSession(live,initialized.sessionId)).trace.length,0);
  const initStateBefore=await independentSession(live,initialized.sessionId),initOutputs=[{sessions:1,latest_version:initStateBefore.version}];
  const initResumed=await live.harness.command('continue',{...initRequest,resume:initialized.sessionId,pendingId:initialized.pendingAction.id,output:initOutputs});assert.equal(initResumed.turns[0].failure,undefined);
  const initState=await independentSession(live,initialized.sessionId);assert.equal(initState.trace.length,1);assert.equal(initState.trace[0].kind,'session-init');
  console.log('Initialization action continuation passed.');
  const root=join(live.project,'agents-example-1/01-agent-script/agent-script-recipes/ActionChaining'),source=join(root,'ActionChaining.agent'),metadata=await metadataFiles(root,source);
  const chainDescription=await live.harness.command('describe-source',{source,metadataRoot:root,metadata,actionMode:'console'});
  // Route directly to the real payment subagent; router selection is tested elsewhere.
  for(const agent of chainDescription.policy.subagents){agent.entryCondition=agent.id==='payment_processing'?'true':'false';agent.priority=agent.id==='payment_processing'?3:1;}
  chainDescription.policy.initialTopic='payment_processing';
  for(const name of ['payment_amount','payment_method']){chainDescription.policy.variables[name].writers.push('model');chainDescription.policy.variables[name].operations=['overwrite'];}
  for(const topic of chainDescription.policy.topics){topic.extraction=['payment_amount','payment_method'];topic.kind=topic.id==='payment_processing'?'system':'user';}
  const chainCompiled=await live.harness.command('compile',{source,metadataRoot:root,metadata,policy:chainDescription.policy});assert.ok(chainCompiled.bundle,JSON.stringify(chainCompiled.diagnostics));
  const chainRequest={...request,bundle:chainCompiled.bundle,context:{...live.context,initialVariables:{payment_amount:10,payment_method:'cash'}}};
  let chain=await live.harness.command('run',{...chainRequest,mockWait:true,messages:[{id:crypto.randomUUID(),text:'Make a payment of 10 using cash. Payment info is already set. Use make_payment directly; do not call set_payment_info.'}]});
  assert.equal(chain.turns[0].failure,undefined,JSON.stringify({failure:chain.turns[0].failure,reply:chain.turns[0].turnOutput}));
  assert.ok(chain.pendingAction,JSON.stringify({reply:chain.turns[0].turnOutput,phases:chain.turns[0].phases.phase3_state_transition}));
  const chainId=chain.sessionId,seen:string[]=[],resumedIds:string[]=[];
  while(chain.pendingAction){
    const pending=chain.pendingAction,name=pending.action.split('.').at(-1);seen.push(name);assert.ok(seen.length<=4);
    console.log('Resuming chained action '+name+'.');
    const output=name==='process_payment'?{transaction_id:chainId,success:true}:name==='send_receipt'?{sent:true}:name==='award_points'?{points:10}:{success:true};
    const pausedState=await independentSession(live,chainId);assert.equal(pausedState.variables.message_counter,1);
    chain=await live.harness.command('continue',{...chainRequest,resume:chainId,pendingId:pending.id,output});
    resumedIds.push(pending.id);
    assert.equal(chain.turns[0].failure,undefined,JSON.stringify({seen,failure:chain.turns[0].failure}));
    const duplicate=await live.harness.command('continue',{...chainRequest,resume:chainId,pendingId:pending.id});assert.equal(duplicate.turns[0].duplicate,true);
  }
  assert.deepEqual(seen,['process_payment','send_receipt','award_points','log_transaction']);
  const chainState=await independentSession(live,chainId);assert.equal(chainState.trace.length,2);assert.equal(chainState.variables.transaction_id,chainId);assert.equal(chainState.variables.receipt_sent,true);assert.equal(chainState.variables.points_awarded,10);assert.equal(chainState.variables.message_counter,1);
  assert.ok(chainState.trace[1].llmCallsThisTurn<=3);
  for(const pendingId of resumedIds){const duplicate=await live.harness.command('continue',{...chainRequest,resume:chainId,pendingId});assert.equal(duplicate.turns[0].duplicate,true);}
  console.log('Real hosted reasoning: four chained action pauses resumed once each with persisted bindings and cached model choices.');
  console.log('Real Worker/D1: nested workflow pause, schema rejection, restart, exact resume, bindings, duplicate protection and independent encrypted state checks passed. '+live.out);
} finally {await live.harness.close();}
