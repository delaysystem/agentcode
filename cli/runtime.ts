import Ajv from 'ajv';
import { assert, canonical, clone, hash, type Bundle, type Action, type Variable } from './common.ts';
import { Cel } from './cel.ts';
import { Store, type Session } from './store.ts';
import { inferenceSchema, synthesisSchema, planSchema, type ModelOperation, type ReasoningProvider } from './providers.ts';
import { schemaMatches } from './schema.ts';
import type { NativeExpression, NativeStep, NativeTool } from './native.ts';
import { PrivacyProjection } from './privacy.ts';
import { LiveServices, renderPrompt } from './prompts.ts';

const ajv=new Ajv({strict:false,allErrors:true});
const inferValid=ajv.compile(inferenceSchema),synthesisValid=ajv.compile(synthesisSchema),planValid=ajv.compile(planSchema);
export const phases=['phase1_intercept','phase2_joint_inference','phase3_state_transition','phase4_action_gating','phase5_execution_synthesis'];
const skip=(reason:string)=>({executed:false,reason});
const properties=(fields:Record<string,any>)=>Object.fromEntries(Object.entries(fields).map(([name,field])=>{const {required,visible,...schema}=field;return [name,schema];}));
export function validValue(v: Variable,value: any): boolean {
  if (v.type==='string' && (typeof value!=='string' || value.length>4000)) return false;
  if (v.type==='boolean' && typeof value!=='boolean') return false;
  if (['number','integer','money','basis-points'].includes(v.type) && (!Number.isSafeInteger(value) || (v.min!==undefined && value<v.min) || (v.max!==undefined && value>v.max))) return false;
  if(v.type==='object' && value!==null && (typeof value!=='object' || Array.isArray(value))) return false;
  if(v.type.startsWith('list') && !Array.isArray(value)) return false;
  if(v.type.startsWith('list') && value.length>1000)return false;
  if(v.type==='list[string]' && value.some((item:any)=>typeof item!=='string'||item.length>4000))return false;
  if(v.enum && !v.enum.includes(value)) return false;
  return true;
}
export class Runtime {
  private evaluations=0;
  private calls=0;
  private started=0;
  private modelRecords:any[]=[];
  private dispatched=0;
  private financialDispatches=0;
  private warnings:string[]=[];
  private activeState:Session|null=null;
  private get modelLimit(){const maximum=this.bundle.nativeProgram?.orchestrator?24:5;return Math.min(maximum,this.bundle.policy.budgets?.maxLlmCalls??maximum,this.externalLimits?.maxCalls??24);}
  private get timeLimit(){const maximum=this.bundle.nativeProgram?.orchestrator?180000:60000;return Math.min(maximum,this.bundle.policy.budgets?.phaseTimeoutMs??maximum);}
  constructor(private bundle:Bundle,private cel:Cel,private store:Store,private provider:ReasoningProvider,private fixtures:any,private services?:LiveServices,private externalLimits?:{maxCalls:number;depth:number}) {
    assert(bundle.engine==='agentforce','EINSTEIN_ENGINE_NOT_IMPLEMENTED');
    assert(bundle.policy.simulationOnly===true,'LIVE_EXECUTION_FORBIDDEN');
    assert(bundle.irVersion==='2','BUNDLE_RECOMPILE_REQUIRED');
    if(bundle.policy.executionMode==='local-live')assert(provider.provider!=='scripted' && fixtures?.mode==='local-live' && !fixtures.actions,'LIVE_FIXTURES_FORBIDDEN');
    const {bundleHash,...content}=bundle; assert(hash(content)===bundleHash,'BUNDLE_INTEGRITY_FAILED');
    assert(bundle.celEngine===cel.version,'CEL_ENGINE_VERSION_MISMATCH');
    if(bundle.policy.executionMode!=='local-live')assert(fixtures.mode==='simulated-mock' && typeof fixtures.seed==='string','SIMULATED_ACTION_REGISTRY_REQUIRED');
  }
  private action(id:string):Action { const a=this.bundle.policy.actions[id]; assert(a,'ACTION_NOT_FOUND'); return { ...a,id } as Action; }
  private async eval(source:string,s:Session,outputs:any={}) {
    if(++this.evaluations>(this.bundle.policy.budgets?.maxEvaluations ?? 200)) throw new Error('CEL_BUDGET_EXHAUSTED');
    assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
    const result=await this.cel.evaluate(source,clone(s.variables),s.version,outputs);
    if(result.durationUs>5000)return {...result,celOutcome:'ERROR',errorCode:'CEL_EVALUATION_TIME_BUDGET',failingConjuncts:['CEL_EVALUATION_TIME_BUDGET:'+result.durationUs]};
    return result;
  }
  private write(s:Session,name:string,value:any,writer:string,mutations:any[]) {
    const v=this.bundle.policy.variables[name];
    assert(v && v.kind==='mutable' && v.writers.includes(writer),'PROVENANCE_WRITER_DENIED:'+name);
    assert(validValue(v,value),'INVALID_STATE_VALUE:'+name);
    s.variables[name]=clone(value);
    s.provenance[name]={tier:v.tier,writer,mode:this.bundle.policy.executionMode??'simulated-mock',turn:s.turn};
    mutations.push({variable:name,newValue:clone(value),writer});
  }
  private template(id:string,slots:Record<string,any>={}) {
    const text=this.bundle.policy.templates[id]; assert(text!==undefined,'TEMPLATE_NOT_FOUND:'+id);
    const reply=text.replace(/\{\{([\w]+)\}\}/g,(_,name)=>{ assert(Object.hasOwn(slots,name),'TEMPLATE_SLOT_MISSING');return String(slots[name]); });
    return {conversationalText:reply,conversationalTextGenerator:'template:'+id,reasoning:id};
  }
  private snapshot(s:Session) { return {activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,...clone(s.variables)}; }
  private reset() { this.started=Date.now();this.evaluations=0;this.calls=0;this.modelRecords=[];this.dispatched=0;this.financialDispatches=0;this.warnings=[]; }
  private nativeAgent(s:Session) {return this.bundle.nativeProgram?.agents[s.activeSubagent];}
  private async nativeValue(expression:NativeExpression,s:Session,outputs:any={}) {
    assert(++this.evaluations<=(this.bundle.policy.budgets?.maxEvaluations??200),'CEL_BUDGET_EXHAUSTED');
    const result=await this.cel.value(expression.cel,s.variables,outputs);
    assert(result.success && (result.execution_time_us??0)<=5000,'SOURCE_EXPRESSION_EVALUATION_FAILED');
    return result.value;
  }
  private async nativeBindings(bindings:any,s:Session,model:any,outputs:any={}) {
    const values:any={};
    for(const [name,b] of Object.entries<any>(bindings)) {
      if(b.model) {assert(Object.hasOwn(model,name),'ARGUMENT_REQUIRED:'+name);values[name]=model[name];}
      else if(b.variable)values[name]=s.variables[b.variable];
      else if(Object.hasOwn(b,'literal'))values[name]=b.literal;
      else values[name]=await this.nativeValue(b.expression,s,outputs);
    }
    return values;
  }
  private scope(frame:any) {return {...frame.outputs,...frame.returned,__inputs:frame.inputs??{},__event:frame.event??{}};}
  private async contract(fields:Record<string,any>,value:any,code:string) {
    const schema={type:'object',additionalProperties:false,properties:properties(fields),required:Object.entries(fields).filter(([,v])=>v.required).map(([name])=>name)};
    assert(await schemaMatches(schema,value,async()=>false),code);
  }
  private async workflow(target:string,s:Session,owner:string,values:any,record:any,parent:any,depth:number) {
    assert(depth<8,'WORKFLOW_DEPTH_BUDGET');
    const workflow=this.bundle.nativeProgram?.workflows[target];assert(workflow,'WORKFLOW_NOT_FOUND:'+target);
    await this.contract(workflow.inputs,values,'WORKFLOW_INPUT_SCHEMA_INVALID');
    const caller={subagent:s.activeSubagent,topic:s.activeTopic};
    const frame={inputs:clone(values),outputs:{},returned:{} as Record<string,any>,fragments:[],results:[],message:parent.message,event:parent.event,reply:undefined as any,control:undefined as any};
    record.workflow={target,inputs:clone(values),status:'RUNNING'};
    try {
      const control=await this.nativeSteps(workflow.steps,s,owner,record.workflow,frame,depth+1);
      if(control)frame.control=control;
      if(!frame.control && workflow.agent) {
        if(workflow.agent.startsWith('connected_subagent.') || this.bundle.nativeProgram!.connected[workflow.agent]) {
          const result=await this.connectedCall(workflow.agent.startsWith('connected_subagent.')?workflow.agent.slice(19):workflow.agent,s,owner,values,record.workflow,frame,depth+1);
          if(result)frame.control=result;
          frame.reply=record.workflow.connection?.reply;
          for(const name of Object.keys(workflow.outputs))if(Object.hasOwn(frame.outputs,name))frame.returned[name]=(frame.outputs as any)[name];
        } else {
          await this.nativeTransition(workflow.agent.startsWith('subagent.')?workflow.agent.slice(9):workflow.agent,s,owner,record.workflow);
          await this.nativeSynthesis(s,owner,{...parent.message,text:workflow.prompt??parent.message.text},record.workflow,frame,depth+1);
        }
      } else if(!frame.control && workflow.prompt) {
        const response=await this.synthesis({instructions:[workflow.prompt],facts:{inputs:values},results:[],tools:[],simulation:false},s,0,async value=>{assert(typeof value.reply==='string','WORKFLOW_REPLY_REQUIRED');});
        frame.reply=response.reply;
      }
      if(frame.reply!==undefined && Object.hasOwn(workflow.outputs,'reply') && !Object.hasOwn(frame.returned,'reply'))frame.returned.reply=frame.reply;
      if(frame.control && ['escalate','end','confirmation'].includes(frame.control.kind)) {
        Object.assign(record.workflow,{status:'INTERRUPTED',control:clone(frame.control),outputs:clone(frame.returned),reply:frame.reply??null});
        parent.outputs=frame.returned;parent.results.push({workflow:target,status:'INTERRUPTED',control:frame.control});
        return frame.control;
      }
      await this.contract(workflow.outputs,frame.returned,'WORKFLOW_OUTPUT_SCHEMA_INVALID');
      Object.assign(record.workflow,{status:'SUCCESS',outputs:clone(frame.returned),reply:frame.reply??null});
      parent.outputs=frame.returned;parent.results.push({workflow:target,status:'SUCCESS',outputs:frame.returned,reply:frame.reply??null});
      if(frame.control)return frame.control;
      return null;
    } catch(e) {
      const code=(e as Error).message;Object.assign(record.workflow,{status:'FAILURE',code});
      this.warnings.push('workflow '+target+': '+code);parent.outputs={};parent.results.push({workflow:target,status:'FAILURE',code});
      return {kind:'failed-call'};
    } finally {s.activeSubagent=caller.subagent;s.activeTopic=caller.topic;await this.store.save(s,owner);}
  }
  private async connectedCall(target:string,s:Session,owner:string,values:any,record:any,frame:any,depth:number):Promise<any> {
    assert(depth+(this.externalLimits?.depth??0)<8,'DELEGATION_DEPTH_BUDGET');
    const connection=this.bundle.nativeProgram?.connected[target];assert(connection,'CONNECTED_SUBAGENT_NOT_FOUND');
    await this.contract(connection.inputs,values,'CONNECTED_INPUT_SCHEMA_INVALID');
    const key=hash([s.id,s.turn,'connected:'+target,values]);
    const existing=await this.store.intent(s.tenant,s.id,key);
    if(existing){assert(existing.status==='complete','CONNECTED_INTENT_RECOVERY_REQUIRED');record.connection=existing.connection;frame.outputs=clone(existing.connection.outputs??{});frame.results.push(existing.connection);return existing.control??null;}
    assert(!(await this.store.pendingActions(s.tenant,s.id)).includes('connected:'+target),'CONNECTED_INTENT_RECOVERY_REQUIRED');
    assert(this.services && this.bundle.policy.executionMode==='local-live','LIVE_CONNECTION_REQUIRED');
    assert(++this.dispatched<=(this.bundle.nativeProgram?.orchestrator?12:8),'ACTION_BUDGET_EXHAUSTED');
    const remaining=this.modelLimit-this.calls;assert(remaining>0,'MODEL_BUDGET_EXHAUSTED');
    await this.store.save(s,owner,{intent:{key,payload:{status:'pending',action:'connected:'+target,argsHash:hash(values),mode:'local-live'}}});
    const response=await this.services.invoke(this.bundle.policy.connections?.[connection.target],s.tenant,values,key,connection.target,{calls:remaining,depth:(this.externalLimits?.depth??0)+1});
    assert(Number.isInteger(response.modelCalls) && response.modelCalls>=0 && response.modelCalls<=remaining,'CONNECTED_MODEL_BUDGET_INVALID');
    this.calls+=response.modelCalls;
    this.modelRecords.push({operation:'connected',provider:'connected-worker',model:null,calls:response.modelCalls,status:response.status});
    if(response.status==='FAILURE') {
      const code=typeof response.errorCode==='string'?response.errorCode:'CONNECTED_CALL_FAILED';
      record.connection={target,uri:connection.target,status:'FAILURE',code,idempotencyKey:key,provenance:'live',receipt:response.sessionId??null};
      await this.store.save(s,owner,{intent:{key,payload:{status:'complete',action:'connected:'+target,connection:record.connection,control:{kind:'failed-call'}}}});
      this.warnings.push('connected '+target+': '+code);frame.outputs={};frame.results.push(record.connection);return {kind:'failed-call'};
    }
    assert(response.status==='SUCCESS' && response.outputs && typeof response.outputs==='object' && typeof response.reply==='string','CONNECTED_RESPONSE_INVALID');
    if(!response.escalation)await this.contract(connection.outputs,response.outputs,'CONNECTED_OUTPUT_SCHEMA_INVALID');
    record.connection={target,uri:connection.target,status:'SUCCESS',outputs:clone(response.outputs),reply:response.reply,receipt:response.sessionId??null,idempotencyKey:key,provenance:'live'};
    frame.outputs=clone(response.outputs);frame.results.push(record.connection);
    const control=response.escalation ? {kind:'escalate',delegateEscalation:connection.delegateEscalation,owner:connection.delegateEscalation?'connected':'caller',target:connection.target,receipt:response.sessionId??null} : await this.nativeSteps(connection.after,s,owner,record.connection,frame,depth+1);
    await this.store.save(s,owner,{intent:{key,payload:{status:'complete',action:'connected:'+target,connection:record.connection,control}}});
    return control;
  }
  private async nativeSteps(steps:NativeStep[],s:Session,owner:string,record:any,frame:any={outputs:{},fragments:[],results:[]},depth=0):Promise<any> {
    assert(depth<16,'DIRECTIVE_DEPTH_BUDGET');record.directives??=[];
    for(const step of steps) {
      const item:any={kind:step.kind,source:step.span,executed:true};record.directives.push(item);(record.execution??=[]).push(item);
      if(step.kind==='if') {
        item.evaluation=await this.eval(step.condition.cel,s,this.scope(frame));
        if(item.evaluation.celOutcome==='ERROR'){item.executed=false;item.reason='condition-error';throw new Error('SOURCE_CONDITION_EVALUATION_FAILED:'+(item.evaluation.errorCode??'CEL_ERROR'));}
        const control=await this.nativeSteps(item.evaluation.celOutcome==='TRUE'?step.steps:step.otherwise,s,owner,item,frame,depth+1);if(control)return control;
      } else if(step.kind==='text') {
        let text='';
        for(const part of step.parts)text+=part.text??(part.action?'[action:'+part.action+']':String(await this.nativeValue(part.expression,s,this.scope(frame))));
        frame.fragments.push(text);item.promptFragment=text;
      } else if(step.kind==='set') {
        item.mutations=[];item.expression=step.expression;const value=await this.nativeValue(step.expression,s,this.scope(frame));
        this.write(s,step.target,value,step.writer,item.mutations);await this.store.save(s,owner);
      } else if(step.kind==='output') {
        frame.returned[step.target]=await this.nativeValue(step.expression,s,this.scope(frame));item.output=step.target;
      } else if(step.kind==='invoke') {
        const control=await this.nativeInvoke(step.tool,s,owner,{},item,frame,depth+1);if(control?.kind==='failed-call')continue;if(control)return control;
      } else if(step.kind==='transition') {
        await this.nativeTransition(step.target,s,owner,item);return {kind:'transition'};
      } else if(step.kind==='escalate')return {kind:'escalate'};
    }
    return null;
  }
  private async nativeTransition(target:string,s:Session,owner:string,record:any) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===target);assert(agent,'SOURCE_TRANSITION_TARGET_REQUIRED');
    record.from=s.activeSubagent;record.to=target;record.topicBefore=s.activeTopic;s.activeSubagent=target;
    if(!agent.topics.includes(s.activeTopic))s.activeTopic=agent.topics[0];
    record.topicAfter=s.activeTopic;await this.store.save(s,owner);
  }
  private async nativeInvoke(tool:NativeTool,s:Session,owner:string,model:any,record:any,frame:any,depth=0):Promise<any> {
    assert(depth<16,'DELEGATION_DEPTH_BUDGET');
    if(tool.condition){record.availability=await this.eval(tool.condition.cel,s);assert(record.availability.celOutcome==='TRUE','SOURCE_TOOL_NOT_AVAILABLE');}
    const values=await this.nativeBindings(tool.bindings,s,model,this.scope(frame));
    const fields=tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:null;
    if(fields)assert(Object.keys(model).every(name=>Object.hasOwn(fields,name)),'SOURCE_TOOL_ARGUMENT_UNDECLARED');
    if(fields)for(const name of Object.keys(fields))if(!Object.hasOwn(tool.bindings,name) && Object.hasOwn(model,name))values[name]=model[name];
    if(tool.kind==='connected') {
      const control=await this.connectedCall(tool.target!,s,owner,values,record,frame,depth);
      if(control)return control;
      if(tool.transfer){frame.reply=record.connection.reply;return {kind:'connected-reply'};}
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='workflow') {
      const control=await this.workflow(tool.target!,s,owner,values,record,frame,depth);
      if(control)return control;
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='action') {
      const gating=await this.gating(s);record.gating=gating;
      if(!gating.availableActions.includes(tool.action!)) {
        const pending=await this.presentConfirmation(s,owner,record,tool.action!);
        if(pending)return {kind:'confirmation',reply:pending};
      }
      assert(gating.availableActions.includes(tool.action!),'SOURCE_ACTION_NOT_EXPOSED');
      const base=this.action(tool.action!);
      const bindings={...base.bindings,...Object.fromEntries(Object.entries(values).map(([name,value])=>[name,{literal:value}]))};
      const invocation=await this.dispatch(s,owner,{...base,bindings,writes:{}},{});
      record.invocation=invocation;assert(invocation.result.status==='SUCCESS','SOURCE_ACTION_FAULT');
      if(base.ownershipFromOutput)assert(invocation.result.outputs[base.ownershipFromOutput]===s.variables.contact_id,'SOURCE_OWNERSHIP_DENIED');
      frame.outputs=invocation.result.outputs;
      frame.results.push({action:base.id,actionClass:base.class,status:'SUCCESS',outputs:Object.fromEntries(Object.entries(frame.outputs).filter(([name])=>base.outputs[name]?.visible))});
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='setVariables') {
      record.mutations=[];for(const [name,value] of Object.entries(values)) {
        const v=this.bundle.policy.variables[name],topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
        assert(v?.tier>=2 && v.writers.includes('model') && v.operations.includes('overwrite') && topic.extraction.includes(name),'SOURCE_MODEL_WRITE_DENIED');
        const evidence=model.evidence?.[name];assert(typeof evidence==='string' && frame.message.text.includes(evidence) && evidence.includes(String(value)),'SOURCE_MODEL_EVIDENCE_REQUIRED');
        assert(!v.identityAdjacent || v.overwritePolicy==='free','IDENTITY_OVERWRITE_CONFIRMATION_REQUIRED');
        this.write(s,name,value,'model',record.mutations);
      }
      await this.store.save(s,owner);return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='transition'){await this.nativeTransition(tool.target!,s,owner,record);return {kind:'transition'};}
    if(tool.kind==='escalate'||tool.kind==='end'){record.termination={kind:tool.kind,source:'agent-script'};return {kind:tool.kind};}
    const parent={subagent:s.activeSubagent,topic:s.activeTopic};record.delegation={target:tool.target,returnTo:parent};
    await this.nativeTransition(tool.target!,s,owner,record.delegation);
    const child:any={message:frame.message,inputs:values,outputs:{},results:[],fragments:[],event:frame.event};
    try {await this.nativeSynthesis(s,owner,frame.message,record.delegation,child,depth+1);}
    finally {s.activeSubagent=parent.subagent;s.activeTopic=parent.topic;await this.store.save(s,owner);}
    frame.outputs={reply:child.reply??''};frame.results.push({subagent:tool.target,status:'SUCCESS',outputs:frame.outputs});
    record.delegation.outputs=clone(frame.outputs);
    if(child.control)return child.control;
    return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
  }
  private async nativeSynthesis(s:Session,owner:string,message:any,record:any,frame:any,depth=0):Promise<void> {
    assert(depth<16,'DELEGATION_DEPTH_BUDGET');record.executed=true;record.synthesisMode='LLM';record.modelId=this.provider.model;
      frame.message=message;frame.fragments=[];
    for(let moves=0;moves<16;moves++) {
      const native=this.nativeAgent(s);assert(native,'NATIVE_AGENT_REQUIRED:'+s.activeSubagent);
      frame.fragments.push(...(native.bundleInstructions??[]));
      const before=frame.preparedAgent===native.id ? null : await this.nativeSteps(native.before,s,owner,record,frame,depth);
      frame.preparedAgent=null;
      const control=before??await this.nativeSteps(native.instructions,s,owner,record,frame,depth);
      if(control?.kind==='transition')continue;
      if(control){frame.control=control;await this.nativeSteps(native.after,s,owner,record,frame,depth);return;}
      for(let round=0;round<=Math.min(2,this.bundle.policy.budgets?.maxToolRounds??2);round++) {
        if(round>0)for(const tool of native.tools)if(tool.kind==='action' && (!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE')) {
          const confirmation=await this.presentConfirmation(s,owner,record,tool.action!);if(confirmation){frame.control={kind:'confirmation',reply:confirmation};return;}
        }
        const gate=await this.gating(s);record.gating=gate;
        const tools:any[]=[];
        for(const tool of native.tools) {
          const allowed=!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE';
          if(allowed && (tool.kind!=='action' || gate.availableActions.includes(tool.action!)))tools.push({id:tool.id,sourceAction:tool.action??null,description:tool.description,kind:tool.kind,inputs:tool.action?this.action(tool.action).inputs:tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:{},bindings:tool.bindings});
        }
        const topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
        const facts=Object.fromEntries(topic.visible.filter(name=>this.bundle.policy.variables[name]?.tier>0).map(name=>[name,{value:s.variables[name],source:s.provenance[name]}]));
        const reply=await this.synthesis({utterance:message.text,activeSubagent:s.activeSubagent,sourcePolicies:this.sourcePolicies(s),instructions:frame.fragments,facts,results:frame.results,tools,history:s.history,simulation:this.bundle.policy.executionMode!=='local-live'},s,round,async reply=>{
          if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,frame.results),'UNGROUNDED_REPLY');return;}
          assert(tools.some(t=>t.id===reply.action),'ACTION_NOT_EXPOSED');
          const tool=native.tools.find(t=>t.id===reply.action)!;
          if(tool.kind==='action'){
            const base=this.action(tool.action!);const values=await this.nativeBindings(tool.bindings,s,reply.arguments??{},frame.outputs);
            await this.validateArguments({...base,bindings:{...base.bindings,...Object.fromEntries(Object.entries(values).map(([name,value])=>[name,{literal:value}]))}},s,{});
          }
        });
        record.calls??=[];const callRecord={round,activeSubagent:s.activeSubagent,exposedTools:tools.map(t=>t.id)};record.calls.push(callRecord);(record.execution??=[]).push(callRecord);
        if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,frame.results),'UNGROUNDED_REPLY');frame.reply=reply.reply;break;}
        assert(round<2,'TOOL_BUDGET_EXHAUSTED');assert(tools.some(t=>t.id===reply.action),'ACTION_NOT_EXPOSED');
        const tool=native.tools.find(t=>t.id===reply.action)!;const invocation:any={tool:tool.id,source:tool.span};record.calls.at(-1).invocation=invocation;
        const control=await this.nativeInvoke(tool,s,owner,reply.arguments??{},invocation,frame,depth);
        if(control?.kind==='transition')break;
        if(control?.kind==='failed-call')continue;
        if(control){frame.control=control;return;}
      }
      if(s.activeSubagent!==native.id)continue;
      const after=await this.nativeSteps(native.after,s,owner,record,frame,depth);
      if(after?.kind==='transition')continue;
      if(after)frame.control=after;
      return;
    }
    throw new Error('TRANSITION_BUDGET_EXHAUSTED');
  }
  private async prepareFormats() {
    // A receiver may load a bundle compiled by another CEL Worker. Prepare
    // those expressions locally before enforcing measured execution limits.
    for(const expression of this.bundle.nativeProgram?.expressions??[])assert((await this.cel.compile(expression.cel)).valid,'SOURCE_EXPRESSION_COMPILE_FAILED');
    // n-cel's timing includes cold WASM/regex initialization. Prepare format
    // programs before the measured lifecycle, including after a local restart.
    for(const v of Object.values(this.bundle.policy.variables))if(v.pattern) {
      const expression='variables.formatValue.matches('+JSON.stringify(v.pattern)+')';
      const compiled=await this.cel.compile(expression);assert(compiled.valid,'FORMAT_PROGRAM_INVALID');
      await this.cel.evaluate(expression,{formatValue:''});
    }
  }
  private async route(s:Session) {
    const evaluations=[];
    for(const a of this.bundle.policy.subagents) evaluations.push({targetSubagent:a.id,priority:a.priority,...await this.eval(a.entryCondition,s)});
    const winner=evaluations.some(e=>e.celOutcome==='ERROR')?null:evaluations.filter(e=>e.celOutcome==='TRUE').sort((a,b)=>a.priority-b.priority)[0]?.targetSubagent;
    if(winner) s.activeSubagent=winner;
    return {executed:true,snapshotVersion:s.version,evaluations,winner:winner??s.activeSubagent,actionTaken:winner?'ARBITRATED':'FAIL_STAY'};
  }
  async init(tenant:string,context:any):Promise<Session> {
    await this.prepareFormats();this.reset(); assert(tenant && context.mode===(this.bundle.policy.executionMode??'simulated-mock') && context.subject && context.channel,'SIMULATION_CONTEXT_REQUIRED');
    const variables:Record<string,any>={},provenance:Record<string,any>={};
    for(const [name,v] of Object.entries(this.bundle.policy.variables)) {
      const override=Object.hasOwn(context.initialVariables??{},name);
      assert(!override || v.kind==='mutable' && v.tier>=2 && name!=='message_counter','INITIAL_VARIABLE_OVERRIDE_DENIED:'+name);
      const value=v.kind==='linked'?context.linked?.[v.linkedTo??name]:override?context.initialVariables[name]:v.default;
      assert(value!==undefined && validValue(v,value),'LINKED_BINDING_OR_DEFAULT_INVALID:'+name);
      variables[name]=clone(value);provenance[name]={tier:v.tier,writer:v.kind==='linked'||override?'context':'default',mode:this.bundle.policy.executionMode??'simulated-mock',turn:0};
    }
    assert(Object.keys(context.initialVariables??{}).every(n=>Object.hasOwn(this.bundle.policy.variables,n)),'INITIAL_VARIABLE_UNKNOWN');
    const now=Date.now();
    const s:Session={schemaVersion:1,id:crypto.randomUUID(),tenant,subject:this.store.token(context.subject),channel:context.channel,bundleHash:this.bundle.bundleHash,version:0,created:now,updated:now,contentExpires:now+Math.min(30,this.bundle.policy.retention?.contentDays??30)*86400000,variables,provenance,activeSubagent:this.bundle.policy.subagents.find(a=>a.entryCondition==='true')!.id,activeTopic:this.bundle.policy.initialTopic,turn:0,pending:null,confirmed:false,degraded:false,pendingIntents:[],history:[],trace:[],genesis:clone(variables),transferTimes:[],working:null};
    s.promptContext=clone(context.promptContext??{});
    s.reasoning={provider:this.provider.provider,model:this.provider.model};
    this.activeState=s;
    await this.store.create(s);
    const owner=await this.store.acquire(tenant,s.id);
    const turn:any={turnId:0,kind:'session-init',timestamp:new Date(now).toISOString(),clientInput:null,llmCallsThisTurn:0,phases:{init_hydration:{executed:true,stateSnapshot:'genesisState'},init_gating_and_actions:{executed:true,steps:[]}},stateAfter:{},turnOutput:{reasoning:'SessionInit',conversationalText:null}};
    s.working={messageId:'__init__',turn};
    try {
      for(const id of this.bundle.policy.initActions) {
        const a=this.action(id),evaluation=await this.eval(a.gate,s);
        const step:any={action:id,...evaluation,status:evaluation.celOutcome==='TRUE'?'EXPOSED':'STRIPPED',dispatched:false};
        turn.phases.init_gating_and_actions.steps.push(step);
        if(evaluation.celOutcome==='TRUE') { const result=await this.dispatch(s,owner,a,{},true); Object.assign(step,result);if(result.result.status!=='SUCCESS')s.degraded=true; }
        else s.degraded=true;
      }
      turn.phases.init_routing=await this.route(s);
      turn.phases.init_routing.topicAssignment={activeTopic:s.activeTopic,source:'system-topic-at-session-start'};
      turn.stateAfter=this.snapshot(s);s.trace.push(turn);s.working=null;
      await this.store.save(s,owner,{decision:this.decision(turn,s)});
    } catch(e) {
      if(s.trace.includes(turn))throw e;
      s.degraded=true;turn.failure=(e as Error).message;
      turn.phases.init_routing??=skip('session-init-failed');
      turn.stateAfter=this.snapshot(s);s.trace.push(turn);s.working=null;
      await this.store.save(s,owner,{decision:this.decision(turn,s)});
    } finally {await this.store.release(tenant,s.id,owner);}
    return s;
  }
  private arguments(a:Action,s:Session,model:Record<string,any>) {
    const result:Record<string,any>={};
    for(const [name,binding] of Object.entries(a.bindings)) {
      if(binding.variable) {assert(Object.hasOwn(s.variables,binding.variable),'BOUND_VARIABLE_MISSING');result[name]=clone(s.variables[binding.variable]);}
      else if(Object.hasOwn(binding,'literal')) result[name]=clone(binding.literal);
      else if(binding.model===true) {assert(Object.hasOwn(model,name),'ARGUMENT_REQUIRED:'+name);result[name]=model[name];}
      else throw new Error('ARGUMENT_BINDING_INVALID');
    }
    return result;
  }
  private async confirmationRequired(a:Action,s:Session) {
    if(!a.confirmation) return a.class==='A';
    const p=a.confirmation;
    if(p.kind==='always') return true;if(p.kind==='never')return false;
    if(p.kind==='amount-threshold') return s.variables[p.amount!]>p.threshold!;
    return (await this.eval(p.condition!,s)).celOutcome!=='FALSE';
  }
  private async gate(a:Action,s:Session,init=false) {
    const evaluation=await this.eval(a.gate,s),checks:any[]=[];
    const check=(check:string,pass:boolean)=>{checks.push({check,result:pass?'TRUE':'FALSE'});return pass;};
    let allowed=evaluation.celOutcome==='TRUE';
    if(!init) {
      allowed=check('transfer-not-pending',!s.variables.transfer_requested)&&allowed;
      if(a.humanApproval) allowed=check('human-approval-required',false)&&allowed;
      if(a.class==='A'||a.class==='B') {
        const assurance=a.assurance!;
        const authWriter=s.provenance[assurance.auth]?.writer;
        allowed=check('authentication',s.variables[assurance.auth]===true && this.bundle.policy.actions[authWriter]?.role==='auth')&&allowed;
        if(!a.ownershipFromOutput)allowed=check('ownership',s.variables[assurance.owner]===true)&&allowed;
        if(a.class==='A') {
          const auth=Date.parse(s.variables[assurance.authTime!]),risk=Date.parse(s.variables[assurance.riskTime!]),now=Date.now();
          allowed=check('fresh-authentication',Number.isFinite(auth)&&now>=auth&&now-auth<=900000)&&allowed;
          allowed=check('fresh-risk',Number.isFinite(risk)&&risk>=auth&&now>=risk&&now-risk<=900000&&s.variables[assurance.risk!]<=(assurance.maxRisk??7500)&&this.bundle.policy.actions[s.provenance[assurance.risk!]?.writer]?.role==='risk')&&allowed;
          allowed=check('clean-entry',!s.degraded)&&allowed;
        }
      }
      if(await this.confirmationRequired(a,s)) allowed=check('confirmation',!!s.pending && s.confirmed && s.pending.action===a.id && s.pending.presentedTurn<s.turn && s.pending.expiresAfterTurn>=s.turn && s.pending.argumentsHash===hash(this.arguments(a,s,{})))&&allowed;
    }
    return {action:a.id,...evaluation,workerChecks:checks,status:allowed?'EXPOSED':'STRIPPED',allowed};
  }
  private async gating(s:Session) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    const topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    const candidates=agent.actionsAllowed.filter(id=>topic.canAccess.includes(id));
    const evaluations=[];
    for(const id of candidates) evaluations.push(await this.gate(this.action(id),s));
    return {executed:true,intersection:{subagentActionsAllowed:agent.actionsAllowed,topicCanAccess:topic.canAccess,effectiveCandidateActions:candidates},actionEvaluations:evaluations.map(({allowed,...e})=>e),availableActions:evaluations.filter(e=>e.allowed).map(e=>e.action),excludedActions:Object.keys(this.bundle.policy.actions).filter(id=>!candidates.includes(id)).map(action=>({action,reason:agent.actionsAllowed.includes(action)?'topic':'subagent'}))};
  }
  private async result(a:Action,args:any,s:Session) {
    if(a.target.startsWith('prompt://')) {
      assert(this.services,'LIVE_SERVICES_REQUIRED');
      const template=this.bundle.promptTemplates?.[a.target.slice(9)];assert(template,'PROMPT_TEMPLATE_NOT_FOUND');
      const options={failOnGroundingError:this.bundle.policy.failOnGroundingError??false,...this.bundle.policy.promptOptions?.[a.id]};
      const rendered=await renderPrompt(template,args,s.promptContext??{},s.tenant,this.bundle.policy.resolvers??{},this.services,options,hash([s.id,s.turn,a.id,args]));
      this.warnings.push(...rendered.warnings);
      const reply=await this.synthesis({renderedPrompt:rendered.body,instructions:[rendered.body],facts:rendered.facts,results:[],tools:[],simulation:false,groundingFailures:rendered.warnings},s,0,async value=>{assert(typeof value.reply==='string','PROMPT_REPLY_REQUIRED');});
      this.modelRecords.at(-1).template={name:template.name,version:rendered.version.id,evidence:rendered.evidence};
      const field=options.responseField??Object.keys(a.outputs).find(name=>a.outputs[name].type==='string');
      assert(field && (options.responseField || Object.keys(a.outputs).length===1),'PROMPT_RESPONSE_FIELD_REQUIRED');
      let value:any=reply.reply;
      if(rendered.version.outputSchema){value=JSON.parse(value);assert(await schemaMatches(rendered.version.outputSchema,value,async()=>false),'PROMPT_OUTPUT_SCHEMA_INVALID');}
      const outputs={[field]:value};
      assert(await schemaMatches((a as any).outputSchema??{type:'object',additionalProperties:false,properties:properties(a.outputs),required:Object.entries(a.outputs).filter(([,v])=>v.required).map(([name])=>name)},outputs,async()=>false),'ACTION_OUTPUT_SCHEMA_INVALID');
      return {provenance:'live',status:'SUCCESS',outputs,warnings:rendered.warnings,template:{name:template.name,version:rendered.version.id}};
    }
    assert(this.bundle.policy.executionMode!=='local-live','LIVE_ACTION_ADAPTER_NOT_FOUND:'+a.target);
    const fixture=this.fixtures.actions?.[a.id];assert(fixture && fixture.target===a.target,'ACTION_FIXTURE_OR_TARGET_NOT_FOUND');
    const variants=fixture.cases ?? [fixture];
    const matching=variants.filter((c:any)=>!c.when || Object.entries(c.when).every(([k,v])=>canonical(args[k])===canonical(v)));
    assert(matching.length,'ACTION_FIXTURE_NOT_FOUND');
    const index=parseInt(hash([this.fixtures.seed,s.turn,a.id,args]).slice(7,15),16)%matching.length;
    const item=matching[index];
    if(item.fault) {assert(a.faults.includes(item.fault),'UNDECLARED_ACTION_FAULT');return {provenance:'mock',status:item.fault==='timeout'?'TIMEOUT':'FAILURE',outputs:{}};}
    const outputs=clone(item.outputs??{});
    const resolve=(v:any):any=>v==='$now'?new Date().toISOString():typeof v==='string' && v.startsWith('$arg.')?args[v.slice(5)]:Array.isArray(v)?v.map(resolve):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,v])=>[k,resolve(v)])):v;
    const result=resolve(outputs);
    const schema=(a as any).outputSchema ?? {type:'object',additionalProperties:false,properties:properties(a.outputs),required:Object.entries(a.outputs).filter(([,v])=>v.required).map(([k])=>k)};
    const valid=await schemaMatches(schema,result,async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE');assert(valid,'ACTION_OUTPUT_SCHEMA_INVALID');
    return {provenance:'mock',status:'SUCCESS',outputs:result};
  }
  private async dispatch(s:Session,owner:string,a:Action,model:any,init=false) {
    const latest=await this.store.load(s.tenant,s.id);assert(latest.version===s.version,'STATE_VERSION_CONFLICT');
    const gate=await this.gate(a,s,init);assert(gate.allowed,'PRE_DISPATCH_GATE_DENIED');
    const args=this.arguments(a,s,model),key=hash([s.id,s.turn,a.id,args]);
    const schema=(a as any).inputSchema ?? {type:'object',additionalProperties:false,properties:properties(a.inputs),required:Object.entries(a.inputs).filter(([,v])=>v.required).map(([k])=>k)};
    assert(await schemaMatches(schema,args,async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE'),'ACTION_ARGUMENT_SCHEMA_INVALID');
    const existing=await this.store.intent(s.tenant,s.id,key);
    if(existing) { assert(existing.status==='complete','ACTION_INTENT_RECOVERY_REQUIRED');return existing.invocation; }
    assert(!(await this.store.pendingActions(s.tenant,s.id)).includes(a.id),'ACTION_INTENT_RECOVERY_REQUIRED');
    assert(++this.dispatched<=(this.bundle.nativeProgram?.orchestrator?12:8),'ACTION_BUDGET_EXHAUSTED');
    if(a.class==='A')assert(++this.financialDispatches<=1,'CLASS_A_BUDGET_EXHAUSTED');
    const intent={status:'pending',action:a.id,argsHash:hash(args),mode:this.bundle.policy.executionMode??'simulated-mock'};
    // The persisted intent and committed successor snapshot are one D1 transaction.
    await this.store.save(s,owner,{intent:{key,payload:intent}});
    const result=await this.result(a,args,s),setBindingsApplied:any[]=[];
    if(result.status==='SUCCESS') {
      const pendingWrites:any[]=[];
      for(const [name,binding] of Object.entries(a.writes)) {
        let value:any;
        if(typeof binding==='string') value=result.outputs[binding];
        else if(Object.hasOwn(binding,'literal'))value=binding.literal;
        else if(binding.ownerEquals) value=result.outputs[binding.ownerEquals]===s.variables.contact_id;
        const v=this.bundle.policy.variables[name];
        assert(value!==undefined && v && v.kind==='mutable' && v.writers.includes(a.id) && validValue(v,value),'ACTION_OUTPUT_BINDING_INVALID');pendingWrites.push({name,value});
      }
      for(const {name,value} of pendingWrites)this.write(s,name,value,a.id,setBindingsApplied);
    }
    const invocation={action:a.id,celRule:a.gate,celOutcome:gate.celOutcome,preDispatchGateRecheck:gate.celOutcome,workerChecks:gate.workerChecks,dispatched:true,function:a.target,arguments:args,idempotencyKey:key,result,setBindingsApplied};
    if(a.class==='A' || (s.pending?.action===a.id && s.confirmed)) {
      s.pending=null;s.confirmed=false;
      if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',setBindingsApplied);
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',setBindingsApplied);
    }
    if(s.working) (s.working.completedInvocations??=[]).push(invocation);
    await this.store.save(s,owner,{intent:{key,payload:{status:'complete',invocation}}});
    return invocation;
  }
  private async call(operation:ModelOperation,input:any,turn:number,round:number) {
    let error:Error|null=null;
    for(let attempt=0;attempt<2;attempt++) {
      assert(this.calls<this.modelLimit,'MODEL_BUDGET_EXHAUSTED');
      this.calls++;
      try {
        assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
        const visible=this.bundle.policy.topics.find(t=>t.id===this.activeState?.activeTopic)?.visible??[];
        const projection=this.bundle.policy.provider.privacy ? new PrivacyProjection(this.bundle.policy,this.activeState?.variables??{},visible):null;
        const request={...input,repair:error?.message??null};
        const callStarted=Date.now();
        const raw=await this.provider.call(operation,projection?projection.project(request):request,turn,round);
        const value=projection?projection.restore(raw):raw;
        assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
        const valid:boolean=(operation==='plan'?planValid:operation==='infer'?inferValid:synthesisValid)(value);assert(valid,'REASONING_SCHEMA_INVALID');
        this.modelRecords.push({operation,provider:this.provider.provider,model:this.provider.model,promptTemplateVersion:operation+'-v1',requestHash:hash(input),responseHash:hash(value),status:'SUCCESS',durationMs:Date.now()-callStarted,usage:this.provider.lastUsage??null});
        return value;
      } catch(e) {
        error=e as Error;this.modelRecords.push({operation,provider:this.provider.provider,model:this.provider.model,status:'FAILURE',errorCode:error.message});
        if(error.message==='PROVIDER_RATE_LIMIT')throw error;
      }
    }
    throw error!;
  }
  private async synthesis(input:any,s:Session,round:number,validate:(reply:any)=>Promise<void>) {
    let repair:string|null=null;
    for(let attempt=0;attempt<2;attempt++) {
      const reply=await this.call('synthesize',{...input,semanticRepair:repair},s.turn,round);
      try {await validate(reply);this.modelRecords.at(-1).validation='ACCEPTED';return reply;}
      catch(e){this.modelRecords.at(-1).validation='REJECTED';this.modelRecords.at(-1).rejectionCode=(e as Error).message;repair=(e as Error).message;if(attempt===1)throw e;}
    }
    throw new Error('SYNTHESIS_REPAIR_EXHAUSTED');
  }
  private async validateArguments(a:Action,s:Session,model:any) {
    const args=this.arguments(a,s,model);
    const schema=(a as any).inputSchema??{type:'object',additionalProperties:false,properties:properties(a.inputs),required:Object.entries(a.inputs).filter(([,v])=>v.required).map(([k])=>k)};
    assert(await schemaMatches(schema,args,async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE'),'ACTION_ARGUMENT_SCHEMA_INVALID');
  }
  private async intercept(s:Session,owner:string,kind:string,turn:any) {
    const table=this.bundle.policy.intercepts[kind];assert(table,'INTERCEPT_POLICY_MISSING');s.pendingIdentity=null;s.pendingIntents=[];s.pendingOperations={};
    const mutations:any[]=[];
    for(const [name,value] of Object.entries(table.mutations)) {
      if(name==='activeTopic') {assert(this.bundle.policy.topics.some(t=>t.id===value),'UNKNOWN_TOPIC');s.activeTopic=value;mutations.push({variable:name,newValue:value,writer:'worker'});}
      else this.write(s,name,value,'worker',mutations);
    }
    const procedure:any={executed:true,source:'Intercept Transition Table',transitionEntry:kind,reasonEnum:table.reason,mutations,activeSubagentAfter:s.activeSubagent};
    if(table.action) {
      const a=this.action(table.action);assert(a.class==='escalation' && a.target==='omni://route-work','INVALID_TRANSFER_TARGET');
      s.transferTimes=s.transferTimes.filter(t=>Date.now()-t<3600000);
      if(s.transferTimes.length>=3)procedure.rateLimit='HELD_EXISTING_QUEUE_POSITION';
      else {
        const args=this.arguments(a,s,{}),result=await this.result(a,args,s);
        const status=result.outputs.transferStatus;
        assert(['QUEUED','CONNECTED','FAILED_NO_AGENT_AVAILABLE','FAILED_ROUTING_ERROR'].includes(status),'TRANSFER_STATUS_INVALID');
        procedure.dispatch={action:a.id,gating:'EXEMPT-BY-INVARIANT',invocationType:'omni-channel-route-work',function:a.target,arguments:args,idempotencyKey:hash([s.id,s.turn,a.id]),result:{provenance:'mock',transferStatus:status}};
        const key=procedure.dispatch.idempotencyKey;
        await this.store.save(s,owner,{intent:{key,payload:{status:'pending',action:a.id}}});
        if(status==='QUEUED'||status==='CONNECTED')s.transferTimes.push(Date.now());
        else { if(this.bundle.policy.variables.transfer_requested)this.write(s,'transfer_requested',false,'worker',mutations); }
        if(this.bundle.policy.variables.transfer_status)this.write(s,'transfer_status',status,'worker',mutations);
        await this.store.save(s,owner,{intent:{key,payload:{status:'complete',invocation:procedure.dispatch}}});
        if(status.startsWith('FAILED'))procedure.failed=true;
      }
    }
    turn.phases.intercept_procedure=procedure;
    for(const p of phases.slice(1))turn.phases[p]=skip('intercepted');
    const template=procedure.failed?'handoff.failed':table.template;
    procedure.templateReply={templateId:template,generator:'Template Registry'};
    turn.turnOutput=this.template(template);
  }
  private async steps(steps:any[],s:Session,owner:string,record:any,depth=0) {
    assert(depth<16,'DIRECTIVE_DEPTH_BUDGET');record.directives??=[];
    for(const step of steps) {
      let passed=true,evaluation:any;
      if(step.condition) {evaluation=await this.eval(step.condition,s);passed=evaluation.celOutcome==='TRUE';}
      const evidence:any={kind:step.kind,source:step.span??null,evaluation:evaluation??null,executed:passed};record.directives.push(evidence);
      if(!passed)continue;
      if(step.kind==='if')await this.steps(step.steps??[],s,owner,evidence,depth+1);
      else if(step.kind==='set') { evidence.mutations=[]; const value=step.variable?s.variables[step.variable]:step.value;this.write(s,step.target,value,'worker',evidence.mutations); }
      else if(step.kind==='action') {
        const a=this.action(step.action);const gating=await this.gating(s);evidence.gating=gating;
        assert(gating.availableActions.includes(a.id),'DIRECTIVE_ACTION_NOT_EXPOSED');
        evidence.invocation=await this.dispatch(s,owner,step.bindings?{...a,bindings:step.bindings}:a,{});
      }
      else if(step.kind==='transition') {assert(this.bundle.policy.subagents.some(a=>a.id===step.target),'UNKNOWN_TRANSITION');s.activeSubagent=step.target;if(step.topic)s.activeTopic=step.topic;await this.store.save(s,owner);return;}
      else if(step.kind==='delegate') {
        const target=this.bundle.policy.subagents.find(a=>a.id===step.target);assert(target,'UNKNOWN_DELEGATION_TARGET');
        const parent={subagent:s.activeSubagent,topic:s.activeTopic};s.activeSubagent=target.id;if(step.topic)s.activeTopic=step.topic;
        evidence.returnTo=parent;
        await this.store.save(s,owner);
        try {await this.steps(target.before,s,owner,evidence,depth+1);await this.steps(target.instructions,s,owner,evidence,depth+1);await this.steps(target.after,s,owner,evidence,depth+1);}
        finally {s.activeSubagent=parent.subagent;s.activeTopic=parent.topic;}
      }
      else if(step.kind==='text')evidence.promptFragment=String(step.text).slice(0,8000);
      await this.store.save(s,owner);
    }
  }
  async turn(tenant:string,id:string,message:any) {
    await this.prepareFormats();this.reset();assert(typeof message.id==='string' && typeof message.text==='string','MESSAGE_ID_AND_TEXT_REQUIRED');
    const owner=await this.store.acquire(tenant,id);
    let s:Session;
    try {
      s=await this.store.load(tenant,id);assert(s.bundleHash===this.bundle.bundleHash,'SESSION_BUNDLE_PIN_MISMATCH');
      this.activeState=s;
      const previous=await this.store.message(tenant,id,message.id);if(previous)return {...previous,duplicate:true};assert(!s.ended,'SESSION_ENDED');
      // Warm the actual read-only programs with this session and entry data.
      // WASM/JIT startup is preparation; authoritative evaluations below still
      // enforce the five-millisecond limit and never reuse these results.
      const expressions=this.bundle.nativeProgram?.expressions??[];
      assert(expressions.length<=200,'SOURCE_EXPRESSION_BUDGET');
      for(const expression of expressions)await this.cel.value(expression.cel,clone(s.variables),{__inputs:message.entry?.inputs??{},__event:message.entry?.event??{}});
      this.reset();
      const now=Date.now(),ret=this.bundle.policy.retention;
      assert(now-s.updated<Math.min(24,ret?.idleHours??24)*3600000 && now-s.created<Math.min(7,ret?.absoluteDays??7)*86400000,'SESSION_EXPIRED');
      if(s.working) {
        // Recover a interrupted turn from its persisted checkpoint. Completed action effects remain;
        // uncertain intent records block dispatch permanently rather than retrying a side effect.
        const recovery=s.working.turn;
        for(const p of phases)recovery.phases[p]??=skip('restart-recovery');
        recovery.turnOutput=this.template('failure');recovery.failure='INTERRUPTED_TURN_RECOVERED';
        recovery.stateAfter=this.snapshot(s);s.trace.push(recovery);const previousId=s.working.messageId;s.working=null;
        await this.store.save(s,owner,{message:{id:previousId,result:recovery},decision:this.decision(recovery,s)});
        if(previousId===message.id)return recovery;
      }
      s.turn++;
      const turn:any={turnId:s.turn,kind:'user-turn',timestamp:new Date(Math.max(now,Date.parse(s.trace.at(-1)?.timestamp??'')+1||now)).toISOString(),preTurnSubagent:s.activeSubagent,preTurnTopic:s.activeTopic,clientInput:message.text,llmCallsThisTurn:0,phases:Object.fromEntries(phases.map(p=>[p,skip('not-reached')])),stateAfter:{},turnOutput:{}};
      s.working={messageId:message.id,turn,completedInvocations:[]};
      const counter:any[]=[];this.write(s,'message_counter',s.variables.message_counter+1,'worker',counter);
      if(message.platformEvent) {
        assert(message.platformEvent.mode==='simulated-mock','PLATFORM_EVENT_PROVENANCE_REQUIRED');
        const consent=this.bundle.policy.consent;assert(consent,'CONSENT_POLICY_REQUIRED');
        if(typeof message.platformEvent.optOut==='boolean')this.write(s,consent.optOut,message.platformEvent.optOut,'worker',counter);
        if(typeof message.platformEvent.granted==='boolean')this.write(s,consent.granted,message.platformEvent.granted,'worker',counter);
      }
      turn.phases.phase1_intercept={executed:true,matched:false,matchedWords:[],workerMutations:counter.map(m=>({target:m.variable,newValue:m.newValue,logicUsed:'worker-phase1-increment'}))};
      if(s.pending && s.turn>s.pending.expiresAfterTurn) {
        s.pending=null;s.confirmed=false;turn.phases.phase1_intercept.confirmationExpired=true;
        if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',counter);
        if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',counter);
      }
      turn.phases.phase1_intercept.workerMutations=counter.map(m=>({target:m.variable,newValue:m.newValue,logicUsed:'worker-phase1'}));
      await this.store.save(s,owner);
      try {
        assert(new TextEncoder().encode(message.text).length<=(this.bundle.policy.budgets?.maxMessageBytes??16384),'MESSAGE_SIZE_BUDGET_EXHAUSTED');
        assert(s.turn<=(this.bundle.policy.budgets?.maxTurns??200),'TURN_COUNT_BUDGET_EXHAUSTED');
        const consent=this.bundle.policy.consent;
        if(consent && (s.variables[consent.optOut] || (consent.regulated && s.variables[consent.granted]!==true))) {
          for(const p of phases)turn.phases[p]=skip('consent-no-send');turn.phases.phase1_intercept={executed:false,reason:'consent-no-send',workerMutations:counter.map(m=>({target:m.variable,newValue:m.newValue,logicUsed:'worker-consent-and-counter'}))};
          turn.turnOutput={reasoning:'Consent prohibits outbound messages',conversationalText:null,conversationalTextGenerator:'template:consent-no-send'};
        } else {
          let intercept=message.control==='handoff'?'handoff':null;
          const normalized=message.text.normalize('NFKD').toLowerCase().replace(/\p{M}|[\u200b-\u200d\ufeff]/gu,'').match(/[\p{L}\p{N}]+/gu)?.join(' ')??'';
          const matches=Object.values(this.bundle.policy.keywordIntercept??{}).flat().flatMap(phrase=>[...normalized.matchAll(new RegExp('(?:^| )('+phrase.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+')(?= |$)','g'))].map(m=>({word:m[1],index:m.index}))).sort((a,b)=>a.index-b.index).map(m=>m.word);
          if(matches.length) {intercept='handoff';turn.phases.phase1_intercept.matched=true;turn.phases.phase1_intercept.matchedWords=matches;}
          for(const rule of this.bundle.policy.interrupts) {
            const evaluation=await this.eval(rule.condition,s);(turn.phases.phase1_intercept.interruptEvaluations??=[]).push({id:rule.id,...evaluation});
            if(evaluation.celOutcome==='TRUE'||(rule.security&&evaluation.celOutcome==='ERROR'))intercept=rule.kind;
          }
          if(intercept) {turn.phases.phase1_intercept.interceptKind=intercept;await this.intercept(s,owner,intercept,turn);}
          else if(message.entry) {
            assert(this.bundle.policy.executionMode==='local-live','LIVE_ENTRY_REQUIRED');
            if(message.entry.kind==='workflow' || message.entry.kind==='trigger') {
              const frame:any={message,outputs:{},results:[],fragments:[],event:message.entry.event};
              const execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[]};
              turn.phases.phase5_execution_synthesis=execution;
              let target=message.entry.target,inputs=message.entry.inputs??{};
              if(message.entry.kind==='trigger'){
                const trigger=this.bundle.nativeProgram?.triggers[target];assert(trigger,'TRIGGER_NOT_FOUND');
                const event=message.entry.event;assert(event && (trigger.event?event.type===trigger.event:event.type==='cron'),'TRIGGER_EVENT_MISMATCH');
                target=trigger.target;inputs=trigger.inputs?await this.nativeValue(trigger.inputs,s,{__event:event}):event.payload;
                execution.trigger={id:trigger.id,eventId:event.id,kind:trigger.event?'event':'cron',occurredAt:event.occurredAt,source:trigger.span};
              }
              const control=await this.workflow(target,s,owner,inputs,execution,frame,0);
              turn.entryOutputs=frame.outputs;
              if(control?.kind==='failed-call')turn.failure=execution.workflow.code;
              if(control?.kind==='end')s.ended=true;
              if(control?.kind==='escalate')turn.escalation=control;
              if(control?.kind==='confirmation')turn.turnOutput=control.reply;
              else turn.turnOutput={conversationalText:execution.workflow.reply??JSON.stringify(frame.outputs),conversationalTextGenerator:'workflow:'+message.entry.target};
            } else if(message.entry.kind==='connected') {
              const frame:any={message,outputs:{},results:[],fragments:[]},execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[]};
              turn.phases.phase5_execution_synthesis=execution;
              const control=await this.connectedCall(message.entry.target,s,owner,message.entry.inputs??{},execution,frame,0);
              turn.entryOutputs=frame.outputs;
              turn.turnOutput={conversationalText:execution.connection.reply,conversationalTextGenerator:'connected:'+message.entry.target};
              if(control?.kind==='failed-call')turn.failure=execution.connection.code;
              if(control?.kind==='end')s.ended=true;
              if(control?.kind==='escalate')turn.escalation=control;
            } else {
            assert(message.entry.kind==='action','ENTRY_KIND_UNSUPPORTED');
            const action=this.action(message.entry.target),gating=await this.gating(s);
            assert(gating.availableActions.includes(action.id),'ACTION_NOT_EXPOSED');
            assert(await schemaMatches((action as any).inputSchema??{type:'object',additionalProperties:false,properties:properties(action.inputs),required:Object.entries(action.inputs).filter(([,v])=>v.required).map(([name])=>name)},message.entry.inputs??{},async()=>false),'ENTRY_INPUT_SCHEMA_INVALID');
            turn.phases.phase4_action_gating=gating;
            const invocation=await this.dispatch(s,owner,action,message.entry.inputs??{});
            turn.phases.phase5_execution_synthesis={executed:true,synthesisMode:'LLM',toolRounds:[{round:1,selectedAction:action.id,argumentsBuiltBy:'worker-from-state',arguments:invocation.arguments,preDispatchGateRecheck:invocation.preDispatchGateRecheck,idempotencyKey:invocation.idempotencyKey,invocation:{function:action.target,result:invocation.result},setBindingsApplied:invocation.setBindingsApplied}],workerStateWrites:[]};
            turn.turnOutput={conversationalText:Object.values(invocation.result.outputs).map(String).join('\n'),conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model};
            }
          } else await this.normalTurn(s,owner,message,turn);
        }
      } catch(e) {
        const code=(e as Error).message;turn.failure=code;
        turn.turnOutput=this.template(code.includes('BUDGET')?'budget':'failure');
        if(this.bundle.policy.executionMode==='local-live')turn.turnOutput.conversationalText+=' Failure: '+code;
      }
      if(this.warnings.length){turn.warnings=[...new Set(this.warnings)];turn.turnOutput.conversationalText=(turn.turnOutput.conversationalText??'')+'\nPartial result — failures: '+turn.warnings.join('; ');}
      turn.llmCallsThisTurn=this.calls;turn.modelCalls=this.modelRecords;turn.provider=this.provider.provider;turn.modelId=this.calls?this.provider.model:null;
      if(this.calls) {
        turn.phases.phase2_joint_inference.callRecords=this.modelRecords.filter(r=>r.operation==='infer');
        turn.phases.phase5_execution_synthesis.callRecords=this.modelRecords.filter(r=>r.operation==='synthesize');
      }
      if(s.pendingIntents.length && !turn.failure && turn.turnOutput.conversationalText) {
        const template=this.bundle.policy.templates['pending-intent'];
        if(template){turn.turnOutput.conversationalText+=' '+this.template('pending-intent',{intents:s.pendingIntents.map(id=>this.bundle.policy.topics.find(t=>t.id===id)!.description).join(', ')}).conversationalText;turn.turnOutput.pendingIntentGenerator='template:pending-intent';}
        else turn.pendingIntentOpener=s.pendingIntents[0];
      }
      turn.stateAfter=this.snapshot(s);turn.durationMs=Date.now()-this.started;
      s.history.push({user:message.text,assistant:turn.turnOutput.conversationalText});s.history=s.history.slice(-6);
      s.trace.push(turn);s.working=null;
      await this.store.save(s,owner,{message:{id:message.id,result:turn},decision:this.decision(turn,s)});
      return turn;
    } finally {await this.store.release(tenant,id,owner);}
  }
  private async presentConfirmation(s:Session,owner:string,record:any,id:string) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!,topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    if(!agent.actionsAllowed.includes(id)||!topic.canAccess.includes(id))return null;
    const a=this.action(id),gate=await this.gate(a,s);
    if(gate.celOutcome!=='TRUE' || !gate.workerChecks.every(c=>c.check==='confirmation'||c.result==='TRUE') || !await this.confirmationRequired(a,s) || s.confirmed)return null;
    const args=this.arguments(a,s,{});
    s.pending={action:id,arguments:args,argumentsHash:hash(args),presentedTurn:s.turn,expiresAfterTurn:s.turn+(a.confirmation?.windowTurns??2)};
    record.workerStateWrites??=[];const mutations:any[]=[];
    if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',s.pending,'worker',mutations);
    record.workerStateWrites.push(...mutations);(record.execution??=[]).push({kind:'confirmation-presentation',mutations,action:id,parametersHash:s.pending.argumentsHash});
    await this.store.save(s,owner);return this.template('confirmation',{action:id,parameters:canonical(args)});
  }
  private async supervisor(s:Session,owner:string,message:any,turn:any) {
    assert(this.bundle.policy.executionMode==='local-live','LIVE_PLANNING_REQUIRED');
    const id=this.bundle.nativeProgram!.orchestrator!,native=this.bundle.nativeProgram!.agents[id];
    await this.nativeTransition(id,s,owner,{});
    const frame:any={message,outputs:{},results:[],fragments:[...(native.bundleInstructions??[])]};
    const preparation=await this.nativeSteps(native.instructions,s,owner,turn.phases.phase2_joint_inference,frame);
    assert(!preparation,'SUPERVISOR_PREPARATION_CONTROL_UNSUPPORTED');
    const gate=await this.gating(s),tools:NativeTool[]=[];
    for(const tool of native.tools)if((!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE') && (tool.kind!=='action' || gate.availableActions.includes(tool.action!)))tools.push(tool);
    const catalogue=tools.map(tool=>({id:tool.id,description:tool.description,kind:tool.kind,inputs:tool.action?this.action(tool.action).inputs:tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:{},bindings:tool.bindings}));
    const objective=s.goal?.status==='RUNNING'?s.goal.objective:message.text;
    const plan=await this.call('plan',{objective,latestRequest:message.text,instructions:frame.fragments,tools:catalogue,simulation:false},s.turn,0);
    const tasks:any[]=plan.tasks.map((task:any)=>({...task,status:'PENDING'}));
    assert(tasks.length<=Math.min(12,this.bundle.policy.budgets?.maxToolRounds??12),'TOOL_BUDGET_EXHAUSTED');
    assert(new Set(tasks.map(t=>t.id)).size===tasks.length,'PLAN_DUPLICATE_TASK');
    for(const task of tasks){assert(tools.some(tool=>tool.id===task.tool),'PLAN_TOOL_NOT_EXPOSED');assert(task.dependsOn.every((dependency:string)=>dependency!==task.id && tasks.some(t=>t.id===dependency)),'PLAN_DEPENDENCY_NOT_FOUND');}
    const ordered:any[]=[];
    while(ordered.length<tasks.length){const next=tasks.find(task=>!ordered.includes(task) && task.dependsOn.every((dependency:string)=>ordered.some(t=>t.id===dependency)));assert(next,'PLAN_DEPENDENCY_CYCLE');ordered.push(next);}
    s.goal={objective,status:'RUNNING',tasks};await this.store.save(s,owner);
    turn.phases.phase2_joint_inference={executed:true,operation:'plan',modelId:this.provider.model,plan};
    turn.phases.phase3_state_transition={executed:true,goal:objective};turn.phases.phase4_action_gating=gate;
    const execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[],tasks:[]};turn.phases.phase5_execution_synthesis=execution;
    const resolveInput=(value:any,task:any):any=>{
      if(value && typeof value==='object' && !Array.isArray(value) && Object.hasOwn(value,'fromTask')){
        assert(Object.keys(value).every(k=>['fromTask','output'].includes(k)) && task.dependsOn.includes(value.fromTask),'PLAN_UNDECLARED_DEPENDENCY');
        const dependency=tasks.find(t=>t.id===value.fromTask);assert(dependency?.status==='COMPLETED' && Object.hasOwn(dependency.outputs??{},value.output),'PLAN_OUTPUT_UNAVAILABLE');return clone(dependency.outputs[value.output]);
      }
      return Array.isArray(value)?value.map(v=>resolveInput(v,task)):value && typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,resolveInput(v,task)])):value;
    };
    for(const task of ordered) {
      const evidence:any={id:task.id,tool:task.tool,dependsOn:task.dependsOn};execution.tasks.push(evidence);
      if(task.dependsOn.some((dependency:string)=>tasks.find(t=>t.id===dependency).status!=='COMPLETED')){task.status='BLOCKED';evidence.status='BLOCKED';this.warnings.push('task '+task.id+': dependency failed');await this.store.save(s,owner);continue;}
      try {
        task.status='RUNNING';await this.store.save(s,owner);
        const tool=tools.find(tool=>tool.id===task.tool)!,args=resolveInput(task.inputs,task);
        const child:any={message:{...message,text:task.instruction},outputs:{},results:[],fragments:[]};
        const control=await this.nativeInvoke(tool,s,owner,args,evidence,child,0);
        if(control?.kind==='failed-call')throw new Error(evidence.workflow?.code??evidence.connection?.code??'TASK_EXECUTION_FAILED');
        if(control?.kind==='confirmation'){s.goal.status='AWAITING_CONFIRMATION';turn.turnOutput=control.reply;await this.store.save(s,owner);return;}
        if(control?.kind==='end'){s.ended=true;s.goal.status='ENDED';turn.turnOutput=this.template('end-session');await this.store.save(s,owner);return;}
        if(control?.kind==='escalate'){s.goal.status='ESCALATED';turn.escalation=control;turn.turnOutput={conversationalText:'Escalation requested.',conversationalTextGenerator:'supervisor:escalation'};await this.store.save(s,owner);return;}
        task.status='COMPLETED';task.outputs=clone(child.outputs);evidence.status='COMPLETED';evidence.outputs=clone(child.outputs);
      } catch(e) {task.status='FAILED';task.code=(e as Error).message;evidence.status='FAILED';evidence.code=task.code;this.warnings.push('task '+task.id+': '+task.code);}
      await this.store.save(s,owner);
    }
    s.goal.status=tasks.every(t=>t.status==='COMPLETED')?'COMPLETED':'PARTIAL';
    const results=tasks.map(({id,status,outputs,code})=>({id,status,outputs:outputs??{},code:code??null,provenance:'live'}));
    const response=await this.synthesis({utterance:message.text,objective,instructions:frame.fragments,results,facts:{},tools:[],simulation:false},s,0,async value=>{assert(typeof value.reply==='string' && this.grounded(value.reply,{},results),'UNGROUNDED_REPLY');});
    turn.turnOutput={conversationalText:response.reply,conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model};
    await this.store.save(s,owner);
  }
  private async normalTurn(s:Session,owner:string,message:any,turn:any) {
    if(this.bundle.nativeProgram?.orchestrator)return this.supervisor(s,owner,message,turn);
    let agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    await this.steps(agent.before,s,owner,turn.phases.phase1_intercept);
    const nativeFrame:any={outputs:{},fragments:[],results:[],message};
    for(let moves=0;this.nativeAgent(s);moves++) {
      assert(moves<16,'TRANSITION_BUDGET_EXHAUSTED');
      const native=this.nativeAgent(s)!;
      const control=await this.nativeSteps(native.before,s,owner,turn.phases.phase1_intercept,nativeFrame);
      if(control?.kind==='transition')continue;
      if(control?.kind==='escalate'){await this.intercept(s,owner,'handoff',turn);return;}
      nativeFrame.preparedAgent=native.id;break;
    }
    agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    if(agent.synthesis==='TEMPLATE') {
      turn.phases.phase2_joint_inference=skip('deterministic-only');turn.phases.phase3_state_transition=skip('deterministic-only');
      turn.phases.phase4_action_gating=await this.gating(s);turn.phases.phase5_execution_synthesis=skip('deterministic-only');turn.turnOutput=this.template(agent.template!);
      await this.steps(agent.after,s,owner,turn.phases.phase5_execution_synthesis);return;
    }
    const writable=Object.fromEntries(Object.entries(this.bundle.policy.variables).filter(([,v])=>v.tier>=2 && v.writers.includes('model')).map(([name,v])=>[name,{...v,value:s.variables[name],source:s.provenance[name]}]));
    const topicCatalogue=this.bundle.policy.topics.map(t=>({id:t.id,description:t.description}));
    const input={utterance:message.text,sourcePolicies:this.sourcePolicies(s),activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,topics:[...topicCatalogue,{id:'__other__',description:'No match'},{id:'__ambiguous__',description:'Ambiguous'}],writable,history:s.history};
    turn.phases.phase2_joint_inference={executed:true,modelId:this.provider.model,promptTemplateVersion:'infer-v1',escapeHatchCandidatesAvailable:['__other__','__ambiguous__']};
    let inference:any;
    try {inference=await this.call('infer',{...input,pendingIntents:s.pendingIntents,pendingIntentOpener:s.pendingIntents[0]??null},s.turn,0);}
    catch(e){turn.phases.phase2_joint_inference.degraded=true;turn.failure=(e as Error).message;turn.phases.phase2_joint_inference.failure=turn.failure;for(const p of phases.slice(2))turn.phases[p]=skip('inference-failure');turn.turnOutput=this.template('clarification');await this.store.save(s,owner);return;}
    turn.phases.phase2_joint_inference={executed:true,modelId:this.provider.model,promptTemplateVersion:'infer-v1',escapeHatchCandidatesAvailable:['__other__','__ambiguous__'],...inference};
    const phase3:any={executed:true,stagedValidation:[],workerMutations:[]};turn.phases.phase3_state_transition=phase3;
    const candidates=inference.topicCandidates;
    assert(candidates.every((c:any,i:number)=>i===0 || candidates[i-1].selfScore>=c.selfScore),'UNSORTED_TOPIC_CANDIDATES');
    let ambiguous=inference.flags.needsClarification || candidates[0].topicId.startsWith('__') || (candidates.length>1 && candidates[0].selfScore-candidates[1].selfScore<0.15);
    const topic=this.bundle.policy.topics.find(t=>t.id===candidates[0].topicId);
    if(!topic)ambiguous=true;
    let changed=false;
    const allow=!ambiguous && topic ? topic : this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    s.pendingOperations??={};
    const requestedSecondary=(inference.secondaryIntents??[]).filter((id:string)=>this.bundle.policy.topics.some(t=>t.id===id));
    const retracted=new Set<string>(inference.flags.retractedIntents??[]);
    for(const id of retracted){s.pendingIntents=s.pendingIntents.filter(t=>t!==id);delete s.pendingOperations[id];}
    const chosenPending=!ambiguous && topic && s.pendingIntents.includes(topic.id)?topic.id:null;
    const operations=[...(chosenPending?s.pendingOperations[chosenPending]??[]:[]),...inference.slotOps];
    for(const op of operations) {
      const v=this.bundle.policy.variables[op.variable];
      let reason:string|null=null;
      if(!v || v.tier<2 || !v.writers.includes('model') || v.kind!=='mutable')reason='PROVENANCE_DENIED';
      else if(!(op.topicId?this.bundle.policy.topics.find(t=>t.id===op.topicId)?.extraction:allow.extraction)?.includes(op.variable))reason='EXTRACTION_ALLOWLIST_DENIED';
      else if(!v.operations.includes(op.op))reason='OPERATION_DENIED';
      else if(!(op.pendingEvidence??message.text).includes(op.evidence))reason='EVIDENCE_NOT_FOUND';

      let value=op.op==='clear'?v?.default:op.value;
      if(!reason && !validValue(v,value))reason='VALUE_INVALID';
      if(!reason && v.pattern) {
        const format=await this.eval('variables.formatValue.matches('+JSON.stringify(v.pattern)+')',{...s,variables:{formatValue:value}});
        if(format.celOutcome!=='TRUE')reason='FORMAT_INVALID:'+format.celOutcome+':'+(format.errorCode??'no-match');
      }
      if(!reason && typeof value==='string' && op.op!=='clear' && !op.evidence.includes(value))reason='STRING_VALUE_NOT_GROUNDED';
      if(!reason && Array.isArray(value) && !value.every(item=>typeof item==='string' && op.evidence.includes(item)))reason='LIST_VALUE_NOT_GROUNDED';
      if(!reason && value && typeof value==='object' && !Array.isArray(value))reason='STRUCTURED_EXTRACTION_POLICY_REQUIRED';
      if(!reason && typeof value==='number') {
        const numbers=op.evidence.match(/\d+(?:\.\d+)?/g)?.map(Number)??[];
        if(!numbers.some((n:number)=>Number.isSafeInteger(n*10**(v.scale??0)) && n*10**(v.scale??0)===value))reason='NUMBER_PRECISION_NOT_GROUNDED';
      }
      if(!reason && op.op==='fill' && canonical(s.variables[op.variable])!==canonical(v.default))reason='FILL_ALREADY_ASSIGNED';
      if(reason) {phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:reason});if(topic?.critical?.includes(op.variable))ambiguous=true;continue;}
      if(op.topicId && op.topicId!==allow.id) {
        if(!requestedSecondary.includes(op.topicId) || ambiguous){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'SECONDARY_INTENT_NOT_SELECTED'});continue;}
        if(s.pendingIntents.length>=3 && !s.pendingIntents.includes(op.topicId)){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'PENDING_INTENT_BUDGET'});continue;}
        const staged:any[]=s.pendingOperations[op.topicId]??=[];
        const index=staged.findIndex((old:any)=>old.variable===op.variable);
        const held={...op,pendingEvidence:message.text};if(index<0)staged.push(held);else staged[index]=held;
        phase3.stagedValidation.push({variable:op.variable,result:'HELD',note:'SECONDARY_INTENT',topicId:op.topicId});continue;
      }
      if(v.identityAdjacent && v.overwritePolicy==='confirm' && op.op==='overwrite') {
        if(s.pendingIdentity && s.pendingIdentity.variable!==op.variable){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'IDENTITY_CONFIRMATION_ALREADY_PENDING'});continue;}
        s.pendingIdentity={variable:op.variable,value,evidence:op.evidence,baseHash:hash(s.variables[op.variable]),presentedTurn:s.turn,expiresAfterTurn:s.turn+2};
        phase3.stagedValidation.push({variable:op.variable,result:'HELD',note:'IDENTITY_OVERWRITE_CONFIRMATION_REQUIRED'});continue;
      }
      if(op.op==='append')value=[...s.variables[op.variable],...value];
      this.write(s,op.variable,value,'model',phase3.workerMutations);changed=true;phase3.stagedValidation.push({variable:op.variable,result:'COMMITTED',note:'evidence and writer verified'});
    }
    if(s.pending && s.pending.argumentsHash!==hash(this.arguments(this.action(s.pending.action),s,{}))) {
      s.pending=null;s.confirmed=false;phase3.confirmationInvalidated=true;
      if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',phase3.workerMutations);
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',phase3.workerMutations);
    }
    if(s.pendingIdentity && (hash(s.variables[s.pendingIdentity.variable])!==s.pendingIdentity.baseHash || s.pendingIdentity.expiresAfterTurn<s.turn))s.pendingIdentity=null;
    if(inference.flags.affirmationOfPendingConfirmation && s.pendingIdentity && s.pendingIdentity.presentedTurn<s.turn) {
      const phrases=this.bundle.policy.provider.confirmationAffirmations;
      const normalized=message.text.normalize('NFKC').trim().toLocaleLowerCase();
      assert(Array.isArray(phrases) && phrases.some((phrase:string)=>normalized===phrase || normalized.startsWith(phrase+',') || normalized.startsWith(phrase+'.')),'CONFIRMATION_EVIDENCE_REJECTED');
      const held=s.pendingIdentity;const v=this.bundle.policy.variables[held.variable];
      assert(v.identityAdjacent && v.overwritePolicy==='confirm' && v.tier>=2 && v.writers.includes('model') && validValue(v,held.value),'IDENTITY_CONFIRMATION_POLICY_MISMATCH');
      phase3.workerConfirmationPath={pendingFound:true,parametersUnchangedSincePresentation:true,identityVariable:held.variable,originalEvidence:held.evidence,mutations:[]};
      this.write(s,held.variable,held.value,'model',phase3.workerConfirmationPath.mutations);s.pendingIdentity=null;changed=true;
    }
    if(inference.flags.affirmationOfPendingConfirmation && s.pending && s.pending.presentedTurn<s.turn && s.pending.expiresAfterTurn>=s.turn) {
      const phrases=this.bundle.policy.provider.confirmationAffirmations;
      assert(Array.isArray(phrases) && phrases.length,'CONFIRMATION_AFFIRMATION_POLICY_REQUIRED');
      const normalized=message.text.normalize('NFKC').trim().toLocaleLowerCase();
      assert(phrases.some((phrase:string)=>normalized===phrase || normalized.startsWith(phrase+',') || normalized.startsWith(phrase+'.')),'CONFIRMATION_EVIDENCE_REJECTED');
      s.confirmed=true;changed=true;phase3.workerConfirmationPath={pendingFound:true,parametersUnchangedSincePresentation:true,mutations:[]};
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',true,'worker',phase3.workerConfirmationPath.mutations);
    }
    if(chosenPending){s.pendingIntents=s.pendingIntents.filter(id=>id!==chosenPending);delete s.pendingOperations[chosenPending];phase3.resumedPendingIntent=chosenPending;}
    s.pendingIntents=[...new Set([...s.pendingIntents,...requestedSecondary])].filter(id=>!retracted.has(id) && id!==allow.id).slice(0,3);
    phase3.pendingIntents=[...s.pendingIntents];
    if(changed)phase3.routingEvaluations=await this.route(s);
    agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    if(topic && !agent.topics.includes(topic.id))ambiguous=true;
    if(!ambiguous && topic && agent.topics.includes(topic.id) && phase3.routingEvaluations?.actionTaken!=='FAIL_STAY')s.activeTopic=topic.id;
    phase3.activeSubagentPostEvaluation=s.activeSubagent;phase3.activeTopicPostEvaluation=s.activeTopic;
    await this.store.save(s,owner);
    if(inference.flags.escalationRequest) {
      const completed=clone(turn.phases);
      await this.intercept(s,owner,'handoff',turn);
      for(const key of phases.slice(0,3))turn.phases[key]=completed[key];
      turn.phases.phase4_action_gating=skip('semantic-escalation');
      turn.phases.phase5_execution_synthesis={executed:true,synthesisMode:'TEMPLATE',semanticEscalation:turn.phases.intercept_procedure};
      delete turn.phases.intercept_procedure;return;
    }
    if(s.pendingIdentity){turn.phases.phase4_action_gating=skip('identity-confirmation');turn.phases.phase5_execution_synthesis=skip('identity-confirmation');turn.turnOutput=this.template('identity-confirmation',{variable:s.pendingIdentity.variable,parameters:canonical(s.pendingIdentity.value)});return;}
    if(ambiguous) {turn.phases.phase4_action_gating=skip('clarification');turn.phases.phase5_execution_synthesis=skip('clarification');turn.turnOutput=this.template('clarification');return;}
    let gating=await this.gating(s);turn.phases.phase4_action_gating=gating;
    const p5:any={executed:true,synthesisMode:'LLM',modelId:this.provider.model,promptTemplateVersion:'synthesize-v1',toolRounds:[],workerStateWrites:[]};turn.phases.phase5_execution_synthesis=p5;
    if(this.nativeAgent(s)) {
      const frame=nativeFrame;
      await this.nativeSynthesis(s,owner,message,p5,frame);
      if(frame.control?.kind==='escalate'){const completed=clone(turn.phases);await this.intercept(s,owner,'handoff',turn);for(const key of phases)turn.phases[key]=completed[key];p5.semanticEscalation=turn.phases.intercept_procedure;delete turn.phases.intercept_procedure;}
      else if(frame.control?.kind==='confirmation')turn.turnOutput=frame.control.reply;
      else if(frame.control?.kind==='end'){assert(this.bundle.policy.templates['end-session'],'END_SESSION_TEMPLATE_REQUIRED');s.ended=true;turn.turnOutput=this.template('end-session');}
      else turn.turnOutput={conversationalText:frame.reply??'',conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model,reasoning:'Native Agent Script synthesis',conversationalTextProvenance:this.bundle.policy.executionMode==='local-live'?'live':'mock'};
      return;
    }
    await this.steps(agent.instructions,s,owner,p5);
    const seen=new Set<string>();let classA=0;
    let groundedResults:any[]=[];
    for(let round=0;round<=Math.min(2,this.bundle.policy.budgets?.maxToolRounds??2);round++) {
      const activeTopic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
      const facts=Object.fromEntries(activeTopic.visible.filter(name=>this.bundle.policy.variables[name]?.tier>0).map(name=>[name,{value:s.variables[name],source:s.provenance[name]}]));
      const tools=gating.availableActions.map(id=>{const a=this.action(id);return {id,inputs:a.inputs,bindings:a.bindings};});
      const reply=await this.synthesis({utterance:message.text,sourcePolicies:this.sourcePolicies(s),instructions:activeTopic.instructions,facts,results:groundedResults,tools,history:s.history,language:inference.flags.language,simulation:this.bundle.policy.executionMode!=='local-live'},s,round,async reply=>{
        if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,groundedResults),'UNGROUNDED_REPLY');return;}
        assert(gating.availableActions.includes(reply.action),'ACTION_NOT_EXPOSED');
        await this.validateArguments(this.action(reply.action),s,reply.arguments??{});
      });
      if(reply.reply!==undefined) {
        assert(this.grounded(reply.reply,facts,groundedResults),'UNGROUNDED_REPLY');
        turn.turnOutput={conversationalText:reply.reply,conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model,reasoning:'Grounded synthesis',conversationalTextProvenance:this.bundle.policy.executionMode==='local-live'?'live':'mock'};break;
      }
      assert(round<Math.min(2,this.bundle.policy.budgets?.maxToolRounds??2),'TOOL_BUDGET_EXHAUSTED');
      assert(gating.availableActions.includes(reply.action),'ACTION_NOT_EXPOSED');
      const a=this.action(reply.action),args=this.arguments(a,s,reply.arguments??{}),key=hash([a.id,args]);
      assert(!seen.has(key),'REPEATED_ACTION_BUDGET_EXHAUSTED');seen.add(key);if(a.class==='A')assert(++classA<=1,'CLASS_A_BUDGET_EXHAUSTED');
      const invocation=await this.dispatch(s,owner,a,reply.arguments??{});
      p5.toolRounds.push({round:round+1,selectedAction:a.id,argumentsBuiltBy:'worker-from-state',arguments:invocation.arguments,preDispatchGateRecheck:invocation.preDispatchGateRecheck,idempotencyKey:invocation.idempotencyKey,invocation:{function:a.target,result:invocation.result},setBindingsApplied:invocation.setBindingsApplied});
      if(invocation.result.status!=='SUCCESS') {turn.turnOutput=this.template('action-fault');break;}
      if(a.ownershipFromOutput && invocation.result.outputs[a.ownershipFromOutput]!==s.variables.contact_id) {turn.turnOutput=this.template('ownership-denied');break;}
      groundedResults.push({action:a.id,actionClass:a.class,status:'SUCCESS',outputs:Object.fromEntries(Object.entries(invocation.result.outputs).filter(([name])=>a.outputs[name]?.visible===true))});
      gating=await this.gating(s);p5.toolRounds.at(-1).postActionRegating=gating.actionEvaluations;
      for(const id of this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!.canAccess) {
        const a=this.action(id);
        const gate=await this.gate(a,s);
        if(gate.celOutcome==='TRUE' && gate.workerChecks.every(c=>c.check==='confirmation'||c.result==='TRUE') && await this.confirmationRequired(a,s) && !s.confirmed) {
          const argumentsBuilt=this.arguments(a,s,{});
          s.pending={action:id,arguments:argumentsBuilt,argumentsHash:hash(argumentsBuilt),presentedTurn:s.turn,expiresAfterTurn:s.turn+(a.confirmation?.windowTurns??2)};
          if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',s.pending,'worker',p5.workerStateWrites);
          turn.turnOutput=this.template('confirmation',{action:id,parameters:canonical(argumentsBuilt)});
          await this.store.save(s,owner);break;
        }
      }
      if(turn.turnOutput.conversationalText)break;
    }
    await this.steps(agent.after,s,owner,p5);
  }
  private sourcePolicies(s:Session) {
    const source=this.bundle.parsedSource;
    const language=source.language;
    if(language) {
      const agent=language.subagents?.[s.activeSubagent]??language.subagent?.[s.activeSubagent];
      return {system:language.system?.instructions??null,description:language.config?.description??null,scope:agent?.scope??null,instructions:agent?.reasoning?.instructions??null};
    }
    const prose=(v:any):any=>Array.isArray(v)?v.map(prose):v && typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([key])=>/instruction|description|scope|label|policy/i.test(key)).map(([key,value])=>[key,prose(value)])):v;
    return {planner:prose(source.planner??{}),topics:(source.topics??[]).map(prose)};
  }
  private grounded(text:string,facts:any,results:any[]) {
    for(const [name,v] of Object.entries(this.bundle.policy.variables))if(v.tier===0) {
      const value=this.activeState?.variables[name];
      if(typeof value==='string' && value.length>=4 && text.includes(value))return false;
    }
    const evidence=canonical([facts,results]);
    const tokens=text.match(/\$\d+(?:\.\d{2})?|\b\d{4}-\d{2}-\d{2}\b|\b[A-Z]{2,}-[\w-]+\b/g)??[];
    for(const token of tokens) {
      if(token.startsWith('$')) {const cents=Math.round(Number(token.slice(1))*100);if(!evidence.includes(String(cents)))return false;}
      else if(!evidence.includes(token))return false;
    }
    const stateWrite=Object.values<any>(facts).some(f=>f.source?.writer==='model');
    if(/\b(refunded|issued|completed|created|updated)\b/i.test(text) && !results.length && !stateWrite)return false;
    if(/\b(refunded|refund issued)\b/i.test(text) && !results.some(r=>r.actionClass==='A'))return false;
    if(results.length && this.bundle.policy.executionMode!=='local-live' && !/simulat/i.test(text))return false;
    return text.length<=8000;
  }
  private decision(turn:any,s:Session) {
    // Values and free text are deliberately absent; only fixed enums, variable names,
    // keyed references and decision evidence enter the append-only trace.
    const evaluations:any[]=[],invocations:any[]=[],mutations:any[]=[];
    const scan=(v:any)=>{
      if(Array.isArray(v)){v.forEach(scan);return;}if(!v||typeof v!=='object')return;
      if(v.celRule && v.celOutcome)evaluations.push({ruleHash:this.store.token(v.celRule),outcome:v.celOutcome,snapshotVersion:v.snapshotVersion??null,errorCode:v.errorCode??null,durationUs:v.durationUs??null,action:v.action??null,status:v.status??null,workerChecks:v.workerChecks??[]});
      if(v.idempotencyKey)invocations.push({action:v.action??v.selectedAction??null,key:v.idempotencyKey,status:v.result?.status??v.invocation?.result?.status??v.result?.transferStatus??null,provenance:this.bundle.policy.executionMode??'simulated-mock'});
      if((v.variable||v.target)&&Object.hasOwn(v,'newValue')) {const name=v.variable??v.target;mutations.push({variable:name,tier:this.bundle.policy.variables[name]?.tier??null,writer:v.writer??v.logicUsed??null});}
      for(const [key,child] of Object.entries(v))if(!['clientInput','conversationalText','newValue','outputs','arguments','evidence','value'].includes(key))scan(child);
    };scan(turn.phases);
    return {turn:turn.turnId,kind:turn.kind,bundleHash:s.bundleHash,session:this.store.token(s.id),provider:this.provider.provider,model:this.calls?this.provider.model:null,phaseStatuses:Object.fromEntries(Object.entries<any>(turn.phases).map(([k,v])=>[k,{executed:v.executed,reason:v.reason??null}])),evaluations,invocations,mutations,generator:turn.turnOutput.conversationalTextGenerator??null,contentHash:this.store.token(canonical(turn)),outcome:turn.failure?'FAILED':'COMPLETED'};
  }
}
