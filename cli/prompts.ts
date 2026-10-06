import { assert, hash } from './common.ts';
import { createHmac } from 'node:crypto';
import { schemaMatches, validateSchemaSubset } from './schema.ts';

export interface PromptVersion {
  id: string; status: string; body: string; inputs: Record<string, any>;
  providers: { reference: string; target: string; parameters: { name: string; expression: string; required: boolean }[] }[];
  outputSchema?: any; model?: string;
}
export interface PromptTemplate { name: string; source: string; active: string; versions: PromptVersion[] }
const list = (value: any): any[] => value == null ? [] : Array.isArray(value) ? value : [value];
const required = (value: any) => value === true || value === 'true';
export function parsePrompt(root: any, source: string): PromptTemplate {
  assert(root && typeof root === 'object', 'PROMPT_METADATA_INVALID');
  const versions = list(root.templateVersions).map((v): PromptVersion => {
    assert(typeof v.content === 'string' && v.content.length > 0, 'PROMPT_BODY_REQUIRED');
    const inputs: Record<string, any> = {};
    for (const input of list(v.inputs)) {
      assert(typeof input.apiName === 'string' && !Object.hasOwn(inputs, input.apiName), 'PROMPT_INPUT_AMBIGUOUS');
      const type = ({ String: 'string', Boolean: 'boolean', Integer: 'integer', Number: 'number', Object: 'object' } as Record<string, string>)[String(input.definition).replace(/^primitive:\/\//, '')];
      assert(type, 'PROMPT_INPUT_TYPE_UNSUPPORTED:' + input.definition);
      inputs[input.apiName] = { type, required: required(input.required), reference: input.referenceName ?? 'Input:' + input.apiName };
    }
    const providers = list(v.templateDataProviders).map(p => {
      assert(typeof p.referenceName==='string' && typeof p.definition==='string','PROMPT_PROVIDER_DEFINITION_REQUIRED');
      return {reference:p.referenceName,target:p.definition,parameters:list(p.parameters).map(a=>{
        assert(typeof a.parameterName==='string' && typeof a.valueExpression==='string','PROMPT_PROVIDER_PARAMETER_REQUIRED');
        return {name:a.parameterName,expression:a.valueExpression,required:required(a.isRequired)};
      })};
    });
    assert(new Set(providers.map(p => p.reference)).size === providers.length, 'PROMPT_PROVIDER_AMBIGUOUS');
    const outputSchema = typeof v.outputSchema === 'string' ? JSON.parse(v.outputSchema) : v.outputSchema;
    if (outputSchema) validateSchemaSubset(outputSchema);
    return { id: String(v.versionIdentifier ?? v.versionNumber ?? ''), status: v.status, body: v.content, inputs, providers, ...(outputSchema ? { outputSchema } : {}), ...(v.primaryModel ? { model: v.primaryModel } : {}) };
  });
  assert(versions.length && versions.every(v => v.id) && new Set(versions.map(v => v.id)).size === versions.length, 'PROMPT_VERSION_AMBIGUOUS');
  const active = String(root.activeVersionIdentifier ?? root.activeVersion ?? '');
  return { name: root.developerName ?? source.split('/').at(-1)!.split('.')[0], source, active, versions };
}

export interface LiveTarget {
  kind: 'http' | 'binding' | 'd1'; endpoint?: string; binding?: string; secret?: string;
  tenants: string[]; inputSchema: any; outputSchema: any; query?: string; parameters?: string[];
}
export async function readBounded(response:Response|Request,maximum:number):Promise<string> {
  const reader=response.body?.getReader();assert(reader,'LIVE_RESPONSE_MISSING');
  let size=0;const chunks:Uint8Array[]=[];
  try {for(;;){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;assert(size<=maximum,'LIVE_MESSAGE_SIZE_BUDGET');chunks.push(chunk.value);}}
  finally {await reader.cancel();}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return new TextDecoder().decode(bytes);
}
export class LiveServices {
  constructor(private env: Record<string, any>) {}
  async invoke(target: LiveTarget | undefined, tenant: string, input: any, id: string, agent?:string,limits?:{calls:number;depth:number}): Promise<any> {
    assert(target, 'LIVE_TARGET_NOT_FOUND');
    assert(target.tenants?.includes(tenant), 'LIVE_TARGET_FORBIDDEN');
    const matches = (schema: any, value: any) => schemaMatches(schema, value, async () => { throw new Error('LIVE_SCHEMA_PATTERN_UNSUPPORTED'); });
    assert(target.inputSchema && target.outputSchema && await matches(target.inputSchema, input), 'LIVE_INPUT_SCHEMA_INVALID');
    let output: any;
    if (target.kind === 'd1') {
      const db = this.env[target.binding ?? ''];
      assert(db?.prepare && /^\s*(SELECT|WITH)\b/i.test(target.query ?? '') && !/;/.test(target.query!), 'LIVE_READ_QUERY_REQUIRED');
      // SELECT only: WITH can contain a write, so do not accept it here.
      assert(/^\s*SELECT\b/i.test(target.query!), 'LIVE_READ_QUERY_REQUIRED');
      assert(target.parameters?.includes('$tenant') && /\btenant\s*=\s*\?/i.test(target.query!), 'LIVE_QUERY_TENANT_SCOPE_REQUIRED');
      const query=target.query!.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g,'');
      assert(!/\b(OR|UNION|JOIN|INTERSECT|EXCEPT)\b/i.test(query) && (query.match(/\bSELECT\b/gi)??[]).length===1,'LIVE_QUERY_TENANT_SCOPE_REQUIRED');
      const clause=/\btenant\s*=\s*\?/i.exec(query)!;
      assert((query.slice(0,clause.index).match(/\?/g)??[]).length===target.parameters!.indexOf('$tenant'),'LIVE_QUERY_TENANT_SCOPE_REQUIRED');
      const result = await db.prepare(target.query).bind(...(target.parameters ?? []).map(name => {
        if(name==='$tenant')return createHmac('sha256',this.env.STATE_ENCRYPTION_KEY).update(tenant).digest('hex');
        assert(Object.hasOwn(input, name), 'LIVE_PARAMETER_REQUIRED'); return input[name];
      })).all();
      assert(result.success, 'LIVE_DATABASE_READ_FAILED'); output = result.results;
    } else {
      const secret = this.env[target.secret ?? '']; assert(typeof secret === 'string' && secret.length >= 32, 'LIVE_CREDENTIAL_REQUIRED');
      const url = new URL(target.endpoint ?? 'https://binding.internal/invoke');
      assert(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'LIVE_ENDPOINT_FORBIDDEN');
      const request = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret, 'X-Tenant': tenant, 'Idempotency-Key': id,...(agent?{'X-Agent-Target':agent}:{}),...(limits?{'X-Model-Budget':String(limits.calls),'X-Delegation-Depth':String(limits.depth)}:{}) }, body: JSON.stringify(input), signal: AbortSignal.timeout(60000), redirect: 'manual' });
      const service = target.kind === 'binding' ? this.env[target.binding ?? ''] : null;
      assert(target.kind === 'http' || service?.fetch, 'LIVE_BINDING_NOT_FOUND');
      let response:Response;
      try{response=service ? await service.fetch(request) : await fetch(request);}
      catch(e){throw new Error((e as Error).name==='TimeoutError'?'LIVE_UPSTREAM_TIMEOUT':'LIVE_UPSTREAM_UNAVAILABLE');}
      assert(response.ok, 'LIVE_UPSTREAM_HTTP_' + response.status);
      output = JSON.parse(await readBounded(response,262144));
    }
    assert(await matches(target.outputSchema, output), 'LIVE_OUTPUT_SCHEMA_INVALID');
    return output;
  }
}

function path(root: any, names: string[]): any {
  let value = root;
  for (const name of names) { assert(!['__proto__', 'prototype', 'constructor'].includes(name) && value != null && Object.hasOwn(value, name), 'PROMPT_MERGE_UNAVAILABLE:' + names.join('.')); value = value[name]; }
  return value;
}
export async function renderPrompt(template: PromptTemplate, args: any, context: any, tenant: string, targets: Record<string, LiveTarget>, services: LiveServices, options: { version?: string; failOnGroundingError?: boolean }, id: string) {
  const version = template.versions.find(v => v.id === (options.version ?? template.active));
  assert(version?.status === 'Published', 'PROMPT_VERSION_NOT_FOUND');
  const schema = { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(version.inputs).map(([name, { reference, required, ...s }]) => [name, s])), required: Object.entries(version.inputs).filter(([, v]) => v.required).map(([name]) => name) };
  assert(await schemaMatches(schema, args, async () => false), 'PROMPT_INPUT_SCHEMA_INVALID');
  const data: Record<string, any> = {}; const warnings: string[] = []; const evidence: any[] = [];
  const visibleContext:Record<string,any>={},visibleInputs:Record<string,any>={};let renderingBody=false;
  const resolve = (expression: string): any => {
    const key = expression.replace(/^\{!\$/, '').replace(/\}$/, '');
    const [base, ...fields] = key.split('.');
    if (base.startsWith('Input:')) {const name=Object.entries(version.inputs).find(([,input])=>input.reference===base)?.[0]??base.slice(6);const value=path(args,[name,...fields]);if(renderingBody)visibleInputs[key]=value;return value;}
    if (base === 'User' || base === 'Organization') {assert(fields.length>0,'PROMPT_CONTEXT_FIELD_REQUIRED');const value=path(context[base],fields);if(renderingBody)visibleContext[key]=value;return value;}
    return path(data, [base, ...fields]);
  };
  const merge = (text: string, partial: boolean) => text.replace(/\{!\$([^{}]+)\}/g, (full) => {
    try { const value = resolve(full); assert(value !== undefined, 'PROMPT_MERGE_UNAVAILABLE'); return typeof value === 'string' ? value : JSON.stringify(value); }
    catch (e) { if (!partial) throw e; const failure = (e as Error).message; warnings.push(failure); return '[unavailable source]'; }
  });
  for (const provider of version.providers) {
    try {
      const parameters: Record<string, any> = {};
      for (const p of provider.parameters) {parameters[p.name] = /^\{!\$[^{}]+\}$/.test(p.expression) ? resolve(p.expression) : merge(p.expression, false);assert(!p.required || parameters[p.name]!=null,'PROMPT_PROVIDER_PARAMETER_REQUIRED:'+p.name);}
      data[provider.reference] = await services.invoke(targets[provider.target], tenant, parameters, hash([id, provider.reference, parameters]));
      evidence.push({ reference: provider.reference, status: 'SUCCESS', responseHash: hash(data[provider.reference]) });
    } catch (e) { const code = (e as Error).message; warnings.push(provider.reference + ': ' + code); evidence.push({ reference: provider.reference, status: 'FAILURE', code }); }
  }
  renderingBody=true;const body = merge(version.body, true);
  if (warnings.length && options.failOnGroundingError) throw new Error('PROMPT_GROUNDING_FAILED:' + warnings.join('; '));
  return { body, version, warnings: [...new Set(warnings)], evidence, facts: { inputs:visibleInputs, context:visibleContext, providers:data } };
}
