import { timingSafeEqual } from 'node:crypto';
import { Compiler } from './compiler.ts';
import { Cel, type CelBinding } from './cel.ts';
import { Store } from './store.ts';
import { Runtime } from './runtime.ts';
import { LiveServices, readBounded } from './prompts.ts';
import { ScriptedProvider, WorkersAiProvider } from './providers.ts';
import { assert, hash, type Bundle } from './common.ts';
import { cronDue } from './triggers.ts';
import { draftPolicy } from './source-setup.ts';
import { exportSession, replay, validateLedger, compareTraces } from './trace.ts';

type RuntimeEnv=Omit<Env,'CEL'> & {CEL:CelBinding;CONNECTED_CONFIG?:string;LIVE_CONNECTION_SECRET?:string};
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
        const text=await readBounded(request,16384);
        const values=JSON.parse(text),store=new Store(env.STATE,env.STATE_ENCRYPTION_KEY),cel=new Cel(env.CEL,env.CEL_ENGINE_VERSION);
        const scope='invoke:'+store.token(id),owner=await store.acquire(tenant,scope);
        try {
          const ref=store.token(tenant),key=store.token(id);
          const payloadHash=hash(values);
          let row=await env.STATE.prepare('SELECT session,payload_hash FROM invocation_sessions WHERE tenant=? AND key=?').bind(ref,key).first<{session:string|null;payload_hash:string|null}>();
          if(row)assert(row.payload_hash===payloadHash,'CONNECTED_CALL_CONTENT_MISMATCH');
          const runtime=new Runtime(config.bundle,cel,store,new WorkersAiProvider(env.AI),{mode:'local-live'},new LiveServices(env as unknown as Record<string,any>),{maxCalls:remaining,depth});
          if(!row) {
            await env.STATE.prepare('INSERT INTO invocation_sessions(tenant,key,session,created,payload_hash) VALUES(?,?,NULL,?,?)').bind(ref,key,Date.now(),payloadHash).run();
            const session=await runtime.init(tenant,config.context);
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
      let input=JSON.parse(await readBounded(request,32*1024*1024)) as any;
      let operation=url.pathname;
      const conversationReplay=operation==='/replay' && input.fixture?.fixtureVersion===1;
      if(conversationReplay){assert(input.fixture.mode==='conversation','REPLAY_FIXTURE_MODE_REQUIRED');input=input.fixture;operation='/run';}
      const cel=new Cel(env.CEL,env.CEL_ENGINE_VERSION);
      if(operation==='/describe-source') {
        const compiler=new Compiler(cel,input.metadata);
        await compiler.compile(input.source,input.metadataRoot,input.policy,input.parseOptions);
        let policy=null,policyError=null;
        if(compiler.description)try{policy=draftPolicy(compiler.description);}catch(e){policyError=(e as Error).message;}
        return Response.json({description:compiler.description,policy,policyError,diagnostics:compiler.diagnostics.filter(d=>d.code!=='SIMULATION_POLICY_REQUIRED')});
      }
      if(operation==='/compile') {
        const compiler=new Compiler(cel,input.metadata,input.policyPath);
        const bundle=await compiler.compile(input.source,input.metadataRoot,input.policy,input.parseOptions);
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
      if(operation==='/event' || operation==='/cron') {
        const bundle=input.bundle as Bundle;
        assert(bundle.policy.executionMode==='local-live' && input.context?.mode==='local-live','LIVE_ENTRY_REQUIRED');
        assert(input.tenant && input.context.subject && input.context.channel,'TENANT_CONTEXT_REQUIRED');
        const runtime=new Runtime(bundle,cel,store,new WorkersAiProvider(env.AI),{mode:'local-live'},new LiveServices(env as unknown as Record<string,any>));
        const occurrence=Math.floor(Date.now()/60000)*60000;
        const event=operation==='/cron'?{id:new Date(occurrence).toISOString(),type:'cron',occurredAt:new Date(occurrence).toISOString(),payload:input.inputs??{}}:input.event;
        assert(event && typeof event.id==='string' && event.id.length>0 && event.id.length<=256 && typeof event.type==='string' && event.type.length>0 && Number.isFinite(Date.parse(event.occurredAt)) && event.payload && typeof event.payload==='object' && !Array.isArray(event.payload),'TRIGGER_EVENT_INVALID');
        assert(new TextEncoder().encode(JSON.stringify(event)).length<=16384,'TRIGGER_EVENT_SIZE_BUDGET');
        const definitions=Object.values(bundle.nativeProgram?.triggers??{});
        if(input.trigger)assert(definitions.some(t=>t.id===input.trigger),'TRIGGER_NOT_FOUND');
        const selected=definitions.filter(t=>(!input.trigger || t.id===input.trigger) && (operation==='/cron'?t.schedule && cronDue(t.schedule,occurrence):t.event===event.type));
        assert(!input.trigger || selected.length,'TRIGGER_EVENT_MISMATCH');
        const deliveries=[];
        for(const trigger of selected) {
          const reference=store.token(input.tenant),key=store.token('trigger:'+trigger.id+':'+event.id),scope='trigger:'+key,owner=await store.acquire(input.tenant,scope);
          try {
            const payloadHash=hash(event);
            let row=await env.STATE.prepare('SELECT session,payload_hash FROM invocation_sessions WHERE tenant=? AND key=?').bind(reference,key).first<{session:string|null;payload_hash:string|null}>();
            if(row)assert(row.payload_hash===payloadHash,'TRIGGER_EVENT_CONTENT_MISMATCH');
            if(!row) {
              await env.STATE.prepare('INSERT INTO invocation_sessions(tenant,key,session,created,payload_hash) VALUES(?,?,NULL,?,?)').bind(reference,key,Date.now(),payloadHash).run();
              const initialized=await runtime.init(input.tenant,input.context);assert(!initialized.trace[0]?.failure,'TRIGGER_INIT_FAILED');
              await env.STATE.prepare('UPDATE invocation_sessions SET session=? WHERE tenant=? AND key=?').bind(initialized.id,reference,key).run();row={session:initialized.id,payload_hash:payloadHash};
            }
            assert(row.session,'TRIGGER_INIT_RECOVERY_REQUIRED');
            const session=await store.load(input.tenant,row.session);assert(session.subject===store.token(input.context.subject) && session.channel===input.context.channel,'SESSION_IDENTITY_BINDING_MISMATCH');
            const turn=await runtime.turn(input.tenant,row.session,{id:key,text:'Execute '+trigger.id,entry:{kind:'trigger',target:trigger.id,event}});
            deliveries.push({trigger:trigger.id,turn,...await exportSession(await store.load(input.tenant,row.session),bundle,store)});
          } finally {await store.release(input.tenant,scope,owner);}
        }
        return Response.json({matched:selected.length,deliveries});
      }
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
