import { beforeAll,afterAll,expect,test } from 'bun:test';
import { Miniflare } from 'miniflare';

let worker:Miniflare;
beforeAll(async()=>{
  const build=await Bun.build({entrypoints:[import.meta.dir+'/providers.worker.ts'],target:'browser',external:['node:crypto']});
  if(!build.success)throw new Error('PROVIDER_TEST_WORKER_BUILD_FAILED');
  worker=new Miniflare({workers:[{dev:{unsafeDirectSockets:[{host:'127.0.0.1',port:0}]},config:{name:'synthetic-provider-contract',compatibilityDate:'2026-10-05',compatibilityFlags:['nodejs_compat'],manifest:{mainModule:'fixture.js',modulesRoot:'/',modules:{'fixture.js':{type:'esm',contents:await build.outputs[0].text()}}}}}]});
});
afterAll(async()=>{await worker?.dispose();});
async function call(input:any){return (await fetch(await worker.unsafeGetDirectURL('synthetic-provider-contract'),{method:'POST',body:JSON.stringify(input)})).json() as Promise<any>;}

test('Workers AI pins Nemotron and sends a named schema with RPC-compatible options',async()=>{
  const result=await call({model:'synthetic-custom-model',context:{text:'synthetic input'},response:{response:'{"topicCandidates":[]}',usage:{prompt_tokens:12,completion_tokens:4}}});
  expect(result.result).toEqual({topicCandidates:[]});
  expect(result.usage).toEqual({inputTokens:12,outputTokens:4});
  expect(result.invocation.model).toBe('@cf/nvidia/nemotron-3-120b-a12b');
  expect(result.invocation.hasAbortSignal).toBe(false);
  expect(result.invocation.body.response_format.json_schema.schema.required).toContain('slotOps');
  expect(result.invocation.body.response_format.json_schema.name).toBe('infer');
  expect(result.invocation.body.chat_template_kwargs.enable_thinking).toBe(false);
  expect(result.invocation.body.messages[1].content).toBe('{"text":"synthetic input"}');
});
test('Hosted inference instruction requires bare scalar slot values, never schema echoes',async()=>{
  const result=await call({context:{text:'synthetic input'},response:{response:'{"topicCandidates":[],"slotOps":[],"flags":{"language":"en","needsClarification":false}}'}});
  const system=result.invocation.body.messages[0].content as string;
  expect(result.invocation.body.messages[0].role).toBe('system');
  expect(system).toContain('never an object');
  expect(system).toContain('never the variable name');
  expect(system).toContain('"ORD-99214"');
  expect(system).toContain('flags.affirmationOfPendingConfirmation');
  expect(system).toContain('flags.escalationRequest');
  expect(system).toContain('including names and identifiers stated in greetings');
});
test('Workers AI binding accepts structured responses and chat-completion content',async()=>{
  expect((await call({operation:'synthesize',response:{response:{reply:'synthetic reply'}}})).result).toEqual({reply:'synthetic reply'});
  const chat=await call({operation:'synthesize',response:{choices:[{message:{content:'{"reply":"synthetic chat reply"}'}}]}});
  expect(chat.result).toEqual({reply:'synthetic chat reply'});
  expect(chat.invocation.body.response_format.json_schema.schema.required).toEqual(['reply']);
});
test('Workers AI rejects missing binding and malformed results without fallback',async()=>{
  for(const [input,error] of [
    [{missingBinding:true},'WORKERS_AI_BINDING_REQUIRED'],
    [{response:{}},'WORKERS_AI_RESPONSE_MISSING'],
    [{response:{response:'invalid json'}},'REASONING_JSON_INVALID']
  ] as const)expect((await call(input)).error).toBe(error);
});
test('Workers AI errors preserve rate-limit and timeout decisions and hide upstream content',async()=>{
  for(const [error,expected] of [
    [{status:429},'PROVIDER_RATE_LIMIT'],
    [{message:'3036: synthetic account limited'},'PROVIDER_RATE_LIMIT'],
    [{message:'3040: synthetic capacity exceeded'},'PROVIDER_RATE_LIMIT'],
    [{name:'TimeoutError'},'PROVIDER_TIMEOUT'],
    [{message:'3007: synthetic timeout'},'PROVIDER_TIMEOUT'],
    [{message:'3008: synthetic abort'},'PROVIDER_TIMEOUT'],
    [{message:'sensitive upstream content'},'WORKERS_AI_CALL_FAILED_ERROR']
  ] as const)expect((await call({error})).error).toBe(expected);
});

test('Hosted tool-choice transport normalizes only valid exclusive decisions',async()=>{
  const context={tools:[{id:'SyntheticAction'}]};
  for(const [wire,canonical] of [
    [{kind:'action',action:'SyntheticAction',arguments:{value:1},reply:null},{action:'SyntheticAction',arguments:{value:1}}],
    [{kind:'reply',action:null,arguments:{},reply:'Synthetic reply'},{reply:'Synthetic reply'}]
  ])expect((await call({operation:'synthesize',context,response:{response:wire}})).result).toEqual(canonical);
  for(const wire of [{kind:'reply',action:'SyntheticAction',arguments:{},reply:'Bad'},{kind:'action',action:'SyntheticAction',arguments:{},reply:'Bad'},{kind:'reply',action:null,arguments:{hidden:1},reply:'Bad'}])
    expect((await call({operation:'synthesize',context,response:{response:wire}})).error).toBe('REASONING_SCHEMA_INVALID');
});
