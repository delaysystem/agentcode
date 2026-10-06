import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { Harness } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive(),receiver=new Harness();
const secret=crypto.randomUUID()+crypto.randomUUID(),target='agent://runtime-status';
try {
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const receiverState=join(live.out,'receiver');
  await receiver.start(receiverState,{hosted:true,connectionSecret:secret,connection:{target,tenant:live.tenant,bundle:compiled.bundle,context:live.context,entry:{kind:'workflow',target:'status_report'}}});
  assert.equal((await fetch(receiver.url+'/invoke',{method:'POST',body:'{}'})).status,401);
  assert.equal((await fetch(receiver.url+'/invoke',{method:'POST',headers:{Authorization:'Bearer '+secret,'X-Tenant':live.tenant+'-other','X-Agent-Target':target},body:'{}'})).status,403);
  live.metadata[live.source]=live.metadata[live.source].replace('variables:\n','variables:\n  connections_completed: mutable number = 0\n')+`
connected_subagent RemoteStatus:
  target: "${target}"
  inputs:
    question: string
      is_required: True
  outputs:
    summary: string
      is_required: True
  after_response:
    set @variables.connections_completed = @variables.connections_completed + 1
`;
  live.policy.variables.connections_completed={type:'integer',kind:'mutable',default:0,tier:2,writers:['connected:RemoteStatus'],operations:[]};
  const outputSchema={type:'object',required:['status','outputs','reply','sessionId','modelCalls'],properties:{status:{enum:['SUCCESS','FAILURE']},outputs:{type:'object',properties:{summary:{type:'string'}},additionalProperties:false},reply:{type:'string'},sessionId:{type:'string'},modelCalls:{type:'integer'},errorCode:{type:'string'},escalation:{type:'object'}},additionalProperties:false};
  live.policy.connections={[target]:{kind:'http',endpoint:receiver.url+'/invoke',secret:'LIVE_CONNECTION_SECRET',tenants:[live.tenant],inputSchema:{type:'object',properties:{question:{type:'string'}},required:['question'],additionalProperties:false},outputSchema}};
  await live.harness.close();await live.harness.start(live.state,{hosted:true,connectionSecret:secret});
  const caller=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(caller.bundle,JSON.stringify(caller.diagnostics));
  const message={id:crypto.randomUUID(),text:'Request actual runtime status from the connected worker.',entry:{kind:'connected',target:'RemoteStatus',inputs:{question:'Report actual runtime status.'}}};
  const result=await live.harness.command('run',{bundle:caller.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[message]});
  if(result.turns[0].failure){const receipt=result.turns[0].phases.phase5_execution_synthesis.connection?.receipt;if(receipt)console.log(JSON.stringify((await independentSession({...live,state:receiverState},receipt)).trace.at(-1).phases.phase5_execution_synthesis));}
  assert.equal(result.turns[0].failure,undefined);
  const connection=result.turns[0].phases.phase5_execution_synthesis.connection;
  assert.equal((await independentSession(live,result.sessionId)).variables.connections_completed,1);
  const remote=await independentSession({...live,state:receiverState},connection.receipt);assert.equal(remote.variables.procedure_counter,1);assert.equal(remote.variables.status_text,connection.outputs.summary);
  const duplicate=await live.harness.command('run',{bundle:caller.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},resume:result.sessionId,messages:[message]});assert.equal(duplicate.turns[0].duplicate,true);
  assert.equal((await independentSession({...live,state:receiverState},connection.receipt)).variables.procedure_counter,1);
  // Exercise the service-binding transport against the same real receiver.
  live.policy.connections[target]={...live.policy.connections[target],kind:'binding',binding:'REMOTE'};
  await live.harness.close();await live.harness.start(live.state,{hosted:true,connectionSecret:secret,services:[{binding:'REMOTE',service:receiver.name}]});
  const bound=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(bound.bundle);
  const binding=await live.harness.command('run',{bundle:bound.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{...message,id:crypto.randomUUID()}]});assert.equal(binding.turns[0].failure,undefined);
  assert.equal((await independentSession(live,binding.sessionId)).variables.connections_completed,1);
  console.log('Real connected Workers over authenticated HTTP and service bindings, tenant rejection, post-response writes and independent state verification passed. '+live.out);
} finally {await live.harness.close();await receiver.close();}
