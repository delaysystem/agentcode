import { IntegrationPipeline, integrationSettings, legacyIntegrations, type IntegrationBindings } from './integrations.ts';
import { sharedNerSpanCache } from './ner-span-cache.ts';
import { Compiler } from './compiler.ts';
import { Cel, type CelBinding } from './cel.ts';
import { Store, sessionView } from './store.ts';
import { Runtime } from './runtime.ts';
import { LiveServices } from './prompts.ts';
import { liveReasoningProvider } from './fallback-ladder.ts';
import { assert, hash, type Bundle } from './common.ts';
import { cronDue } from './triggers.ts';
import { draftPolicy } from './source-setup.ts';
import { validateTimeZone } from './time-context.ts';
import { turnClock } from './time-context.ts';
import { buildAgentforceInput, compareAgentforceInput } from './agentforce-input.ts';
import { exportSession } from './session-report.ts';
import { signedSearcherBinding, type SearcherBindings } from './searcher.ts';
import { signedWarmupBinding, type SfWarmupBindings } from './sf-warmup.ts';

export type RuntimeEnv=IntegrationBindings & Omit<Env,'CEL'|'LAYA'|'TRUST_LAYER'|'SF_AUTH'> & SearcherBindings & SfWarmupBindings & {CEL:CelBinding;CONNECTED_CONFIG?:string;LIVE_CONNECTION_SECRET?:string;GOOGLE_API_KEY?:string;CEREBRAS_API_KEY?:string;CLOUDFLARE_AI_GATEWAY_ID?:string;SEARCHER_CALLER_KEY?:string;SF_AUTH_CALLER_KEY?:string};
/** Real-mode tool proxy factory: undefined when the SEARCHER binding is not
 * configured (dispatch then fails closed); the caller key is checked when the
 * factory runs at dispatch time, so console/live sessions never require it. */
export function searcherToolProxy(env:RuntimeEnv){const binding=env.SEARCHER;if(!binding)return undefined;const key=env.SEARCHER_CALLER_KEY;return ()=>signedSearcherBinding(binding,key as string);}
/** Turn-start token pre-warm factory: undefined when the SF_AUTH binding is
 * not configured (turns then run exactly as before); the caller key is
 * checked when the factory runs, and the warmup itself is fire-and-forget. */
export function sfTokenWarmup(env:RuntimeEnv){const binding=env.SF_AUTH;if(!binding)return undefined;const key=env.SF_AUTH_CALLER_KEY;return ()=>signedWarmupBinding(binding,key as string);}
// Transport-independent command implementation; HTTP adapters authenticate callers.
export async function executeCommand(operation:string,input:any,env:RuntimeEnv):Promise<any> {
  assert(env.SIMULATION_LOCAL==='true','FORBIDDEN');
      const cel=new Cel(env.CEL,env.CEL_ENGINE_VERSION);
      if(operation==='/describe-source') {
        const compiler=new Compiler(cel,input.metadata);
        await compiler.compile(input.source,input.metadataRoot,input.policy,input.parseOptions);
        let policy=null,policyError=null;
        if(compiler.description)try{policy=draftPolicy(compiler.description,input.actionMode==='real'?'real':input.actionMode==='console'||input.actionMode==='auto'&&compiler.description.format==='legacyxml');}catch(e){policyError=(e as Error).message;}
        return ({description:compiler.description,policy,policyError,diagnostics:compiler.diagnostics.filter(d=>d.code!=='SIMULATION_POLICY_REQUIRED')});
      }
      if(operation==='/compile') {
        const compiler=new Compiler(cel,input.metadata,input.policyPath);
        const bundle=await compiler.compile(input.source,input.metadataRoot,input.policy,input.parseOptions);
        return ({bundle,diagnostics:compiler.diagnostics,lossReport:compiler.lossReport});
      }
      if(operation==='/prompt-preview') {
        const bundle=input.bundle as Bundle;assert(bundle.parsedSource.planner,'LEGACY_AGENTFORCE_REQUIRED');
        const {bundleHash,...content}=bundle;assert(hash(content)===bundleHash,'BUNDLE_INTEGRITY_FAILED');
        const topic=bundle.policy.topics.find(t=>t.id===(input.topic??bundle.policy.initialTopic));assert(topic,'TOPIC_NOT_FOUND');
        const session={activeTopic:topic.id,variables:input.variables??{}} as any;
        const raw=buildAgentforceInput(bundle,session,turnClock(Date.now(),input.timeZone??'UTC'),topic.canAccess);
        const prompt=structuredClone(raw);
        return ({prompt,...(input.expected?{comparison:compareAgentforceInput(prompt,input.expected)}:{})});
      }
      if(operation==='/corpus') {
        const result=[];
        for(const source of input.sources) {
          const compiler=new Compiler(cel,input.metadata);
          try {const bundle=await compiler.compile(source,input.metadataRoot,input.policy);result.push({source,status:bundle?(bundle.engine==='einstein'?'EINSTEIN_PLACEHOLDER':'COMPILED'):'DIAGNOSTICS',diagnostics:compiler.diagnostics});}
          catch(e) {result.push({source,status:'DIAGNOSTICS',diagnostics:[{code:'IMPORT_ERROR',severity:'error',span:{file:source,line:1,column:1},message:(e as Error).message,suggestedFix:'Supply valid source metadata.'}]});}
        }
        return ({results:result});
      }
      const store=new Store(env.STATE,env.STATE_ENCRYPTION_KEY,input.responseMode==='turn'?'latest':'full');
      await store.cleanup();
      const compact=async(sessionId:string,turns:any[],initTurn?:any)=>{
        const s=await store.load(input.tenant,sessionId);
        return {sessionId,turns,...(initTurn?{initTurn}:{}),...sessionView(s,input.bundle)};
      };
      if(operation==='/continue') {
        assert(input.tenant && input.resume && typeof input.pendingId==='string','CONTINUATION_REQUIRED');
        const bundle=input.bundle as Bundle,s=await store.load(input.tenant,input.resume);
        assert(s.subject===store.token(input.context?.subject??'') && s.channel===input.context?.channel,'SESSION_IDENTITY_BINDING_MISMATCH');
        const runtime=new Runtime(bundle,cel,store,liveReasoningProvider(bundle.policy,env),input.actions,new LiveServices(env as unknown as Record<string,any>),undefined,new IntegrationPipeline(env,sharedNerSpanCache()),searcherToolProxy(env),sfTokenWarmup(env));
        const turn=await runtime.resume(input.tenant,input.resume,input.pendingId,input.output);
        return compact(input.resume,[turn]);
      }
      if(operation==='/event' || operation==='/cron') {
        const bundle=input.bundle as Bundle;
        assert(bundle.policy.executionMode==='local-live' && input.context?.mode==='local-live','LIVE_ENTRY_REQUIRED');
        assert(input.tenant && input.context.subject && input.context.channel,'TENANT_CONTEXT_REQUIRED');
        const runtime=new Runtime(bundle,cel,store,liveReasoningProvider(bundle.policy,env),{mode:'local-live'},new LiveServices(env as unknown as Record<string,any>),undefined,new IntegrationPipeline(env,sharedNerSpanCache()),searcherToolProxy(env),sfTokenWarmup(env));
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
        return ({matched:selected.length,deliveries});
      }
      if(operation==='/erase-subject'){assert(input.tenant && input.subject,'TENANT_SUBJECT_REQUIRED');return (await store.eraseSubject(input.tenant,input.subject));}
      if(operation==='/export')return (await exportSession(await store.load(input.tenant,input.sessionId),input.bundle,store));
      if(operation==='/inspect') {await store.auditRead(input.tenant,input.sessionId,'inspect');const s=await store.load(input.tenant,input.sessionId);return ({schemaVersion:s.schemaVersion,version:s.version,state:s.variables,integrity:await store.verify(input.tenant,input.sessionId)});}
      if(operation==='/turns') {assert(input.tenant,'TENANT_REQUIRED');assert(input.resume,'SESSION_REQUIRED');return store.turns(input.tenant,input.resume,input.after??-1);}
      if(['/configure','/set-mock-wait'].includes(operation)) {
        assert(input.tenant && input.resume,'TENANT_SESSION_REQUIRED');
        if(Object.hasOwn(input,'resumeHandoff'))assert(typeof input.resumeHandoff==='boolean','HANDOFF_RESUME_INVALID');
        const hasIntegrations=Object.hasOwn(input,'integrations'),hasResume=input.resumeHandoff===true;
        const hasWait=Object.hasOwn(input,'mockWait');
        const hasExtraOutputKeys=operation==='/configure' && Object.hasOwn(input,'allowExtraOutputKeys');
        assert(hasWait || hasExtraOutputKeys || hasIntegrations || hasResume,'SESSION_PATCH_REQUIRED');
        if(hasWait)assert(typeof input.mockWait==='boolean','MOCK_WAIT_FLAG_REQUIRED');
        if(hasExtraOutputKeys)assert(typeof input.allowExtraOutputKeys==='boolean','ALLOW_EXTRA_OUTPUT_KEYS_FLAG_REQUIRED');
        const owner=await store.acquire(input.tenant,input.resume);
        try {
          const s=await store.load(input.tenant,input.resume);
          assert(!s.ended,'SESSION_ENDED');
          if(hasIntegrations || hasResume){assert(Number.isInteger(input.revision),'SESSION_REVISION_REQUIRED');assert(input.revision===s.version,'SESSION_REVISION_STALE');assert(!s.working,'SESSION_BUSY');}
          // Needle mode checks disabled.
//           if(hasIntegrations){const next=integrationSettings(input.integrations,s.integrations??legacyIntegrations);assert(next.needle!=='execute'||input.bundle?.policy.actionMode!=='console','NEEDLE_LIVE_POLICY_REQUIRED');assert(!s.activationOutputsProvided||next.needle==='activate','ACTIVATION_OUTPUTS_REQUIRE_NEW_LIVE_SESSION');s.integrations=next;}
          if(hasIntegrations)s.integrations=integrationSettings(input.integrations,s.integrations??legacyIntegrations);
          if(hasResume){assert(s.handoff,'HANDOFF_NOT_PAUSED');delete s.handoff;}
          if(hasWait){assert(!s.working?.awaiting || input.mockWait===true,'SESSION_AWAITING_STUB');s.mockWait=input.mockWait;}
          if(hasExtraOutputKeys)s.allowExtraOutputKeys=input.allowExtraOutputKeys;
          await store.save(s,owner);return sessionView(s,input.bundle);
        } finally {await store.release(input.tenant,input.resume,owner);}
      }
      if(operation==='/run') {
        const bundle=input.bundle as Bundle;
        assert(bundle.engine==='agentforce','EINSTEIN_ENGINE_NOT_IMPLEMENTED');
        const provider=liveReasoningProvider(bundle.policy,env);
        const runtime=new Runtime(bundle,cel,store,provider,input.actions,new LiveServices(env as unknown as Record<string,any>),undefined,new IntegrationPipeline(env,sharedNerSpanCache()),searcherToolProxy(env),sfTokenWarmup(env));
        assert(input.tenant,'TENANT_REQUIRED');
        let sessionId=input.resume;let expiredSessionId:string|undefined;let initTurn:any=null;
        if(sessionId) {
          const existing=await store.load(input.tenant,sessionId);
          assert(existing.bundleHash===bundle.bundleHash,'SESSION_BUNDLE_PIN_MISMATCH');
          assert(existing.subject===store.token(input.context.subject) && existing.channel===input.context.channel,'SESSION_IDENTITY_BINDING_MISMATCH');
          assert((existing.timeZone??'UTC')===validateTimeZone(input.context.timeZone??'UTC'),'SESSION_TIME_ZONE_MISMATCH');
          const retention=bundle.policy.retention,now=Date.now();
          if((input.messages?.length??0)>0 && (now-existing.updated>=Math.min(24,retention?.idleHours??24)*3600000 || now-existing.created>=Math.min(7,retention?.absoluteDays??7)*86400000)){assert(input.responseMode!=='turn','SESSION_EXPIRED');expiredSessionId=sessionId;sessionId=undefined;}
          else {
            assert(!existing.reasoning || existing.reasoning.provider===provider.provider && existing.reasoning.model===provider.model,'SESSION_REASONING_PROVIDER_PIN_MISMATCH');
            if(existing.trace[0]?.kind==='session-init' && existing.trace[0]?.failure)return ({turns:[],initTurn:existing.trace[0]??null,...await exportSession(existing,bundle,store)});
          }
        }
        if(!sessionId) {
          const initialized=await runtime.init(input.tenant,input.context,{mockWait:input.mockWait===true,integrations:input.integrations});sessionId=initialized.id;
          initTurn=initialized.working?.awaiting?initialized.working.turn:initialized.trace[0]??null;
          if(initialized.working?.awaiting)return compact(sessionId,[],initTurn);
          if(initialized.trace[0]?.failure)return ({turns:[],initTurn,...await exportSession(initialized,bundle,store)});
        }
        const turns=[];
        for(const message of input.messages??[]){turns.push(await runtime.turn(input.tenant,sessionId,message));if(turns.at(-1)?.status==='AWAITING_STUB')return compact(sessionId,turns,initTurn);if(turns.at(-1)?.sessionEnded)break;}
        if(input.responseMode==='turn')return compact(sessionId,turns,initTurn);
        const exported=await exportSession(await store.load(input.tenant,sessionId),bundle,store);
        return ({turns,...(initTurn?{initTurn}:{}),...exported,...(expiredSessionId?{expiredSessionReference:store.token(expiredSessionId)}:{})});
      }
      throw new Error('NOT_FOUND');
}
