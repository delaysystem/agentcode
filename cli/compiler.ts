import { basename, dirname, join, resolve } from 'node:path';
import { parse } from '@agentscript/parser';
import { Dialect, isNamedMap } from '@agentscript/language';
import { simulatorSchema } from './dialect.ts';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { assert, hash, IR_VERSION, VERSION, type Action, type Bundle, type Policy, type Diagnostic } from './common.ts';
import type { Cel } from './cel.ts';
import { validateSchemaSubset } from './schema.ts';
import { NativeCompiler, type NativeProgram } from './native.ts';
import { parsePrompt, promptBodyMergeReferences, type PromptTemplate } from './prompts.ts';
import { describeSource } from './source-setup.ts';
import { validateProfile } from './agentforce-input.ts';
import { unwrapBase64Source } from './base64-source.ts';
export interface ParseOptions {sourcePreference?:'auto'|'requested';decodeBase64?:boolean;warningsAsErrors?:boolean;excludedReferences?:string[]}

const xml = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true });
const array = (v: any): any[] => v == null ? [] : Array.isArray(v) ? v : [v];
function clean(v: any): any {
  if (isNamedMap(v)) return Object.fromEntries([...v].map(([k,v]) => [k,clean(v)]));
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('__')).map(([k,v]) => [k,clean(v)]));
  return v;
}
function cst(node: any, file: string): any {
  return { type: node.type, text: node.text, span: { file, line: node.startPosition.row + 1, column: node.startPosition.column + 1, endLine: node.endPosition.row + 1 }, children: node.namedChildren.map((n: any) => cst(n,file)) };
}
export class Compiler {
  description:any=null;
  diagnostics: Diagnostic[] = [];
  lossReport: Diagnostic[] = [];
  private contents = new Map<string,string>();
  constructor(private cel: Cel, private metadata: Record<string,string>,private policyFile?:string) {}
  private diagnostic(code: string, file: string, message: string, fix: string, expression: string|null = null, severity: 'error'|'warning' = 'error', line = 1) {
    if(expression && this.contents.get(file)?.includes(expression))line=this.contents.get(file)!.slice(0,this.contents.get(file)!.indexOf(expression)).split('\n').length;
    const item = { code, severity, span: {file,line,column:1}, message, originalExpression: expression, emittedExpression: null, suggestedFix: fix };
    this.diagnostics.push(item); this.lossReport.push(item);
  }
  private async read(path: string) { const text = this.metadata[path]; assert(typeof text==='string','SOURCE_NOT_FOUND:'+path); this.contents.set(path,text); return text; }
  private async readXml(path: string) {
    const text = await this.read(path);
    assert(XMLValidator.validate(text) === true && !/<!DOCTYPE|<!ENTITY/i.test(text), 'INVALID_XML');
    return xml.parse(text);
  }
  private async bundles(document:any,corpus:string[],root:string,policy?:Policy) {
    const declarations=(v:any):[string,any][]=>!v?[]:isNamedMap(v)?[...v]:Object.entries(v).filter(([key])=>!key.startsWith('__'));
    const scopes:string[]=[],assets:any[]=[],instructions:Record<string,string>={};
    const fields=['actions','workflows','subagent','connected_subagent'] as const;
    const merged=Object.fromEntries(fields.map(field=>[field,Object.fromEntries(declarations(document[field]))]));
    const load=async(owner:any,prefix:string,stack:string[])=>{
      for(const [alias,definition] of declarations(owner.bundles)) {
        const uri=definition.target?.value;assert(typeof uri==='string' && uri.startsWith('bundle://'),'BUNDLE_TARGET_REQUIRED');
        const namespace=prefix?prefix+'.bundles.'+alias:'bundles.'+alias;
        const explicit=policy?.bundleRegistry?.[uri];
        const matches=explicit?[resolve(root,explicit)].filter(p=>corpus.includes(p)):corpus.filter(p=>p.endsWith('.plugin') && basename(p).slice(0,-7)===uri.slice(9));
        assert(matches.length===1,'BUNDLE_NOT_FOUND_OR_AMBIGUOUS:'+uri);
        const file=matches[0];assert(!stack.includes(file),'BUNDLE_DEPENDENCY_CYCLE:'+uri);
        const text=await this.read(file),parsed=new Dialect().parse(parse(text).rootNode,simulatorSchema);
        assert(!parsed.diagnostics.length,'BUNDLE_PARSE_ERROR:'+file);
        const imported:any=parsed.value;
        for(const key of Object.keys(imported).filter(k=>!k.startsWith('__')))assert(['system','actions','workflows','subagent','connected_subagent','bundles'].includes(key),'BUNDLE_EXPORT_UNSUPPORTED:'+key);
        scopes.push(namespace);assets.push({namespace,uri,source:file,hash:hash(text)});
        if(imported.system?.instructions?.value)instructions[namespace]=imported.system.instructions.value;
        for(const field of fields)for(const [name,value] of declarations(imported[field])) {
          const qualified=namespace+'.'+field+'.'+name;
          assert(!Object.hasOwn(merged[field],qualified),'BUNDLE_EXPORT_COLLISION:'+qualified);
          Object.defineProperty(value,'__sourceFile',{value:file,configurable:true});merged[field][qualified]=value;
        }
        await load(imported,namespace,[...stack,file]);
      }
    };
    await load(document,'',[]);
    return Object.assign(document,merged,{__bundleScopes:scopes,__bundleInstructions:instructions,__bundleAssets:assets});
  }
  async compile(source: string, metadataRoot: string, policy?: Policy, options:ParseOptions={}): Promise<Bundle|null> {
    assert(options && typeof options==='object' && !Array.isArray(options) && Object.keys(options).every(k=>['sourcePreference','decodeBase64','warningsAsErrors','excludedReferences'].includes(k)) && ['auto','requested'].includes(options.sourcePreference??'auto') && [options.decodeBase64,options.warningsAsErrors].every(v=>v===undefined||typeof v==='boolean') && (options.excludedReferences===undefined || Array.isArray(options.excludedReferences) && options.excludedReferences.length<=1024 && options.excludedReferences.every(v=>typeof v==='string'&&v.length>0&&v.length<=512)),'PARSE_OPTIONS_INVALID');
    this.description=null;
    this.diagnostics = []; this.lossReport = []; this.contents.clear();
    source = resolve(source); metadataRoot = resolve(metadataRoot);
    const corpus = Object.keys(this.metadata).filter(p=>p.startsWith(metadataRoot+'/')).sort();
    let engine: Bundle['engine'] = 'agentforce';
    let parsedSource: any;
    let nativeDocument:any,nativeProgram:NativeProgram|undefined;
    let text = await this.read(source);
    let sourceActions: Record<string,any> = {};
    let sourceVars: Record<string,any> = {};
    const promptTemplates:Record<string,PromptTemplate>={};
    if (!source.endsWith('.agent')) {
      const document = await this.readXml(source);
      if (document.BotVersion || document.Bot) {
        const links = [...text.matchAll(/<genAiPlannerName\s*>([^<]+)<\/genAiPlannerName>/g)].map(m => m[1].trim());
        if (!links.length) { engine = 'einstein'; parsedSource = document; }
        else {
          const matches = corpus.filter(p => /\.genAiPlannerBundle(?:-meta\.xml|\.xml)?$/.test(p) && basename(p).split('.')[0] === links[0]);
          if (matches.length !== 1) this.diagnostic('PLANNER_REFERENCE_NOT_FOUND',source,'Linked planner must resolve uniquely: '+links[0],'Supply an unambiguous metadata root.');
          else { source = matches[0]; text = await this.read(source); }
        }
      }
      if (engine !== 'einstein') {
        // Authoritative source in the same planner bundle always wins over generated XML.
        const dir = dirname(source) + '/';
        const siblings = corpus.filter(p => p.endsWith('.agent') && p.startsWith(dir));
        const stem = basename(source).split('.')[0];
        const linked = siblings.filter(p => { const b = basename(p).split('.')[0]; return b === stem || b.startsWith(stem + '_'); });
        const scoped = siblings.filter(p => p.startsWith(dir + 'agentScript/'));
        const authoritative = options.sourcePreference==='requested'?[]:linked.length ? linked : scoped.length ? scoped : (siblings.length === 1 ? siblings : []);
        if (options.sourcePreference!=='requested' && !authoritative.length && siblings.length > 1) this.diagnostic('UNLINKED_SIBLING_AGENTS',source,siblings.length + ' sibling .agent files share the folder but none link to this planner; proceeding with the planner XML.','Choose the .agent source explicitly when one is authoritative.',null,'warning');
        if (authoritative.length > 1) this.diagnostic('AMBIGUOUS_AGENT_SOURCE',source,'Multiple authoritative Agent Script sources.','Choose the .agent source explicitly.');
        else if (authoritative.length === 1) { source = authoritative[0]; text = await this.read(source); }
        else {
          const result = await this.legacy(source,corpus,options.excludedReferences);
          parsedSource = result.document; sourceActions = result.actions;
        }
      }
    }
    if (source.endsWith('.agent')) {
      let {rootNode} = parse(text);
      const broken=(n:any):boolean=>n.isError||n.isMissing||n.namedChildren.some(broken);
      const unmapped=!rootNode.namedChildren.some((c:any)=>c.type==='mapping');
      if ((broken(rootNode)||unmapped) && options.decodeBase64!==false) {
        // Salesforce ships some .agent payloads multi-encoded; unwrap while
        // each round still looks like single-line base64. Only a clean
        // re-parse is accepted, so undecodable sources fail exactly as before.
        const clean=(root:any)=>!broken(root)&&root.namedChildren.some((c:any)=>c.type==='mapping');
        const unwrapped=unwrapBase64Source(text,parse,clean);
        if(unwrapped!==null) {
          text=unwrapped.text;rootNode=unwrapped.rootNode;this.contents.set(source,text);
          this.diagnostic('BASE64_SOURCE_DECODED',source,'Base64-encoded agent payload decoded transparently.','Store decoded Agent Script source.',null,'warning');
        }
      }
      const document = new Dialect().parse(rootNode,simulatorSchema);
      try {nativeDocument=await this.bundles(document.value,corpus,metadataRoot,policy);}
      catch(e){const message=(e as Error).message;this.diagnostic(message.split(':')[0],source,message,'Supply valid, unambiguous bundle assets.');return null;}
      parsedSource = { language: clean(nativeDocument), orderedSyntax: cst(rootNode,source),bundleAssets:nativeDocument.__bundleAssets };
      const inspect = (node: any) => {
        if (node.isError || node.isMissing) this.diagnostic('PARSE_ERROR', source, 'Invalid Agent Script syntax.', 'Correct the syntax at this location.', node.text, 'error', node.startPosition.row + 1);
        for (const child of node.namedChildren) inspect(child);
      }; inspect(rootNode);
      for (const d of document.diagnostics) this.diagnostic(String(d.code ?? 'SCHEMA_ERROR'),source,d.message,'Use the supplied parser dialect or explicitly migrate this construct.',null,String(d.code ?? '').startsWith('deprecated')?'warning':'error',d.range.start.line + 1);
      for (const [name,v] of Object.entries<any>(parsedSource.language.variables ?? {})) sourceVars[name] = v;
      const declarations=(value:any):[string,any][]=>!value?[]:isNamedMap(value)?[...value]:Object.entries(value);
      const normalizeTarget=(raw:string)=>raw.replace(/^standardInvocableAction:\/\//,'standard://').replace(/^externalService:\/\//,'external://').replace(/^generatePromptResponse:\/\//,'prompt://');
      const collect=(scope:string,value:any)=>{
        for(const [name,a] of declarations(value))if(a.target?.value) {
          const id=scope && policy?.actions[scope+'.'+name]?scope+'.'+name:name;
          const target=normalizeTarget(a.target.value);
          if(sourceActions[id] && sourceActions[id].target!==target){this.diagnostic('DUPLICATE_FUNCTION',source,'Conflicting unscoped action '+name,'Declare a scoped policy contract for each lexical action.');continue;}
          sourceActions[id]={target,inputs:clean(a.inputs??{}),outputs:clean(a.outputs??{}),source:clean(a)};
        }
      };
      collect('',nativeDocument.actions);
      const subagents=[...declarations(nativeDocument.orchestrator),...declarations(nativeDocument.start_agent),...declarations(nativeDocument.subagent)],topics=declarations(nativeDocument.topic);
      for(const [name] of topics)if(subagents.some(([n])=>n===name))this.diagnostic('DUPLICATE_SUBAGENT',source,'Topic name collides with a subagent: '+name,'Rename the topic or subagent.');
      for(const [name,a] of [...subagents,...topics])collect(name,a.actions);
    }
    const routing=text.match(/(?:#|<!--)\s*@laya-routing\s+("[^\n]*")\s*(?:-->)?/)?.[1];
    const routingRules=routing?JSON.parse(routing):policy?.handoffRoutingRules;
    if(routingRules!==undefined)assert(typeof routingRules==='string'&&routingRules.trim()&&routingRules.length<=8192,'HANDOFF_RULES_INVALID');
    this.description=describeSource(source,nativeDocument,sourceActions,parsedSource);
    this.description.routingRules=routingRules??'';
    if(parsedSource && Object.keys(options).length)parsedSource.parseOptions=options;
    if (engine === 'einstein') {
      this.diagnostic('EINSTEIN_ENGINE_NOT_IMPLEMENTED',source,'Einstein dialog execution is deferred.','Use an Agentforce-linked definition for simulation.',null,'warning');
      const minimal = policy ?? { simulationOnly:true,synthetic:false,salesforceApiVersion:'65.0' } as Policy;
      const partial = { irVersion:IR_VERSION,compilerVersion:VERSION,celEngine:this.cel.version,sourceHash:hash([...this.contents]),engine,source,sources:[...this.contents].map(([path,text])=>({path,hash:hash(text)})),parsedSource,policy:minimal,diagnostics:this.diagnostics,lossReport:this.lossReport };
      return { ...partial,bundleHash:hash(partial) };
    }
    if (!policy) this.diagnostic('SIMULATION_POLICY_REQUIRED',source,'Security-relevant metadata is absent.','Provide --policy with variable tiers, writers, action classes, assurance, routing and extraction allowlists.');
    else {
      try {
        if(nativeDocument)nativeProgram=new NativeCompiler(policy,source).compile(nativeDocument);
        await this.validatePolicy(policy,source,sourceActions,sourceVars);
        for(const [id,action] of Object.entries(policy.actions))if(action.target?.startsWith('prompt://')) {
          const name=action.target.slice(9);
          const templateFiles=corpus.filter(p=>/\.genAiPromptTemplate(?:-meta\.xml|\.xml)?$/.test(p));
          let matches=templateFiles.filter(p=>basename(p).split('.')[0]===name);
          const unqualified=name.includes('__')?name.slice(name.indexOf('__')+2):'';
          if(!matches.length&&unqualified)matches=templateFiles.filter(p=>basename(p).split('.')[0]===unqualified);
          assert(matches.length===1,'PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS:'+name);
          const template=promptTemplates[name]??parsePrompt((await this.readXml(matches[0])).GenAiPromptTemplate,matches[0]);
          promptTemplates[name]=template;
          const selected=template.versions.find(v=>v.id===(policy.promptOptions?.[id]?.version??template.active));
          assert(selected?.status==='Published','PROMPT_VERSION_NOT_FOUND:'+name);
          if(policy.actionMode==='console'||policy.actionMode==='real') {
            const bindings=action.bindings??{};
            const promptAction=action as Partial<Action>&{inputSchema?:unknown;outputSchema?:unknown};
            action.inputs=Object.fromEntries(Object.entries(selected.inputs).map(([field,input])=>[field,{type:input.type,required:input.required}]));
            action.bindings=Object.fromEntries(Object.entries(selected.inputs).map(([field,input])=>[field,bindings[field]??{model:true,...(!input.required?{optional:true}:{})}]));
            delete promptAction.inputSchema;
            if(!Object.keys(action.outputs??{}).length){action.outputs={promptResponse:{type:'string',required:true,visible:true}};delete promptAction.outputSchema;}
          }
          for(const [field,input] of Object.entries(selected.inputs))assert(action.inputs?.[field]?.type===input.type && (!input.required||action.inputs?.[field]?.required),'PROMPT_ACTION_INPUT_MISMATCH:'+id+'.'+field);
          assert(Object.keys(action.inputs??{}).every(field=>selected.inputs[field]),'PROMPT_ACTION_INPUT_MISMATCH:'+id);
          const promptOptions:NonNullable<Policy['promptOptions']>[string]|undefined=policy.promptOptions?.[id],exclusions=promptOptions?.verbatimMergeExclusions;
          assert(exclusions===undefined || Array.isArray(exclusions) && exclusions.every(field=>typeof field==='string'&&field.length>0) && new Set(exclusions).size===exclusions.length,'PROMPT_VERBATIM_EXCLUSIONS_INVALID:'+id);
          const bodyReferences=new Set(promptBodyMergeReferences(selected));
          for(const field of exclusions??[])assert(bodyReferences.has(field),'PROMPT_VERBATIM_EXCLUSION_NOT_FOUND:'+id+':'+field);
          if(promptOptions?.verbatimMergeFallback!==undefined) {
            assert(promptOptions.verbatimMergeFallback==='append','PROMPT_VERBATIM_FALLBACK_INVALID:'+id);
            const responseField=promptOptions.responseField??Object.keys(action.outputs??{}).find(name=>action.outputs?.[name]?.type==='string');
            const responseOutput=typeof responseField==='string'?action.outputs?.[responseField]:undefined;
            assert(!selected.outputSchema && responseOutput?.type==='string','PROMPT_VERBATIM_APPEND_REQUIRES_TEXT_OUTPUT:'+id);
          }
        }
        for(const expression of nativeProgram?.expressions??[])await this.expression(expression.cel,source,policy);
      }
      catch (e) { const error=e as Error&{span?:any;original?:string};const message=error.message;this.diagnostic(message.split(':')[0],error.span?.file??this.policyFile??source,message,'Supply the source-declared contract and explicit security metadata.',error.original??null,'error',error.span?.line??1); }
    }
    if (this.diagnostics.some(d => d.severity === 'error' || options.warningsAsErrors && d.severity==='warning')) return null;
    for(const [path,content] of this.contents) {
      const api=content.match(/<apiVersion>\s*([^<]+)\s*<\/apiVersion>/)?.[1];
      if(api && api!==policy!.salesforceApiVersion)this.diagnostic('SOURCE_API_VERSION_MISMATCH',path,'Source API version differs from the explicit policy.','Use a policy matching the source API version.');
    }
    if (this.diagnostics.some(d => d.severity === 'error')) return null;
    const finalPolicy={...policy!,...(routingRules?{handoffRoutingRules:routingRules}:{})};
    const partial = { irVersion:IR_VERSION,compilerVersion:VERSION,celEngine:this.cel.version,sourceHash:hash([...this.contents]),engine,source,sources:[...this.contents].map(([path,text])=>({path,hash:hash(text)})),parsedSource,promptTemplates,...(nativeProgram?{nativeProgram}:{}),policy:finalPolicy,diagnostics:this.diagnostics,lossReport:this.lossReport };
    return {...partial,bundleHash:hash(partial)};
  }
  private async legacy(source: string, corpus: string[], excludedReferences: string[] = []) {
    const root = await this.readXml(source);
    const planner = root.GenAiPlannerBundle;
    if (!planner) { this.diagnostic('UNSUPPORTED_SOURCE',source,'Expected a GenAi planner bundle.','Supply a planner, BotVersion, or .agent source.'); return {document:root,actions:{}}; }
    // Snapshot-excluded Salesforce-owned references (manifest.excludedStandardReferences,
    // `Type:Name` form) exist in no org and cannot be retrieved; they resolve at
    // Salesforce runtime, so the compiler skips them instead of rejecting.
    const excluded = new Set(excludedReferences);
    const skipped = (link: string, type: string) => excluded.has(link) || excluded.has(type+':'+link);
    const topics: any[] = array(planner.localTopics);
    const links = [...array(planner.genAiPlugins),...array(planner.localTopicLinks)].map(l=>l.genAiPluginName ?? l.pluginName).filter(Boolean);
    for (const link of links) {
      if (topics.some(t=>[t.fullName,t.developerName,t.localDeveloperName].includes(link))) continue;
      if (skipped(link,'GenAiPlugin')) { this.diagnostic('EXCLUDED_STANDARD_REFERENCE',source,'Skipped snapshot-excluded plugin reference: '+link,'None: the reference resolves at Salesforce runtime.',null,'warning'); continue; }
      const matches = corpus.filter(p=>/\.genAiPlugin(?:-meta\.xml|\.xml)?$/.test(p) && basename(p).split('.')[0] === link);
      if (matches.length !== 1) this.diagnostic('PLUGIN_REFERENCE_NOT_FOUND',source,'Plugin must resolve uniquely: '+link,'Supply the referenced plugin metadata.');
      else topics.push((await this.readXml(matches[0])).GenAiPlugin);
    }
    const actions: Record<string,any> = {};
    for (const topic of [planner,...topics]) {
      const local = topic===planner?[...array(planner.plannerActions),...array(planner.localActions)]:array(topic.localActions);
      const links = [...array(topic.genAiFunctions),...array(topic.localActionLinks)].map(f=>f.functionName??f.genAiFunctionName).filter(Boolean);
      for (const link of links) {
        if (local.some(a=>[a.fullName,a.developerName,a.localDeveloperName].includes(link))) continue;
        if (skipped(link,'GenAiFunction')) { this.diagnostic('EXCLUDED_STANDARD_REFERENCE',source,'Skipped snapshot-excluded function reference: '+link,'None: the reference resolves at Salesforce runtime.',null,'warning'); continue; }
        const matches = corpus.filter(p=>/\.genAiFunction(?:-meta\.xml|\.xml)?$/.test(p) && basename(p).split('.')[0] === link);
        if (matches.length !== 1) this.diagnostic('FUNCTION_REFERENCE_NOT_FOUND',source,'Function must resolve uniquely: '+link,'Supply the referenced function metadata.');
        else { const doc = await this.readXml(matches[0]); local.push({...doc.GenAiFunction,fullName:doc.GenAiFunction?.fullName??link,__file:matches[0]}); }
      }
      topic.resolvedActions = local;
      for (const action of local) {
        const name = action.localDeveloperName ?? action.developerName ?? action.fullName;
        const schemes: Record<string,string> = { apex:'apex',flow:'flow',standardinvocableaction:'standard',omni:'omni',generatepromptresponse:'prompt' };
        const scheme = schemes[String(action.invocationTargetType??'').trim().toLowerCase()];
        if (!name || !scheme || !action.invocationTarget) { this.diagnostic('UNSUPPORTED_ACTION_TARGET',source,'Function has no supported target.','Supply a supported invocation target.'); continue; }
        const normalized: any = {id:name,target:scheme+'://'+action.invocationTarget,source:action};
        const identifiers=[...new Set([action.fullName,action.developerName,action.localDeveloperName,name].filter(Boolean))];
        const topicIdentifiers=[...new Set([topic.fullName,topic.developerName,topic.localDeveloperName].filter(Boolean))];
        assert([...identifiers,...topicIdentifiers].every(id=>typeof id==='string' && !/[\\/]/.test(id) && id!=='.' && id!=='..'),'ACTION_IDENTIFIER_INVALID');
        const bundleRoot=dirname(source);
        const roots=action.__file?[join(dirname(action.__file),basename(action.__file).split('.')[0]),dirname(action.__file)]:topic===planner
          ? identifiers.flatMap(id=>[join(bundleRoot,'plannerActions',id),join(bundleRoot,'localActions',id)])
          : topicIdentifiers.flatMap(t=>identifiers.map(id=>join(bundleRoot,'localActions',t,id)));
        const scoped=roots.find(dir=>corpus.some(p=>p.startsWith(dir+'/')));
        const hasBundleLayout=corpus.some(p=>p.startsWith(join(bundleRoot,'plannerActions')+'/')||p.startsWith(join(bundleRoot,'localActions')+'/'));
        for (const direction of ['input','output']) {
          // Source-format assets belong to this definition's bundle/function.
          // Never borrow a missing schema from another bundle with the same name.
          const matching = scoped
            ? corpus.filter(p=>p===join(scoped,direction,'schema.json')||p===join(scoped,direction+'Schema.json'))
            : hasBundleLayout?[]:corpus.filter(p=>(p.endsWith('/'+direction+'/schema.json') || p.endsWith('/'+direction+'Schema.json')) && identifiers.some(id=>p.includes('/'+id+'/')));
          if (matching.length === 1) normalized[direction+'Schema'] = JSON.parse(await this.read(matching[0]));
          else this.diagnostic('ACTION_SCHEMA_NOT_FOUND',source,'Action schema must resolve uniquely: '+name+'/'+direction,'Narrow the metadata root or supply authoritative action schemas.');
        }
        if (actions[name] && (actions[name].target !== normalized.target || hash([actions[name].inputSchema??null,actions[name].outputSchema??null])!==hash([normalized.inputSchema??null,normalized.outputSchema??null]))) this.diagnostic('DUPLICATE_FUNCTION',source,'Conflicting function '+name,'Remove ambiguous function definitions.');
        actions[name] = normalized;
      }
    }
    this.diagnostic('LEGACY_SEMANTIC_POLICY',source,'Planner policies remain ordered natural-language reasoning inputs.','Use recorded Salesforce traces to assess semantic fidelity.',null,'warning');
    return {document:{planner,topics},actions};
  }
  private async validatePolicy(policy: Policy, file: string, sourceActions: Record<string,any>, sourceVars: Record<string,any>) {
    assert(policy.executionMode==='local-live' && ['workers-ai','google','google-direct','groq'].includes(policy.provider?.kind),'LIVE_POLICY_REQUIRED');
    if(policy.agentforceProfile)validateProfile(policy.agentforceProfile);
    if(policy.actionMode!==undefined){assert(policy.actionMode==='console'||policy.actionMode==='real','ACTION_MODE_INVALID');if(policy.actionMode==='console'){assert(policy.executionMode==='local-live' && policy.synthetic===true && ['workers-ai','google','google-direct','groq'].includes(policy.provider.kind),'CONSOLE_ACTION_POLICY_REQUIRED');for(const action of Object.values(policy.actions))assert(Object.keys(action.writes??{}).length===0,'CONSOLE_ACTION_WRITES_FORBIDDEN');}else assert(policy.executionMode==='local-live' && policy.synthetic===false && ['workers-ai','google','google-direct','groq'].includes(policy.provider.kind),'REAL_ACTION_POLICY_REQUIRED');}
    assert(policy.simulationOnly === true && typeof policy.synthetic === 'boolean','SIMULATION_ONLY_REQUIRED');
    for(const [id,options] of Object.entries(policy.promptOptions??{})) {
      assert(policy.actions[id]?.target?.startsWith('prompt://'),'PROMPT_OPTIONS_ACTION_INVALID:'+id);
      assert(options && typeof options==='object' && !Array.isArray(options),'PROMPT_OPTIONS_INVALID:'+id);
      assert((options as any).verbatimMergeFallback===undefined || (options as any).verbatimMergeFallback==='append','PROMPT_VERBATIM_FALLBACK_INVALID:'+id);
      const exclusions=(options as any).verbatimMergeExclusions;
      assert(exclusions===undefined || Array.isArray(exclusions) && exclusions.every((field:any)=>typeof field==='string'&&field.length>0) && new Set(exclusions).size===exclusions.length,'PROMPT_VERBATIM_EXCLUSIONS_INVALID:'+id);
    }
    for(const [name,cap] of Object.entries({maxLlmCalls:24,maxToolRounds:12,maxMessageBytes:16384,maxEvaluations:200,phaseTimeoutMs:180000,maxTurns:200}))if((policy.budgets as any)?.[name]!==undefined)assert(Number.isInteger((policy.budgets as any)[name]) && (policy.budgets as any)[name]>0 && (policy.budgets as any)[name]<=cap,'INVALID_HARD_BUDGET:'+name);
    for(const [name,cap] of Object.entries({idleHours:24,absoluteDays:7,contentDays:30}))if((policy.retention as any)?.[name]!==undefined)assert(typeof (policy.retention as any)[name]==='number' && (policy.retention as any)[name]>0 && (policy.retention as any)[name]<=cap,'INVALID_RETENTION:'+name);
    assert(['64.0','65.0','66.0'].includes(policy.salesforceApiVersion),'UNSUPPORTED_SALESFORCE_API_VERSION');
    assert(policy.topics.some(t=>t.id === policy.initialTopic && t.kind === 'system'),'SYSTEM_WELCOME_TOPIC_REQUIRED');
    for(const items of [policy.topics,policy.subagents,policy.interrupts])assert(new Set(items.map(i=>i.id)).size===items.length,'DUPLICATE_DEFINITION_ID');
    assert(new Set(policy.subagents.map(s=>s.priority)).size===policy.subagents.length,'DUPLICATE_SUBAGENT_PRIORITY');
    assert(policy.variables.message_counter?.writers.includes('worker'),'WORKER_COUNTER_REQUIRED');
    assert(policy.subagents.filter(s=>s.entryCondition.trim()==='true').length===1,'UNIQUE_CATCH_ALL_REQUIRED');
    const fallback = policy.subagents.find(s=>s.entryCondition.trim()==='true')!;
    assert(fallback.priority === Math.max(...policy.subagents.map(s=>s.priority)),'CATCH_ALL_PRIORITY');
    for (const id of fallback.actionsAllowed) assert(policy.actions[id]?.class==='C','CATCH_ALL_CLASS_C_ONLY');
    for (const [name,v] of Object.entries(policy.variables)) {
      assert(['string','boolean','number','integer','money','basis-points','object','list','list[string]'].includes(v.type),'UNSUPPORTED_CANONICAL_TYPE:'+name);
      assert(Number.isInteger(v.tier) && v.tier>=0 && v.tier<=3 && v.writers.length>0,'VARIABLE_WRITER_REQUIRED:'+name);
      if (v.kind !== 'linked' && v.default === undefined) {
        const sourceVariable=this.description?.variables?.[name];
        assert(sourceVariable?.kind==='mutable' && sourceVariable.default===undefined,'VARIABLE_DEFAULT_REQUIRED:'+name);
      }
      if (v.kind==='linked') assert(v.writers.length===1 && v.writers[0]==='context' && v.operations.length===0,'LINKED_READ_ONLY:'+name);
      if (v.tier<2) assert(!v.writers.includes('model') && v.operations.length===0,'PRIVILEGED_EXTRACTION:'+name);
      if (v.pattern) assert(!/\\[1-9]|\(\?[=!<]|[+*?]\+/.test(v.pattern),'UNSUPPORTED_RE2_PATTERN:'+name);
      if(v.identityAdjacent){assert(['free','confirm'].includes(v.overwritePolicy??''),'IDENTITY_OVERWRITE_POLICY_REQUIRED:'+name);if(v.overwritePolicy==='confirm')assert(policy.templates['identity-confirmation'],'IDENTITY_CONFIRMATION_TEMPLATE_REQUIRED');}
      if(v.scale!==undefined)assert(Number.isInteger(v.scale)&&v.scale>=0&&v.scale<=4,'UNSUPPORTED_NUMERIC_SCALE:'+name);
    }
    for (const [name] of Object.entries(sourceVars)) assert(policy.variables[name],'VARIABLE_POLICY_REQUIRED:'+name);
    for (const [id,s] of Object.entries(sourceActions)) {
      assert(policy.actions[id],'ACTION_POLICY_REQUIRED:'+id);
      assert(policy.actions[id].target === s.target,'SOURCE_TARGET_MISMATCH:'+id);
      const p = policy.actions[id] as any;
      // Preserve authoritative schema and confirmation flags rather than accepting replacements.
      if (s.inputSchema) p.inputSchema = s.inputSchema;
      if (s.outputSchema) p.outputSchema = s.outputSchema;
      p.sourceContract = s;
      const confirmation = s.source?.isConfirmationRequired;
      if (confirmation === 'true' && policy.actionMode!=='console') p.confirmation = {kind:'always',source:'legacy-xml'};
      if (confirmation === 'false') p.confirmation = {kind:'never',source:'legacy-xml'};
      const agentConfirmation = s.source?.require_user_confirmation?.value;
      if (agentConfirmation === true) p.confirmation = {kind:'always',source:'agent-script'};
      if (agentConfirmation === false) p.confirmation = {kind:'never',source:'agent-script'};
    }
    for (const [id,a] of Object.entries(policy.actions)) {
      assert(a.target && /^(apex|flow|standard|omni|prompt|external):\/\//.test(a.target),'INVALID_TARGET:'+id);
      assert(['A','B','C','escalation'].includes(a.class!),'ACTION_CLASS_REQUIRED:'+id);
      assert(a.gate && a.inputs && a.outputs && a.bindings && a.writes && a.faults,'ACTION_CONTRACT_REQUIRED:'+id);
      for(const fields of [a.inputs,a.outputs])for(const field of Object.values<any>(fields)) {
        const {required,visible,...schema}=field;validateSchemaSubset(schema);
      }
      if((a as any).inputSchema)validateSchemaSubset((a as any).inputSchema);
      if((a as any).outputSchema)validateSchemaSubset((a as any).outputSchema);
      if (a.class==='A' || a.class==='B') {
        assert(a.gate.trim() !== 'true','CONSTANT_SENSITIVE_GATE:'+id);
        assert(a.assurance?.auth && a.assurance.owner,'ASSURANCE_REQUIRED:'+id);
        assert(policy.variables[a.assurance.auth]?.tier===0 && policy.variables[a.assurance.owner]?.tier===1,'ASSURANCE_TIER_REQUIRED:'+id);
        if (a.class==='A') {assert(a.assurance.authTime && a.assurance.riskTime && a.assurance.risk,'FRESHNESS_REQUIRED:'+id);assert(policy.variables[a.assurance.risk]?.tier===0,'RISK_TIER_REQUIRED:'+id);}
        for (const m of a.gate.matchAll(/variables\.([a-zA-Z_\w]+)/g)) {
          const identifierBinding=Object.values(a.bindings!).some(b=>b.variable===m[1]);
          assert(policy.variables[m[1]]?.tier<2 || (a.class==='B' && a.ownershipFromOutput && identifierBinding && policy.variables[m[1]].tier===2),'UNTRUSTED_CRITICAL_OPERAND:'+m[1]);
        }
      }
      if (a.class==='A' && !a.confirmation) a.confirmation = {kind:'always',source:'source-silent:D-3'};
      for (const name of Object.keys(a.writes)) {
        const v=policy.variables[name]; assert(v && v.kind==='mutable' && v.writers.includes(id),'ACTION_WRITER_DENIED:'+id+':'+name);
        if (v.tier===0) assert(a.role==='auth'||a.role==='risk','TIER_ZERO_ACTION_ROLE:'+id);
      }
      await this.expression(a.gate,file,policy);
      if (a.confirmation?.condition) await this.expression(a.confirmation.condition,file,policy);
    }
    for (const topic of policy.topics) {
      for (const name of topic.extraction) assert(policy.variables[name]?.tier>=2 && policy.variables[name].writers.includes('model'),'TOPIC_EXTRACTION_DENIED:'+name);
      for (const id of topic.canAccess) assert(policy.actions[id],'UNKNOWN_TOPIC_ACTION:'+id);
    }
    for (const s of policy.subagents) {
      for (const id of s.actionsAllowed) assert(policy.actions[id],'UNKNOWN_SUBAGENT_ACTION:'+id);
      for (const id of s.topics) assert(policy.topics.some(t=>t.id===id),'UNKNOWN_SUBAGENT_TOPIC:'+id);
      assert(!/variables\.(display_name|customer_name)/.test(s.entryCondition),'PERSON_ROUTING_DENIED');
      await this.expression(s.entryCondition,file,policy);
      for (const step of [...s.before,...s.after,...s.instructions]) {
        assert(['text','set','action','transition','delegate','if'].includes(step.kind),'UNSUPPORTED_POLICY_STEP');
        if (step.condition) await this.expression(step.condition,file,policy);
        if(step.kind==='set')assert(policy.variables[step.target]?.tier>=2 && policy.variables[step.target]?.writers.includes('worker'),'SOURCE_STEP_WRITER_DENIED:'+step.target);
        if(step.kind==='delegate'||step.kind==='transition')assert(policy.subagents.some(s=>s.id===step.target),'UNKNOWN_CONTROL_TARGET:'+step.target);
      }
    }
    for(const [kind,table] of Object.entries(policy.intercepts)) {
      assert(policy.templates[table.template]!==undefined,'INTERCEPT_TEMPLATE_NOT_FOUND:'+kind);
      for(const name of Object.keys(table.mutations)) {
        if(name==='activeTopic')assert(policy.topics.some(t=>t.id===table.mutations[name]),'INTERCEPT_TOPIC_NOT_FOUND');
        else assert(policy.variables[name]?.kind==='mutable' && policy.variables[name].writers.includes('worker'),'INTERCEPT_WRITER_DENIED:'+name);
      }
      if(table.action)assert(policy.actions[table.action]?.class==='escalation' && policy.actions[table.action]?.target==='omni://route-work','INTERCEPT_TRANSFER_TARGET_REQUIRED');
    }
    for (const r of policy.interrupts) {assert(policy.intercepts[r.kind],'INTERRUPT_PROCEDURE_NOT_FOUND:'+r.kind);await this.expression(r.condition,file,policy);}
  }
  private async expression(source: string, file: string, policy: Policy) {
    assert(source.length<=4096,'EXPRESSION_SIZE_BUDGET');
    assert(!/\b(message|input|utterance|rawText)\b|\b(int|double|string|bool)\s*\(/.test(source),'FORBIDDEN_CEL_BINDING_OR_CAST');
    assert(!/\\[1-9]|\(\?[=!<]/.test(source),'UNSUPPORTED_RE2_PATTERN');
    assert(!/\.(map|filter|all|exists|exists_one)\s*\(/.test(source),'UNSUPPORTED_CEL_COMPREHENSION');
    for (const m of source.matchAll(/variables\.([a-zA-Z_]\w*)/g)) assert(policy.variables[m[1]],'UNDECLARED_VARIABLE:'+m[1]);
    const result = await this.cel.compile(source);
    if (!result.valid) this.diagnostic('CEL_COMPILE_FAILED',file,'CEL rejected the expression.','Correct the expression using declared variables.',source);
    assert((result.complexity ?? 0)<=1000,'CEL_COMPLEXITY_BUDGET');
  }
}
