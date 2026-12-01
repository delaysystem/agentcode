import { defaultIntegrations, fastDobNet, fastNerModel, fastNerOutputTruncated, fastNerRawString, fastStreetNet, integrationSettings, isJunkFastNerEntity, mergeFastNerSpans, parseFastNerEntities, TRUST_FAST_NER_MAX_TOKENS, TRUST_FAST_NER_PROMPT } from '../cli/integrations.ts';
import { compareNerSpans, localSemanticNer } from '../cli/local-ner.ts';
import { groundFastNerEntities } from '../cli/ner-span-cache.ts';
import { normalizeOrgId, parseSfAuthSelector, sfSnapshotSource, signedAuthBinding, type SfAuthBinding, type SfAgentSummary } from '../cli/sf-auth.ts';
// Agent web tester worker. Same engine as the CLI tester (simulator commands
// run in-process, CEL runs in-process, corpora are bundled at build time).
// Local dev only: encrypted sessions and registrations persist in local D1.
//   bun run web:corpora && bun run web:build && bun run web
import { Store, sessionView } from '../cli/store.ts';
import { assert, bundleCacheKey, hash, IR_VERSION } from '../cli/common.ts';
import { readBounded } from '../cli/prompts.ts';
import type { SessionSnapshot, SessionUpdate } from './contracts.ts';
import { executeCommand } from '../cli/commands.ts';
import { GEMINI_3_5_FLASH_LITE_MODEL } from '../cli/providers.ts';
import { validateTimeZone } from '../cli/time-context.ts';
import { evaluateCel, precompileCel } from '../../n-cel/src/index.ts';
import { CEL_ENGINE_VERSION, PROMPT_FILES, SOURCES, FILES } from './corpora.gen.ts';
import { backendRetryDelayMs, errorStatus } from './error-status.ts';

type WebEnv = Omit<Env,'LAYA'|'TRUST_LAYER'|'SF_AUTH'> & import('../cli/integrations.ts').IntegrationBindings & { WEB_STAGING_UNLOCK_KEY?: string; WEB_DEBUG_LOGS?: string; TRUST_ACCESS_EDGE?: string }
  & import('../cli/sf-auth.ts').SfAuthBindings & { SF_AUTH_CALLER_KEY?: string; SF_AUTH_SNAPSHOT_CALLER_KEY?: string }
  & import('../cli/searcher.ts').SearcherBindings & { SEARCHER_CALLER_KEY?: string };

/** Routine web lifecycle logs are debug-gated: the tester emits several per
 * session, and every line is a persisted (billed) log event. Set
 * WEB_DEBUG_LOGS=1 to re-enable. Failures stay always-on. */
function wlog(env: WebEnv, msg: string): void {
  if (env.WEB_DEBUG_LOGS === "1") console.log(msg);
}

interface Session { id:string; workerSession:string; bundle:any; tenant:string; context:any; request:any }
const state=(env:WebEnv)=>new Store(env.STATE,env.AGENTCODE_STATE_KEY,'latest');
async function getSession(env:WebEnv,id:string):Promise<Session> {
  const saved=await state(env).registration(id);
  const request=saved.value.request;
  return {id,workerSession:saved.session,tenant:saved.tenant,bundle:request.bundle,context:request.context,request};
}
async function snapshot(env:WebEnv,session:Session):Promise<SessionSnapshot> {
  const s=await state(env).load(session.tenant,session.workerSession);
  return {id:session.id,workerSession:session.workerSession,bundle:describeBundle(session.bundle),...sessionView(s,session.bundle)};
}
const localCel = {
  precompile: (source: string, id?: string) => Promise.resolve(precompileCel(source, id)),
  evaluate: (source: string, context: Record<string, unknown>) => Promise.resolve(evaluateCel(source, context)),
};
const json = (body: any, status = 200) => Response.json(body, { status });
// Structured debug details ride on the thrown error (same isolate) so the
// catch-all can return them: { error, requestId?, diagnostics?, ... }.
const detailed = (message: string, details: Record<string, unknown>) => {
  const error = new Error(message) as Error & { details: Record<string, unknown> };
  error.details = details;
  return error;
};
const failure = (e: any, status = 500) => {
  const details = e instanceof Error ? (e as Error & { details?: unknown }).details : undefined;
  const error = e instanceof Error ? e.message : String(e);
  return json(details && typeof details === 'object' ? { error, ...(details as Record<string, unknown>) } : { error }, status);
};
export { errorStatus };
async function retryBackend<T>(operation:()=>Promise<T>,safeToRepeat=true):Promise<T> {
  for(let attempt=0;;attempt++) {
    try{return await operation();}
    catch(error) {
      const message=error instanceof Error?error.message:String(error);
      const retryable=errorStatus(message)===500||message==='SESSION_BUSY'||message==='STATE_VERSION_CONFLICT';
      if(!safeToRepeat||!retryable||attempt===2)throw error;
      await new Promise(resolve=>setTimeout(resolve,backendRetryDelayMs(attempt)));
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

function sfApi(env:WebEnv) {
  const key = env.SF_AUTH_SNAPSHOT_CALLER_KEY ?? env.SF_AUTH_CALLER_KEY;
  if (!env.SF_AUTH || typeof key !== 'string' || key.length < 32) throw new Error('SF_AUTH_NOT_CONFIGURED');
  return signedAuthBinding(env.SF_AUTH, key);
}
// Maps sf-auth failures onto this worker's status-code conventions (see errorStatus).
function sfWebError(error:unknown):never {
  const message = error instanceof Error ? error.message : String(error);
  if (/^(SF_|TENANT_)/.test(message)) throw error;
  if (message.includes('agent_snapshot_not_found')) throw new Error('SF_AGENT_NOT_FOUND');
  if (message.includes('invalid_agent_name') || message.includes('rpc_org_not_configured') ||
      message.includes('sf_auth_selector_invalid') || message.includes('sf_auth_agent_invalid')) throw new Error('SF_AUTH_SELECTOR_INVALID');
  if (message.includes('agent_snapshot_too_large')) throw new Error('SF_AGENT_TOO_LARGE');
  if (message.includes('rpc_unauthorized') || message.includes('rpc_caller_key')) throw new Error('SF_AUTH_MISCONFIGURED');
  if (message.includes('SF_AUTH_RPC_TIMEOUT')) throw new Error('SF_AUTH_TIMEOUT');
  if (message.includes('sf_snapshot_') || message.includes('agent_snapshot_integrity_failed')) throw new Error('SF_SNAPSHOT_UPSTREAM_FAILED');
  throw new Error('SF_AUTH_UPSTREAM_FAILED');
}
async function listSfAgents(env:WebEnv,team:string,org:unknown):Promise<SfAgentSummary[]> {
  if (!team) throw new Error('TENANT_REQUIRED');
  try {
    const { org: checked } = parseSfAuthSelector({ org });
    return await sfApi(env).listAgentSnapshots({ teamId: team, orgId: checked });
  } catch (error) { sfWebError(error); }
}
/** Teams owning one org, for the sandbox tenant picker. The org is
 * normalized (15→18 char) before the signed lookup, like every snapshot
 * selector, so a pasted short id still resolves. */
async function listSfOrgTeams(env:WebEnv,org:unknown):Promise<{ org:string; teams:string[] }> {
  try {
    const checked = normalizeOrgId(org);
    return { org: checked, teams: await sfApi(env).listOrgTeams(checked) };
  } catch (error) { sfWebError(error); }
}
function sourceMetadata(found:(typeof SOURCES)[number]) {
  const metadata=Object.fromEntries(Object.entries(FILES).filter(([path])=>path===found.file||path.startsWith(found.root+'/')));
  const localNames=new Set(Object.keys(metadata).map(path=>path.split('/').at(-1)));
  for(const [path,content] of Object.entries(PROMPT_FILES[found.id.split('/')[0]]??{}))if(!localNames.has(path.split('/').at(-1)))metadata[found.root+'/_promptTemplates/'+path]=content;
  return metadata;
}
const parseOptions={sourcePreference:'auto',decodeBase64:true,warningsAsErrors:false};
async function describeSource(env:WebEnv,found:(typeof SOURCES)[number],policy:any,actionMode?:string,injected?:Record<string,string>,excludedReferences?:string[]) {
  return cmd(env,'describe-source',{source:found.file,metadataRoot:found.root,metadata:injected??sourceMetadata(found),policy,parseOptions:{...parseOptions,...(excludedReferences?.length?{excludedReferences}:{})},...(actionMode?{actionMode}:{})});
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

const WEB_BUNDLE_MEM_CACHE = new Map<string, { bundle: string; description: string; policy: string }>();
const WEB_BUNDLE_MEM_CACHE_MAX = 32;

function webBundleEdgeCache(): Cache | null {
  return typeof caches !== 'undefined' && (caches as unknown as { default?: Cache }).default
    ? (caches as unknown as { default: Cache }).default
    : null;
}

function webBundleCacheRequest(id: string): Request {
  return new Request(`https://bundle-cache.internal/${encodeURIComponent(id)}`);
}

function setWebBundleMemCache(key: string, entry: { bundle: string; description: string; policy: string }) {
  if (!WEB_BUNDLE_MEM_CACHE.has(key) && WEB_BUNDLE_MEM_CACHE.size >= WEB_BUNDLE_MEM_CACHE_MAX) {
    const oldest = WEB_BUNDLE_MEM_CACHE.keys().next().value;
    if (oldest !== undefined) WEB_BUNDLE_MEM_CACHE.delete(oldest);
  }
  WEB_BUNDLE_MEM_CACHE.set(key, entry);
}

async function putWebBundleEdgeCache(key: string, entry: { bundle: string; description: string; policy: string }) {
  const edge = webBundleEdgeCache();
  if (!edge) return;
  await edge.put(
    webBundleCacheRequest(key),
    new Response(JSON.stringify(entry), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600, immutable' },
    })
  ).catch(() => undefined);
}

/** Version-pinned compiled-bundle cache (see gateway_bundles). Reads and
 * writes fail soft: a missing table or corrupt row just means recompile. */
async function readWebBundleCache(env:WebEnv,key:string):Promise<{bundle:any;description:any;policy:any}|null> {
  try {
    const memHit = WEB_BUNDLE_MEM_CACHE.get(key);
    if (memHit) {
      const bundle = JSON.parse(memHit.bundle), description = JSON.parse(memHit.description), policy = JSON.parse(memHit.policy);
      if (bundle && description && policy) return { bundle, description, policy };
    }
    const edge = webBundleEdgeCache();
    if (edge) {
      const edgeRes = await edge.match(webBundleCacheRequest(key)).catch(() => undefined);
      if (edgeRes) {
        const edgeHit = await edgeRes.json<{bundle:string;description:string;policy:string}>().catch(() => null);
        if (edgeHit?.bundle && edgeHit?.description && edgeHit?.policy) {
          const bundle = JSON.parse(edgeHit.bundle), description = JSON.parse(edgeHit.description), policy = JSON.parse(edgeHit.policy);
          if (bundle && description && policy) {
            setWebBundleMemCache(key, edgeHit);
            return { bundle, description, policy };
          }
        }
      }
    }
    const row = await env.STATE.prepare('SELECT bundle, description, policy FROM web_bundles WHERE cache_key = ?').bind(key)
      .first<{bundle:string;description:string;policy:string}>();
    if (!row) return null;
    const bundle = JSON.parse(row.bundle), description = JSON.parse(row.description), policy = JSON.parse(row.policy);
    if (!bundle || !description || !policy) return null;
    setWebBundleMemCache(key, row);
    await putWebBundleEdgeCache(key, row);
    return { bundle, description, policy };
  } catch { return null; }
}
async function writeWebBundleCache(env:WebEnv,id:string,key:string,sourceId:string,bundle:any,description:any,policy:any) {
  try {
    const bundleJson = JSON.stringify(bundle), descriptionJson = JSON.stringify(description), policyJson = JSON.stringify(policy);
    await env.STATE.prepare('INSERT OR REPLACE INTO web_bundles(cache_key, source_id, bundle_hash, bundle, description, policy, updated) VALUES(?,?,?,?,?,?,?)')
      .bind(key, sourceId, String(bundle?.bundleHash ?? ''), bundleJson, descriptionJson, policyJson, Date.now()).run();
    const entry = { bundle: bundleJson, description: descriptionJson, policy: policyJson };
    setWebBundleMemCache(key, entry);
    await putWebBundleEdgeCache(key, entry);
  } catch (e) { wlog(env, '[web] ' + id + ' bundle-cache write skipped ' + (e instanceof Error ? e.message : String(e))); }
}

async function createSession(env: WebEnv, input: any) {
  const t0 = Date.now(), id = crypto.randomUUID();
  const tenant = String(input?.tenant ?? 'web');
  if (!tenant) throw new Error('TENANT_REQUIRED');
  const sourceId = String(input?.source ?? '');
  let found:(typeof SOURCES)[number];
  let metadata:Record<string,string>;
  let snapshotFiles:string[]|undefined;
  let excludedReferences:string[]|undefined;
  let contentHash:string;
  if (input?.sfAuth != null) {
    if (sourceId) throw new Error('SF_AUTH_SOURCE_INVALID');
    try {
      const { org, agent } = parseSfAuthSelector(input.sfAuth);
      if (!agent) throw new Error('SF_AGENT_REQUIRED');
      const snapshot = await sfApi(env).getAgentSnapshot({ teamId: tenant, orgId: org }, agent);
      const built = sfSnapshotSource(snapshot, org);
      found = built.source; metadata = built.metadata; excludedReferences = built.excludedReferences; contentHash = snapshot.sha;
      snapshotFiles = Object.keys(metadata).sort();
      wlog(env, '[web] ' + id + ' sf-snapshot ' + agent + '@' + org + ' files=' + snapshotFiles.length + ' sha=' + snapshot.sha.slice(0, 12) + ' entry=' + found.file);
    } catch (error) { sfWebError(error); }
  } else {
    const local = SOURCES.find(s => s.id === sourceId);
    if (!local) throw new Error('SOURCE_NOT_BUNDLED: ' + sourceId + ' (run web:corpora to refresh)');
    found = local; metadata = sourceMetadata(local);
    contentHash = hash(Object.entries(metadata).sort(([a],[b]) => a < b ? -1 : 1));
  }
  if (!/^[a-f0-9]{64}$/i.test(env.AGENTCODE_STATE_KEY ?? '')) throw new Error('AGENTCODE_STATE_KEY_REQUIRED_32_BYTE_HEX: configure agentcode/.dev.vars');
  let policy = found.policy ? structuredClone(found.policy) : undefined;
  const actionMode = input?.actionMode ?? (policy ? (policy.actionMode === 'console' ? 'console' : policy.actionMode === 'real' ? 'real' : 'live') : 'auto');
  if (!['auto', 'console', 'live', 'real'].includes(actionMode)) throw new Error('ACTION_MODE_INVALID');
  if (policy && (policy.executionMode !== 'local-live' || !['workers-ai', 'google'].includes(policy.provider?.kind) || policy.synthetic !== (policy.actionMode === 'console'))) throw new Error('LIVE_POLICY_REQUIRED');
  if (policy && (actionMode === 'console') !== (policy.actionMode === 'console')) throw new Error('ACTION_MODE_POLICY_MISMATCH');
  if (policy && (actionMode === 'real') !== (policy.actionMode === 'real')) throw new Error('ACTION_MODE_POLICY_MISMATCH');
  const cacheKey = bundleCacheKey({ scope: 'web-v1', source: found.id, content: contentHash, actionMode, celEngine: CEL_ENGINE_VERSION, irVersion: IR_VERSION });
  try {
    let agentDescription: any = null;
    let bundle: any = null;
    const cached = await readWebBundleCache(env, cacheKey);
    if (cached) {
      bundle = cached.bundle; agentDescription = cached.description; policy = cached.policy;
      wlog(env, '[web] ' + id + ' bundle-cache hit ' + (Date.now() - t0) + 'ms');
    } else {
      const description = await describeSource(env,found,policy,actionMode,metadata,excludedReferences);
      if (!description.description) throw detailed('SOURCE_PARSE_REJECTED', { requestId: id, source: found.file, diagnostics: description.diagnostics ?? [], ...(snapshotFiles ? { snapshotFiles } : {}) });
      wlog(env, '[web] ' + id + ' describe-source ok ' + (Date.now() - t0) + 'ms');
      policy ??= description.policy;
      if (!policy) throw new Error((description.policyError ?? 'EXPLICIT_POLICY_REQUIRED') + ': source has no bundled policy');
      policy.budgets = { ...policy.budgets, phaseTimeoutMs: policy.budgets?.phaseTimeoutMs ?? 180000 };
      policy.provider = { ...policy.provider, kind: 'google', model: GEMINI_3_5_FLASH_LITE_MODEL };
      const compiled = await cmd(env, 'compile', { source: found.file, metadataRoot: found.root, metadata, policy, parseOptions: { sourcePreference: 'auto', decodeBase64: true, warningsAsErrors: false, ...(excludedReferences?.length ? { excludedReferences } : {}) } });
      if (!compiled.bundle) throw detailed('COMPILATION_REJECTED: ' + JSON.stringify(compiled.diagnostics?.filter((d: any) => d.severity === 'error') ?? []), { requestId: id, source: found.file, diagnostics: compiled.diagnostics?.filter((d: any) => d.severity === 'error') ?? [], ...(snapshotFiles ? { snapshotFiles } : {}) });
      wlog(env, '[web] ' + id + ' compile ok ' + (Date.now() - t0) + 'ms');
      bundle = compiled.bundle; agentDescription = description.description;
      await writeWebBundleCache(env, id, cacheKey, found.id, bundle, agentDescription, policy);
    }
    if (!bundle || !agentDescription || !policy) throw new Error('BUNDLE_CACHE_INVALID');
    const context = {
      mode: 'local-live',
      subject: String(input?.subject ?? 'web-tester'),
      // Salesforce adapter disabled: actorId: String(input?.subject ?? 'web-tester'),
      channel: String(input?.channel ?? 'web'),
      timeZone: validateTimeZone(String(input?.timeZone ?? 'UTC')),
      initialVariables: {} as Record<string, any>, linked: linkedContext(agentDescription.variables,input?.linked), promptContext: {} as Record<string, any>,
    };
    if (bundle.policy.actionMode === 'real') {
      const sfAuthOrg = input?.sfAuth != null ? parseSfAuthSelector(input.sfAuth).org : undefined;
      let explicitOrg: string | undefined;
      try { explicitOrg = input?.sfOrg !== undefined ? normalizeOrgId(input.sfOrg) : undefined; }
      catch { throw new Error('SF_ORG_INVALID'); }
      if (sfAuthOrg !== undefined && explicitOrg !== undefined && sfAuthOrg !== explicitOrg) throw new Error('SF_ORG_CONFLICT');
      if (sfAuthOrg === undefined && explicitOrg === undefined) throw new Error('SF_ORG_REQUIRED_FOR_REAL_MODE');
      (context as any).sfOrg = sfAuthOrg ?? explicitOrg;
    }
    if (!context.subject || !context.channel) throw new Error('SUBJECT_AND_CHANNEL_REQUIRED');
    if (bundle.parsedSource.planner) {
      const variables = Object.fromEntries(Object.entries<any>(policy.variables).map(([n, v]) => [n, v.kind === 'linked' ? context.linked[v.linkedTo ?? n] : context.initialVariables[n] ?? v.default]));
      await cmd(env, 'prompt-preview', { bundle, timeZone: context.timeZone, variables });
    }
    const request = { bundle, tenant, context, integrations:integrationSettings(input?.integrations??{},{...defaultIntegrations,routingRules:bundle.policy.handoffRoutingRules??''}),responseMode:'turn', actions: { mode: 'local-live', ...(policy.actionMode === 'console' ? { actionMode: 'console' } : policy.actionMode === 'real' ? { actionMode: 'real' } : {}) } };
    const result = await cmd(env, 'run', { ...request, resume: undefined, messages: [], ...(input?.mockWait === true ? { mockWait: true } : {}) });
    if (result.summary.outcome === 'FAILED') throw new Error('SESSION_INIT_FAILED');
    wlog(env, '[web] ' + id + ' session-init ok ' + (Date.now() - t0) + 'ms');
    const turn = result.initTurn;
    const session:Session={id,bundle,tenant,context,request,workerSession:result.sessionId};
    await state(env).register(id,tenant,result.sessionId,{request});
    return {...await snapshot(env,session),turn};
  } catch (e) {
    console.log('[web] ' + id + ' create FAILED ' + (e instanceof Error ? e.message : String(e)) + (snapshotFiles ? ' snapshotFiles=[' + snapshotFiles.join(',') + ']' : ''));
    if (e instanceof Error && (e as Error & { details?: unknown }).details === undefined) {
      (e as Error & { details?: unknown }).details = { requestId: id };
    }
    throw e;
  }
}
const describeBundle = (bundle: any) => ({ source: bundle.source, actions: Object.keys(bundle.policy.actions), subagents: (bundle.policy.subagents ?? []).map((s: any) => s.id), topics: (bundle.policy.topics ?? []).map((t: any) => t.id), actionMode: bundle.policy.actionMode, provider: bundle.policy.provider });
async function update(env:WebEnv,session:Session,result:any):Promise<SessionUpdate> {
  const turn=result.turns?.at(-1)??result.initTurn;
  const {turns,initTurn,sessionId,...view}=result;
  return {id:session.id,workerSession:session.workerSession,bundle:describeBundle(session.bundle),...view,...(turn?{turn}:{})};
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
    const stagingKey=env.WEB_STAGING_UNLOCK_KEY ?? '',supplied=request.headers.get('x-web-staging-key') ?? '';
    let stagingUnlock=false;
    if(stagingKey.length>0 && supplied.length===stagingKey.length) {
      let diff=0;
      for(let i=0;i<stagingKey.length;i++)diff|=stagingKey.charCodeAt(i)^supplied.charCodeAt(i);
      stagingUnlock=diff===0;
    }
    // Sandbox sits behind a Zero Trust Access application (service-token-only
    // policy) that authenticates at the edge, so it skips the static-key
    // gate. Local dev and staging keep the gate below.
    const accessOnly = env.TRUST_ACCESS_EDGE === 'true';
    if(!accessOnly && (env.SIMULATION_LOCAL!=='true' || (!['localhost','127.0.0.1','[::1]'].includes(url.hostname) && !stagingUnlock)))return failure(new Error('FORBIDDEN'),403);
    const origin=request.headers.get('origin');
    if(origin && origin!==url.origin)return failure(new Error('FORBIDDEN_ORIGIN'),403);
    try {
      if(path==='/api/sources' && request.method==='GET')return json({sources:SOURCES.map(s=>s.id)});
      // Dev-only NER model bench (`NER_BENCH=1` in .dev.vars, never staging or
      // prod). Same prompt/temperature/max_tokens as the real fast path, but
      // AI Gateway caching is skipped so each sample is a true cold call.
      if(path==='/api/dev/ner-bench' && request.method==='POST') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        assert(env.AI,'AI_BINDING_REQUIRED');
        const input=await body(request);
        assert(Array.isArray(input.texts)&&input.texts.length>0&&input.texts.length<=40,'NER_BENCH_TEXTS_REQUIRED');
        assert(input.texts.every((text:unknown)=>typeof text==='string'&&text.length>0&&text.length<=4000),'NER_BENCH_TEXT_INVALID');
        const models=Array.isArray(input.models)&&input.models.length>0?input.models:[fastNerModel(env)];
        assert(models.every((model:unknown)=>typeof model==='string'&&(model.startsWith('@cf/')||model.startsWith('@hf/'))),'NER_BENCH_MODEL_INVALID');
        const reps=Number.isInteger(input.reps)?Math.min(Math.max(input.reps,1),5):2;
        const samples:any[]=[];
        for(const model of models as string[]){
          for(const text of input.texts as string[]){
            for(let rep=0;rep<reps;rep++){
              const started=Date.now();
              try {
                const raw=await (env.AI as any).run(model,{messages:[{role:'system',content:TRUST_FAST_NER_PROMPT},{role:'user',content:text}],temperature:0,max_tokens:TRUST_FAST_NER_MAX_TOKENS},{gateway:{id:env.CLOUDFLARE_AI_GATEWAY_ID??'default',skipCache:true}});
                const truncated=fastNerOutputTruncated(raw);
                const entities=truncated?[]:parseFastNerEntities(raw);
                const junk=entities.some(isJunkFastNerEntity);
                const spans=truncated||junk?[]:groundFastNerEntities(entities,text);
                samples.push({model,text,ms:Date.now()-started,entities:entities.length,truncated,junk,spans:spans.map(span=>({text:span.text,type:span.type})),outChars:fastNerRawString(raw).length});
              } catch(error) {
                samples.push({model,text,ms:Date.now()-started,error:error instanceof Error?error.message.slice(0,160):'ERROR'});
              }
            }
          }
        }
        return json({models,reps,samples});
      }
      // Dev-only counterpart for the in-Worker NER. Same sample shape as the
      // model bench so p50/recall can be compared in one stack. No AI call.
      if(path==='/api/dev/ner-bench-local' && request.method==='POST') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        const input=await body(request);
        assert(Array.isArray(input.texts)&&input.texts.length>0&&input.texts.length<=40,'NER_BENCH_TEXTS_REQUIRED');
        assert(input.texts.every((text:unknown)=>typeof text==='string'&&text.length>0&&text.length<=4000),'NER_BENCH_TEXT_INVALID');
        const reps=Number.isInteger(input.reps)?Math.min(Math.max(input.reps,1),5):2;
        const samples:any[]=[];
        for(const text of input.texts as string[]){
          const nets=[...fastStreetNet(text),...fastDobNet(text)];
          for(let rep=0;rep<reps;rep++){
            const started=Date.now();
            const result=localSemanticNer(text,nets);
            const spans=[...nets,...result.spans].map(span=>({text:text.slice(span.start,span.end),type:span.type}));
            samples.push({model:'local-ner/v1',text,ms:Date.now()-started,entities:spans.length,uncertain:result.uncertain,spans});
          }
        }
        return json({models:['local-ner/v1'],reps,samples});
      }
      // Dev-only: show the exact strings the NER leg scanned in real turns.
      if(path==='/api/dev/ner-context' && request.method==='GET') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        const { readNerContextSamples }=await import('../cli/integrations.ts');
        return json({samples:readNerContextSamples()});
      }
      // Dev-only in-Worker ONNX NER check. Loaded lazily so the 25 MB engine
      // never counts against the Worker's 1 s global-scope startup budget.
      if(path==='/api/dev/onnx-ner' && request.method==='POST') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        const { onnxNer, onnxNerInitMs, tokenizeForNer }=await import('../cli/onnx-ner.ts');
        const { localSemanticNer }=await import('../cli/local-ner.ts');
        const input=await body(request);
        const started=Date.now();
        // The deployed path always unions the deterministic nets with the
        // semantic layer; the gate must measure that combined span set.
        const combined=(text:string,r:{spans:{text:string;type:string;start:number;end:number}[]})=>{
          const nets=[...fastStreetNet(text),...fastDobNet(text)];
          // The deployed path also unions the local rule/DOB layer.
          const local=localSemanticNer(text,nets).spans;
          return mergeFastNerSpans([...nets,...local],r.spans,text);
        };
        if(Array.isArray(input.texts)) {
          const samples=input.texts.map((text:string)=>{const r=onnxNer(text);return {text,spans:combined(text,r),needsModel:r.needsModel,...(input.labels?{labels:r.labels,scores:r.scores}:{})};});
          return json({initMs:onnxNerInitMs(),inferMs:Date.now()-started,samples});
        }
        const text=typeof input.text==='string'?input.text:'My name is Alice Johnson and I work at Acme Corp in Seattle.';
        const result=onnxNer(text);
        return json({initMs:onnxNerInitMs(),initCount:result.initCount,inferMs:Date.now()-started,spans:combined(text,result),...(input.labels?{labels:result.labels,onnxSpans:result.spans,tokens:tokenizeForNer(text).map(t=>text.slice(t.start,t.end))}:{})});
      }
      // Dev-only ONNX-vs-Llama comparison. Returns counts only, never text.
      if(path==='/api/dev/onnx-shadow' && request.method==='POST') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        assert(env.AI,'AI_BINDING_REQUIRED');
        const { onnxNer }=await import('../cli/onnx-ner.ts');
        const input=await body(request);
        assert(Array.isArray(input.texts)&&input.texts.length>0&&input.texts.length<=40,'NER_BENCH_TEXTS_REQUIRED');
        const samples:any[]=[];
        for(const text of input.texts as string[]){
          const onnx=onnxNer(text);
          const nets=[...fastStreetNet(text),...fastDobNet(text)];
          const local=mergeFastNerSpans(nets,onnx.spans,text);
          const raw=await (env.AI as any).run(fastNerModel(env),{messages:[{role:'system',content:TRUST_FAST_NER_PROMPT},{role:'user',content:text}],temperature:0,max_tokens:TRUST_FAST_NER_MAX_TOKENS},{gateway:{id:env.CLOUDFLARE_AI_GATEWAY_ID??'default',skipCache:true}});
          const entities=fastNerOutputTruncated(raw)?[]:parseFastNerEntities(raw);
          const model=groundFastNerEntities(entities,text);
          const key=(span:{text:string;type:string})=>span.text+'\u0000'+span.type;
          const modelKeys=new Set(model.map(key)), localKeys=new Set(local.map(key));
          samples.push({
            chars:text.length,
            local:local.length,
            model:model.length,
            missing:[...modelKeys].filter(k=>!localKeys.has(k)).length,
            extra:[...localKeys].filter(k=>!modelKeys.has(k)).length,
            ...(input.debug?{missingKeys:[...modelKeys].filter(k=>!localKeys.has(k)),
              extraKeys:[...localKeys].filter(k=>!modelKeys.has(k))}:{}),
          });
        }
        return json({samples});
      }
      // Dev-only local-vs-model disagreement check. Response contains counts
      // only - no text, tenant, or channel data leaves the Worker.
      if(path==='/api/dev/ner-shadow' && request.method==='POST') {
        assert((env as any).NER_BENCH==='1','NOT_FOUND');
        assert(env.AI,'AI_BINDING_REQUIRED');
        const input=await body(request);
        assert(Array.isArray(input.texts)&&input.texts.length>0&&input.texts.length<=40,'NER_BENCH_TEXTS_REQUIRED');
        assert(input.texts.every((text:unknown)=>typeof text==='string'&&text.length>0&&text.length<=4000),'NER_BENCH_TEXT_INVALID');
        const samples:any[]=[];
        for(const text of input.texts as string[]){
          const nets=[...fastStreetNet(text),...fastDobNet(text)];
          const local=localSemanticNer(text,nets);
          const raw=await (env.AI as any).run(fastNerModel(env),{messages:[{role:'system',content:TRUST_FAST_NER_PROMPT},{role:'user',content:text}],temperature:0,max_tokens:TRUST_FAST_NER_MAX_TOKENS},{gateway:{id:env.CLOUDFLARE_AI_GATEWAY_ID??'default',skipCache:true}});
          const entities=fastNerOutputTruncated(raw)?[]:parseFastNerEntities(raw);
          const model=groundFastNerEntities(entities,text);
          samples.push({chars:text.length,uncertain:local.uncertain,...compareNerSpans([...nets,...local.spans],model)});
        }
        return json({samples});
      }
      if(path==='/api/sf-agents' && request.method==='GET')return json({agents:await listSfAgents(env,url.searchParams.get('team')??'',url.searchParams.get('org'))});
      if(path==='/api/sf-org-teams' && request.method==='GET')return json(await listSfOrgTeams(env,url.searchParams.get('org')));
      if(path==='/api/source-setup' && request.method==='GET') {
        const sfOrg=url.searchParams.get('sfOrg')??'',sfAgent=url.searchParams.get('sfAgent')??'',team=url.searchParams.get('team')??'';
        const actionMode=url.searchParams.get('actionMode')??'auto';
        assert(['auto','console','live','real'].includes(actionMode),'ACTION_MODE_INVALID');
        let id:string,found:(typeof SOURCES)[number],injected:Record<string,string>|undefined,policy:any;
        let setupSnapshotFiles:string[]|undefined,setupExcluded:string[]|undefined;
        if(sfOrg||sfAgent) {
          if(!team)throw new Error('TENANT_REQUIRED');
          try {
            const selector=parseSfAuthSelector({org:sfOrg||undefined,agent:sfAgent||undefined});
            if(!selector.agent)throw new Error('SF_AGENT_REQUIRED');
            const snapshot=await sfApi(env).getAgentSnapshot({teamId:team,orgId:selector.org},selector.agent);
            const built=sfSnapshotSource(snapshot,selector.org);
            found=built.source;injected=built.metadata;id=built.source.id;policy=null;setupExcluded=built.excludedReferences;
            setupSnapshotFiles=Object.keys(injected).sort();
            wlog(env, '[web] source-setup sf-snapshot '+selector.agent+'@'+selector.org+' files='+setupSnapshotFiles.length+' sha='+snapshot.sha.slice(0,12)+' entry='+found.file);
          } catch(error) { sfWebError(error); }
        } else {
          id=url.searchParams.get('source')??'';const local=SOURCES.find(s=>s.id===id);
          if(!local)return failure(new Error('SOURCE_NOT_BUNDLED:'+id),404);
          found=local;injected=undefined;policy=found.policy?structuredClone(found.policy):undefined;
        }
        const result=await describeSource(env,found,policy,actionMode,injected,setupExcluded);
        if(!result.description)throw detailed('SOURCE_PARSE_REJECTED', { source: found.file, diagnostics: result.diagnostics ?? [], ...(setupSnapshotFiles ? { snapshotFiles: setupSnapshotFiles } : {}) });
        const linkedVariables=Object.entries<any>(result.description.variables).filter(([,variable])=>variable.kind==='linked').map(([name,variable])=>({name,linkedTo:variable.linkedTo||name,type:variable.type,description:variable.description??'',hasDefault:variable.default!==undefined}));
        return json({source:id,routingRules:result.description.routingRules??'',format:result.description.format,policyError:result.policyError,hasBundledPolicy:!!found.policy,preferredActionMode:found.policy?.actionMode??(result.description.format==='legacyxml'?'console':'auto'),linkedVariables,actionNames:Object.keys(result.description.actions)});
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
          return json({...await snapshot(env,session),...result,turns:result.turns.map((turn:any)=>({turn}))});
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
          assert(Object.keys(input).every(key=>['mockWait','allowExtraOutputKeys','integrations','revision','resumeHandoff'].includes(key)),'SESSION_PATCH_INVALID');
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
