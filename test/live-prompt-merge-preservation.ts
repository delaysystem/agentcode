// Exercises prompt merge preservation through a real Worker, D1 query, and AI Gateway.
import { strict as assert } from 'node:assert';
import { independentSession, prepareLive } from './live-prompts.ts';

const live=await prepareLive();
try {
  live.policy.provider={...live.policy.provider,kind:'google'};
  live.policy.promptOptions={Status:{}};
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const excludedPolicy=structuredClone(live.policy);excludedPolicy.promptOptions.Status.verbatimMergeExclusions=['D1:RuntimeStatus'];
  const excluded=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:excludedPolicy});
  assert.ok(excluded.bundle,JSON.stringify(excluded.diagnostics));
  const invalidPolicy=structuredClone(live.policy);invalidPolicy.promptOptions.Status.verbatimMergeExclusions=['missing-reference'];
  const invalid=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:invalidPolicy});
  assert.equal(invalid.bundle,null);
  assert.ok(invalid.diagnostics.some((diagnostic:any)=>diagnostic.code==='PROMPT_VERBATIM_EXCLUSION_NOT_FOUND'));
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Report the current tenant runtime status.',entry:{kind:'action',target:'Status',inputs:{}}}]});
  const turn=result.turns[0];
  assert.equal(turn.failure,undefined,JSON.stringify(turn));
  const promptCall=turn.modelCalls.find((call:any)=>call.template?.name==='Runtime_Status');
  assert.ok(promptCall,'The prompt action did not execute through hosted AI');
  assert.equal(promptCall.template.evidence[0].status,'SUCCESS');
  const observed=promptCall.request.facts.providers['D1:RuntimeStatus']?.[0];
  assert.ok(observed && observed.sessions>0,'The live database provider returned no data');
  assert.ok(!promptCall.request.requiredVerbatimValues?.includes(JSON.stringify(promptCall.request.facts.providers['D1:RuntimeStatus'])),'A structured merge must not be a required user-visible quote');
  const reply=turn.turnOutput.conversationalText;
  assert.ok(reply.includes(String(observed.sessions)),'The agent omitted the session count from its summary');
  if(observed.latest_version!==null)assert.ok(reply.includes(String(observed.latest_version)),'The agent omitted the latest version from its summary');
  assert.doesNotMatch(reply,/\braw\b|database|observations?|serialized|json|variables?|merge field|template|provider|query/i,'The response exposed how its facts were represented or retrieved');
  assert.ok(!reply.includes(JSON.stringify(promptCall.request.facts.providers['D1:RuntimeStatus'])),'The response dumped the provider record instead of summarizing it');
  const persisted=await independentSession(live,result.sessionId);
  assert.equal(persisted.trace.at(-1).failure,undefined);
  assert.ok(persisted.trace.at(-1).modelCalls.some((call:any)=>call.template?.name==='Runtime_Status'&&call.request.facts?.providers?.['D1:RuntimeStatus']?.[0]?.sessions===observed.sessions));
  console.log('Live prompt data remained available to hosted AI and was summarized without exposing its raw representation. '+live.out);
} finally {await live.harness.close();}
