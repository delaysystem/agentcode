import { strict as assert } from 'node:assert';
import { userInfo, hostname } from 'node:os';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();
try {
  const xml=Object.keys(live.metadata).find(p=>p.endsWith('.genAiPromptTemplate'))!;
  const second=live.metadata[xml].match(/<templateVersions>[\s\S]*<\/templateVersions>/)![0]
    .replace('published-1','published-2')
    .replace('<content>','<inputs><apiName>request</apiName><referenceName>Input:Question</referenceName><definition>primitive://String</definition><required>true</required></inputs><content>')
    .replace('Summarize this tenant', 'Address {!$User.FirstName} on {!$Organization.Name}. Follow this request: {!$Input:Question}. Summarize this tenant');
  live.metadata[xml]=live.metadata[xml].replace('</GenAiPromptTemplate>',second+'</GenAiPromptTemplate>');
  live.metadata[live.source]=live.metadata[live.source].replace('target: "prompt://Runtime_Status"','target: "generatePromptResponse://Runtime_Status"\n    inputs:\n      request: string\n        is_required: True');
  live.policy.actions.Status.inputs={request:{type:'string',required:true}};
  live.policy.actions.Status.bindings={request:{model:true}};
  live.policy.promptOptions={Status:{version:'published-2'}};
  const context={...live.context,promptContext:{User:{FirstName:userInfo().username},Organization:{Name:hostname()}}},request='Use a bullet list of the observed database facts.';
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));assert.equal(compiled.bundle.promptTemplates.Runtime_Status.versions.length,2);
  const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:request,entry:{kind:'action',target:'Status',inputs:{request}}}]});
  assert.equal(result.turns[0].failure,undefined);assert.equal(result.turns[0].warnings?.length??0,0);assert.equal(result.turns[0].modelCalls[0].template.version,'published-2');assert.ok(result.turns[0].turnOutput.conversationalText.length>0);
  const persisted=await independentSession(live,result.sessionId);assert.deepEqual(persisted.promptContext,context.promptContext);assert.equal(persisted.trace.at(-1).modelCalls[0].template.version,'published-2');assert.equal(persisted.trace.at(-1).modelCalls[0].template.evidence[0].status,'SUCCESS');
  live.policy.promptOptions.Status.version='absent';
  const missing=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.equal(missing.bundle,null);assert.ok(missing.diagnostics.some((d:any)=>d.code==='PROMPT_VERSION_NOT_FOUND'));
  console.log('Published prompt version selection, input aliases, actual User/Organization merge values and generatePromptResponse invocation verified through hosted AI and D1. '+live.out);
} finally {await live.harness.close();}
