import { timingSafeEqual } from 'node:crypto';
import { Compiler } from './compiler.ts';
import { Cel, type CelBinding } from './cel.ts';
import { Store } from './store.ts';
import { Runtime } from './runtime.ts';
import { LiveServices } from './prompts.ts';
import { ScriptedProvider, WorkersAiProvider } from './providers.ts';
import { assert, type Bundle } from './common.ts';
import { exportSession, replay, validateLedger, compareTraces } from './trace.ts';

type RuntimeEnv=Omit<Env,'CEL'> & {CEL:CelBinding};
export default {
  async fetch(request:Request,env:RuntimeEnv):Promise<Response> {
    const supplied=Buffer.from(request.headers.get('X-Harness-Secret')??''),expected=Buffer.from(env.HARNESS_SECRET??'');
    if(env.SIMULATION_LOCAL!=='true' || !expected.length || supplied.length!==expected.length || !timingSafeEqual(supplied,expected))return Response.json({error:'FORBIDDEN'},{status:403});
    if(request.method!=='POST')return new Response(null,{status:405});
    if(Number(request.headers.get('content-length')??0)>32*1024*1024)return new Response(null,{status:413});
    const url=new URL(request.url);
    try {
      let input=await request.json() as any;
      let operation=url.pathname;
      const conversationReplay=operation==='/replay' && input.fixture?.fixtureVersion===1;
      if(conversationReplay){assert(input.fixture.mode==='conversation','REPLAY_FIXTURE_MODE_REQUIRED');input=input.fixture;operation='/run';}
      const cel=new Cel(env.CEL,env.CEL_ENGINE_VERSION);
      if(operation==='/compile') {
        const compiler=new Compiler(cel,input.metadata,input.policyPath);
        const bundle=await compiler.compile(input.source,input.metadataRoot,input.policy);
        return Response.json({bundle,diagnostics:compiler.diagnostics,lossReport:compiler.lossReport});
      }
      if(operation==='/corpus') {
        const result=[];
        for(const source of input.sources) {
          const compiler=new Compiler(cel,input.metadata);
          try {const bundle=await compiler.compile(source,input.metadataRoot,input.policy);result.push({source,status:bundle?(bundle.engine==='einstein'?'EINSTEIN_PLACEHOLDER':'COMPILED'):'DIAGNOSTICS',diagnostics:compiler.diagnostics});}
          catch(e) {result.push({source,status:'DIAGNOSTICS',diagnostics:[{code:'IMPORT_ERROR',severity:'error',span:{file:source,line:1,column:1},message:(e as Error).message,suggestedFix:'Supply valid source metadata.'}]});}
        }
        return Response.json({results:result});
      }
      if(operation==='/validate-trace')return Response.json(await validateLedger(input.ledger,cel));
      if(operation==='/compare-traces')return Response.json(compareTraces(input.actual,input.expected));
      if(operation==='/replay')return Response.json(await replay(input.fixture,cel));
      const store=new Store(env.STATE,env.STATE_ENCRYPTION_KEY);
      await store.cleanup();
      if(operation==='/erase-subject'){assert(input.tenant && input.subject,'TENANT_SUBJECT_REQUIRED');return Response.json(await store.eraseSubject(input.tenant,input.subject));}
      if(operation==='/export')return Response.json(await exportSession(await store.load(input.tenant,input.sessionId),input.bundle,store));
      if(operation==='/inspect') {await store.auditRead(input.tenant,input.sessionId,'inspect');const s=await store.load(input.tenant,input.sessionId);return Response.json({schemaVersion:s.schemaVersion,version:s.version,state:s.variables,integrity:await store.verify(input.tenant,input.sessionId)});}
      if(operation==='/run') {
        const bundle=input.bundle as Bundle;
        assert(bundle.engine==='agentforce','EINSTEIN_ENGINE_NOT_IMPLEMENTED');
        const provider=bundle.policy.provider.kind==='scripted'?new ScriptedProvider(input.reasoning??{}):new WorkersAiProvider(env.AI);
        assert(bundle.policy.synthetic || bundle.policy.provider.privacy || provider.provider==='scripted','PRIVACY_POLICY_REQUIRED');
        const runtime=new Runtime(bundle,cel,store,provider,input.actions,new LiveServices(env as unknown as Record<string,any>));
        assert(input.tenant,'TENANT_REQUIRED');
        let sessionId=input.resume;let expiredSessionId:string|undefined;
        if(sessionId) {
          const existing=await store.load(input.tenant,sessionId);
          assert(existing.subject===store.token(input.context.subject) && existing.channel===input.context.channel,'SESSION_IDENTITY_BINDING_MISMATCH');
          const retention=bundle.policy.retention,now=Date.now();
          if((input.messages?.length??0)>0 && (now-existing.updated>=Math.min(24,retention?.idleHours??24)*3600000 || now-existing.created>=Math.min(7,retention?.absoluteDays??7)*86400000)){expiredSessionId=sessionId;sessionId=undefined;}
          else {
            assert(!existing.reasoning || existing.reasoning.provider===provider.provider && existing.reasoning.model===provider.model,'SESSION_REASONING_PROVIDER_PIN_MISMATCH');
            if(existing.trace[0]?.failure)return Response.json({turns:[],...await exportSession(existing,bundle,store)});
          }
        }
        if(!sessionId) {
          const initialized=await runtime.init(input.tenant,input.context);sessionId=initialized.id;
          if(initialized.trace[0]?.failure)return Response.json({turns:[],...await exportSession(initialized,bundle,store)});
        }
        const turns=[];
        for(const message of input.messages??[]){turns.push(await runtime.turn(input.tenant,sessionId,message));if((await store.load(input.tenant,sessionId)).ended)break;}
        const exported=await exportSession(await store.load(input.tenant,sessionId),bundle,store);
        return Response.json({turns,...exported,...(expiredSessionId?{expiredSessionReference:store.token(expiredSessionId)}:{}),...(conversationReplay?{validation:exported.ledger?await validateLedger(exported.ledger,cel):{valid:true,scope:'redacted-summary'}}:{})});
      }
      return Response.json({error:'NOT_FOUND'},{status:404});
    } catch(e) {
      const error=(e as Error).message;
      return Response.json({error},{status:error==='SESSION_BUSY'?409:error.includes('NOT_FOUND')?404:error.includes('KEY_REQUIRED')?401:400});
    }
  }
} satisfies ExportedHandler<RuntimeEnv>;
