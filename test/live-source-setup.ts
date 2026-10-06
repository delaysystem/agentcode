import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  live.metadata[live.source]=live.metadata[live.source].replace('variables:\n','variables:\n  actor: linked string\n    source: @User.FirstName\n  observed_files: mutable list[string] = []\n  observation_context: mutable object = {}\n');
  const described=await live.harness.command('describe-source',{source:live.source,metadataRoot:live.root,metadata:live.metadata});
  assert.equal(described.description.variables.procedure_counter.default,0);assert.equal(described.policyError,null);assert.ok(described.policy);
  described.policy.resolvers=live.policy.resolvers;
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:described.policy,parseOptions:{sourcePreference:'requested',decodeBase64:false}});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const linkedKey=described.policy.variables.actor.linkedTo;
  const initialVariables={procedure_counter:process.pid,observed_files:Object.keys(live.metadata),observation_context:{pid:process.pid}};
  const context={...live.context,linked:{[linkedKey]:live.context.subject},initialVariables};
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Report actual database status.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report actual database status.'}}}]});
  assert.equal(result.turns[0].failure,undefined);const persisted=await independentSession(live,result.sessionId);assert.equal(persisted.variables.procedure_counter,process.pid+1);assert.equal(persisted.variables.actor,live.context.subject);assert.deepEqual(persisted.variables.observed_files,initialVariables.observed_files);assert.deepEqual(persisted.variables.observation_context,initialVariables.observation_context);
  await assert.rejects(live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:{...context,initialVariables:{message_counter:process.pid}},actions:{mode:'local-live'},messages:[]}),/INITIAL_VARIABLE_OVERRIDE_DENIED/);
  await assert.rejects(live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:{...context,initialVariables:{unknown:process.pid}},actions:{mode:'local-live'},messages:[]}),/INITIAL_VARIABLE_UNKNOWN/);
  const encoded={...live.metadata,[live.source]:Buffer.from(live.metadata[live.source]).toString('base64')};
  const disabled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:encoded,policy:described.policy,parseOptions:{decodeBase64:false}});assert.equal(disabled.bundle,null);
  const strict=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:encoded,policy:described.policy,parseOptions:{decodeBase64:true,warningsAsErrors:true}});assert.equal(strict.bundle,null);assert.ok(strict.diagnostics.some((d:any)=>d.code==='BASE64_SOURCE_DECODED'));
  console.log('Source discovery, draft compilation, bounded initial overrides and parser switches verified with real Worker, hosted AI and independent D1 state. '+live.out);
} finally {await live.harness.close();}
