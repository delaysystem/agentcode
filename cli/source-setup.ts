import { isNamedMap } from '@agentscript/language';
import { assert, type Policy } from './common.ts';
import { normalizeActionSchema, normalizedLightningType, suppliedAgentforceProfile } from './agentforce-input.ts';
const entries=(v:any):[string,any][]=>!v?[]:isNamedMap(v)?[...v]:Object.entries(v).filter(([k])=>!k.startsWith('__'));
const emit=(v:any)=>v?.__emit?.({indent:0})??v?.name??'';
function literal(v:any):any {
  if(!v)return undefined;
  if(['StringLiteral','BooleanLiteral','NumberLiteral'].includes(v.__kind))return v.value;
  if(v.__kind==='NoneLiteral')return null;
  if(v.__kind==='ListLiteral')return v.elements.map(literal);
  if(v.__kind==='DictLiteral')return Object.fromEntries(v.entries.map((e:any)=>[String(literal(e.key)),literal(e.value)]));
  return undefined;
}
const fields=(v:any,outputs=false)=>Object.fromEntries(entries(v).map(([name,f])=>{
  const source=normalizedLightningType(f.properties?.complex_data_type_name?.value)??emit(f.type),type=source==='id'?'string':source.startsWith('list[')?'array':source;
  const item=source.match(/^list\[(string|number|boolean|object)\]$/)?.[1];
  return [name,{type,...(item?{items:{type:item}}:{}),required:f.properties?.is_required?.value===true,...(outputs&&f.properties?.is_displayable?.value===true&&f.properties?.filter_from_agent?.value!==true?{visible:true}:{})}];
}));
export function describeSource(source:string,document:any,actions:Record<string,any>,parsed:any) {
  const raw=new Map(entries(document?.actions));
  for(const [scope,agent] of [...entries(document?.orchestrator),...entries(document?.start_agent),...entries(document?.subagent),...entries(document?.topic)])for(const [id,a] of entries(agent.actions)){raw.set(scope+'.'+id,a);if(!raw.has(id))raw.set(id,a);}
  const agents=document?[...entries(document.orchestrator),...entries(document.start_agent),...entries(document.subagent),...entries(document.topic)].map(([id,a])=>({id,description:a.description?.value??id,entry:entries(document.start_agent).some(([n])=>n===id)||entries(document.orchestrator).some(([n])=>n===id)})):(parsed?.topics??[]).map((t:any)=>({id:t.developerName??t.localDeveloperName??t.fullName,description:t.description??'',entry:false}));
  return {routingRules:'',source,format:document?'agentscript':'legacyxml',variables:Object.fromEntries(entries(document?.variables).map(([name,v])=>[name,{type:emit(v.type),kind:v.modifier?.name??'mutable',default:literal(v.defaultValue),linkedTo:emit(v.properties?.source??v.source)||name,description:v.properties?.description?.value??'',defaultExpression:emit(v.defaultValue)}])),actions:Object.fromEntries(Object.entries(actions).map(([id,a])=>[id,{target:a.target,inputs:document?fields(raw.get(id)?.inputs):a.inputSchema?.properties??{},outputs:document?fields(raw.get(id)?.outputs,true):a.outputSchema?.properties??{},...(a.inputSchema?{inputSchema:a.inputSchema}:{}),...(a.outputSchema?{outputSchema:a.outputSchema}:{}),confirmation:a.source?.require_user_confirmation?.value}])),agents,workflows:entries(document?.workflows).map(([id,w])=>({id,inputs:fields(w.inputs),outputs:fields(w.outputs,true)})),connected:entries(document?.connected_subagent).map(([id,c])=>({id,target:c.target?.value})),bundles:document?.__bundleAssets??[]};
}
// Live drafts grant only prompt execution and ordinary local state writes.
// Console drafts permit logging actions, never external execution or action writes.
// Real drafts mirror console drafts but execute live through the searcher proxy:
// same Class-C-only shape, no console stubs, no console confirmation marker.
export function draftPolicy(description:any, consoleActions:boolean|'real'=false):Policy {
  const draftActions=consoleActions!==false,realActions=consoleActions==='real';
  if(draftActions && description?.format==='legacyxml')description={...description,agents:description.agents.map((a:any,i:number)=>({...a,entry:i===0}))};
  assert(description?.format==='agentscript'||draftActions && description?.format==='legacyxml','EXPLICIT_POLICY_REQUIRED_FOR_LEGACY_XML');
  assert(description.agents.length && description.agents.filter((a:any)=>a.entry).length===1,'EXPLICIT_POLICY_REQUIRED_FOR_ENTRY_ROUTING');
  assert(!description.connected.length && !description.bundles.length,'EXPLICIT_POLICY_REQUIRED_FOR_CONNECTIONS_OR_BUNDLES');
  const variables:any={message_counter:{type:'integer',kind:'mutable',default:0,tier:2,writers:['worker'],operations:[]}};
  const ids=Object.keys(description.actions),scopes=[...description.agents.map((a:any)=>'source:'+a.id),...description.workflows.map((w:any)=>'source:workflows.'+w.id)];
  for(const [name,v] of Object.entries<any>(description.variables)) {
    assert(name!=='message_counter','EXPLICIT_POLICY_REQUIRED_FOR_RESERVED_COUNTER');
    assert(v.kind==='linked'||v.kind==='mutable'||v.default!==undefined,'EXPLICIT_POLICY_REQUIRED_FOR_VARIABLE_DEFAULT:'+name);
    const type=v.type==='id'?'string':v.type.startsWith('list[')&&v.type!=='list[string]'?'list':v.type;
    variables[name]={type,kind:v.kind,tier:v.kind==='linked'?0:2,writers:v.kind==='linked'?['context']:[...new Set(['worker',...ids,...scopes])],operations:[],...(v.kind==='linked'?{linkedTo:v.linkedTo}:v.default!==undefined?{default:v.default}:{})};
  }
  const actions:any={};
  for(const [id,a] of Object.entries<any>(description.actions)) {
    assert(draftActions||a.target.startsWith('prompt://'),'EXPLICIT_POLICY_REQUIRED_FOR_ACTION:'+id);
    assert(draftActions||a.confirmation!==true,'EXPLICIT_POLICY_REQUIRED_FOR_CONFIRMATION:'+id);
    const fields=(properties:any,required:string[]=[])=>Object.fromEntries(Object.entries<any>(normalizeActionSchema({properties,required}).properties).map(([n,f])=>[n,{...f,required:required.includes(n)}]));
    const inputs=description.format==='legacyxml'?fields(a.inputs,a.inputSchema?.required):a.inputs;
    const outputs=description.format==='legacyxml'?fields(a.outputs,a.outputSchema?.required):a.outputs;
    if(description.format==='legacyxml')for(const f of Object.values<any>(outputs))if(f['copilotAction:isDisplayable']===true)f.visible=true;
    actions[id]={target:a.target,class:'C',gate:'true',inputs,outputs,bindings:Object.fromEntries(Object.entries<any>(inputs).map(([n,f])=>[n,Object.hasOwn(f,'const')?{literal:f.const}:{model:true,...(f.required?{}:{optional:true})}])),writes:{},faults:[],...(consoleActions===true?{confirmation:{kind:'never',source:'console-action'}}:a.confirmation!==undefined?{confirmation:{kind:a.confirmation?'always':'never',source:'agent-script'}}:{})};
  }
  const entry=description.agents.find((a:any)=>a.entry).id;
  return {...(description.format==="legacyxml"?{agentforceProfile:suppliedAgentforceProfile}:{}),simulationOnly:true,synthetic:consoleActions===true,...(consoleActions===true?{actionMode:"console" as const}:realActions?{actionMode:"real" as const}:{}),executionMode:'local-live',salesforceApiVersion:'65.0',variables,actions,topics:description.agents.map((a:any)=>({id:a.id,kind:a.id===entry?'system':'user',description:a.description,canAccess:ids,extraction:[],visible:Object.keys(variables).filter(n=>variables[n].tier>=2),instructions:[]})),subagents:description.agents.map((a:any,i:number)=>({id:a.id,priority:a.id===entry?description.agents.length+1:i,entryCondition:a.id===entry?'true':'false',actionsAllowed:ids,topics:[a.id],synthesis:'LLM',before:[],after:[],instructions:[]})),initialTopic:entry,initActions:[],interrupts:[],intercepts:{},templates:{failure:'Execution failed.',budget:'Execution budget exhausted.',clarification:'Please clarify which supported task you want to run.', 'action-fault':'The requested action failed.', 'end-session':'Session ended.'},provider:{kind:'workers-ai',confirmationAffirmations:['yes'],privacy:{variables:Object.fromEntries(Object.keys(variables).filter(n=>['string','object','list','list[string]'].includes(variables[n].type)).map(n=>[n,true]))}}};
}
