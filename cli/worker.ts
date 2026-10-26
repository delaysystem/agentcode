import { IntegrationPipeline, integrationSettings } from './integrations.ts';
import { sharedNerSpanCache } from './ner-span-cache.ts';
import { executeCommand, searcherToolProxy } from './commands.ts';
import { timingSafeEqual } from 'node:crypto';
import { Cel, type CelBinding } from './cel.ts';
import { Store } from './store.ts';
import { Runtime } from './runtime.ts';
import { LiveServices, readBounded } from './prompts.ts';
import { assert, hash, type Bundle } from './common.ts';
import { liveReasoningProvider } from './fallback-ladder.ts';
import type { RuntimeEnv } from './commands.ts';

export default {
  async fetch(request:Request,env:RuntimeEnv):Promise<Response> {
    if(new URL(request.url).pathname==='/invoke') {
      const supplied=Buffer.from(request.headers.get('Authorization')?.replace(/^Bearer /,'')??''),expected=Buffer.from(env.LIVE_CONNECTION_SECRET??'');
      if(!supplied.length)return Response.json({error:'UNAUTHORIZED'},{status:401});
      if(expected.length<32 || supplied.length!==expected.length || !timingSafeEqual(supplied,expected))return Response.json({error:'FORBIDDEN'},{status:403});
      if(env.SIMULATION_LOCAL!=='true')return Response.json({error:'FORBIDDEN'},{status:403});
      if(request.method!=='POST')return new Response(null,{status:405});
      try {
        const config=JSON.parse(env.CONNECTED_CONFIG??'null');
        if(!config || config.target!==request.headers.get('X-Agent-Target'))return Response.json({error:'CONNECTED_AGENT_NOT_FOUND'},{status:404});
        const tenant=request.headers.get('X-Tenant');if(!tenant || tenant!==config.tenant)return Response.json({error:'TENANT_FORBIDDEN'},{status:403});
        const id=request.headers.get('Idempotency-Key');assert(id && /^sha256:[a-f0-9]{64}$/.test(id),'CONNECTED_CALL_ID_REQUIRED');
        const remaining=Number(request.headers.get('X-Model-Budget')??5),depth=Number(request.headers.get('X-Delegation-Depth')??1);
        assert(Number.isInteger(remaining) && remaining>=0 && remaining<=24 && Number.isInteger(depth) && depth>=1 && depth<8,'CONNECTED_BUDGET_INVALID');
        const suppliedIntegrations=request.headers.get('X-Agentcode-Integrations');
        const integrations=suppliedIntegrations?integrationSettings(JSON.parse(suppliedIntegrations)):undefined;
        const text=await readBounded(request,16384);
        const values=JSON.parse(text),store=new Store(env.STATE,env.STATE_ENCRYPTION_KEY),cel=new Cel(env.CEL,env.CEL_ENGINE_VERSION);
        const scope='invoke:'+store.token(id),owner=await store.acquire(tenant,scope);
        try {
          const ref=store.token(tenant),key=store.token(id);
          const payloadHash=hash(values);
          let row=await env.STATE.prepare('SELECT session,payload_hash FROM invocation_sessions WHERE tenant=? AND key=?').bind(ref,key).first<{session:string|null;payload_hash:string|null}>();
          if(row)assert(row.payload_hash===payloadHash,'CONNECTED_CALL_CONTENT_MISMATCH');
          const runtime=new Runtime(config.bundle,cel,store,liveReasoningProvider(config.bundle.policy,env),{mode:'local-live'},new LiveServices(env as unknown as Record<string,any>),{maxCalls:remaining,depth},new IntegrationPipeline(env,sharedNerSpanCache()),searcherToolProxy(env));
          if(!row) {
            await env.STATE.prepare('INSERT INTO invocation_sessions(tenant,key,session,created,payload_hash) VALUES(?,?,NULL,?,?)').bind(ref,key,Date.now(),payloadHash).run();
            const session=await runtime.init(tenant,config.context,{integrations});
            assert(!session.trace[0]?.failure,'CONNECTED_SESSION_INIT_FAILED');
            await env.STATE.prepare('UPDATE invocation_sessions SET session=? WHERE tenant=? AND key=?').bind(session.id,ref,key).run();row={session:session.id,payload_hash:payloadHash};
          }
          assert(row.session,'CONNECTED_INIT_RECOVERY_REQUIRED');
          const turn=await runtime.turn(tenant,row.session,{id,text:config.goal??'Execute the requested procedure.',entry:{...config.entry,inputs:values}});
          return Response.json({status:turn.failure?'FAILURE':'SUCCESS',outputs:turn.entryOutputs??{},reply:turn.turnOutput.conversationalText??'',sessionId:row.session,modelCalls:turn.llmCallsThisTurn,...(turn.failure?{errorCode:turn.failure}:{}),...(turn.escalation?{escalation:turn.escalation}:{})});
        } finally {await store.release(tenant,scope,owner);}
      } catch(e) {return Response.json({error:(e as Error).message},{status:(e as Error).message==='SESSION_BUSY'?409:400});}
    }
    const supplied=Buffer.from(request.headers.get('X-Harness-Secret')??''),expected=Buffer.from(env.HARNESS_SECRET??'');
    if(env.SIMULATION_LOCAL!=='true' || !expected.length || supplied.length!==expected.length || !timingSafeEqual(supplied,expected))return Response.json({error:'FORBIDDEN'},{status:403});
    if(request.method!=='POST')return new Response(null,{status:405});
    if(Number(request.headers.get('content-length')??0)>32*1024*1024)return new Response(null,{status:413});
    const url=new URL(request.url);
    try {
      const input=JSON.parse(await readBounded(request,32*1024*1024));
      return Response.json(await executeCommand(url.pathname,input,env));
    } catch(e) {
      const error=(e as Error).message;
      const diagnosticEnvelope=error.startsWith('COMPILATION_REJECTED')||error.startsWith('SOURCE_PARSE_REJECTED');
      return Response.json({error},{status:error==='SESSION_BUSY'?409:!diagnosticEnvelope&&error.includes('NOT_FOUND')?404:error.includes('KEY_REQUIRED')?401:400});
    }
  }
} satisfies ExportedHandler<RuntimeEnv>;
