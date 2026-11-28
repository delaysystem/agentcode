import { beforeAll,afterAll,expect,test } from 'bun:test';
import { Miniflare } from 'miniflare';
import { GROQ_QWEN_27B_MODEL } from '../cli/providers.ts';

let worker:Miniflare;
beforeAll(async()=>{
  const build=await Bun.build({entrypoints:[import.meta.dir+'/providers.worker.ts'],target:'browser',external:['node:crypto']});
  if(!build.success)throw new Error('PROVIDER_TEST_WORKER_BUILD_FAILED');
  worker=new Miniflare({workers:[{dev:{unsafeDirectSockets:[{host:'127.0.0.1',port:0}]},config:{name:'synthetic-provider-contract',compatibilityDate:'2026-10-05',compatibilityFlags:['nodejs_compat'],manifest:{mainModule:'fixture.js',modulesRoot:'/',modules:{'fixture.js':{type:'esm',contents:await build.outputs[0].text()}}}}}]});
});
afterAll(async()=>{await worker?.dispose();});
async function call(input:any){return (await fetch(await worker.unsafeGetDirectURL('synthetic-provider-contract'),{method:'POST',body:JSON.stringify(input)})).json() as Promise<any>;}
// OpenAI chat-completion envelope for mock gateway responses.
const oi=(content:any,usage:any=null)=>({choices:[{message:{content:typeof content==='string'?content:JSON.stringify(content)},finish_reason:'stop'}],...(usage?{usage}:{})});

test('Groq pins the default model and sends a named schema with RPC-compatible options',async()=>{
  const result=await call({model:'synthetic-custom-model',context:{text:'synthetic input'},response:oi('{"topicCandidates":[]}',{prompt_tokens:12,completion_tokens:4})});
  expect(result.result).toEqual({topicCandidates:[]});
  expect(result.usage).toEqual({inputTokens:12,outputTokens:4});
  expect(result.invocation.query.model).toBe(GROQ_QWEN_27B_MODEL);
  expect(result.invocation.hasAbortSignal).toBe(true);
  expect(result.invocation.query.response_format.json_schema.schema.required).toContain('slotOps');
  expect(result.invocation.query.response_format.json_schema.name).toBe('infer');
  expect(result.invocation.query.messages[1].content).toBe('{"text":"synthetic input"}');
});
test('Hosted inference instruction requires bare scalar slot values, never schema echoes',async()=>{
  const result=await call({context:{text:'synthetic input'},response:oi('{"topicCandidates":[],"slotOps":[],"flags":{"language":"en","needsClarification":false}}')});
  const system=result.invocation.query.messages[0].content as string;
  expect(result.invocation.query.messages[0].role).toBe('system');
  expect(system).toContain('never an object');
  expect(system).toContain('never the variable name');
  expect(system).toContain('"ORD-99214"');
  expect(system).toContain('flags.affirmationOfPendingConfirmation');
  expect(system).toContain('flags.escalationRequest');
  expect(system).toContain('including names and identifiers stated in greetings');
});
test('Groq binding accepts chat-completion content',async()=>{
  expect((await call({operation:'synthesize',response:oi({reply:'synthetic reply'})})).result).toEqual({reply:'synthetic reply'});
  const chat=await call({operation:'synthesize',response:oi('{"reply":"synthetic chat reply"}')});
  expect(chat.result).toEqual({reply:'synthetic chat reply'});
  expect(chat.invocation.query.response_format.json_schema.schema.required).toEqual(['reply']);
});
test('Groq rejects missing binding and malformed results without fallback',async()=>{
  expect((await call({missingBinding:true})).error).toBe('AI_GATEWAY_BINDING_REQUIRED');
  expect((await call({response:{}})).error).toBe('GROQ_GENERATION_INCOMPLETE_MISSING_FINISH_REASON');
  expect((await call({response:oi('invalid json')})).error).toBe('REASONING_JSON_INVALID');
});
test('Groq errors preserve timeout decisions and map HTTP failures without leaking upstream content',async()=>{
  expect((await call({error:{name:'TimeoutError'}})).error).toBe('GROQ_TIMEOUT');
  expect((await call({error:{message:'synthetic upstream content'}})).error).toBe('GROQ_GATEWAY_NETWORK_ERROR');
  expect((await call({response:{},status:429})).error).toBe('GROQ_HTTP_429');
  expect((await call({response:{},status:500})).error).toBe('GROQ_HTTP_500');
});

test('Hosted tool-choice transport normalizes only valid exclusive decisions',async()=>{
  const context={tools:[{id:'SyntheticAction'}]};
  for(const [wire,canonical] of [
    [{kind:'action',action:'SyntheticAction',arguments:{value:1},reply:null},{action:'SyntheticAction',arguments:{value:1}}],
    [{kind:'reply',action:null,arguments:{},reply:'Synthetic reply'},{reply:'Synthetic reply'}]
  ])expect((await call({operation:'synthesize',context,response:oi(wire)})).result).toEqual(canonical);
  for(const wire of [{kind:'reply',action:'SyntheticAction',arguments:{},reply:'Bad'},{kind:'action',action:'SyntheticAction',arguments:{},reply:'Bad'},{kind:'reply',action:null,arguments:{hidden:1},reply:'Bad'}])
    expect((await call({operation:'synthesize',context,response:oi(wire)})).error).toBe('REASONING_SCHEMA_INVALID');
});

test('Hosted tool-choice instruction forbids repeating answered calls once results exist',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const withResults=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],results:[{action:'SyntheticAction',actionClass:'C',status:'SUCCESS',arguments:{value:1},outputs:{value:1}}]},response:oi(reply)});
  expect(withResults.invocation.query.messages[0].content).toContain('never repeat the same call with identical arguments');
  expect(withResults.invocation.query.messages[0].content).toContain('must account for every result');
  const withoutResults=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],results:[]},response:oi(reply)});
  expect(withoutResults.invocation.query.messages[0].content).not.toContain('never repeat the same call with identical arguments');
  expect(withoutResults.invocation.query.messages[0].content).not.toContain('must account for every result');
});
test('Hosted tool-choice instruction splits multi-item lookups across rounds',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const withTools=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],callSaving:false},response:oi(reply)});
  expect(withTools.invocation.query.messages[0].content).toContain('never merge distinct names into a single argument');
  const withoutTools=await call({operation:'synthesize',context:{},response:oi(reply)});
  expect(withoutTools.invocation.query.messages[0].content).not.toContain('never merge distinct names into a single argument');
});
test('Hosted tool-choice instruction authorizes array arguments when call saving is on',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const withTools=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}]},response:oi(reply)});
  expect(withTools.invocation.query.messages[0].content).toContain('an array of the separate items');
});
test('Hosted repair instruction surfaces omitted-findings repair',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const result=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],semanticRepair:'The previous reply omitted prior call findings. Summarize every prior call output.'},response:oi(reply)});
  expect(result.invocation.query.messages[0].content).toContain('Summarize every prior call output');
});
test('Hosted repair instruction surfaces merged-argument split repair',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const result=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],semanticRepair:'An argument joins several items with and/or. Split it.'},response:oi(reply)});
  expect(result.invocation.query.messages[0].content).toContain('An argument joins several items');
});
test('Hosted repair instruction forbids inventing arguments after ungrounded rejection',async()=>{
  const reply={kind:'reply',action:null,arguments:{},reply:'synthetic reply'};
  const result=await call({operation:'synthesize',context:{tools:[{id:'SyntheticAction'}],semanticRepair:'ACTION_ARGUMENT_UNGROUNDED:amount'},response:oi(reply)});
  expect(result.invocation.query.messages[0].content).toContain('never invent argument values');
});
test('Provider records the raw exchange: prompt parameters in, raw response out',async()=>{
  const response=oi('{"topicCandidates":[],"slotOps":[],"flags":{"language":"en","needsClarification":false}}',{prompt_tokens:12,completion_tokens:4});
  const ok=await call({context:{text:'synthetic input'},response});
  expect(ok.error).toBeUndefined();
  expect(ok.exchange.parameters.messages.map((m:any)=>m.role)).toEqual(['system','user']);
  expect(ok.exchange.parameters.messages[1].content).toContain('synthetic input');
  expect(ok.exchange.parameters.response_format.json_schema.name).toBe('infer');
  expect(ok.exchange.raw.choices[0].message.content).toContain('topicCandidates');
  expect(ok.exchange.raw.usage).toEqual({prompt_tokens:12,completion_tokens:4});
  const failed=await call({context:{text:'synthetic input'},error:{status:429}});
  expect(failed.error).toBe('GROQ_GATEWAY_NETWORK_ERROR');
  expect(failed.exchange.parameters.messages[1].content).toContain('synthetic input');
  expect(failed.exchange.raw).toBeNull();
});
test('Hosted instruction carries deterministic resolved dates with tense',async()=>{
  const datetime={weekday:'Tuesday',instant:'2026-11-17T22:00:00.000Z',timeZone:'UTC',utcOffset:'+00:00',localDate:'2026-11-17',relativeDates:{today:'2026-11-17',tomorrow:'2026-11-18',yesterday:'2026-11-16'}};
  const resolvedDates=[{expression:'9 of december',isoDate:'2026-12-09',tense:'future'}];
  const result=await call({operation:'synthesize',context:{datetime,resolvedDates,utterance:'weather for 9 of december'},response:oi({reply:'synthetic reply'})});
  const system=result.invocation.query.messages[0].content as string;
  expect(system).toContain('"9 of december" is 2026-12-09 (future relative to 2026-11-17)');
  expect(system).toContain('never recompute or reinterpret');
});
