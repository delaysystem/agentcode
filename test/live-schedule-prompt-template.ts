// Executes the imported Coral Cloud schedule template through the real Gateway
// while supplying only its Apex data-provider result.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { Harness, metadataFiles } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';

const live=await prepareLive();
const metadataRoot=join(live.project,'agents-example-2/retrieved-agent-definitions');
const root=join(metadataRoot,'genAiPlannerBundles/Coral_Cloud_Employee_Agent');
const source=join(root,'Coral_Cloud_Employee_Agent.genAiPlannerBundle');
function mergeFields(version:any,bodyOnly=false) {
  const providers=new Set(version.providers.map((provider:any)=>provider.reference));
  const texts=bodyOnly?[version.body]:[version.body,...version.providers.flatMap((provider:any)=>provider.parameters.map((parameter:any)=>parameter.expression))];
  const fields=new Set<string>();
  for(const text of texts)for(const match of text.matchAll(/\{!\$([^{}]+)\}/g)){
    const field=match[1],scope=field.split('.')[0];
    if(!scope.startsWith('Input:')&&!providers.has(scope))fields.add(field);
  }
  return [...fields];
}
function setPath(target:any,field:string,value:any) {
  const parts=field.split('.');let current=target;
  for(const part of parts.slice(0,-1))current=current[part]??={};
  current[parts.at(-1)!]=value;
}
function getPath(target:any,field:string) {return field.split('.').reduce((value,part)=>value?.[part],target);}
function valuesFor(fields:string[]) {
  const output={},values:Record<string,string>={};
  fields.forEach((field,index)=>{const value=`live-template-merge-${index+1}`;setPath(output,field,value);values[field]=value;});
  return {output,values};
}
function assertRequiredPath(schema:any,field:string) {
  let current=schema;
  for(const part of field.split('.')){
    assert.ok(current.required.includes(part),`${field}: missing required ${part}`);
    current=current.properties[part];assert.ok(current,`${field}: missing schema for ${part}`);
  }
}
try {
  const metadata=await metadataFiles(metadataRoot,source);
  const description=await live.harness.command('describe-source',{source,metadataRoot,metadata,actionMode:'console'});
  const policy=description.policy;policy.provider={...policy.provider,kind:'google'};
  const compiled=await live.harness.command('compile',{source,metadataRoot,metadata,policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const action=compiled.bundle.policy.actions.Generate_Personalized_Schedule_EA;
  assert.deepEqual(Object.keys(action.inputs),['contactId']);
  assert.deepEqual(Object.keys(action.outputs),['promptResponse']);
  assert.ok(compiled.bundle.promptTemplates.tubot__Generate_Personalized_Schedule);

  const context={...live.context,promptContext:{}};
  const promptVersion=compiled.bundle.promptTemplates.tubot__Generate_Personalized_Schedule.versions.find((version:any)=>version.id===compiled.bundle.promptTemplates.tubot__Generate_Personalized_Schedule.active);
  const expectedFields=mergeFields(promptVersion);
  assert.ok(expectedFields.length>0,'Live prompt template has no context merge variables');
  const bodyFields=new Set(mergeFields(promptVersion,true));
  const contactId=crypto.randomUUID();
  const started=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},mockWait:true,messages:[{id:crypto.randomUUID(),text:'Generate today’s personalized schedule.',entry:{kind:'action',target:'Generate_Personalized_Schedule_EA',inputs:{contactId}}}]});
  const pendingContext=started.pendingAction;assert.equal(started.sessionStatus,'AWAITING_STUB',JSON.stringify({status:started.sessionStatus,pending:pendingContext,turn:started.turns?.[0],init:started.initTurn}));
  assert.equal(pendingContext.kind,'context');assert.deepEqual(pendingContext.arguments.fields,expectedFields);
  assert.deepEqual(pendingContext.outputSchema.required,[...new Set(expectedFields.map((field:string)=>field.split('.')[0]))]);
  for(const field of expectedFields)assertRequiredPath(pendingContext.outputSchema,field);

  const incomplete=valuesFor(expectedFields.slice(0,-1)).output;
  await assert.rejects(live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pendingContext.id,output:incomplete}),/PROMPT_CONTEXT_INPUT_SCHEMA_INVALID/);
  assert.equal((await live.harness.command('turns',{tenant:live.tenant,resume:started.sessionId,after:-1})).pendingAction.id,pendingContext.id);

  const {output:promptContext,values:contextValues}=valuesFor(expectedFields);
  const providerPending=await live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pendingContext.id,output:promptContext});
  const pending=providerPending.pendingAction;assert.equal(providerPending.sessionStatus,'AWAITING_STUB');
  assert.equal(pending.kind,'provider');assert.equal(pending.target,'apex://PersonalizedGuestExperiences');
  assert.deepEqual(pending.arguments,{contactId});assert.deepEqual(pending.outputSchema.required,['Prompt']);

  await assert.rejects(live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pending.id,output:{}}),/PROMPT_PROVIDER_OUTPUT_SCHEMA_INVALID/);
  assert.equal((await live.harness.command('turns',{tenant:live.tenant,resume:started.sessionId,after:-1})).pendingAction.id,pending.id);

  const apexData={Prompt:'Yoga, 9:00 AM, Beach Pavilion, 60 minutes. Cooking class, 10:00 AM, Culinary Studio, 60 minutes.'};
  const continued=await live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pending.id,output:apexData});
  const turn=continued.turns[0];assert.equal(turn.failure,undefined,JSON.stringify(turn));
  assert.ok(turn.turnOutput.conversationalText.length>0);
  assert.ok(turn.modelCalls.some((call:any)=>call.provider==='cloudflare-ai-gateway/google-ai-studio'&&call.status==='SUCCESS'));
  const promptCall=turn.modelCalls.find((call:any)=>call.template?.name==='Generate_Personalized_Schedule');
  assert.ok(promptCall);assert.equal(promptCall.template.version,compiled.bundle.promptTemplates.tubot__Generate_Personalized_Schedule.active);
  const request=JSON.stringify(promptCall.request);for(const [field,value] of Object.entries(contextValues))if(bodyFields.has(field))assert.ok(request.includes(value),`rendered prompt omitted ${field}`);assert.match(request,/Yoga, 9:00 AM/);
  assert.doesNotMatch(JSON.stringify(turn.modelCalls.map((call:any)=>call.request)),/console|stub|mock|simulation/i);
  const persisted=await independentSession(live,started.sessionId);
  assert.deepEqual(persisted.dependencyOutputs[pending.outputKey],apexData);
  for(const [field,value] of Object.entries(contextValues))assert.equal(getPath(persisted.promptContext,field),value);
  const otherContactId=crypto.randomUUID();
  const differentArguments=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live',actionMode:'console'},mockWait:true,resume:started.sessionId,messages:[{id:crypto.randomUUID(),text:'Generate today’s personalized schedule.',entry:{kind:'action',target:'Generate_Personalized_Schedule_EA',inputs:{contactId:otherContactId}}}]});
  assert.equal(differentArguments.sessionStatus,'AWAITING_STUB');
  assert.equal(differentArguments.pendingAction.target,pending.target);
  assert.deepEqual(differentArguments.pendingAction.arguments,{contactId:otherContactId});
  assert.notEqual(differentArguments.pendingAction.outputKey,pending.outputKey);
  const secondPersisted=await independentSession(live,started.sessionId);
  assert.deepEqual(secondPersisted.dependencyOutputs[pending.outputKey],apexData);
  assert.deepEqual(secondPersisted.dependencyOutputs[pendingContext.outputKey],promptContext);
  assert.deepEqual(secondPersisted.promptContext,promptContext);
  assert.equal(secondPersisted.dependencyOutputs[differentArguments.pendingAction.outputKey],undefined);
  console.log('Imported schedule template variables were parsed dynamically, missing context was requested, the provider was resumed, and the Cloudflare AI Gateway generated the reply. '+live.out);
} finally {await live.harness.close();}
