import { isNamedMap } from '@agentscript/language';
import { assert, canonical, type Policy, type Span } from './common.ts';

export interface NativeExpression { cel:string; original:string; span:Span }
export interface NativeStep { kind:string; span:Span; [key:string]:any }
export interface NativeTool { id:string; kind:string; span:Span; description:string; condition?:NativeExpression; action?:string; target?:string; bindings:Record<string,any>; steps:NativeStep[] }
export interface NativeAgent { id:string; before:NativeStep[]; instructions:NativeStep[]; after:NativeStep[]; tools:NativeTool[]; description:string }
export interface NativeProgram { version:'1'; agents:Record<string,NativeAgent>; start:string|null; expressions:NativeExpression[] }
const entries=(value:any):[string,any][]=>!value?[]:isNamedMap(value)?[...value] as [string,any][]:Object.entries(value).filter(([key])=>!key.startsWith('_'));
const emit=(value:any)=>value?.__emit?.({indent:0})??'';
export class NativeCompiler {
  expressions:NativeExpression[]=[];
  private declarations=new Map<string,any>();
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
    if(type==='string')return '('+code+' != "")';
    if(type && ['number','integer','money','basis-points'].includes(type))return '('+code+' != 0)';
    if(type?.startsWith('list'))return '(size('+code+') > 0)';
    if(type==='object')return '('+code+' != null)';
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
    const declaration=this.declarations.get(agent+'.'+name)??this.declarations.get(name);
    assert(declaration,'SOURCE_ACTION_NOT_FOUND:'+agent+'.'+name);
    const id=this.policy.actions[agent+'.'+name]?agent+'.'+name:name;
    assert(this.policy.actions[id]?.target===declaration.target.value,'SOURCE_ACTION_POLICY_REQUIRED:'+id);
    const policy=this.policy.actions[id];
    for(const direction of ['inputs','outputs'] as const)for(const [name,field] of entries(declaration[direction])) {
      const contract=policy[direction]?.[name];assert(contract,'SOURCE_ACTION_FIELD_POLICY_REQUIRED:'+id+'.'+name);
      const type=emit(field.type);
      const mapped=type==='id'?'string':type==='number'?'number':type.startsWith('list[')?'array':type;
      assert(contract.type===mapped || mapped==='number' && contract.type==='integer','SOURCE_ACTION_FIELD_TYPE_MISMATCH:'+id+'.'+name);
      if(direction==='inputs' && field.is_required?.value===true)assert(contract.required===true,'SOURCE_ACTION_REQUIRED_INPUT_MISMATCH:'+id+'.'+name);
    }
    return id;
  }
  private invocation(target:any,body:any[],agent:string,id:string):NativeTool {
    const ref=this.ref(target);assert(ref,'SOURCE_INVOCATION_TARGET_REQUIRED');
    const tool:NativeTool={id,kind:'action',span:this.span(target),description:'',bindings:{},steps:[]};
    if(ref.startsWith('actions.'))tool.action=this.actionId(agent,ref.slice(8));
    else if(ref.startsWith('subagent.')){tool.kind='delegate';tool.target=ref.slice(9);}
    else if(ref==='utils.transition')tool.kind='transition';
    else if(ref==='utils.setVariables')tool.kind='setVariables';
    else if(ref==='utils.escalate')tool.kind='escalate';
    else if(ref==='utils.end_session')tool.kind='end';
    else return this.fail('UNSUPPORTED_SOURCE_INVOCATION',target);
    const tail=[];
    for(const stmt of body) {
      if(stmt.__kind==='WithClause')tool.bindings[stmt.param]=this.binding(stmt.value);
      else if(stmt.__kind==='AvailableWhen')tool.condition=this.expression(stmt.condition,true);
      else if(stmt.__kind==='ToClause'){const to=this.ref(stmt.target);assert(to?.startsWith('subagent.')||to?.startsWith('topic.'),'SOURCE_TRANSITION_TARGET_REQUIRED');tool.target=to!.slice(to!.indexOf('.')+1);}
      else tail.push(stmt);
    }
    if(tool.action && ['A','B'].includes(this.policy.actions[tool.action].class!))for(const [name,binding] of Object.entries(tool.bindings)){assert(!(binding as any).model,'SENSITIVE_MODEL_ARGUMENT_DENIED:'+tool.action);assert(canonical(binding)===canonical(this.policy.actions[tool.action].bindings?.[name]),'SENSITIVE_BINDING_POLICY_MISMATCH:'+tool.action+'.'+name);}
    if(tool.kind==='end')assert(this.policy.templates['end-session']!==undefined,'END_SESSION_TEMPLATE_REQUIRED');
    tool.steps=this.steps(tail,agent,tool.action);
    if(tool.target)assert(this.policy.subagents.some(a=>a.id===tool.target),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+tool.target);
    for(const [name,binding] of Object.entries<any>(tool.bindings))if(tool.kind==='setVariables') {
      const variable=this.policy.variables[name];assert(variable && variable.kind==='mutable' && variable.tier>=2 && variable.writers.includes('model'),'SOURCE_MODEL_WRITER_DENIED:'+name);
      assert(binding.model || binding.variable || Object.hasOwn(binding,'literal') || binding.expression,'SOURCE_BINDING_INVALID');
    }
    return tool;
  }
  private steps(statements:any[],agent:string,action?:string):NativeStep[] {
    return statements.map(stmt=>this.at(stmt,()=>{
      const base={span:this.span(stmt)};
      switch(stmt.__kind) {
        case 'Template':return {...base,kind:'text',parts:stmt.parts.map((part:any)=>part.__kind==='TemplateText'?{text:part.value}:this.ref(part.expression)?.startsWith('actions.')?{action:this.ref(part.expression)!.slice(8)}:{expression:this.expression(part.expression)})};
        case 'IfStatement':return {...base,kind:'if',condition:this.expression(stmt.condition,true),steps:this.steps(stmt.body,agent,action),otherwise:this.steps(stmt.orelse,agent,action)};
        case 'SetClause': {
          const ref=this.ref(stmt.target);assert(ref?.startsWith('variables.'),'SOURCE_SET_TARGET_REQUIRED');
          const name=ref!.slice(10),variable=this.policy.variables[name];
          const output=this.ref(stmt.value)?.startsWith('outputs.');
          const writer=action??'source:'+agent;
          assert(variable?.kind==='mutable' && writer && variable.writers.includes(writer),'SOURCE_WRITER_POLICY_REQUIRED:'+name+':'+writer);
          assert(!output || action,'SOURCE_OUTPUT_SCOPE_REQUIRED');
          assert(variable.tier>=2 || action,'SOURCE_PRIVILEGED_SET_DENIED:'+name);
          return {...base,kind:'set',target:name,writer,expression:this.expression(stmt.value,false,action?0:variable.scale??0)};
        }
        case 'RunStatement':return {...base,kind:'invoke',tool:this.invocation(stmt.target,stmt.body,agent,'run:'+base.span.line)};
        case 'TransitionStatement': {
          const to=stmt.clauses.find((s:any)=>s.__kind==='ToClause');assert(to,'SOURCE_TRANSITION_TARGET_REQUIRED');
          const ref=this.ref(to.target);assert(ref?.startsWith('subagent.')||ref?.startsWith('topic.'),'SOURCE_TRANSITION_TARGET_REQUIRED');
          assert(this.policy.subagents.some(a=>a.id===ref!.slice(ref!.indexOf('.')+1)),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+ref);
          return {...base,kind:'transition',target:ref!.slice(ref!.indexOf('.')+1)};
        }
        case 'EscalateStatement':return {...base,kind:'escalate'};
        default:return this.fail('UNSUPPORTED_SOURCE_STATEMENT',stmt);
      }
    }));
  }
  compile(document:any):NativeProgram {
    const agents=entries(document.subagent),starts=entries(document.start_agent),topics=entries(document.topic);
    if(entries(document.connected_subagent).length)this.fail('UNSUPPORTED_CONNECTED_SUBAGENT',entries(document.connected_subagent)[0][1]);
    for(const [name,a] of [...starts,...agents,...topics])for(const [id,action] of entries(a.actions))this.declarations.set(name+'.'+id,action);
    for(const [id,action] of entries(document.actions))this.declarations.set(id,action);
    for(const [name,v] of entries(document.variables)) {
      const variable=this.policy.variables[name];assert(variable,'VARIABLE_POLICY_REQUIRED:'+name);
      const type=emit(v.type),modifier=v.modifier?.name??'mutable';
      const compatible=type===variable.type || type==='number' && ['integer','money','basis-points'].includes(variable.type) || type.startsWith('list[')&&variable.type==='list';
      assert(compatible && modifier===variable.kind,'SOURCE_VARIABLE_CONTRACT_MISMATCH:'+name);
      if(v.defaultValue) {
        const raw=this.literal(v.defaultValue);
        assert(raw!==undefined,'UNSUPPORTED_SOURCE_DEFAULT:'+name);
        const value=typeof raw==='number'?this.scaledNumber(v.defaultValue,variable.scale??0):raw;
        assert(canonical(value)===canonical(variable.default),'SOURCE_VARIABLE_DEFAULT_MISMATCH:'+name);
      }
    }
    const program:NativeProgram={version:'1',start:starts[0]?.[0]??null,agents:{},expressions:this.expressions};
    for(const [id,a] of [...starts,...agents,...topics]) {
      assert(this.policy.subagents.some(s=>s.id===id),'SOURCE_SUBAGENT_POLICY_REQUIRED:'+id);
      const tools=entries(a.reasoning?.actions).map(([name,tool])=>({...this.invocation(tool.value,tool.statements??[],id,name),description:tool.description?.value??''}));
      program.agents[id]={id,description:a.description?.value??'',before:this.steps(a.before_reasoning?.statements??[],id),instructions:this.steps(a.reasoning?.instructions?.statements??[],id),after:this.steps(a.after_reasoning?.statements??[],id),tools};
    }
    return program;
  }
}
