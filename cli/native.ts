import { isNamedMap } from '@agentscript/language';
import { assert, canonical, type Policy, type Span } from './common.ts';
import { normalizedLightningType } from './agentforce-input.ts';
import { parseCron } from './triggers.ts';

export interface NativeExpression { cel:string; original:string; span:Span }
export interface NativeStep { kind:string; span:Span; [key:string]:any }
export interface NativeTool { id:string; kind:string; span:Span; description:string; condition?:NativeExpression; action?:string; target?:string; transfer?:boolean; bindings:Record<string,any>; steps:NativeStep[] }
export interface NativeAgent { id:string; before:NativeStep[]; instructions:NativeStep[]; after:NativeStep[]; tools:NativeTool[]; description:string; bundleInstructions?:string[] }
export interface NativeWorkflow { id:string; inputs:Record<string,any>; outputs:Record<string,any>; steps:NativeStep[]; agent?:string; prompt?:string; span:Span }
export interface NativeConnection { id:string; target:string; inputs:Record<string,any>; outputs:Record<string,any>; after:NativeStep[]; delegateEscalation:boolean; span:Span }
export interface NativeTrigger {id:string;target:string;schedule?:string;event?:string;inputs?:NativeExpression;span:Span}
export interface NativeProgram { version:'2'; agents:Record<string,NativeAgent>; start:string|null; orchestrator?:string; expressions:NativeExpression[]; workflows:Record<string,NativeWorkflow>; connected:Record<string,NativeConnection>; triggers:Record<string,NativeTrigger> }
const entries=(value:any):[string,any][]=>!value?[]:isNamedMap(value)?[...value] as [string,any][]:Object.entries(value).filter(([key])=>!key.startsWith('_'));
const emit=(value:any)=>value?.__emit?.({indent:0})??'';
export class NativeCompiler {
  expressions:NativeExpression[]=[];
  private declarations=new Map<string,any>();
  private workflows=new Map<string,any>();
  private workflowScope:string|null=null;
  private connected=new Map<string,any>();
  private bundleScopes:string[]=[];
  private qualify(ref:string,scope:string):string {
    const namespace=this.bundleScopes.find(prefix=>scope.includes(prefix+'.'));
    if(ref.startsWith('bundles.'))return (namespace && !this.bundleScopes.some(prefix=>ref===prefix||ref.startsWith(prefix+'.'))?namespace+'.'+ref:ref).replace('.subagents.','.subagent.');
    return namespace && /^(actions|workflows|subagent|connected_subagent|bundles)\./.test(ref)?namespace+'.'+ref:ref;
  }
  private fields(value:any):Record<string,any> {
    return Object.fromEntries(entries(value).map(([name,field])=>{
      assert(!name.startsWith('__'),'RESERVED_FRAME_FIELD:'+name);
      const source=emit(field.type),type=source==='id'?'string':source.startsWith('list[')?'array':source;
      assert(['string','number','boolean','object','array'].includes(type),'WORKFLOW_FIELD_TYPE_UNSUPPORTED:'+source);
      const item=source.match(/^list\[(string|number|boolean|object)\]$/)?.[1];
      return [name,{type,...(item?{items:{type:item}}:{}),required:field.properties?.is_required?.value===true}];
    }));
  }
  constructor(private policy:Policy,private file:string) {}
  private span(node:any):Span {const range=node?.__cst?.range;return {file:this.file,line:(range?.start.line??0)+1,column:(range?.start.character??0)+1,endLine:(range?.end.line??0)+1};}
  private at<T>(node:any,fn:()=>T):T {try{return fn();}catch(e){if(!(e as any).span)Object.assign(e as Error,{span:this.span(node),original:emit(node)});throw e;}}
  private fail(code:string,node:any):never {throw Object.assign(new Error(code+':'+emit(node)),{span:this.span(node),original:emit(node)});}
  private ref(node:any):string|null {
    if(node?.__kind==='AtIdentifier')return node.name;
    if(node?.__kind==='MemberExpression'){const base=this.ref(node.object);return base?base+'.'+node.property:null;}
    return null;
  }
  private type(node:any):string|null {const ref=this.ref(node);return ref?.startsWith('variables.')?this.policy.variables[ref.slice(10)]?.type??null:node?.__kind==='StringLiteral'?'string':node?.__kind==='BooleanLiteral'?'boolean':node?.__kind==='NumberLiteral'?'number':null;}
  private truth(node:any):string {
    const code=this.code(node),type=this.type(node);
    if(type==='string')return '('+code+' != null && '+code+' != "")';
    if(type && ['number','integer','money','basis-points'].includes(type))return '('+code+' != null && '+code+' != 0)';
    if(type?.startsWith('list'))return '('+code+' != null && size('+code+') > 0)';
    if(type==='object')return '('+code+' != null)';
    if(type==='boolean')return '('+code+' == true)';
    return code;
  }
  private scaledNumber(node:any,scale:number):number {
    if(!scale){assert(Number.isSafeInteger(node.value),'SOURCE_NUMBER_PRECISION');return node.value;}
    const text=emit(node),match=text.match(/^(-?)([0-9]+)(?:\.([0-9]+))?$/);
    assert(match,'SOURCE_DECIMAL_LITERAL_REQUIRED');const fraction=match[3]??'';
    assert(fraction.slice(scale).split('').every((c:string)=>c==='0'),'SOURCE_NUMBER_PRECISION');
    const raw=BigInt(match[2]+fraction.slice(0,scale).padEnd(scale,'0'))*(match[1]?BigInt(-1):BigInt(1));
    const value=Number(raw);assert(Number.isSafeInteger(value),'SOURCE_NUMBER_PRECISION');return value;
  }
  private code(node:any,scale=0):string {
    assert(node,'SOURCE_EXPRESSION_MISSING');
    switch(node.__kind) {
      case 'StringLiteral':return JSON.stringify(node.value);
      case 'NumberLiteral':return String(this.scaledNumber(node,scale));
      case 'BooleanLiteral':return String(node.value);
      case 'NoneLiteral':return 'null';
      case 'MemberExpression': {
        const ref=this.ref(node);
        if(ref?.startsWith('variables.')){assert(this.policy.variables[ref.slice(10)],'VARIABLE_POLICY_REQUIRED:'+ref);return ref;}
        if(ref?.startsWith('outputs.'))return ref;
        if(ref?.startsWith('event.'))return 'outputs.__event.'+ref.slice(6);
        if(ref?.startsWith('inputs.')) {
          assert(this.workflowScope && this.fields(this.workflows.get(this.workflowScope)?.inputs)[ref.split('.')[1]],'WORKFLOW_INPUT_NOT_FOUND:'+ref);
          return 'outputs.__inputs.'+ref.slice(7);
        }
        return this.fail('UNSUPPORTED_SOURCE_REFERENCE',node);
      }
      case 'UnaryExpression':return node.operator==='not'?'!('+this.truth(node.operand)+')':'('+node.operator+this.code(node.operand,scale)+')';
      case 'BinaryExpression': {
        if(['and','or'].includes(node.operator))return '('+this.truth(node.left)+(node.operator==='and'?' && ':' || ')+this.truth(node.right)+')';
        assert(['+','-','*','/'].includes(node.operator),'UNSUPPORTED_SOURCE_OPERATOR');
        return '('+this.code(node.left,scale)+' '+node.operator+' '+this.code(node.right,scale)+')';
      }
      case 'ComparisonExpression': {
        const variable=this.ref(node.left)?.slice(10),other=this.ref(node.right)?.slice(10);
        const leftScale=this.policy.variables[variable??'']?.scale??0,rightScale=this.policy.variables[other??'']?.scale??0;
        const op=({'is':'==','is not':'!='} as Record<string,string>)[node.operator]??node.operator;
        assert(['==','!=','<','>','<=','>='].includes(op),'UNSUPPORTED_SOURCE_OPERATOR');
        return '('+this.code(node.left,rightScale)+' '+op+' '+this.code(node.right,leftScale)+')';
      }
      case 'TernaryExpression':return '('+this.truth(node.condition)+' ? '+this.code(node.consequence,scale)+' : '+this.code(node.alternative,scale)+')';
      case 'ListLiteral':return '['+node.elements.map((n:any)=>this.code(n)).join(',')+']';
      case 'DictLiteral':return '{'+node.entries.map((entry:any)=>this.code(entry.key)+':'+this.code(entry.value)).join(',')+'}';
      case 'SubscriptExpression':return this.code(node.object)+'['+this.code(node.index)+']';
      case 'CallExpression': {
        const func=node.func;
        assert(func?.__kind==='MemberExpression' && ['contains','startsWith','endsWith','matches'].includes(func.property),'UNSUPPORTED_SOURCE_FUNCTION');
        return this.code(func.object)+'.'+func.property+'('+node.args.map((n:any)=>this.code(n)).join(',')+')';
      }
      default:return this.fail('UNSUPPORTED_SOURCE_EXPRESSION',node);
    }
  }
  private literal(node:any):any {
    if(['StringLiteral','NumberLiteral','BooleanLiteral'].includes(node.__kind))return node.value;
    if(node.__kind==='NoneLiteral')return null;
    if(node.__kind==='ListLiteral')return node.elements.map((e:any)=>this.literal(e));
    if(node.__kind==='DictLiteral')return Object.fromEntries(node.entries.map((e:any)=>[String(this.literal(e.key)),this.literal(e.value)]));
    return this.fail('UNSUPPORTED_SOURCE_DEFAULT',node);
  }
  private expression(node:any,boolean=false,scale=0):NativeExpression {
    const expression={cel:boolean?this.truth(node):this.code(node,scale),original:emit(node),span:this.span(node)};
    this.expressions.push(expression);return expression;
  }
  private binding(node:any) {
    if(node.__kind==='Ellipsis')return {model:true};
    const ref=this.ref(node);
    if(ref?.startsWith('variables.'))return {variable:ref.slice(10)};
    if(['StringLiteral','NumberLiteral','BooleanLiteral'].includes(node.__kind))return {literal:node.value};
    if(node.__kind==='NoneLiteral')return {literal:null};
    return {expression:this.expression(node)};
  }
  private actionId(agent:string,name:string) {
    const qualified=this.qualify(name.startsWith('bundles.')?name:'actions.'+name,agent);
    const declaration=this.declarations.get(agent+'.'+name)??this.declarations.get(qualified)??this.declarations.get(name);
    assert(declaration,'SOURCE_ACTION_NOT_FOUND:'+agent+'.'+name);
    const id=this.policy.actions[agent+'.'+name]?agent+'.'+name:this.policy.actions[qualified]?qualified:name;
    const target=declaration.target.value.replace(/^generatePromptResponse:\/\//,'prompt://').replace(/^standardInvocableAction:\/\//,'standard://').replace(/^externalService:\/\//,'external://');
    assert(this.policy.actions[id]?.target===target,'SOURCE_ACTION_POLICY_REQUIRED:'+id);
    const policy=this.policy.actions[id];
    for(const direction of ['inputs','outputs'] as const)for(const [name,field] of entries(declaration[direction])) {
      const contract=policy[direction]?.[name];assert(contract,'SOURCE_ACTION_FIELD_POLICY_REQUIRED:'+id+'.'+name);
      const type=normalizedLightningType(field.properties?.complex_data_type_name?.value)??emit(field.type);
      const mapped=type==='id'?'string':type==='number'?'number':type.startsWith('list[')?'array':type;
      assert(contract.type===mapped || mapped==='number' && contract.type==='integer','SOURCE_ACTION_FIELD_TYPE_MISMATCH:'+id+'.'+name);
      if(direction==='inputs' && field.properties?.is_required?.value===true)assert(contract.required===true,'SOURCE_ACTION_REQUIRED_INPUT_MISMATCH:'+id+'.'+name);
    }
    return id;
  }
  private invocation(target:any,body:any[],agent:string,id:string):NativeTool {
    const raw=this.ref(target);assert(raw,'SOURCE_INVOCATION_TARGET_REQUIRED');
    const ref=this.qualify(raw,agent);
    const tool:NativeTool={id,kind:'action',span:this.span(target),description:'',bindings:{},steps:[]};
    if(ref.startsWith('actions.') || ref.startsWith('bundles.') && ref.includes('.actions.'))tool.action=this.actionId(agent,ref.startsWith('actions.')?ref.slice(8):ref);
    else if(ref.startsWith('workflows.') || this.workflows.has(ref)){tool.kind='workflow';tool.target=ref.startsWith('workflows.')?ref.slice(10):ref;assert(this.workflows.has(tool.target),'WORKFLOW_NOT_FOUND:'+tool.target);}
    else if(ref.startsWith('connected_subagent.') || this.connected.has(ref)){tool.kind='connected';tool.target=ref.startsWith('connected_subagent.')?ref.slice(19):ref;assert(this.connected.has(tool.target),'CONNECTED_SUBAGENT_NOT_FOUND:'+tool.target);}
    else if(ref.startsWith('subagent.') || ref.startsWith('bundles.') && ref.includes('.subagent.')){tool.kind='delegate';tool.target=ref.startsWith('subagent.')?ref.slice(9):ref;}
    else if(ref==='utils.transition')tool.kind='transition';
    else if(ref==='utils.setVariables')tool.kind='setVariables';
    else if(ref==='utils.escalate')tool.kind='escalate';
    else if(ref==='utils.end_session')tool.kind='end';
    else return this.fail('UNSUPPORTED_SOURCE_INVOCATION',target);
    const tail=[];
    for(const stmt of body) {
      if(stmt.__kind==='WithClause')tool.bindings[stmt.param]=this.binding(stmt.value);
      else if(stmt.__kind==='AvailableWhen')tool.condition=this.expression(stmt.condition,true);
      else if(stmt.__kind==='ToClause')Object.assign(tool,this.transitionTarget(stmt.target,agent));
      else tail.push(stmt);
    }
    if(tool.action && ['A','B'].includes(this.policy.actions[tool.action].class!))for(const [name,binding] of Object.entries(tool.bindings)){assert(!(binding as any).model,'SENSITIVE_MODEL_ARGUMENT_DENIED:'+tool.action);assert(canonical(binding)===canonical(this.policy.actions[tool.action].bindings?.[name]),'SENSITIVE_BINDING_POLICY_MISMATCH:'+tool.action+'.'+name);}
    if(tool.kind==='end')assert(this.policy.templates['end-session']!==undefined,'END_SESSION_TEMPLATE_REQUIRED');
    tool.steps=this.steps(tail,agent,tool.action??(['workflow','connected'].includes(tool.kind)?tool.kind+':'+tool.target:undefined));
    if(tool.target && !['workflow','connected'].includes(tool.kind))assert(this.policy.subagents.some(a=>a.id===tool.target),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+tool.target);
    for(const [name,binding] of Object.entries<any>(tool.bindings))if(tool.kind==='setVariables') {
      const variable=this.policy.variables[name];assert(variable && variable.kind==='mutable' && variable.tier>=2 && variable.writers.includes('model'),'SOURCE_MODEL_WRITER_DENIED:'+name);
      assert(binding.model || binding.variable || Object.hasOwn(binding,'literal') || binding.expression,'SOURCE_BINDING_INVALID');
    }
    return tool;
  }
  private transitionTarget(node:any,scope:string):{kind:string;target:string;transfer?:boolean} {
    const raw=this.ref(node);assert(raw,'SOURCE_TRANSITION_TARGET_REQUIRED');const ref=this.qualify(raw,scope);
    const target=/^(subagent|topic|connected_subagent)\./.test(ref)?ref.slice(ref.indexOf('.')+1):ref;
    if(this.connected.has(target))return {kind:'connected',target,transfer:true};
    assert(this.policy.subagents.some(a=>a.id===target),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+target);
    return {kind:'transition',target};
  }
  private steps(statements:any[],agent:string,action?:string):NativeStep[] {
    return statements.map(stmt=>this.at(stmt,()=>{
      const base={span:this.span(stmt)};
      switch(stmt.__kind) {
        case 'Template':return {...base,kind:'text',parts:stmt.parts.map((part:any)=>part.__kind==='TemplateText'?{text:part.value}:this.ref(part.expression)?.startsWith('actions.')?{action:this.ref(part.expression)!.slice(8)}:{expression:this.expression(part.expression)})};
        case 'IfStatement':return {...base,kind:'if',condition:this.expression(stmt.condition,true),steps:this.steps(stmt.body,agent,action),otherwise:this.steps(stmt.orelse,agent,action)};
        case 'SetClause': {
          const ref=this.ref(stmt.target);
          if(ref?.startsWith('outputs.') && this.workflowScope) {
            const name=ref.slice(8);assert(this.fields(this.workflows.get(this.workflowScope)?.outputs)[name],'WORKFLOW_OUTPUT_NOT_FOUND:'+name);
            return {...base,kind:'output',target:name,expression:this.expression(stmt.value)};
          }
          assert(ref?.startsWith('variables.'),'SOURCE_SET_TARGET_REQUIRED');
          const name=ref!.slice(10),variable=this.policy.variables[name];
          const output=this.ref(stmt.value)?.startsWith('outputs.');
          const writer=action??'source:'+agent;
          assert(variable?.kind==='mutable' && writer && variable.writers.includes(writer),'SOURCE_WRITER_POLICY_REQUIRED:'+name+':'+writer);
          assert(!output || action,'SOURCE_OUTPUT_SCOPE_REQUIRED');
          assert(variable.tier>=2 || action && this.policy.actions[action],'SOURCE_PRIVILEGED_SET_DENIED:'+name);
          return {...base,kind:'set',target:name,writer,expression:this.expression(stmt.value,false,action?0:variable.scale??0)};
        }
        case 'RunStatement':return {...base,kind:'invoke',tool:this.invocation(stmt.target,stmt.body,agent,'run:'+base.span.line)};
        case 'TransitionStatement': {
          const to=stmt.clauses.find((s:any)=>s.__kind==='ToClause');assert(to,'SOURCE_TRANSITION_TARGET_REQUIRED');
          const target=this.transitionTarget(to.target,agent);
          if(target.kind==='connected')return {...base,kind:'invoke',tool:{id:'transition:'+base.span.line,...target,span:base.span,description:'',bindings:Object.fromEntries(stmt.clauses.filter((c:any)=>c.__kind==='WithClause').map((c:any)=>[c.param,this.binding(c.value)])),steps:[]}};
          return {...base,...target};
        }
        case 'EscalateStatement':return {...base,kind:'escalate'};
        // The upstream parser treats bare escalation inside an arrowless
        // workflow procedure as a mapping element. Accept only this directive.
        case 'UnknownStatement':if(emit(stmt).trim()==='escalate')return {...base,kind:'escalate'};return this.fail('UNSUPPORTED_SOURCE_STATEMENT',stmt);
        default:return this.fail('UNSUPPORTED_SOURCE_STATEMENT',stmt);
      }
    }));
  }
  compile(document:any):NativeProgram {
    const supervisors=entries(document.orchestrator),agents=entries(document.subagent),starts=entries(document.start_agent),topics=entries(document.topic);
    assert(!(supervisors.length && starts.length),'MULTIPLE_ENTRY_POINTS');
    this.workflows=new Map(entries(document.workflows));
    this.connected=new Map(entries(document.connected_subagent));
    this.bundleScopes=[...(document.__bundleScopes??[])].sort((a,b)=>b.length-a.length);
    const originalFile=this.file;
    for(const [name,a] of [...supervisors,...starts,...agents,...topics])for(const [id,action] of entries(a.actions))this.declarations.set(name+'.'+id,action);
    for(const [id,action] of entries(document.actions))this.declarations.set(id,action);
    for(const [name,v] of entries(document.variables)) {
      const variable=this.policy.variables[name];assert(variable,'VARIABLE_POLICY_REQUIRED:'+name);
      const type=emit(v.type),modifier=v.modifier?.name??'mutable';
      const compatible=type===variable.type || type==='number' && ['integer','money','basis-points'].includes(variable.type) || type.startsWith('list[')&&variable.type==='list';
      assert(compatible && modifier===variable.kind,'SOURCE_VARIABLE_CONTRACT_MISMATCH:'+name);
      if(v.defaultValue!==undefined) {
        const raw=this.literal(v.defaultValue);
        assert(raw!==undefined,'UNSUPPORTED_SOURCE_DEFAULT:'+name);
        const value=typeof raw==='number'?this.scaledNumber(v.defaultValue,variable.scale??0):raw;
        assert(canonical(value)===canonical(variable.default),'SOURCE_VARIABLE_DEFAULT_MISMATCH:'+name);
      }
    }
    const program:NativeProgram={version:'2',start:starts[0]?.[0]??supervisors[0]?.[0]??null,...(supervisors.length?{orchestrator:supervisors[0][0]}:{}),agents:{},workflows:{},connected:{},triggers:{},expressions:this.expressions};
    for(const [id,t] of entries(document.trigger))this.at(t,()=>{
      this.file=originalFile;
      assert(Boolean(t.schedule)!==Boolean(t.event),'TRIGGER_KIND_REQUIRED_OR_AMBIGUOUS');
      const ref=this.ref(t.target),target=ref?.startsWith('workflows.')?ref.slice(10):ref;
      assert(target && this.workflows.has(target),'TRIGGER_WORKFLOW_NOT_FOUND:'+ref);
      const schedule=t.schedule?.value,event=t.event?.value;if(schedule)parseCron(schedule);if(event)assert(typeof event==='string' && event.length>0,'TRIGGER_EVENT_REQUIRED');
      program.triggers[id]={id,target,...(schedule?{schedule}:{}),...(event?{event}:{}),...(t.inputs?{inputs:this.expression(t.inputs)}:{}),span:this.span(t)};
    });
    for(const [id,c] of this.connected)this.at(c,()=>{
      this.file=c.__sourceFile??originalFile;
      assert(c.target?.value,'CONNECTED_TARGET_REQUIRED');
      program.connected[id]={id,target:c.target.value,inputs:this.fields(c.inputs),outputs:this.fields(c.outputs),after:this.steps(c.after_response?.statements??[],'connected_subagent.'+id,'connected:'+id),delegateEscalation:c.delegate_escalation?.value!==false,span:this.span(c)};
    });
    for(const [id,w] of this.workflows)this.at(w,()=>{
      this.file=w.__sourceFile??originalFile;
      assert(w.procedure ? !w.agent && !w.prompt : w.agent || w.prompt,'WORKFLOW_BODY_REQUIRED_OR_AMBIGUOUS:'+id);
      this.workflowScope=id;
      try {
        const ref=w.agent?this.qualify(this.ref(w.agent)!,'workflows.'+id):null;
        if(ref){const target=/^(subagent|connected_subagent)\./.test(ref)?ref.slice(ref.indexOf('.')+1):ref;assert(this.policy.subagents.some(s=>s.id===target) || this.connected.has(target),'WORKFLOW_AGENT_NOT_FOUND:'+ref);}
        program.workflows[id]={id,inputs:this.fields(w.inputs),outputs:this.fields(w.outputs),steps:this.steps(w.procedure?.statements??[],'workflows.'+id),...(ref?{agent:ref}:{}),...(w.prompt?{prompt:w.prompt.value}:{}),span:this.span(w)};
      } finally {this.workflowScope=null;}
    });
    for(const [id,a] of [...supervisors,...starts,...agents,...topics]) {
      this.file=a.__sourceFile??originalFile;
      assert(this.policy.subagents.some(s=>s.id===id),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+id);
      const tools=entries(a.reasoning?.actions).map(([name,tool])=>({...this.invocation(tool.value,tool.statements??[],id,name),description:tool.description?.value??''}));
      const bundleInstructions=(a.bundles?.items??[]).map((ref:any)=>{const name=this.qualify(this.ref(ref)!,id);assert(this.bundleScopes.includes(name),'BUNDLE_REFERENCE_NOT_FOUND:'+name);return document.__bundleInstructions[name]??'';});
      program.agents[id]={id,description:a.description?.value??'',before:this.steps(a.before_reasoning?.statements??[],id),instructions:this.steps(a.reasoning?.instructions?.statements??[],id),after:this.steps(a.after_reasoning?.statements??[],id),tools,bundleInstructions};
    }
    return program;
  }
}
