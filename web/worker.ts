// Agent web tester worker. Same engine as the CLI tester (simulator commands
// run in-process, CEL runs in-process, corpora are bundled at build time).
// Local dev only: encrypted sessions and registrations persist in local D1.
//   bun run web:corpora && bun run web:build && bun run web
import { Store, sessionView } from '../cli/store.ts';
import { assert } from '../cli/common.ts';
import { readBounded } from '../cli/prompts.ts';
import type { SessionSnapshot, SessionUpdate } from './contracts.ts';
import { executeCommand } from '../cli/commands.ts';
import { formatThinking } from '../cli/thinking.ts';
import { GEMINI_3_5_FLASH_LITE_MODEL } from '../cli/providers.ts';
import { validateTimeZone } from '../cli/time-context.ts';
import { evaluateCel, precompileCel } from '../../n-cel/src/index.ts';
import { CEL_ENGINE_VERSION, PROMPT_FILES, SOURCES, FILES } from './corpora.gen.ts';

type WebEnv = Env;

interface Session { id:string; workerSession:string; bundle:any; tenant:string; context:any; request:any }
const state=(env:WebEnv)=>new Store(env.STATE,env.AGENTCODE_STATE_KEY,'latest');
async function getSession(env:WebEnv,id:string):Promise<Session> {
  const saved=await state(env).registration(id);
  const request=saved.value.request;
  return {id,workerSession:saved.session,tenant:saved.tenant,bundle:request.bundle,context:request.context,request};
}
async function snapshot(env:WebEnv,session:Session):Promise<SessionSnapshot> {
  const s=await state(env).load(session.tenant,session.workerSession);
  return {id:session.id,workerSession:session.workerSession,bundle:describeBundle(session.bundle),...sessionView(s)};
}
const localCel = {
  precompile: (source: string, id?: string) => Promise.resolve(precompileCel(source, id)),
  evaluate: (source: string, context: Record<string, unknown>) => Promise.resolve(evaluateCel(source, context)),
};
const json = (body: any, status = 200) => Response.json(body, { status });
const failure = (e: any, status = 500) => json({ error: e instanceof Error ? e.message : String(e) }, status);
const errorStatus=(message:string)=>message.includes('NOT_FOUND')||message.startsWith('SOURCE_NOT_BUNDLED')?404:message.includes('EXPIRED')?410:/BUSY|STALE|MISMATCH|AWAITING|ENDED/.test(message)?409:/REQUIRED|INVALID|TOO_LARGE|REJECTED/.test(message)?400:500;
async function retryBackend<T>(operation:()=>Promise<T>,safeToRepeat=true):Promise<T> {
  for(let attempt=0;;attempt++) {
    try{return await operation();}
    catch(error) {
      const message=error instanceof Error?error.message:String(error);
      const retryable=errorStatus(message)===500||message==='SESSION_BUSY'||message==='STATE_VERSION_CONFLICT';
      if(!safeToRepeat||!retryable||attempt===2)throw error;
      await new Promise(resolve=>setTimeout(resolve,attempt===0?250:1000));
    }
  }
}

function simEnv(env: WebEnv) {
  return {
    ...env, CEL: localCel, CEL_ENGINE_VERSION, HARNESS_SECRET: '', SIMULATION_LOCAL: env.SIMULATION_LOCAL,
    STATE_ENCRYPTION_KEY: env.AGENTCODE_STATE_KEY, CONNECTED_CONFIG: 'null', LIVE_CONNECTION_SECRET: '',
  };
}
async function cmd(env: WebEnv, name: string, input: any) {
  // Session creation has no idempotency key yet; resumed commands do.
  const safeToRepeat = name !== 'run' || Boolean(input.resume);
  return retryBackend(() => executeCommand('/' + name, input, simEnv(env)), safeToRepeat);
}

function sourceMetadata(found:(typeof SOURCES)[number]) {
  const metadata=Object.fromEntries(Object.entries(FILES).filter(([path])=>path===found.file||path.startsWith(found.root+'/')));
  const localNames=new Set(Object.keys(metadata).map(path=>path.split('/').at(-1)));
  for(const [path,content] of Object.entries(PROMPT_FILES[found.id.split('/')[0]]??{}))if(!localNames.has(path.split('/').at(-1)))metadata[found.root+'/_promptTemplates/'+path]=content;
  return metadata;
}
const parseOptions={sourcePreference:'auto',decodeBase64:true,warningsAsErrors:false};
async function describeSource(env:WebEnv,found:(typeof SOURCES)[number],policy:any,actionMode?:string) {
  return cmd(env,'describe-source',{source:found.file,metadataRoot:found.root,metadata:sourceMetadata(found),policy,parseOptions,...(actionMode?{actionMode}:{})});
}
function linkedContext(variables:Record<string,any>,supplied:unknown) {
  assert(supplied===undefined||supplied!==null&&typeof supplied==='object'&&!Array.isArray(supplied),'LINKED_CONTEXT_INVALID');
  const definitions=Object.entries(variables).filter(([,variable])=>variable.kind==='linked');
  const sources=new Set(definitions.map(([name,variable])=>variable.linkedTo||name));
  const values=(supplied??{}) as Record<string,unknown>;
  assert(Object.keys(values).every(name=>sources.has(name)),'LINKED_CONTEXT_UNKNOWN');
  const parsed:Record<string,unknown>={};
  for(const [name,variable] of definitions) {
    const source=variable.linkedTo||name;
    if(!Object.hasOwn(values,source)) {
      if(variable.default!==undefined)parsed[source]=variable.default;
      else throw new Error('LINKED_BINDING_OR_DEFAULT_INVALID:'+name);
      continue;
    }
    const value=values[source];
    if(value===null){parsed[source]=null;continue;}
    if(typeof value!=='string'){parsed[source]=value;continue;}
    if(variable.type==='boolean') {
      assert(value==='true'||value==='false','LINKED_CONTEXT_INVALID:'+name);
      parsed[source]=value==='true';
    } else if(['number','integer','money','basis-points'].includes(variable.type)) {
      const number=Number(value);assert(Number.isFinite(number),'LINKED_CONTEXT_INVALID:'+name);parsed[source]=number;
    } else if(variable.type==='object'||variable.type.startsWith('list')) {
      try{parsed[source]=JSON.parse(value);}catch{throw new Error('LINKED_CONTEXT_INVALID:'+name);}
    } else parsed[source]=value;
  }
  return parsed;
}

async function createSession(env: WebEnv, input: any) {
  const t0 = Date.now(), id = crypto.randomUUID();
  const found = SOURCES.find(s => s.id === String(input?.source ?? ''));
  if (!found) throw new Error('SOURCE_NOT_BUNDLED: ' + String(input?.source ?? '') + ' (run web:corpora to refresh)');
  if (!/^[a-f0-9]{64}$/i.test(env.AGENTCODE_STATE_KEY ?? '')) throw new Error('AGENTCODE_STATE_KEY_REQUIRED_32_BYTE_HEX: configure agentcode/.dev.vars');
  const metadata=sourceMetadata(found);
  let policy = found.policy ? structuredClone(found.policy) : undefined;
  const actionMode = input?.actionMode ?? (policy ? (policy.actionMode === 'console' ? 'console' : 'live') : 'auto');
  if (!['auto', 'console', 'live'].includes(actionMode)) throw new Error('ACTION_MODE_INVALID');
  if (policy && (policy.executionMode !== 'local-live' || !['workers-ai', 'google'].includes(policy.provider?.kind) || policy.synthetic !== (policy.actionMode === 'console'))) throw new Error('LIVE_POLICY_REQUIRED');
  if (policy && (actionMode === 'console') !== (policy.actionMode === 'console')) throw new Error('ACTION_MODE_POLICY_MISMATCH');
  try {
    const description = await describeSource(env,found,policy,actionMode);
    if (!description.description) throw new Error('SOURCE_PARSE_REJECTED');
    console.log('[web] ' + id + ' describe-source ok ' + (Date.now() - t0) + 'ms');
    policy ??= description.policy;
    if (!policy) throw new Error((description.policyError ?? 'EXPLICIT_POLICY_REQUIRED') + ': source has no bundled policy');
    policy.budgets = { ...policy.budgets, phaseTimeoutMs: policy.budgets?.phaseTimeoutMs ?? 180000 };
    policy.provider = { ...policy.provider, kind: 'google', model: GEMINI_3_5_FLASH_LITE_MODEL };
    const tenant = String(input?.tenant ?? 'web');
    if (!tenant) throw new Error('TENANT_REQUIRED');
    const context = {
      mode: 'local-live',
      subject: String(input?.subject ?? 'web-tester'),
      channel: String(input?.channel ?? 'web'),
      timeZone: validateTimeZone(String(input?.timeZone ?? 'UTC')),
      initialVariables: {} as Record<string, any>, linked: linkedContext(description.description.variables,input?.linked), promptContext: {} as Record<string, any>,
    };
    if (!context.subject || !context.channel) throw new Error('SUBJECT_AND_CHANNEL_REQUIRED');
    const compiled = await cmd(env, 'compile', { source: found.file, metadataRoot: found.root, metadata, policy, parseOptions: { sourcePreference: 'auto', decodeBase64: true, warningsAsErrors: false } });
    if (!compiled.bundle) throw new Error('COMPILATION_REJECTED: ' + JSON.stringify(compiled.diagnostics?.filter((d: any) => d.severity === 'error') ?? []));
    console.log('[web] ' + id + ' compile ok ' + (Date.now() - t0) + 'ms');
    const bundle = compiled.bundle;
    if (bundle.parsedSource.planner) {
      const variables = Object.fromEntries(Object.entries<any>(policy.variables).map(([n, v]) => [n, v.kind === 'linked' ? context.linked[v.linkedTo ?? n] : context.initialVariables[n] ?? v.default]));
      await cmd(env, 'prompt-preview', { bundle, timeZone: context.timeZone, variables });
    }
    const request = { bundle, tenant, context, responseMode:'turn', actions: { mode: 'local-live', ...(policy.actionMode === 'console' ? { actionMode: 'console' } : {}) } };
    const result = await cmd(env, 'run', { ...request, resume: undefined, messages: [], ...(input?.mockWait === true ? { mockWait: true } : {}) });
    if (result.summary.outcome === 'FAILED') throw new Error('SESSION_INIT_FAILED');
    console.log('[web] ' + id + ' session-init ok ' + (Date.now() - t0) + 'ms');
    const turn = result.initTurn, thinking = formatThinking(turn, bundle.policy, { verbose: true });
    const session:Session={id,bundle,tenant,context,request,workerSession:result.sessionId};
    await state(env).register(id,tenant,result.sessionId,{request});
    return {...await snapshot(env,session),turn,thinking};
  } catch (e) { console.log('[web] ' + id + ' create FAILED ' + (e instanceof Error ? e.message : String(e))); throw e; }
}
const describeBundle = (bundle: any) => ({ source: bundle.source, actions: Object.keys(bundle.policy.actions), subagents: (bundle.policy.subagents ?? []).map((s: any) => s.id), topics: (bundle.policy.topics ?? []).map((t: any) => t.id), actionMode: bundle.policy.actionMode, provider: bundle.policy.provider });
async function update(env:WebEnv,session:Session,result:any):Promise<SessionUpdate> {
  const turn=result.turns?.at(-1)??result.initTurn;
  const {turns,initTurn,sessionId,...view}=result;
  return {id:session.id,workerSession:session.workerSession,bundle:describeBundle(session.bundle),...view,...(turn?{turn,thinking:formatThinking(turn,session.bundle.policy,{verbose:true})}:{})};
}
async function body(request:Request) {
  assert(request.headers.get('content-type')?.includes('application/json'),'CONTENT_TYPE_INVALID');
  let value:any;try {value=JSON.parse(await readBounded(request,128*1024));}catch {throw new Error('REQUEST_BODY_INVALID');}
  assert(value && typeof value==='object' && !Array.isArray(value),'REQUEST_BODY_INVALID');return value;
}
const download=(name:string,value:unknown)=>new Response(JSON.stringify(value,null,2),{headers:{'Content-Type':'application/json','Content-Disposition':'attachment; filename="'+name+'"'}});

export default {
  async fetch(request:Request,env:WebEnv):Promise<Response> {
    const url=new URL(request.url),path=url.pathname;
    if(env.SIMULATION_LOCAL!=='true' || !['localhost','127.0.0.1','[::1]'].includes(url.hostname))return failure(new Error('FORBIDDEN'),403);
    const origin=request.headers.get('origin');
    if(origin && origin!==url.origin)return failure(new Error('FORBIDDEN_ORIGIN'),403);
    try {
      if(path==='/api/sources' && request.method==='GET')return json({sources:SOURCES.map(s=>s.id)});
      if(path==='/api/source-setup' && request.method==='GET') {
        const id=url.searchParams.get('source')??'',found=SOURCES.find(s=>s.id===id);
        if(!found)return failure(new Error('SOURCE_NOT_BUNDLED:'+id),404);
        const actionMode=url.searchParams.get('actionMode')??'auto';
        assert(['auto','console','live'].includes(actionMode),'ACTION_MODE_INVALID');
        const result=await describeSource(env,found,found.policy?structuredClone(found.policy):undefined,actionMode);
        if(!result.description)throw new Error('SOURCE_PARSE_REJECTED');
        const linkedVariables=Object.entries<any>(result.description.variables).filter(([,variable])=>variable.kind==='linked').map(([name,variable])=>({name,linkedTo:variable.linkedTo||name,type:variable.type,description:variable.description??'',hasDefault:variable.default!==undefined}));
        return json({source:id,format:result.description.format,policyError:result.policyError,hasBundledPolicy:!!found.policy,preferredActionMode:found.policy?.actionMode??(result.description.format==='legacyxml'?'console':'auto'),linkedVariables,actionNames:Object.keys(result.description.actions)});
      }
      if(path==='/api/sessions' && request.method==='POST')return json(await createSession(env,await body(request)));
      const match=path.match(/^\/api\/sessions\/([0-9a-f-]{36})(?:\/(messages|turns|inspect|report|bundle|continuations))?$/);
      if(match) {
        const session=await getSession(env,match[1]),action=match[2];
        if(request.method==='DELETE' && !action){await state(env).unregister(session.id);return json({closed:session.id});}
        if(request.method==='GET' && !action)return json(await snapshot(env,session));
        if(request.method==='GET' && (action==='turns'||action==='report')) {
          const after=action==='report'?-1:Number(url.searchParams.get('after')??-1);
          const result=await cmd(env,'turns',{tenant:session.tenant,resume:session.workerSession,after});
          if(action==='report')return download('full-turns.json',result.turns);
          return json({...await snapshot(env,session),...result,turns:result.turns.map((turn:any)=>({turn,thinking:formatThinking(turn,session.bundle.policy,{verbose:true})}))});
        }
        if(request.method==='GET' && action==='bundle')return download('bundle.json',session.bundle);
        if(request.method==='GET' && action==='inspect')return json(await cmd(env,'inspect',{tenant:session.tenant,sessionId:session.workerSession}));
        if(request.method==='POST' && action==='messages') {
          const input=await body(request);
          assert(typeof input.text==='string' && input.text.trim() && new TextEncoder().encode(input.text).length<=16384,'MESSAGE_TEXT_INVALID');
          const id=input.id??crypto.randomUUID();assert(typeof id==='string' && id.length>0 && id.length<=256,'MESSAGE_ID_INVALID');
          if(input.retryOf!==undefined)assert(typeof input.retryOf==='string' && input.retryOf.length>0 && input.retryOf.length<=256,'RETRY_MESSAGE_ID_INVALID');
          return json(await update(env,session,await cmd(env,'run',{...session.request,resume:session.workerSession,messages:[{id,text:input.text,...(input.retryOf!==undefined?{retryOf:input.retryOf}:{})}]})));
        }
        if(request.method==='POST' && action==='continuations') {
          const input=await body(request);
          assert(Object.keys(input).every(key=>key==='pendingId'||key==='output'),'CONTINUATION_INPUT_INVALID');
          assert(typeof input.pendingId==='string' && input.pendingId.length>0,'CONTINUATION_REQUIRED');
          return json(await update(env,session,await cmd(env,'continue',{...session.request,resume:session.workerSession,pendingId:input.pendingId,...(Object.hasOwn(input,'output')?{output:input.output}:{})})));
        }
        if(request.method==='PATCH' && !action) {
          const input=await body(request);
          assert(Object.keys(input).every(key=>key==='mockWait'||key==='allowExtraOutputKeys'),'SESSION_PATCH_INVALID');
          const result=await cmd(env,'configure',{tenant:session.tenant,resume:session.workerSession,bundle:session.bundle,responseMode:'turn',...input});
          return json(await update(env,session,result));
        }
        return failure(new Error('METHOD_NOT_ALLOWED'),405);
      }
      if(path.startsWith('/api/'))return failure(new Error('NOT_FOUND'),404);
      const asset=await env.ASSETS.fetch(request);
      return asset.status!==404||!request.headers.get('accept')?.includes('text/html')?asset:env.ASSETS.fetch(new Request(new URL('/index.html',request.url),request));
    } catch(error){const message=error instanceof Error?error.message:String(error);return failure(error,errorStatus(message));}
  },
} satisfies ExportedHandler<WebEnv>;
