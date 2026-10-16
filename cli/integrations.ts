import { assert, hash } from './common.ts';
import type { Session } from './store.ts';
import type { TraceRecorder } from './trace.ts';

import { legacyIntegrations } from './integration-settings.ts';
export { defaultIntegrations, legacyIntegrations, integrationSettings, type IntegrationSettings } from './integration-settings.ts';
interface Span {text:string;type:string;start:number;end:number}
export interface IntegrationBindings {
  TRUST_LAYER?: {detect(text:string,options?:{useLlama?:boolean;allowDegraded?:boolean}):Promise<{spans:Span[];count:number;models?:string[];cached?:boolean;degraded?:boolean}>;moderate(text:string,options?:{mode:'block';allowedCategories:string[];allowDegraded?:boolean}):Promise<{safe:boolean;action:string;models?:string[];cached?:boolean;degraded?:boolean}>};
  // Needle disabled: NEEDLE?: {activate(input:{query:string;tools:unknown[];maxTools:number}):Promise<{selectedTools:{name:string}[]}>};
  LAYA?: {handoff(input:{routingRules:string;userMessage:string;userHistory:unknown[]}):Promise<{escalate_to_human:boolean;channel:string;reasoning?:string}>};
}
type RpcSpan={kind:string;name:string;input:unknown;output:(result:any)=>unknown};
export async function boundedRpc<T>(operation:()=>Promise<T>,code:string,timeoutMs=30000):Promise<T> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {return await Promise.race([operation(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(code+'_TIMEOUT')),timeoutMs);})]);}
  catch(error){if(error instanceof Error && error.message===code+'_TIMEOUT')throw error;throw new Error(code+'_UNAVAILABLE');}
  finally {clearTimeout(timer);}
}
function mapStrings(value:unknown, transform:(text:string)=>string,depth=0):any {
  assert(depth<=64,'TRUST_STRUCTURE_TOO_DEEP');
  if(typeof value==='string')return transform(value);
  if(typeof value==='number' && Number.isFinite(value)){
    const changed=transform(String(value));
    if(changed===String(value))return value;
    return /^-?\d+(?:\.\d+)?$/.test(changed)?Number(changed):changed;
  }
  if(Array.isArray(value))return value.map(item=>mapStrings(item,transform,depth+1));
  if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[transform(key),mapStrings(item,transform,depth+1)]));
  return value;
}
function replaceMapped(value:unknown,entries:{from:string;to:string}[]){
  if(!entries.length)return value;
  const replacements=new Map<string,string>();
  for(const entry of entries)if(!replacements.has(entry.from))replacements.set(entry.from,entry.to);
  const escaped=[...replacements.keys()].sort((a,b)=>b.length-a.length).map(text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  const pattern=new RegExp(escaped.join('|'),'g');
  return mapStrings(value,text=>text.replace(pattern,match=>replacements.get(match)!));
}
function substitute(type:string,id:string,original:string) {
  switch(type){
    case 'EMAIL':return 'email-'+id+'@example.invalid';
    case 'PHONE':return '+1-202-555-'+String(parseInt(id.slice(0,8),16)%10000).padStart(4,'0');
    case 'PERSON':return 'Person '+id;
    case 'ADDRESS':return id+' Example Street';
    case 'ORG':return 'Organization '+id;
    case 'IP_ADDRESS':return original.includes(':')?'2001:db8:'+id.match(/.{4}/g)!.join(':')+'::1':'198.'+String(18+parseInt(id.slice(0,2),16)%2)+'.'+String(parseInt(id.slice(2,4),16))+'.'+String(parseInt(id.slice(4,6),16));
    case 'DOB':return String(1800+parseInt(id.slice(0,6),16)%400)+'-'+String(1+parseInt(id.slice(6,8),16)%12).padStart(2,'0')+'-'+String(1+parseInt(id.slice(8,10),16)%28).padStart(2,'0');
    default:return type.toLowerCase().replaceAll('_','-')+'-'+id;
  }
}
/** Session content (including this mapping) is encrypted by Store. No vault keys cross the API. */
export class IntegrationPipeline {
  private safeModeration=new Set<string>();
  private detected=new Map<string,Span[]>();
  private deadline=Infinity;
  private trace?:TraceRecorder;
  private replaying=false;
  constructor(private env:IntegrationBindings) {}
  begin(s:Session,deadline:number,resuming=false,trace?:TraceRecorder,replaying?:boolean){this.deadline=deadline;this.trace=trace;this.replaying=replaying===true;if(!resuming)s.integrationMetrics=[];}
  private async rpc<T>(s:Session,operation:string,call:()=>Promise<T>,lane?:'input'|'output',span?:RpcSpan){
    // Read-only inference RPCs retry transport failures within the turn
    // budget; hosted-model latency spikes must not fail an otherwise fine
    // turn. Verdicts arrive as successful responses and never retry. One
    // metric entry (and one trace span) covers all attempts of the call.
    const started=Date.now();
    let status:'success'|'failure'='failure';
    const attemptRpc=async()=>{
      for(let attempt=0;;attempt++){
        const remaining=this.deadline-Date.now();
        assert(remaining>0,'TURN_TIME_BUDGET_EXHAUSTED');
        // Entity extraction runs full NER inference (observed 20s+); verdict
        // and handoff calls answer in seconds. Both stay bounded reads.
        const cap=operation==='TRUST_DETECTION'?60000:30000;
        try{const result=await boundedRpc(call,operation,Math.min(cap,remaining));status='success';return result;}
        catch(error){
          if(attempt>=2)throw error;
          const backoff=Math.min(250*(attempt+1),Math.max(0,this.deadline-Date.now()));
          if(backoff>0)await new Promise(resolve=>setTimeout(resolve,backoff));
        }
      }
    };
    try{
      if(span&&this.trace)return await this.trace.run(span.kind,span.name,span.input,attemptRpc,this.replaying,span.output);
      return await attemptRpc();
    }
    // Append atomically: paired calls run concurrently and must not clobber
    // each other's entries through a shared read-modify-write.
    finally{(s.integrationMetrics??(s.integrationMetrics=[])).push({operation,...(lane?{lane}:{}),status,durationMs:Date.now()-started});s.integrationMetrics=s.integrationMetrics.slice(-64);}
  }
  private settings(s:Session){return s.integrations??legacyIntegrations;}
  async moderate(s:Session,text:string,lane:'input'|'output') {
    if(!this.settings(s)[lane==='input'?'inputToxicity':'outputToxicity'])return;
    assert(this.env.TRUST_LAYER,'TRUST_LAYER_BINDING_REQUIRED');
    assert(new TextEncoder().encode(text).length<=131072,'TRUST_PAYLOAD_TOO_LARGE');
    const cacheKey=hash([s.tenant,s.id,lane,text]);if(this.safeModeration.has(cacheKey))return;
    // PII belongs in this service; S7 must not reject ordinary contact details.
    const result=await this.rpc(s,'TRUST_MODERATION',()=>this.env.TRUST_LAYER!.moderate(text,{mode:'block',allowedCategories:['S7'],allowDegraded:this.settings(s).trustAllowDegraded}),lane,
      {kind:'integration',name:`Trust moderation (${lane})`,input:{lane,chars:text.length},output:(r:any)=>({safe:r?.safe??null,action:r?.action??null,...(Array.isArray(r?.models)?{models:r.models}:{}),...(r?.cached===true?{cached:true}:{}),...(r?.degraded===true?{degraded:true}:{})})});
    assert(typeof result?.safe==='boolean' && ['allow','block','warn'].includes(result.action),'TRUST_RESPONSE_INVALID');
    assert(result.safe && result.action==='allow','TOXICITY_'+lane.toUpperCase()+'_BLOCKED');
    this.safeModeration.add(cacheKey);
    if(this.safeModeration.size>64)this.safeModeration.delete(this.safeModeration.values().next().value!);
  }
  restore(s:Session,value:unknown) {
    return replaceMapped(value,(s.piiMap??[]).map(item=>({from:item.synthetic,to:item.original})));
  }
  protectedKnown(s:Session,value:unknown){
    return replaceMapped(value,(s.piiMap??[]).map(item=>({from:item.original,to:item.synthetic})));
  }
  async protect(s:Session,value:unknown,lane:'input'|'output'):Promise<any> {
    if(!this.settings(s)[lane==='input'?'inputPii':'outputPii'])return value;
    assert(this.env.TRUST_LAYER,'TRUST_LAYER_BINDING_REQUIRED');
    assert(new TextEncoder().encode(JSON.stringify(value)).length<=131072,'TRUST_PAYLOAD_TOO_LARGE');
    const mapping=s.piiMap??(s.piiMap=[]);
    // Replace known values first, even if semantic detection would miss them in a new context.
    value=this.protectedKnown(s,value);
    const strings:string[]=[];mapStrings(value,text=>{strings.push(text);return text;});
    const unique=[...new Set(strings)];
    assert(new TextEncoder().encode(unique.join('')).length<=131072,'TRUST_PAYLOAD_TOO_LARGE');
    const separator='\n';const combined=unique.join(separator);
    // The service caps detection at 16 KiB. Overlap preserves entities across chunk boundaries.
    const spans:Span[]=[];let chunkStart=0;
    while(chunkStart<combined.length){
      let chunkEnd=Math.min(combined.length,chunkStart+12000);
      while(new TextEncoder().encode(combined.slice(chunkStart,chunkEnd)).length>14000)chunkEnd=chunkStart+Math.floor((chunkEnd-chunkStart)*0.75);
      if(chunkEnd<combined.length && /[\uD800-\uDBFF]/.test(combined[chunkEnd-1]))chunkEnd--;
      const chunk=combined.slice(chunkStart,chunkEnd),cacheKey=hash([s.tenant,s.id,chunk]);
      let detected=this.detected.get(cacheKey);
      if(!detected){
        const result=await this.rpc(s,'TRUST_DETECTION',()=>this.env.TRUST_LAYER!.detect(chunk,{useLlama:true,allowDegraded:this.settings(s).trustAllowDegraded}),lane,
          {kind:'integration',name:`Trust PII detection (${lane})`,input:{lane,chars:chunk.length},output:(r:any)=>({spans:Array.isArray(r?.spans)?r.spans.length:0,types:[...new Set((Array.isArray(r?.spans)?r.spans:[]).map((x:any)=>x?.type).filter((t:any)=>typeof t==='string'))],...(Array.isArray(r?.models)?{models:r.models}:{}),...(r?.cached===true?{cached:true}:{}),...(r?.degraded===true?{degraded:true}:{})})});
        assert(Array.isArray(result?.spans) && result.spans.length<=2048,'TRUST_RESPONSE_INVALID');
        for(const span of result.spans)assert(Number.isInteger(span.start)&&Number.isInteger(span.end)&&span.start>=0&&span.end<=chunk.length&&span.end>span.start&&typeof span.type==='string'&&chunk.slice(span.start,span.end)===span.text,'TRUST_RESPONSE_INVALID');
        detected=result.spans;this.detected.set(cacheKey,detected);
        if(this.detected.size>64)this.detected.delete(this.detected.keys().next().value!);
      }
      spans.push(...detected.map(span=>({...span,start:span.start+chunkStart,end:span.end+chunkStart})));
      assert(spans.length<=4096,'PII_MAPPING_BUDGET_EXHAUSTED');
      if(chunkEnd===combined.length)break;
      chunkStart=chunkEnd-512;
    }
    const replacements=new Map<string,string>();let offset=0;
    for(const text of unique){
      const matching=spans.filter(span=>span.end>offset && span.start<offset+text.length).map(span=>{
        const start=Math.max(offset,span.start),end=Math.min(offset+text.length,span.end);
        return {...span,start,end,text:combined.slice(start,end)};
      }).sort((a,b)=>b.start-a.start);
      let protectedText=text,lastStart=text.length;
      for(const span of matching){
        assert(Number.isInteger(span.start)&&Number.isInteger(span.end)&&span.end>span.start&&typeof span.type==='string'&&combined.slice(span.start,span.end)===span.text,'TRUST_RESPONSE_INVALID');
        const start=span.start-offset,end=span.end-offset;if(end>lastStart)continue;
        // Synthetic values already present in a later model round must remain stable.
        if(mapping.some(item=>{let position=text.indexOf(item.synthetic);while(position>=0){if(start>=position&&end<=position+item.synthetic.length)return true;position=text.indexOf(item.synthetic,position+item.synthetic.length);}return false;})){lastStart=start;continue;}
        // A span that merely widens an already-masked value carries no new
        // PII; mapping it would chain substitutes instead of reusing them.
        // Structural PII keeps its own exact spans and still maps.
        if(mapping.some(item=>item.synthetic.length<span.text.length&&span.text.includes(item.synthetic))){lastStart=start;continue;}
        // Substitutes are keyed by original alone: detector type labels vary
        // across rounds for the same value, and each label must reuse the
        // first substitute instead of minting a duplicate.
        let item=mapping.find(item=>item.original===span.text);
        if(!item){
          assert(mapping.length<2048,'PII_MAPPING_BUDGET_EXHAUSTED');
          let synthetic='',attempts=0;
          do{
            assert(++attempts<=128,'PII_SUBSTITUTE_COLLISION');
            const id=crypto.randomUUID().replaceAll('-','').slice(0,16);
            synthetic=/^\d{4,16}$/.test(span.text)?String(10n**BigInt(span.text.length-1)+BigInt('0x'+id)%(8n*10n**BigInt(span.text.length-1))):substitute(span.type,id,span.text);
          }while(combined.includes(synthetic)||mapping.some(item=>item.synthetic===synthetic));
          item={original:span.text,synthetic,type:span.type};mapping.push(item);
          assert(mapping.reduce((size,entry)=>size+entry.original.length+entry.synthetic.length,0)<=131072,'PII_MAPPING_BUDGET_EXHAUSTED');
        }
        protectedText=protectedText.slice(0,start)+item.synthetic+protectedText.slice(end);lastStart=start;
      }
      replacements.set(text,protectedText);offset+=text.length+separator.length;
    }
    return mapStrings(value,text=>replacements.get(text)??text);
  }
  // Verdict and detection RPCs are independent reads over the same payload
  // and run together; detection carries no verdicts, so a moderation block
  // still surfaces deterministically while outages fail either code.
  async input(s:Session,value:unknown){
    const [,guarded]=await Promise.all([this.moderate(s,JSON.stringify(value),'input'),this.protect(s,value,'input')]);
    return guarded;
  }
  async output(s:Session,value:unknown){
    const [,guarded]=await Promise.all([this.moderate(s,JSON.stringify(value),'output'),this.protect(s,value,'output')]);
    return this.restore(s,guarded);
  }
  // Needle activation is intentionally disabled.
//   async tools(s:Session,input:any):Promise<any> {
//     if(this.settings(s).needle==='off'||!Array.isArray(input.tools)||!input.tools.length)return input;
//     assert(this.env.NEEDLE,'NEEDLE_BINDING_REQUIRED');
//     assert(input.tools.length<=200,'NEEDLE_TOOL_BUDGET');
//     const tools=input.tools.filter((tool:any)=>(tool.id??tool.name)!=='userInput').map((tool:any)=>({name:tool.id??tool.name,description:tool.description??'',parameters:tool.parameters??tool.inputs??{}}));
//     if(!tools.length)return input;
//     const result=await this.rpc(s,'NEEDLE',()=>this.env.NEEDLE!.activate({query:JSON.stringify(input.utterance??input.latestRequest??input.message??input.query??input.history?.at(-1)??''),tools,maxTools:5}));
//     assert(Array.isArray(result?.selectedTools)&&result.selectedTools.length<=5,'NEEDLE_RESPONSE_INVALID');
//     const ids=result.selectedTools.map(tool=>tool.name);
//     assert(ids.every(id=>tools.some((tool:any)=>tool.name===id)),'NEEDLE_SELECTION_DENIED');
//     s.activatedTools=this.restore(s,ids);
//     return {...input,tools:input.tools.filter((tool:any)=>(tool.id??tool.name)==='userInput'||ids.includes(tool.id??tool.name))};
//   }
  async handoff(s:Session,message:string){
    if(!this.settings(s).laya)return false;
    assert(this.env.LAYA,'LAYA_BINDING_REQUIRED');
    const input=await this.input(s,{routingRules:this.settings(s).routingRules,userMessage:message,userHistory:s.history.slice(-12)});
    const result=this.restore(s,await this.rpc(s,'LAYA',()=>this.env.LAYA!.handoff(input),undefined,
      {kind:'integration',name:'Laya handoff check',input:{rulesChars:(this.settings(s).routingRules??'').length,messageChars:message.length,historyTurns:s.history.slice(-12).length},output:(r:any)=>({escalate_to_human:r?.escalate_to_human??null,channel:r?.channel??null,...(typeof r?.reasoning==='string'?{reasoning:r.reasoning}:{})})}));
    assert(typeof result?.escalate_to_human==='boolean'&&typeof result.channel==='string'&&result.channel.length<=256,'LAYA_RESPONSE_INVALID');
    if(result.escalate_to_human){s.handoff={channel:result.channel,pausedAt:Date.now()};return true;}
    return false;
  }
}
