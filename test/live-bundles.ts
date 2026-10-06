import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  live.metadata[live.source]+='\nbundles:\n  observability:\n    target: "bundle://observability"\n';
  const action='bundles.observability.bundles.library.actions.Status';
  live.policy.actions[action]=structuredClone(live.policy.actions.Status);live.policy.subagents[0].actionsAllowed.push(action);live.policy.topics[0].canAccess.push(action);
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.bundle.parsedSource.bundleAssets.length,2);
  const target='bundles.observability.workflows.inspect';
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Inspect runtime through the packaged workflow.',entry:{kind:'workflow',target,inputs:{question:'Report actual database facts.'}}}]});
  assert.equal(result.turns[0].failure,undefined);
  const workflow=result.turns[0].phases.phase5_execution_synthesis.workflow;assert.ok(workflow.outputs.summary.length>0);
  const session=await independentSession(live,result.sessionId);assert.equal(session.trace.at(-1).phases.phase5_execution_synthesis.workflow.outputs.summary,workflow.outputs.summary);
  assert.equal(session.variables.message_counter,1);
  const missing=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:{...live.metadata,[live.source]:live.metadata[live.source].replace('bundle://observability','bundle://unavailable')},policy:live.policy});assert.equal(missing.bundle,null);assert.ok(missing.diagnostics.some((d:any)=>d.code.includes('BUNDLE_NOT_FOUND')));
  console.log('Real nested bundle loading, qualified workflow/action references, hosted generation and independent D1 verification passed. '+live.out);
} finally {await live.harness.close();}
