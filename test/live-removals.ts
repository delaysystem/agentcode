import { strict as assert } from 'node:assert';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  for(const kind of ['scripted','mistral']) {
    const policy=structuredClone(live.policy);policy.provider.kind=kind;
    const result=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy});
    assert.equal(result.bundle,null);
    assert.ok(JSON.stringify(result.diagnostics).includes('LIVE_POLICY_REQUIRED'));
  }
  for(const kind of ['workers-ai','google','google-direct','groq']) {
    const policy=structuredClone(live.policy);policy.provider.kind=kind;
    const result=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy});
    assert.ok(result.bundle,'provider kind '+kind+' must compile');
  }
  for(const operation of ['replay','validate-trace','compare-traces'])await assert.rejects(live.harness.command(operation,{tenant:live.tenant}),/NOT_FOUND/);
  for(const synthetic of [false,true]) {
    const policy={...live.policy,synthetic,...(synthetic?{actionMode:'console'}:{})};
    const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy});assert.ok(compiled.bundle);
    const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',...(synthetic?{actionMode:'console'}:{})},messages:[]});
    assert.equal(Object.hasOwn(result,'ledger'),false);assert.equal(result.summary.integrity.entries,1);
    const persisted=await independentSession(live,result.sessionId);
    assert.equal(persisted.variables.message_counter,0);assert.equal(persisted.trace.length,1);
  }
  console.log('Real Worker rejects removed providers and ledger commands; session reports remain available. '+live.out);
} finally {await live.harness.close();}
