import { IntegrationPipeline, integrationSettings, type IntegrationSettings } from './integrations.ts';
import { TurnAiMeter, maybeLogTurnAiUsage } from './ai-meter.ts';
import { L4_UNAVAILABLE_REPLY, isAvailabilityFailure, maybeLogLadderTurn, recordLadderTurn, type LadderAttempt, type LadderReasoningProvider } from './fallback-ladder.ts';
import Ajv from 'ajv';
import { AwaitingStub, dependencyOutputKey, Execution, executionState, type PendingAction } from './execution.ts';
import { autosplitMergedArgs, composeEchoReply, fanoutArguments, fanoutItems, fanoutRemaining, resolveRouterBypass, splitListValue } from './call-saving.ts';
import { outputSchema, outputVisibleToAgent, validateOutputs } from './action-output.ts';
import { assert, canonical, clone, hash, type Bundle, type Action, type Variable } from './common.ts';
import { Cel } from './cel.ts';
import { Store, type Session } from './store.ts';
import { inferenceSchema, synthesisSchema, planSchema, fusedSchema, type ModelOperation, type ReasoningProvider } from './providers.ts';
import { schemaMatches, ungroundedValues } from './schema.ts';
import type { NativeExpression, NativeStep, NativeTool } from './native.ts';
import { LiveServices, mergePromptContext, missingPromptContext, promptBodyMergeReferences, promptMergeIsStructured, promptContextOutputSchema, providerOutputSchema, renderPrompt } from './prompts.ts';
import { turnClock, validateTimeZone, relativeDate } from './time-context.ts';
import { extractDates } from './date-extract.ts';
import { TraceRecorder } from './trace.ts';
import { parseToolProxyScope, type SignedSearcherBinding } from './searcher.ts';
import { wrapModerateWithCache } from './moderation-cache.ts';
import type { SignedWarmupBinding } from './sf-warmup.ts';
import { buildAgentforceInput, actionFunction, expandRecordInfos, normalizeDateArguments, normalizeNumericArguments, userInputFunction, suppliedAgentforceProfile } from './agentforce-input.ts';

const warmedCelBundles = new Set<string>();
const SF_PREWARM_COOLDOWN_MS = 5 * 60_000;
const sfPrewarmCooldown = new Map<string, number>();
export const resetSfPrewarmCooldownForTests = () => { sfPrewarmCooldown.clear(); };

type VerbatimMergeRequirement={value:string;fallback:'repair'|'append';visibility:'natural'|'internal'};
function mergeRequirements(results:any[]):VerbatimMergeRequirement[] {
  const byValue=new Map<string,VerbatimMergeRequirement>();
  for(const item of results)for(const requirement of item?.verbatimMergeRequirements??[])if(typeof requirement?.value==='string'&&requirement.value.length) {
    const previous=byValue.get(requirement.value),fallback=requirement.fallback==='append'?'append':'repair',visibility=requirement.visibility==='internal'?'internal':'natural';
    byValue.set(requirement.value,{value:requirement.value,fallback:previous?.fallback==='append'&&fallback==='append'?'append':'repair',visibility:previous?.visibility==='internal'||visibility==='internal'?'internal':'natural'});
  }
  return [...byValue.values()];
}
function missingVerbatimValues(text:string,requirements:VerbatimMergeRequirement[]) {return requirements.filter(requirement=>requirement.visibility==='natural'&&!text.includes(requirement.value));}
// Max action-dispatch rounds per turn. Confirm-after-act flows need lookup
// chains (customer -> record -> related record); 2 starves them into
// TOOL_BUDGET_EXHAUSTED. Policy may lower (never raise past 3); the model
// budget stays the runaway backstop.
export function maxToolRounds(policy:any):number {const v=policy?.budgets?.maxToolRounds;return Math.min(3,Number.isInteger(v)?v:3);}
function appendVerbatimValues(text:string,requirements:VerbatimMergeRequirement[]) {return text.trimEnd()+'\n'+requirements.filter(requirement=>requirement.visibility==='natural').map(requirement=>requirement.value).join('\n');}
const internalMergeDisclosure=/\b(?:raw|database|observations?|serialized|json|variables?|merge fields?|templates?|providers?|queries?)\b/i;

const ajv=new Ajv({strict:false,allErrors:true});
const inferValid=ajv.compile(inferenceSchema),synthesisValid=ajv.compile(synthesisSchema),planValid=ajv.compile(planSchema),fusedValid=ajv.compile(fusedSchema);
/**
 * Fuse substitution gate (pure, unit-tested). The fused reply may replace a
 * phase-5 synthesize call only when the current call context exactly matches
 * the context the fused call saw: same utterance/history/facts/instructions,
 * no action results (the fused call never saw any), and no verbatim
 * requirements (those need the full legacy path with its repair fallback).
 */
export function fuseContextReason(input:any,requirements:unknown[],fused:any):string {
  if(!fused)return 'no-fused';
  if(typeof fused.assessment?.needsAction!=='boolean')return 'no-assessment';
  if(fused.assessment.needsAction)return 'action-needed';
  if(input?.utterance!==fused.utterance)return 'utterance-mismatch';
  if(!Array.isArray(input?.results)||input.results.length)return 'results-present';
  if(!Array.isArray(requirements)||requirements.length)return 'verbatim-requirements';
  if(hash(input.history??[])!==hash(fused.history))return 'history-mismatch';
  if(hash(input.facts??{})!==hash(fused.facts))return 'facts-mismatch';
  // The fused call saw the instruction prefix available before phase 5's
  // dynamic `text` steps render additional fragments. Accept a prefix match:
  // the draft was authored against those exact instructions, and phase 5's
  // same validators (grounding/coverage/labels/synthetic-leak) still gate it.
  const actual=input.instructions??[],expected=fused.instructions??[];
  if(!Array.isArray(actual)||!Array.isArray(expected)||actual.length<expected.length)return 'instructions-mismatch';
  if(expected.some((value:unknown,index:number)=>hash(value)!==hash(actual[index])))return 'instructions-mismatch';
  return 'match';
}
export function fuseMatchesContext(input:any,requirements:unknown[],fused:{assessment:{needsAction:boolean};utterance:string;history:any;facts:any;instructions:any}):boolean {
  return fuseContextReason(input,requirements,fused)==='match';
}
export const phases=['phase1_intercept','phase2_joint_inference','phase3_state_transition','phase4_action_gating','phase5_execution_synthesis'];
// Proof-less success claims are errors: a reply claiming a completed lookup
// or mutation must cite result evidence (grounded()'s verb gate + the
// coversResults() positive citation check). Negated outcomes ("no records
// found") are reports, not claims. Mirrored by the e2e suite's reply
// grounding assert (tubot-sf-app/e2e/web-deploy-shot.ts); keep the verb
// lists in sync.
export const SUCCESS_CLAIM_RE=/\b(found|issued|created|updated|completed|summarized|located|retrieved|confirmed|verified|sent|refunded|refund issued|scheduled|processed|generated)\b/i;
const NEGATED_OUTCOME_RE=/\b(no|not|n't|never|nothing|none|unable|couldn|could not|cannot|can not|failed|fail|without|zero)\b[^.?!]{0,60}\b(found|located|retrieved|confirmed|verified|summarized|issued|created|updated|completed|processed|sent)\b/i;
// A result entry counts as a success when it explicitly succeeded, or when
// it carries action payload without a status (legacy/test shapes). Bare
// verbatim-requirement carriers are not results.
const isSuccessResult=(r:any)=>r&&typeof r==='object'&&(r.status==='SUCCESS'||(r.status==null&&(r.outputs!=null||r.arguments!=null||r.action!=null||r.id!=null||r.actionClass!=null)));
// Synthetic-substitute shapes from integrations.substitute(): a user-visible
// reply must never contain one (stranded map entry or model confabulation).
// Mirrored by the e2e suite's synthetic tripwire (web-deploy-shot.ts).
const SYNTHETIC_SHAPES=[/\bPerson [0-9a-f]{16}\b/,/\bemail-[0-9a-f]{16}@example\.invalid\b/,/\+1-202-555-\d{4}\b/,/\b[0-9a-f]{16} Example Street\b/,/\bOrganization [0-9a-f]{16}\b/,/\b2001:db8:[0-9a-f:]+\b/,/\b198\.(?:18|19)\.\d{1,3}\.\d{1,3}\b/];
const retryReply="I couldn't complete that request.";
const skip=(reason:string)=>({executed:false,reason});
// Amount-field evidence for grounded(): tool results often carry money
// embedded in prose snapshots ("Amount__c: 37") rather than numeric
// leaves, and hasNumber only sees standalone numerics — so replies
// citing tool-returned amounts failed UNGROUNDED_REPLY whenever no
// prior issue turn sat in-session (run 7 attempt-1 stage 10 FAIL;
// fresh-context confirms). Only amount-named fields count, so record
// IDs, dates, quantities, and phone-like fragments can never ground a
// $ claim. Fail-closed: unparseable input yields no evidence. The user
// utterance is never consulted (the anti-echo rule stays absolute);
// extend the field set only with a test proving the new name is
// money-semantic on its action's outputs.
/** Base field names (case-insensitive, optional __c suffix) whose
 * `Field: number` snapshot lines count as $ evidence. */
export const AMOUNT_EVIDENCE_FIELDS=new Set(['amount','total']);
const SNAPSHOT_AMOUNT_LINE_RE=/^([A-Za-z][A-Za-z0-9_.]*)\s*:\s*(-?\d+(?:\.\d+)?)\s*$/;
export function snapshotAmountEvidence(value:unknown,target:number,depth=0):boolean {
  if(depth>16)return false;
  if(typeof value==='string') {
    for(const raw of value.split('\n')) {
      const m=SNAPSHOT_AMOUNT_LINE_RE.exec(raw.trim());
      if(!m)continue;
      const base=m[1].replace(/__c$/i,'').toLowerCase();
      if(AMOUNT_EVIDENCE_FIELDS.has(base)&&Number(m[2])===target)return true;
    }
    return false;
  }
  if(Array.isArray(value))return value.some(v=>snapshotAmountEvidence(v,target,depth+1));
  if(value&&typeof value==='object')return Object.values(value).some(v=>snapshotAmountEvidence(v,target,depth+1));
  return false;
}
export function validValue(v: Variable,value: any): boolean {
  if(value===null)return v.kind==='linked'||v.kind==='mutable' && v.default===undefined;
  if (v.type==='string' && (typeof value!=='string' || value.length>4000)) return false;
  if (v.type==='boolean' && typeof value!=='boolean') return false;
  if (['number','integer','money','basis-points'].includes(v.type) && (!Number.isSafeInteger(value) || (v.min!==undefined && value<v.min) || (v.max!==undefined && value>v.max))) return false;
  if(v.type==='object' && value!==null && (typeof value!=='object' || Array.isArray(value))) return false;
  if(v.type.startsWith('list') && !Array.isArray(value)) return false;
  if(v.type.startsWith('list') && value.length>1000)return false;
  if(v.type==='list[string]' && value.some((item:any)=>typeof item!=='string'||item.length>4000))return false;
  if(v.enum && !v.enum.includes(value)) return false;
  return true;
}
// Retry every model failure, including provider, transport and response-schema
// errors. Transient failures absorb blips with exponential backoff and equal
// jitter (bounded at five attempts); classified permanent failures keep two
// short retries; budget exhaustion never retries.
export function modelRetryDelayMs(code:string,attempt:number,rand:()=>number=Math.random):number|null {
  if(attempt<0)return null;
  // Quota exhaustion cannot clear within a turn: fail fast instead of burning
  // the retry sequence (and its backoff sleeps) on attempts that cannot succeed.
  if(code==='MODEL_BUDGET_EXHAUSTED'||code==='TURN_TIME_BUDGET_EXHAUSTED'||code==='WORKERS_AI_ERROR_4006')return null;
  const backoff=(base:number)=>{if(attempt>3)return null;const half=Math.min(4000,base*2**attempt);return half+Math.floor(rand()*(half+1));};
  if(code==='PROVIDER_RATE_LIMIT'||code==='GOOGLE_HTTP_429'||code==='GROQ_HTTP_429'||code==='WORKERS_AI_HTTP_429')return backoff(1000);
  const transient=code==='GOOGLE_HTTP_400'
    ||/^GOOGLE_HTTP_(408|5\d\d)$/.test(code)
    ||code==='GOOGLE_TIMEOUT'||code==='GOOGLE_GATEWAY_NETWORK_ERROR'||code==='GOOGLE_RESPONSE_MISSING'
    ||code.startsWith('GOOGLE_GENERATION_INCOMPLETE_')
    ||code==='GROQ_HTTP_400'
    ||/^GROQ_HTTP_(408|5\d\d)$/.test(code)
    ||code==='GROQ_TIMEOUT'||code==='GROQ_GATEWAY_NETWORK_ERROR'||code==='GROQ_RESPONSE_MISSING'
    ||code.startsWith('GROQ_GENERATION_INCOMPLETE_')
    ||code==='PROVIDER_TIMEOUT'||code==='PRIMARY_TAIL_TIMEOUT'
    ||code==='REASONING_SCHEMA_INVALID'||code==='REASONING_JSON_INVALID'
    ||/^WORKERS_AI_HTTP_(400|408|5\d\d)$/.test(code)
    ||code.startsWith('WORKERS_AI_CALL_FAILED_')||code.startsWith('WORKERS_AI_ERROR_')
    ||code==='UNKNOWN_PROVIDER_FAILURE';
  if(!transient)return attempt>1?null:attempt===0?250:1000;
  return backoff(250);
}
export class Runtime {
  private trace=new TraceRecorder();
  private evaluations=0;
  private calls=0;
  private started=0;
  private modelRecords:any[]=[];
  private dispatched=0;
  private financialDispatches=0;
  private retryTurnId:number|null=null;
  private warnings:string[]=[];
  private activeState:Session|null=null;
  private execution?:Execution;
  private clock=0;
  private meter() { return {evaluations:this.evaluations,calls:this.calls,modelRecords:this.modelRecords,dispatched:this.dispatched,financialDispatches:this.financialDispatches,warnings:this.warnings}; }
  private restoreMeter(m:any) {this.evaluations=m.evaluations;this.calls=m.calls;this.modelRecords.push(...m.modelRecords);this.dispatched=m.dispatched;this.financialDispatches=m.financialDispatches;this.warnings=m.warnings;}
  private begin(s:Session,message:any,turn:any,pending?:PendingAction) {
    const previous=pending?clone(turn):undefined;
    this.trace.begin(turn);
    this.integrations?.begin(s,this.started+this.timeLimit,!!pending,this.trace,this.execution?.replaying);
    // Needle disabled: && s.integrations?.needle!=='activate'
    if(!pending && this.bundle.policy.actionMode!=='console'){this.clock=this.started;return;}
    const record=s.working.execution??={base:executionState(s),initialTurn:clone(turn),message:clone(message),clock:this.started,elapsed:0,entries:[]};
    this.clock=record.clock;
    this.execution=new Execution(record,s,{read:()=>this.meter(),restore:m=>this.restoreMeter(m)},pending);
    if(pending){this.started=Date.now()-record.elapsed;s.working.turn=clone(record.initialTurn);this.trace.begin(s.working.turn,previous);this.integrations?.begin(s,this.started+this.timeLimit,true,this.trace,this.execution?.replaying);}
  }
  private async save(s:Session,owner:string,extra?:Parameters<Store['save']>[2]) {
    if(!this.execution?.replaying)await this.store.save(s,owner,extra);
  }
  /** Turn-start SF token pre-warm: one tiny authenticated call fired
   * concurrently with the turn's first model call, so the first real
   * dispatch usually finds a warm token. Fire-and-forget by construction:
   * the promise is never awaited and every outcome (including synchronous
   * factory errors) is contained here, so a slow warmup can never delay
   * or fail the turn. A trace span records the outcome for observability. */
  private prewarmSfToken(s:Session) {
    try {
      if(this.bundle.policy.actionMode!=='real'||!s.sfOrg||!this.sfWarmup)return;
      const cooldownKey=`${s.tenant}:${s.sfOrg}:${s.sfChannelId??''}`;
      const now=Date.now();
      const lastWarmed=sfPrewarmCooldown.get(cooldownKey);
      if(lastWarmed!==undefined&&now-lastWarmed<SF_PREWARM_COOLDOWN_MS)return;
      if(sfPrewarmCooldown.size>1_000)sfPrewarmCooldown.clear();
      sfPrewarmCooldown.set(cooldownKey,now);
      const warm=this.sfWarmup();
      const span=this.trace.start('integration','SF token pre-warm',{org:s.sfOrg},this.execution?.replaying);
      const fired=s.sfChannelId
        ? warm.warmToken({teamId:s.tenant,orgId:s.sfOrg,channelId:s.sfChannelId})
        : warm.warmTokenForOrg({teamId:s.tenant,orgId:s.sfOrg});
      void fired.then(
        ()=>this.trace.end(span,{warmed:true}),
        error=>this.trace.end(span,{warmed:false},error),
      );
    } catch { /* pre-warm never delays or fails the turn */ }
  }
  private async pause(s:Session,owner:string,error:AwaitingStub) {
    const turn=s.working.turn;
    s.working.awaiting=error.pending;s.working.execution.elapsed=Date.now()-this.started;
    turn.status='AWAITING_STUB';turn.pendingAction=error.pending;
    turn.llmCallsThisTurn=this.calls;turn.modelCalls=clone(this.modelRecords);turn.stateAfter=this.snapshot(s);
    turn.turnOutput={conversationalText:'The agent is waiting for an action result.',conversationalTextGenerator:'action-result'};
    this.trace.finish(turn,'WAITING');
    this.stampLadderTurn(turn);
    await this.store.save(s,owner);
    this.reportAiUsage(turn);
    this.reportLadder(turn);
    return turn;
  }
  async resume(tenant:string,id:string,pendingId:string,output?:unknown) {
    await this.prepareFormats();this.reset();
    const owner=await this.store.acquire(tenant,id);
    try {
      const s=await this.store.load(tenant,id,'full');assert(s.bundleHash===this.bundle.bundleHash,'SESSION_BUNDLE_PIN_MISMATCH');
      assert(!s.reasoning || s.reasoning.provider===this.provider.provider && s.reasoning.model===this.provider.model,'SESSION_REASONING_PROVIDER_PIN_MISMATCH');
      const previous=s.working?.resumedIds?.includes(pendingId)?s.working.turn:s.trace.find(t=>t.continuationIds?.includes(pendingId));
      if(previous)return {...previous,duplicate:true};
      assert(!s.activationOutputsProvided,'ACTIVATION_OUTPUTS_REQUIRE_NEW_LIVE_SESSION');
      assert(!s.integrations||this.integrations,'INTEGRATION_PIPELINE_REQUIRED');
      const pending=s.working?.awaiting as PendingAction|undefined;
      assert(!s.handoff,'HANDOFF_PAUSED');
      assert(pending,'CONTINUATION_NOT_FOUND');
      assert(pending.id===pendingId,'CONTINUATION_STALE');
      assert(!s.ended && Date.now()<s.contentExpires,'SESSION_EXPIRED');
      assert(Date.now()-s.created<Math.min(7,this.bundle.policy.retention?.absoluteDays??7)*86400000,'SESSION_EXPIRED');
      const kind=pending.kind??'action',target=pending.target??this.action(pending.action).target;
      const outputKey=pending.outputKey??dependencyOutputKey(kind,target,pending.arguments);
      assert(outputKey===dependencyOutputKey(kind,target,pending.arguments),'CONTINUATION_OUTPUT_KEY_INVALID');
      const value=output;
      assert(value!==undefined,'DEPENDENCY_OUTPUT_REQUIRED');
      await this.validateDependencyOutput(s,pending,value);
      if(kind==='context')s.promptContext=mergePromptContext(s.promptContext??{},value,pending.arguments.fields as string[]);
      s.dependencyOutputs={...(s.dependencyOutputs??{}),[outputKey]:clone(value)};
      (s.working.resumedIds??=[]).push(pendingId);
      this.activeState=s;this.begin(s,s.working.execution.message,s.working.turn,pending);
      this.prewarmSfToken(s);
      const turn=s.working.turn,message=s.working.execution.message;
      delete s.working.awaiting;
      if(pending.fanout)s.working.fanout=clone(pending.fanout);
      const result=turn.kind==='session-init'?await this.executeInit(s,owner,turn):await this.executeUser(s,owner,message,turn);
      return result;
    } finally {await this.store.release(tenant,id,owner);}
  }
  private get modelLimit(){const maximum=this.bundle.nativeProgram?.orchestrator?24:8;return Math.min(maximum,this.bundle.policy.budgets?.maxLlmCalls??maximum,this.externalLimits?.maxCalls??24);}
  private get timeLimit(){const maximum=180000;return Math.min(maximum,this.bundle.policy.budgets?.phaseTimeoutMs??(this.bundle.nativeProgram?.orchestrator?maximum:60000));}
  constructor(private bundle:Bundle,private cel:Cel,private store:Store,private provider:ReasoningProvider,private fixtures:any,private services?:LiveServices,private externalLimits?:{maxCalls:number;depth:number},private integrations?:IntegrationPipeline,private toolProxy?:()=>SignedSearcherBinding,private sfWarmup?:()=>SignedWarmupBinding) {
    assert(bundle.engine==='agentforce','EINSTEIN_ENGINE_NOT_IMPLEMENTED');
    assert(bundle.policy.simulationOnly===true,'LIVE_EXECUTION_FORBIDDEN');
    assert(bundle.irVersion==='2','BUNDLE_RECOMPILE_REQUIRED');
    assert(bundle.policy.executionMode==='local-live' && fixtures?.mode==='local-live' && !fixtures.actions,'LIVE_FIXTURES_FORBIDDEN');
    assert((bundle.policy.actionMode==='console')===(fixtures?.actionMode==='console'),'ACTION_MODE_MISMATCH');
    assert((bundle.policy.actionMode==='real')===(fixtures?.actionMode==='real'),'ACTION_MODE_MISMATCH');
    const {bundleHash,...content}=bundle; assert(hash(content)===bundleHash,'BUNDLE_INTEGRITY_FAILED');
    assert(bundle.celEngine===cel.version,'CEL_ENGINE_VERSION_MISMATCH');
    if(this.integrations)wrapModerateWithCache(this.integrations);
    this.traceMethods();
  }
  /** One instrumentation boundary for both source interpreters and all execution paths. */
  private traceMethods() {
    type Spec={kind:string;name:(a:any[])=>string;input:(a:any[])=>unknown;output?:(a:any[],value:any)=>unknown};
    const state=(s:Session)=>({subagent:s.activeSubagent,topic:s.activeTopic,variables:s.variables});
    const specs={
      eval:{kind:'condition',name:()=> 'Evaluate CEL condition',input:([source,s,outputs])=>({expression:source,variables:s.variables,outputs})},
      nativeValue:{kind:'expression',name:()=> 'Evaluate expression',input:([expression,s,outputs])=>({expression,variables:s.variables,outputs})},
      write:{kind:'state',name:([,name])=>'Set '+name,input:([s,name,value,writer])=>({variable:name,previousValue:s.variables[name],value,writer}),output:([s,name])=>({variable:name,value:s.variables[name],provenance:s.provenance[name]})},
      template:{kind:'template',name:([id])=>'Render '+id,input:([id,slots])=>({template:id,slots})},
      route:{kind:'routing',name:()=> 'Route agent',input:([s])=>state(s)},
      gate:{kind:'gate',name:([a])=>'Check '+a.id,input:([a,s,init])=>({action:a.id,condition:a.gate,...state(s),init})},
      gating:{kind:'gate',name:()=> 'Discover available actions',input:([s])=>state(s)},
      nativeBindings:{kind:'binding',name:()=> 'Resolve tool inputs',input:([bindings,s,model,outputs])=>({bindings,variables:s.variables,model,outputs})},
      arguments:{kind:'binding',name:([a])=>'Build '+a.id+' inputs',input:([a,s,model])=>({bindings:a.bindings,variables:s.variables,model})},
      contract:{kind:'validation',name:([,,code])=>code.replace(/_INVALID$/,'').replaceAll('_',' ').toLowerCase(),input:([fields,value])=>({fields,value}),output:()=>({valid:true})},
      workflow:{kind:'workflow',name:([target])=>'Workflow '+target,input:([target,,,values])=>({target,inputs:values}),output:([,,,,record])=>record.workflow},
      connectedCall:{kind:'agent',name:([target])=>'Connected agent '+target,input:([target,,,values])=>({target,inputs:values}),output:([,,,,record])=>record.connection},
      nativeTransition:{kind:'routing',name:([target])=>'Transition to '+target,input:([target,s])=>({target,from:s.activeSubagent,topic:s.activeTopic}),output:([,,,record])=>record},
      nativeInvoke:{kind:'tool',name:([tool])=>tool.kind+' '+(tool.target??tool.action??''),input:([tool,, ,model])=>({tool,model}),output:([,,,,record,frame],control)=>({control,outputs:frame.outputs,returned:frame.returned,invocation:record.invocation})},
      nativeSynthesis:{kind:'agent',name:([s])=>'Agent '+s.activeSubagent,input:([s,,message])=>({message:message.text,...state(s)}),output:([,,,,frame])=>({reply:frame.reply,outputs:frame.outputs,control:frame.control})},
      normalTurn:{kind:'reasoning',name:()=> 'Agent reasoning',input:([s,,message])=>({message:message.text,...state(s)}),output:([,,,turn])=>turn.turnOutput},
      supervisor:{kind:'reasoning',name:()=> 'Plan and execute',input:([s,,message])=>({message:message.text,...state(s)}),output:([,,,turn])=>turn.turnOutput},
      dispatch:{kind:'action',name:([,,a])=>'Action '+a.id,input:([s,,a,model])=>({action:a.id,target:a.target,model,variables:s.variables})},
      result:{kind:'action',name:([a])=>'Invoke '+a.target,input:([a,args])=>({action:a.id,target:a.target,arguments:args})},
      call:{kind:'model',name:([operation])=>'Model '+operation,input:([operation,input,,round])=>({operation,round,input:this.activeState?.integrations?.inputPii?'Protected model input':input}),output:(_,value)=>this.activeState?.integrations&&(this.activeState.integrations.inputPii||this.activeState.integrations.outputPii)?this.integrations?.protectedKnown(this.activeState,value):value},
      validateArguments:{kind:'validation',name:([a])=>'Validate '+a.id+' inputs',input:([a,,model])=>({action:a.id,model,schema:a.inputs})},
      validateDependencyOutput:{kind:'validation',name:([,pending])=>'Validate '+pending.target+' output',input:([,pending,value])=>({schema:pending.outputSchema,value}),output:()=>({valid:true})},
      dependencyOutput:{kind:'dependency',name:([,kind,,target])=>'Resolve '+kind+' '+target,input:([,kind,,target,args,schema])=>({kind,target,arguments:args,schema})},
      confirmationRequired:{kind:'gate',name:([a])=>'Check confirmation for '+a.id,input:([a,s])=>({action:a.id,policy:a.confirmation,variables:s.variables})},
      presentConfirmation:{kind:'confirmation',name:([,,,id])=>'Present confirmation for '+id,input:([s,,,id])=>({action:id,...state(s)})},
      intercept:{kind:'intercept',name:([,,kind])=>'Intercept '+kind,input:([s,,kind])=>({kind,...state(s)}),output:([,,,turn])=>({procedure:turn.phases.intercept_procedure,reply:turn.turnOutput})},
      grounded:{kind:'validation',name:()=> 'Check response grounding',input:([text,facts,results])=>({text,facts,results})},
      inputForm:{kind:'input',name:()=> 'Request user input',input:([values,ids])=>({values,actions:ids})},
    } satisfies Record<string,Spec>;
    for(const name of Object.keys(specs) as Array<keyof typeof specs>) {
      const spec:Spec=specs[name],method=this[name] as (...args:any[])=>any;
      Object.defineProperty(this,name,{value:(...args:any[])=>this.trace.run(spec.kind,spec.name(args),spec.input(args),()=>method.apply(this,args),this.execution?.replaying,value=>spec.output?spec.output(args,value):value)});
    }
  }
  private action(id:string):Action { const a=this.bundle.policy.actions[id]; assert(a,'ACTION_NOT_FOUND'); return { ...a,id } as Action; }
  private async validateDependencyOutput(s:Session,pending:PendingAction,value:unknown) {
    if(pending.kind==='provider'||pending.kind==='context') {
      const code=pending.kind==='context'?'PROMPT_CONTEXT_INPUT_SCHEMA_INVALID':'PROMPT_PROVIDER_OUTPUT_SCHEMA_INVALID';
      assert(await schemaMatches(pending.outputSchema,value,async()=>false,pending.outputSchema,0,s.allowExtraOutputKeys===true),code);
      return;
    }
    await validateOutputs(this.action(pending.action),value,this.cel,s.allowExtraOutputKeys===true);
  }
  private async dependencyOutput(s:Session,kind:PendingAction['kind'],action:string,target:string,args:Record<string,unknown>,schema:Record<string,unknown>,operation:string) {
    const outputKey=dependencyOutputKey(kind,target,args),value=s.dependencyOutputs?.[outputKey];
    if(value===undefined)throw new AwaitingStub({id:crypto.randomUUID(),kind,action,target,arguments:clone(args),outputSchema:schema,outputKey,operation});
    const pending:PendingAction={id:'',kind,action,target,arguments:args,outputSchema:schema,outputKey,operation};
    await this.validateDependencyOutput(s,pending,value);
    return clone(value);
  }
  /** A single slow sample is retried once: transient tail latency passes, genuinely slow expressions still fail closed. */
  private async celSample<T>(sample:()=>Promise<T>,slow:(value:T)=>boolean):Promise<T> {
    const first=await sample();
    if(!slow(first))return first;
    if(++this.evaluations>(this.bundle.policy.budgets?.maxEvaluations ?? 200)) throw new Error('CEL_BUDGET_EXHAUSTED');
    return sample();
  }
  private async eval(source:string,s:Session,outputs:any={}) {
    if(++this.evaluations>(this.bundle.policy.budgets?.maxEvaluations ?? 200)) throw new Error('CEL_BUDGET_EXHAUSTED');
    assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
    const result=await this.celSample(()=>this.cel.evaluate(source,clone(s.variables),s.version,outputs),r=>r.durationUs>5000);
    if(result.durationUs>5000)return {...result,celOutcome:'ERROR',errorCode:'CEL_EVALUATION_TIME_BUDGET',failingConjuncts:['CEL_EVALUATION_TIME_BUDGET:'+result.durationUs]};
    return result;
  }
  private write(s:Session,name:string,value:any,writer:string,mutations:any[]) {
    const v=this.bundle.policy.variables[name];
    assert(v && v.kind==='mutable' && v.writers.includes(writer),'PROVENANCE_WRITER_DENIED:'+name);
    assert(validValue(v,value),'INVALID_STATE_VALUE:'+name);
    s.variables[name]=clone(value);
    s.provenance[name]={tier:v.tier,writer,mode:this.bundle.policy.executionMode,turn:s.turn};
    mutations.push({variable:name,newValue:clone(value),writer});
  }
  private template(id:string,slots:Record<string,any>={}) {
    const text=this.bundle.policy.templates[id]; assert(text!==undefined,'TEMPLATE_NOT_FOUND:'+id);
    const reply=text.replace(/\{\{([\w]+)\}\}/g,(_,name)=>{ assert(Object.hasOwn(slots,name),'TEMPLATE_SLOT_MISSING');return String(slots[name]); });
    return {conversationalText:reply,conversationalTextGenerator:'template:'+id,reasoning:id};
  }
  private snapshot(s:Session) { return {activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,...clone(s.variables)}; }
  private aiMeter=new TurnAiMeter();
  private ladderTraces:LadderAttempt[]=[];
  private reset() { this.trace=new TraceRecorder();this.execution=undefined;this.clock=0;this.started=Date.now();this.evaluations=0;this.calls=0;this.modelRecords=[];this.dispatched=0;this.financialDispatches=0;this.retryTurnId=null;this.warnings=[];this.aiMeter=new TurnAiMeter();this.ladderTraces=[];if(this.provider)this.provider.aiMeter=this.aiMeter;if(this.integrations)this.integrations.aiMeter=this.aiMeter;this.ladderProvider()?.setLadderContext({deadline:()=>this.started+this.timeLimit,onPass:(trace)=>{this.ladderTraces.push(...trace);}}); }
  /** The ladder provider when commands wired one (duck-typed so unit-built
   * runtimes with scripted providers keep legacy behavior untouched). */
  private ladderProvider():LadderReasoningProvider|null {
    const shaped=this.provider as unknown as Partial<LadderReasoningProvider>|null;
    return shaped && typeof shaped.setLadderContext==='function' ? shaped as LadderReasoningProvider : null;
  }
  /** Attaches the turn AI figures to the returned turn object. Callers must
   * invoke this strictly AFTER the final save: the figures are response-only
   * (plus a sampled log line) and must never reach D1. */
  private reportAiUsage(turn:any) {
    const usage=this.aiMeter.snapshot();
    turn.aiUsage=usage;
    maybeLogTurnAiUsage(turn.turnId,usage);
  }
  /** L4 failure reply: provider-side availability failures surface an
   * explicit temporarily-unavailable message (never faked content) while the
   * underlying code stays on turn.failure for ops. Only when the ladder is
   * wired; every other failure keeps the legacy retry reply. */
  private failureReply(code:string):{turnOutput:any;unavailable:boolean} {
    if(this.ladderProvider() && isAvailabilityFailure(code))return {turnOutput:{conversationalText:L4_UNAVAILABLE_REPLY,conversationalTextGenerator:'ladder:L4'},unavailable:true};
    return {turnOutput:{conversationalText:retryReply},unavailable:false};
  }
  private failTurn(turn:any,code:string):void {
    turn.failure=code;
    const reply=this.failureReply(code);
    turn.turnOutput=reply.turnOutput;
    if(reply.unavailable)turn.unavailable=true;
  }
  /** Stamps durable ladder evidence on the turn BEFORE its save: the rung
   * attempt log plus the L3 DEGRADED flag with its explicit recall-gate
   * exemption. Metrics and logs stay in reportLadder (post-save, D1-free). */
  private stampLadderTurn(turn:any):void {
    if(this.ladderProvider())turn.ladderAttempts=[...this.ladderTraces];
    const degraded=(this.integrations as unknown as {degradedThisTurn?:{reason:string;lanes:string[]}|null}|undefined)?.degradedThisTurn??null;
    if(degraded && !turn.trustRecallExemption) {
      turn.degradedTrust={degraded:true,reason:degraded.reason,lanes:[...degraded.lanes]};
      // The recall exemption is NER-detection semantics only; a skipped
      // LAYA handoff scan is a different degradation (the bundle's own
      // keyword/interrupt handoff rules still ran) and warns distinctly.
      const detectLanes=degraded.lanes.filter(l=>l!=='handoff');
      if(detectLanes.length) {
        turn.trustRecallExemption={exempt:true,reason:'DEGRADED_DETERMINISTIC_ONLY',detail:'Detection ran deterministic-only (trust deterministic layers + local fast nets) with no model NER; recall below the 100% full-fidelity bar is expected and explicitly exempted, never a silent pass.',lanes:[...detectLanes]};
        turn.warnings=[...new Set([...(turn.warnings??[]),'TRUST_RECALL_EXEMPT:DEGRADED_DETERMINISTIC_ONLY'])];
      }
      if(degraded.lanes.includes('handoff')) {
        turn.warnings=[...new Set([...(turn.warnings??[]),'HANDOFF_SCAN_SKIPPED:LAYA_UNAVAILABLE'])];
      }
    }
  }
  /** Post-save ladder accounting: in-memory counters plus the per-turn log
   * line. Callers invoke this next to reportAiUsage, strictly after the
   * final save, so metrics never reach D1. */
  private reportLadder(turn:any):void {
    if(!this.ladderProvider() && !(this.integrations as unknown as {degradedThisTurn?:unknown}|undefined)?.degradedThisTurn)return;
    const engaged=this.ladderTraces.some(a=>a.rung!=='primary'||!a.ok||a.skipped);
    const summary={turnId:turn.turnId,engaged,rungs:this.ladderTraces.map(a=>(a.skipped?a.rung+':skipped:'+a.skipReason:a.rung+':'+(a.ok?'ok':'fail:'+(a.errorCode??'ERROR')))),ok:!turn.failure,unavailable:turn.unavailable===true,degraded:turn.trustRecallExemption?.exempt===true};
    recordLadderTurn(summary);
    maybeLogLadderTurn(summary);
  }
  private nativeAgent(s:Session) {return this.bundle.nativeProgram?.agents[s.activeSubagent];}
  private async nativeValue(expression:NativeExpression,s:Session,outputs:any={}) {
    assert(++this.evaluations<=(this.bundle.policy.budgets?.maxEvaluations??200),'CEL_BUDGET_EXHAUSTED');
    const result=await this.celSample(()=>this.cel.value(expression.cel,s.variables,outputs),r=>r.success&&(r.execution_time_us??0)>5000);
    assert(result.success && (result.execution_time_us??0)<=5000,'SOURCE_EXPRESSION_EVALUATION_FAILED');
    return result.value;
  }
  private async nativeBindings(bindings:any,s:Session,model:any,outputs:any={},fields:Record<string,any>={}) {
    const values:any={};
    for(const [name,b] of Object.entries<any>(bindings)) {
      if(b.model) {
        if(!Object.hasOwn(model,name) && (b.optional===true || fields[name]?.required===false))continue;
        assert(Object.hasOwn(model,name),'ARGUMENT_REQUIRED:'+name);values[name]=model[name];
      }
      else if(b.variable)values[name]=s.variables[b.variable];
      else if(Object.hasOwn(b,'literal'))values[name]=b.literal;
      else values[name]=await this.nativeValue(b.expression,s,outputs);
    }
    return values;
  }
  private scope(frame:any) {return {...frame.outputs,...frame.returned,__inputs:frame.inputs??{},__event:frame.event??{}};}
  private async contract(fields:Record<string,any>,value:any,code:string) {
    const schema=outputSchema({outputs:fields});
    assert(await schemaMatches(schema,value,async()=>false),code);
  }
  private async workflow(target:string,s:Session,owner:string,values:any,record:any,parent:any,depth:number) {
    assert(depth<8,'WORKFLOW_DEPTH_BUDGET');
    const workflow=this.bundle.nativeProgram?.workflows[target];assert(workflow,'WORKFLOW_NOT_FOUND:'+target);
    await this.contract(workflow.inputs,values,'WORKFLOW_INPUT_SCHEMA_INVALID');
    const caller={subagent:s.activeSubagent,topic:s.activeTopic};
    const recoveredRequirements=this.retryMergeRequirements(s);
    const frame={inputs:clone(values),outputs:{},returned:{} as Record<string,any>,fragments:[],results:recoveredRequirements.length?[{verbatimMergeRequirements:recoveredRequirements}]:[],message:parent.message,event:parent.event,reply:undefined as any,control:undefined as any};
    record.workflow={target,inputs:clone(values),status:'RUNNING'};
    try {
      const control=await this.nativeSteps(workflow.steps,s,owner,record.workflow,frame,depth+1);
      if(control)frame.control=control;
      if(!frame.control && workflow.agent) {
        if(workflow.agent.startsWith('connected_subagent.') || this.bundle.nativeProgram!.connected[workflow.agent]) {
          const result=await this.connectedCall(workflow.agent.startsWith('connected_subagent.')?workflow.agent.slice(19):workflow.agent,s,owner,values,record.workflow,frame,depth+1);
          if(result)frame.control=result;
          frame.reply=record.workflow.connection?.reply;
          for(const name of Object.keys(workflow.outputs))if(Object.hasOwn(frame.outputs,name))frame.returned[name]=(frame.outputs as any)[name];
        } else {
          await this.nativeTransition(workflow.agent.startsWith('subagent.')?workflow.agent.slice(9):workflow.agent,s,owner,record.workflow);
          await this.nativeSynthesis(s,owner,{...parent.message,text:workflow.prompt??parent.message.text},record.workflow,frame,depth+1);
        }
      } else if(!frame.control && workflow.prompt) {
        const requirements=mergeRequirements(frame.results);
        const response=await this.synthesisWithVerbatim({instructions:[workflow.prompt],facts:{inputs:values},results:frame.results,tools:[]},s,0,requirements,async value=>{assert(typeof value.reply==='string','WORKFLOW_REPLY_REQUIRED');});
        frame.reply=response.reply;
      }
      if(frame.reply!==undefined && Object.hasOwn(workflow.outputs,'reply') && !Object.hasOwn(frame.returned,'reply'))frame.returned.reply=frame.reply;
      const requirements=mergeRequirements(frame.results);
      if(frame.control && ['escalate','end','confirmation'].includes(frame.control.kind)) {
        Object.assign(record.workflow,{status:'INTERRUPTED',control:clone(frame.control),outputs:clone(frame.returned),reply:frame.reply??null});
        parent.outputs=frame.returned;parent.results.push({workflow:target,status:'INTERRUPTED',control:frame.control,...(requirements.length?{verbatimMergeRequirements:requirements}:{})});
        return frame.control;
      }
      await this.contract(workflow.outputs,frame.returned,'WORKFLOW_OUTPUT_SCHEMA_INVALID');
      Object.assign(record.workflow,{status:'SUCCESS',outputs:clone(frame.returned),reply:frame.reply??null});
      parent.outputs=frame.returned;parent.results.push({workflow:target,status:'SUCCESS',outputs:frame.returned,reply:frame.reply??null,...(requirements.length?{verbatimMergeRequirements:requirements}:{})});
      if(frame.control)return frame.control;
      return null;
    } catch(e) {
      if(e instanceof AwaitingStub)throw e;
      const code=(e as Error).message;Object.assign(record.workflow,{status:'FAILURE',code});
      this.warnings.push('workflow '+target+': '+code);parent.outputs={};parent.results.push({workflow:target,status:'FAILURE',code});
      return {kind:'failed-call'};
    } finally {s.activeSubagent=caller.subagent;s.activeTopic=caller.topic;await this.save(s,owner);}
  }
  private async connectedCall(target:string,s:Session,owner:string,values:any,record:any,frame:any,depth:number):Promise<any> {
    assert(depth+(this.externalLimits?.depth??0)<8,'DELEGATION_DEPTH_BUDGET');
    const connection=this.bundle.nativeProgram?.connected[target];assert(connection,'CONNECTED_SUBAGENT_NOT_FOUND');
    await this.contract(connection.inputs,values,'CONNECTED_INPUT_SCHEMA_INVALID');
    const key=hash([s.id,s.turn,'connected:'+target,values]);
    const existing=this.execution?.replaying?null:await this.store.intent(s.tenant,s.id,key);
    if(existing){assert(existing.status==='complete','CONNECTED_INTENT_RECOVERY_REQUIRED');record.connection=existing.connection;frame.outputs=clone(existing.connection.outputs??{});frame.results.push(existing.connection);return existing.control??null;}
    if(!this.execution?.replaying)assert(!(await this.store.pendingActions(s.tenant,s.id)).includes('connected:'+target),'CONNECTED_INTENT_RECOVERY_REQUIRED');
    assert(this.services && this.bundle.policy.executionMode==='local-live','LIVE_CONNECTION_REQUIRED');
    assert(++this.dispatched<=(this.bundle.nativeProgram?.orchestrator?12:8),'ACTION_BUDGET_EXHAUSTED');
    const remaining=this.modelLimit-this.calls;assert(remaining>0,'MODEL_BUDGET_EXHAUSTED');
    assert(!s.handoff,'HANDOFF_PAUSED');
    // Needle disabled: assert(s.integrations?.needle!=='activate','NEEDLE_CONNECTED_EXECUTION_DISABLED');
    const protection=s.integrations && (s.integrations.inputPii||s.integrations.outputPii||s.integrations.inputToxicity||s.integrations.outputToxicity)?s.integrations:undefined;
    if(protection)assert(this.bundle.policy.connections?.[connection.target]?.modelProtection==='agentcode-v1','CONNECTED_MODEL_PROTECTION_REQUIRED');
    await this.save(s,owner,{intent:{key,payload:{status:'pending',action:'connected:'+target,argsHash:hash(values),mode:'local-live'}}});
    const invoke=async()=>{const response=await this.services!.invoke(this.bundle.policy.connections?.[connection.target],s.tenant,values,key,connection.target,{calls:remaining,depth:(this.externalLimits?.depth??0)+1,integrations:protection});return this.integrations?this.integrations.output(s,response):response;};
    const response=this.execution?await this.execution.run('connected',[target,values,key],invoke):await invoke();
    assert(Number.isInteger(response.modelCalls) && response.modelCalls>=0 && response.modelCalls<=remaining,'CONNECTED_MODEL_BUDGET_INVALID');
    this.calls+=response.modelCalls;
    this.modelRecords.push({operation:'connected',provider:'connected-worker',model:null,calls:response.modelCalls,status:response.status});
    if(response.status==='FAILURE') {
      const code=typeof response.errorCode==='string'?response.errorCode:'CONNECTED_CALL_FAILED';
      record.connection={target,uri:connection.target,status:'FAILURE',inputs:clone(values),code,idempotencyKey:key,provenance:'live',receipt:response.sessionId??null};
      await this.save(s,owner,{intent:{key,payload:{status:'complete',action:'connected:'+target,connection:record.connection,control:{kind:'failed-call'}}}});
      this.warnings.push('connected '+target+': '+code);frame.outputs={};frame.results.push(record.connection);return {kind:'failed-call'};
    }
    assert(response.status==='SUCCESS' && response.outputs && typeof response.outputs==='object' && typeof response.reply==='string','CONNECTED_RESPONSE_INVALID');
    if(!response.escalation)await this.contract(connection.outputs,response.outputs,'CONNECTED_OUTPUT_SCHEMA_INVALID');
    record.connection={target,uri:connection.target,status:'SUCCESS',inputs:clone(values),outputs:clone(response.outputs),reply:response.reply,receipt:response.sessionId??null,idempotencyKey:key,provenance:'live'};
    frame.outputs=clone(response.outputs);frame.results.push(record.connection);
    const control=response.escalation ? {kind:'escalate',delegateEscalation:connection.delegateEscalation,owner:connection.delegateEscalation?'connected':'caller',target:connection.target,receipt:response.sessionId??null} : await this.nativeSteps(connection.after,s,owner,record.connection,frame,depth+1);
    await this.save(s,owner,{intent:{key,payload:{status:'complete',action:'connected:'+target,connection:record.connection,control}}});
    return control;
  }
  private async nativeSteps(steps:NativeStep[],s:Session,owner:string,record:any,frame:any={outputs:{},fragments:[],results:[]},depth=0):Promise<any> {
    assert(depth<16,'DIRECTIVE_DEPTH_BUDGET');record.directives??=[];
    for(const step of steps) {
      const item:any={kind:step.kind,source:step.span,executed:true};record.directives.push(item);(record.execution??=[]).push(item);
      const span=this.trace.start('step',step.kind+(('target' in step&&step.target)?' '+step.target:''),step,this.execution?.replaying);let fault:unknown;
      try {
      if(step.kind==='if') {
        item.evaluation=await this.eval(step.condition.cel,s,this.scope(frame));
        if(item.evaluation.celOutcome==='ERROR'){item.executed=false;item.reason='condition-error';throw new Error('SOURCE_CONDITION_EVALUATION_FAILED:'+(item.evaluation.errorCode??'CEL_ERROR'));}
        const control=await this.nativeSteps(item.evaluation.celOutcome==='TRUE'?step.steps:step.otherwise,s,owner,item,frame,depth+1);if(control)return control;
      } else if(step.kind==='text') {
        let text='';
        for(const part of step.parts)text+=part.text??(part.action?'[action:'+part.action+']':String(await this.nativeValue(part.expression,s,this.scope(frame))));
        frame.fragments.push(text);item.promptFragment=text;
      } else if(step.kind==='set') {
        item.mutations=[];item.expression=step.expression;const value=await this.nativeValue(step.expression,s,this.scope(frame));
        this.write(s,step.target,value,step.writer,item.mutations);await this.save(s,owner);
      } else if(step.kind==='output') {
        frame.returned[step.target]=await this.nativeValue(step.expression,s,this.scope(frame));item.output=step.target;
      } else if(step.kind==='invoke') {
        const control=await this.nativeInvoke(step.tool,s,owner,{},item,frame,depth+1);if(control?.kind==='failed-call')continue;if(control)return control;
      } else if(step.kind==='transition') {
        await this.nativeTransition(step.target,s,owner,item);return {kind:'transition'};
      } else if(step.kind==='escalate')return {kind:'escalate'};
      } catch(error){fault=error;throw error;} finally {this.trace.end(span,item,fault,item.executed===false?'SKIPPED':undefined);}
    }
    return null;
  }
  private async nativeTransition(target:string,s:Session,owner:string,record:any) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===target);assert(agent,'SOURCE_TRANSITION_TARGET_REQUIRED');
    record.from=s.activeSubagent;record.to=target;record.topicBefore=s.activeTopic;s.activeSubagent=target;
    if(!agent.topics.includes(s.activeTopic))s.activeTopic=agent.topics[0];
    record.topicAfter=s.activeTopic;await this.save(s,owner);
  }
  private async nativeInvoke(tool:NativeTool,s:Session,owner:string,model:any,record:any,frame:any,depth=0):Promise<any> {
    assert(depth<16,'DELEGATION_DEPTH_BUDGET');
    if(tool.condition){record.availability=await this.eval(tool.condition.cel,s);assert(record.availability.celOutcome==='TRUE','SOURCE_TOOL_NOT_AVAILABLE');}
    const fields=tool.kind==='action'?this.action(tool.action!).inputs:tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:null;
    const values=await this.nativeBindings(tool.bindings,s,model,this.scope(frame),fields??undefined);
    if(fields)assert(Object.keys(model).every(name=>Object.hasOwn(fields,name)),'SOURCE_TOOL_ARGUMENT_UNDECLARED');
    if(fields)for(const name of Object.keys(fields))if(!Object.hasOwn(tool.bindings,name) && Object.hasOwn(model,name))values[name]=model[name];
    if(tool.kind==='connected') {
      const control=await this.connectedCall(tool.target!,s,owner,values,record,frame,depth);
      if(control)return control;
      if(tool.transfer){frame.reply=record.connection.reply;return {kind:'connected-reply'};}
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='workflow') {
      const control=await this.workflow(tool.target!,s,owner,values,record,frame,depth);
      if(control)return control;
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='action') {
      const gating=await this.gating(s);record.gating=gating;
      if(!gating.availableActions.includes(tool.action!)) {
        const pending=await this.presentConfirmation(s,owner,record,tool.action!);
        if(pending)return {kind:'confirmation',reply:pending};
      }
      assert(gating.availableActions.includes(tool.action!),'SOURCE_ACTION_NOT_EXPOSED');
      const base=this.action(tool.action!);
      const bindings={...base.bindings,...Object.fromEntries(Object.entries(values).map(([name,value])=>[name,{literal:value}]))};
      const invocation=await this.dispatch(s,owner,{...base,bindings,writes:{}},{});
      const required=invocation.verbatimMergeRequirements??[],recordedInvocation={...invocation};delete recordedInvocation.verbatimMergeRequirements;
      record.invocation=recordedInvocation;
      if(invocation.result.status==='LOGGED'){frame.outputs={};frame.reply=invocation.result.message+'\nNo action output was generated.';return {kind:'console-action'};}
      assert(invocation.result.status==='SUCCESS','SOURCE_ACTION_FAULT');
      if(base.ownershipFromOutput)assert(invocation.result.outputs[base.ownershipFromOutput]===s.variables.contact_id,'SOURCE_OWNERSHIP_DENIED');
      frame.outputs=invocation.result.outputs;
      frame.results.push({action:base.id,actionClass:base.class,status:'SUCCESS',arguments:clone(invocation.arguments),outputs:Object.fromEntries(Object.entries(frame.outputs).filter(([name])=>outputVisibleToAgent(base,name))),...(required.length?{verbatimMergeRequirements:required}:{})});
      return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='setVariables') {
      record.mutations=[];for(const [name,value] of Object.entries(values)) {
        const v=this.bundle.policy.variables[name],topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
        assert(v?.tier>=2 && v.writers.includes('model') && v.operations.includes('overwrite') && topic.extraction.includes(name),'SOURCE_MODEL_WRITE_DENIED');
        const evidence=model.evidence?.[name];assert(typeof evidence==='string' && frame.message.text.includes(evidence) && evidence.includes(String(value)),'SOURCE_MODEL_EVIDENCE_REQUIRED');
        assert(!v.identityAdjacent || v.overwritePolicy==='free','IDENTITY_OVERWRITE_CONFIRMATION_REQUIRED');
        this.write(s,name,value,'model',record.mutations);
      }
      await this.save(s,owner);return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
    }
    if(tool.kind==='transition'){await this.nativeTransition(tool.target!,s,owner,record);return {kind:'transition'};}
    if(tool.kind==='escalate'||tool.kind==='end'){record.termination={kind:tool.kind,source:'agent-script'};return {kind:tool.kind};}
    const parent={subagent:s.activeSubagent,topic:s.activeTopic};record.delegation={target:tool.target,inputs:clone(values),returnTo:parent};
    await this.nativeTransition(tool.target!,s,owner,record.delegation);
    const child:any={message:frame.message,inputs:values,outputs:{},results:[],fragments:[],event:frame.event};
    try {await this.nativeSynthesis(s,owner,frame.message,record.delegation,child,depth+1);}
    finally {s.activeSubagent=parent.subagent;s.activeTopic=parent.topic;await this.save(s,owner);}
    frame.outputs={reply:child.reply??''};const requirements=mergeRequirements(child.results);frame.results.push({subagent:tool.target,status:'SUCCESS',outputs:frame.outputs,...(requirements.length?{verbatimMergeRequirements:requirements}:{})});
    record.delegation.outputs=clone(frame.outputs);
    if(child.control)return child.control;
    return this.nativeSteps(tool.steps,s,owner,record,frame,depth+1);
  }
  private async nativeSynthesis(s:Session,owner:string,message:any,record:any,frame:any,depth=0):Promise<void> {
    assert(depth<16,'DELEGATION_DEPTH_BUDGET');record.executed=true;record.synthesisMode='LLM';record.modelId=this.provider.model;
      frame.message=message;frame.fragments=[];
    for(let moves=0;moves<16;moves++) {
      const native=this.nativeAgent(s);assert(native,'NATIVE_AGENT_REQUIRED:'+s.activeSubagent);
      frame.fragments.push(...(native.bundleInstructions??[]));
      const before=frame.preparedAgent===native.id ? null : await this.nativeSteps(native.before,s,owner,record,frame,depth);
      frame.preparedAgent=null;
      const control=before??await this.nativeSteps(native.instructions,s,owner,record,frame,depth);
      if(control?.kind==='transition')continue;
      if(control){frame.control=control;await this.nativeSteps(native.after,s,owner,record,frame,depth);return;}
      for(let round=0;round<=maxToolRounds(this.bundle.policy);round++) {
        if(round>0)for(const tool of native.tools)if(tool.kind==='action' && (!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE')) {
          const confirmation=await this.presentConfirmation(s,owner,record,tool.action!);if(confirmation){frame.control={kind:'confirmation',reply:confirmation};return;}
        }
        const gate=await this.gating(s);record.gating=gate;
        const tools:any[]=[];
        for(const tool of native.tools) {
          const allowed=!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE';
          if(allowed && (tool.kind!=='action' || gate.availableActions.includes(tool.action!)))tools.push({id:tool.id,sourceAction:tool.action??null,description:tool.description,kind:tool.kind,inputs:tool.action?this.action(tool.action).inputs:tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:{},bindings:tool.bindings});
        }
        const saving=s.working?.turn?.callSaving!==false;
        if(saving&&moves===0&&round===0&&native.tools.length&&native.tools.every(tool=>tool.kind==='transition')){
          const allowed=[];
          for(const tool of native.tools)if(!tool.condition||(await this.eval(tool.condition.cel,s)).celOutcome==='TRUE')allowed.push(tool);
          const target=resolveRouterBypass({tools:allowed,subagents:this.bundle.policy.subagents,candidates:s.working?.turn?.phases?.phase2_joint_inference?.topicCandidates});
          if(target){const hop:any={round,activeSubagent:s.activeSubagent,autoTransition:{to:target}};record.calls??=[];record.calls.push(hop);await this.nativeTransition(target,s,owner,hop);break;}
        }
        let fanoutReply:any=null,fanoutSpecs:Array<{name:string;items:string[]}>|null=null;
        if(saving&&(!this.execution||this.execution.prefixExhausted)&&s.working?.fanout){
          const fanoutState=s.working.fanout,fanoutAction=this.action(fanoutState.action);
          const remaining=fanoutRemaining(fanoutState.specs,frame.results,fanoutAction.id);
          if(!remaining.length)delete s.working.fanout;
          else{const args:any={};for(const spec of fanoutState.specs)args[spec.name]=spec.items[remaining[0]];fanoutSpecs=fanoutState.specs;fanoutReply={kind:'action',action:fanoutState.tool,arguments:args};}
        }
        const topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
        const facts=Object.fromEntries(topic.visible.filter(name=>this.bundle.policy.variables[name]?.tier>0).map(name=>[name,{value:s.variables[name],source:s.provenance[name]}]));
        const requirements=mergeRequirements(frame.results);
        if(!fanoutReply&&saving&&!this.execution?.replaying){const echo=composeEchoReply(frame.results);if(echo!==null){let sound=false;try{assert(this.grounded(echo,facts,frame.results),'UNGROUNDED_REPLY');assert(this.coversResults(echo,frame.results),'RESULT_COVERAGE_INCOMPLETE');sound=true;}catch{/* fall through to the model path */}if(sound){frame.reply=echo;record.calls??=[];record.calls.push({round,activeSubagent:s.activeSubagent,echoReply:frame.results.length});break;}}}
        const reply=fanoutReply??await this.synthesisWithVerbatim({utterance:message.text,activeSubagent:s.activeSubagent,sourcePolicies:this.sourcePolicies(s),instructions:frame.fragments,facts,results:frame.results,tools,history:s.history,callSaving:saving},s,round,requirements,async reply=>{
          try {
            if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,frame.results),'UNGROUNDED_REPLY');assert(this.coversResults(reply.reply,frame.results),'RESULT_COVERAGE_INCOMPLETE');assert(this.labelsMatch(reply.reply,frame.results),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(reply.reply,facts,frame.results),'PII_SYNTHETIC_LEAK');return;}
            assert(tools.some(t=>t.id===reply.action),'ACTION_NOT_EXPOSED');
            const tool=native.tools.find(t=>t.id===reply.action)!;
            if(tool.kind==='action'){
              const base=this.action(tool.action!);
              if(this.hasMergedArguments(reply.arguments) && !this.mergedOverride(reply)) {
                const split=saving&&base.class==='C'?autosplitMergedArgs(base.inputs,reply.arguments??{}):null;
                assert(split!==null,'MERGED_ACTION_ARGUMENTS');
                reply.arguments=split;
              }
              const specs=saving?fanoutItems({inputs:base.inputs,args:reply.arguments??{}}):null;
              if(specs){for(let index=0;index<specs[0].items.length;index++){const perItem:any={...(reply.arguments??{})};for(const spec of specs)perItem[spec.name]=spec.items[index];const itemValues=await this.nativeBindings(tool.bindings,s,perItem,frame.outputs,base.inputs);await this.validateArguments({...base,bindings:{...base.bindings,...Object.fromEntries(Object.entries(itemValues).map(([name,value])=>[name,{literal:value}]))}},s,{});}return;}
              const values=await this.nativeBindings(tool.bindings,s,reply.arguments??{},frame.outputs,base.inputs);
              await this.validateArguments({...base,bindings:{...base.bindings,...Object.fromEntries(Object.entries(values).map(([name,value])=>[name,{literal:value}]))}},s,{});
            }
          } catch(e) {(record.synthesisDecisions??=[]).push({round,kind:'rejected',action:reply.action??'(reply)',arguments:clone(reply.arguments??(reply.reply!==undefined?{reply:reply.reply}:{})),rejectionCode:(e as Error).message});throw e;}
        });
        record.calls??=[];const callRecord={round,activeSubagent:s.activeSubagent,exposedTools:tools.map(t=>t.id)};record.calls.push(callRecord);(record.execution??=[]).push(callRecord);
        if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,frame.results),'UNGROUNDED_REPLY');assert(this.coversResults(reply.reply,frame.results),'RESULT_COVERAGE_INCOMPLETE');assert(this.labelsMatch(reply.reply,frame.results),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(reply.reply,facts,frame.results),'PII_SYNTHETIC_LEAK');frame.reply=reply.reply;break;}
        assert(round<2,'TOOL_BUDGET_EXHAUSTED');assert(tools.some(t=>t.id===reply.action),'ACTION_NOT_EXPOSED');
        const tool=native.tools.find(t=>t.id===reply.action)!;const invocation:any={tool:tool.id,source:tool.span};
        const modelSpecs=!fanoutReply&&saving&&tool.kind==='action'?fanoutItems({inputs:this.action(tool.action!).inputs,args:reply.arguments??{}}):null;
        const invokeArguments=modelSpecs?fanoutArguments(reply.arguments??{},modelSpecs,0):(reply.arguments??{});
        if(modelSpecs||fanoutSpecs)s.working.fanout={tool:reply.action,action:tool.action!,specs:clone(modelSpecs??fanoutSpecs)!};
        Object.assign(record.calls.at(-1),{request:{action:reply.action,arguments:clone(reply.arguments??{})},...((modelSpecs||fanoutSpecs)?{fanout:{items:(modelSpecs??fanoutSpecs)![0].items.length}}:{}),invocation});
        let control;
        try {control=await this.nativeInvoke(tool,s,owner,invokeArguments,invocation,frame,depth);}
        catch(error){if((modelSpecs||fanoutSpecs)&&error instanceof AwaitingStub)error.pending.fanout={tool:reply.action,action:tool.action!,specs:clone(modelSpecs??fanoutSpecs)!};throw error;}
        if(control?.kind==='transition')break;
        if(control?.kind==='failed-call')continue;
        if(control){frame.control=control;return;}
      }
      if(s.activeSubagent!==native.id)continue;
      const after=await this.nativeSteps(native.after,s,owner,record,frame,depth);
      if(after?.kind==='transition')continue;
      if(after)frame.control=after;
      return;
    }
    throw new Error('TRANSITION_BUDGET_EXHAUSTED');
  }
  private static readonly warmedFormatBundles = new Set<string>();
  private async prepareFormats() {
    const formatKey = this.bundle.bundleHash;
    if (formatKey && Runtime.warmedFormatBundles.has(formatKey)) return;
    // A receiver may load a bundle compiled by another CEL Worker. Prepare
    // those expressions locally before enforcing measured execution limits.
    // Independent warmups issue together; asserts still run in bundle order.
    const nativeExpressions=this.bundle.nativeProgram?.expressions??[];
    const nativeCompiled=await Promise.all(nativeExpressions.map(expression=>this.cel.compile(expression.cel)));
    for(const compiled of nativeCompiled)assert(compiled.valid,'SOURCE_EXPRESSION_COMPILE_FAILED');
    // n-cel's timing includes cold WASM/regex initialization. Prepare format
    // programs before the measured lifecycle, including after a local restart.
    const patterned=Object.values(this.bundle.policy.variables).filter(v=>v.pattern)
      .map(v=>'variables.formatValue.matches('+JSON.stringify(v.pattern)+')');
    const patternedCompiled=await Promise.all(patterned.map(expression=>this.cel.compile(expression)));
    for(const compiled of patternedCompiled)assert(compiled.valid,'FORMAT_PROGRAM_INVALID');
    await Promise.all(patterned.map(expression=>this.cel.evaluate(expression,{formatValue:''})));
    // Warm the evaluate path itself: the first measured call (usually session
    // routing) must not pay WASM cold-start against its 5ms budget.
    await this.cel.evaluate('true',{});
    // Warm every other unique measured CEL program: route and gate conditions,
    // interrupt conditions, and all action schema patterns (including shared
    // Salesforce type definitions). First-compile cost must not surface as
    // spurious schema or gating failures on the first turn that uses them.
    const programs=new Set<string>();
    for(const a of this.bundle.policy.subagents)if(a.entryCondition)programs.add(a.entryCondition);
    for(const a of Object.values(this.bundle.policy.actions))if(a.gate)programs.add(a.gate);
    for(const r of this.bundle.policy.interrupts??[])if(r.condition)programs.add(r.condition);
    const patterns=new Set<string>();
    const collect=(node:any):void=>{if(!node||typeof node!=='object')return;if(typeof node.pattern==='string')patterns.add(node.pattern);for(const v of Object.values(node))collect(v);};
    for(const [id,a] of Object.entries(this.bundle.policy.actions)){collect(actionFunction(this.bundle,id).parameters);collect(a.inputs);collect(a.outputs);collect((a as any).outputSchema);}
    await Promise.all([...programs].map(source=>this.cel.evaluate(source,{})));
    await Promise.all([...patterns].map(pattern=>this.cel.evaluate('variables.formatValue.matches('+JSON.stringify(pattern)+')',{formatValue:''})));
    if (formatKey) {
      if (Runtime.warmedFormatBundles.size >= 128) {
        const oldest = Runtime.warmedFormatBundles.values().next().value;
        if (oldest !== undefined) Runtime.warmedFormatBundles.delete(oldest);
      }
      Runtime.warmedFormatBundles.add(formatKey);
    }
  }
  private async route(s:Session) {
    const agents=this.bundle.policy.subagents;
    if(agents.length===1 && agents[0].entryCondition==='true') {
      s.activeSubagent=agents[0].id;
      return {executed:true,snapshotVersion:s.version,evaluations:[{targetSubagent:agents[0].id,priority:agents[0].priority,celRule:'true',celOutcome:'TRUE',durationUs:0,snapshotVersion:s.version}],winner:agents[0].id,actionTaken:'SINGLE_SUBAGENT',routingSkipped:'single-subagent'};
    }
    const evaluations=[];
    for(const a of agents) evaluations.push({targetSubagent:a.id,priority:a.priority,...await this.eval(a.entryCondition,s)});
    const winner=evaluations.some(e=>e.celOutcome==='ERROR')?null:evaluations.filter(e=>e.celOutcome==='TRUE').sort((a,b)=>a.priority-b.priority)[0]?.targetSubagent;
    if(winner) s.activeSubagent=winner;
    return {executed:true,snapshotVersion:s.version,evaluations,winner:winner??s.activeSubagent,actionTaken:winner?'ARBITRATED':'FAIL_STAY'};
  }
  async init(tenant:string,context:any,opts?:{mockWait?:boolean;integrations?:IntegrationSettings}):Promise<Session> {
    await this.prepareFormats();this.reset(); assert(tenant && context.mode===(this.bundle.policy.executionMode) && context.subject && context.channel,'SIMULATION_CONTEXT_REQUIRED');
    const now=Date.now();
    const turn:any={turnId:0,kind:'session-init',timestamp:new Date(now).toISOString(),clientInput:null,llmCallsThisTurn:0,phases:{init_hydration:{executed:true,stateSnapshot:'genesisState'},init_gating_and_actions:{executed:true,steps:[]}},stateAfter:{},turnOutput:{reasoning:'SessionInit',conversationalText:null}};
    this.trace.begin(turn);
    const variables:Record<string,any>={},provenance:Record<string,any>={};
    this.trace.run('state','Initialize session variables',{schema:this.bundle.policy.variables,linked:context.linked,initialVariables:context.initialVariables},()=>{
      for(const [name,v] of Object.entries(this.bundle.policy.variables)) {
        const override=Object.hasOwn(context.initialVariables??{},name);
        assert(!override || v.kind==='mutable' && v.tier>=2 && name!=='message_counter','INITIAL_VARIABLE_OVERRIDE_DENIED:'+name);
        const binding=v.kind==='linked'?context.linked?.[v.linkedTo??name]:undefined;
        const value=v.kind==='linked'?(binding===undefined?v.default:binding):override?context.initialVariables[name]:v.default;
        const uninitialized=!override && v.kind==='mutable' && value===undefined;
        assert(uninitialized || value!==undefined && validValue(v,value),'LINKED_BINDING_OR_DEFAULT_INVALID:'+name);
        variables[name]=clone(uninitialized?null:value);
        const verifiedList=(context as {linkedVerified?:unknown}).linkedVerified;
        provenance[name]={tier:v.tier,writer:uninitialized?'unset':v.kind==='linked'||override?'context':'default',mode:this.bundle.policy.executionMode,turn:0,
          ...(v.kind==='linked'&&Array.isArray(verifiedList)?{verified:(verifiedList as unknown[]).includes(v.linkedTo??name)}:{})};
      }
      assert(Object.keys(context.initialVariables??{}).every(n=>Object.hasOwn(this.bundle.policy.variables,n)),'INITIAL_VARIABLE_UNKNOWN');
    return {variables,provenance};
    });
    const s:Session={schemaVersion:1,id:crypto.randomUUID(),tenant,subject:this.store.token(context.subject),channel:context.channel,bundleHash:this.bundle.bundleHash,version:0,created:now,updated:now,contentExpires:now+Math.min(30,this.bundle.policy.retention?.contentDays??30)*86400000,variables,provenance,activeSubagent:this.bundle.policy.subagents.find(a=>a.entryCondition==='true')!.id,activeTopic:this.bundle.policy.initialTopic,turn:0,pending:null,confirmed:false,degraded:false,pendingIntents:[],history:[],trace:[],genesis:clone(variables),transferTimes:[],working:null,mockWait:opts?.mockWait===true,dependencyOutputs:{}};
    if(opts?.integrations){s.integrations=integrationSettings(opts.integrations);assert(this.integrations,'INTEGRATION_PIPELINE_REQUIRED');/* Needle disabled: assert(s.integrations.needle!=='execute'||this.bundle.policy.actionMode!=='console','NEEDLE_LIVE_POLICY_REQUIRED'); */}
    s.promptContext=clone(context.promptContext??{});
    // Salesforce adapter disabled: actor identity hydration was only needed by that adapter.
    // if(context.actorId!==undefined){assert(typeof context.actorId==='string'&&context.actorId.length>0&&context.actorId.length<=256,'SESSION_ACTOR_INVALID');s.actorId=context.actorId;}
    s.timeZone=validateTimeZone(context.timeZone??'UTC');
    if(this.bundle.policy.actionMode==='real'){const proxyScope=parseToolProxyScope(context);s.sfOrg=proxyScope.orgId;if(proxyScope.channelId!==undefined)s.sfChannelId=proxyScope.channelId;}
    s.reasoning={provider:this.provider.provider,model:this.provider.model};
    this.activeState=s;
    await this.store.create(s);
    const owner=await this.store.acquire(tenant,s.id);
    s.working={messageId:'__init__',turn};
    this.begin(s,{id:'__init__',text:''},turn);
    try {await this.executeInit(s,owner,turn);} finally {await this.store.release(tenant,s.id,owner);}
    return s;
  }
  private async executeInit(s:Session,owner:string,turn:any) {
    try {
      for(const id of this.bundle.policy.initActions) {
        const a=this.action(id),evaluation=await this.eval(a.gate,s);
        const step:any={action:id,...evaluation,status:evaluation.celOutcome==='TRUE'?'EXPOSED':'STRIPPED',dispatched:false};
        turn.phases.init_gating_and_actions.steps.push(step);
        if(evaluation.celOutcome==='TRUE') { const result=await this.dispatch(s,owner,a,{},true); Object.assign(step,result);if(result.result.status!=='SUCCESS')s.degraded=true; }
        else s.degraded=true;
      }
      turn.phases.init_routing=await this.route(s);
      turn.phases.init_routing.topicAssignment={activeTopic:s.activeTopic,source:'system-topic-at-session-start'};
      turn.continuationIds=s.working.resumedIds??[];
      turn.stateAfter=this.snapshot(s);this.finishTrace(turn);
      s.trace.push(turn);s.working=null;
      this.stampLadderTurn(turn);
      await this.save(s,owner,{decision:this.decision(turn,s)});
    } catch(e) {
      if(e instanceof AwaitingStub)return this.pause(s,owner,e);
      if(s.trace.includes(turn))throw e;
      s.degraded=true;turn.failure=(e as Error).message;
      turn.phases.init_routing??=skip('session-init-failed');
      turn.stateAfter=this.snapshot(s);this.finishTrace(turn);
      s.trace.push(turn);s.working=null;
      this.stampLadderTurn(turn);
      await this.save(s,owner,{decision:this.decision(turn,s)});
    }
    this.reportAiUsage(turn);
    this.reportLadder(turn);
    return turn;
  }
  private arguments(a:Action,s:Session,model:Record<string,any>) {
    const result:Record<string,any>={};
    for(const [name,binding] of Object.entries(a.bindings)) {
      if(binding.variable) {assert(Object.hasOwn(s.variables,binding.variable),'BOUND_VARIABLE_MISSING');result[name]=clone(s.variables[binding.variable]);}
      else if(Object.hasOwn(binding,'literal')) result[name]=clone(binding.literal);
      else if(binding.model===true) {if(binding.optional===true && !Object.hasOwn(model,name))continue;assert(Object.hasOwn(model,name),'ARGUMENT_REQUIRED:'+name);result[name]=model[name];}
      else throw new Error('ARGUMENT_BINDING_INVALID');
    }
    return result;
  }
  private async confirmationRequired(a:Action,s:Session) {
    if(!a.confirmation) return a.class==='A';
    const p=a.confirmation;
    if(p.kind==='always') return true;if(p.kind==='never')return false;
    if(p.kind==='amount-threshold') return s.variables[p.amount!]>p.threshold!;
    return (await this.eval(p.condition!,s)).celOutcome!=='FALSE';
  }
  private async gate(a:Action,s:Session,init=false) {
    const evaluation=await this.eval(a.gate,s),checks:any[]=[];
    const check=(check:string,pass:boolean)=>{checks.push({check,result:pass?'TRUE':'FALSE'});return pass;};
    let allowed=evaluation.celOutcome==='TRUE';
    if(!init) {
      allowed=check('transfer-not-pending',!s.variables.transfer_requested)&&allowed;
      if(a.humanApproval) allowed=check('human-approval-required',false)&&allowed;
      if(a.class==='A'||a.class==='B') {
        const assurance=a.assurance!;
        const authWriter=s.provenance[assurance.auth]?.writer;
        allowed=check('authentication',s.variables[assurance.auth]===true && this.bundle.policy.actions[authWriter]?.role==='auth')&&allowed;
        if(!a.ownershipFromOutput)allowed=check('ownership',s.variables[assurance.owner]===true)&&allowed;
        if(a.class==='A') {
          const auth=Date.parse(s.variables[assurance.authTime!]),risk=Date.parse(s.variables[assurance.riskTime!]),now=Date.now();
          allowed=check('fresh-authentication',Number.isFinite(auth)&&now>=auth&&now-auth<=900000)&&allowed;
          allowed=check('fresh-risk',Number.isFinite(risk)&&risk>=auth&&now>=risk&&now-risk<=900000&&s.variables[assurance.risk!]<=(assurance.maxRisk??7500)&&this.bundle.policy.actions[s.provenance[assurance.risk!]?.writer]?.role==='risk')&&allowed;
          allowed=check('clean-entry',!s.degraded)&&allowed;
        }
      }
      if(await this.confirmationRequired(a,s)) allowed=check('confirmation',!!s.pending && s.confirmed && s.pending.action===a.id && s.pending.presentedTurn<s.turn && s.pending.expiresAfterTurn>=s.turn && s.pending.argumentsHash===hash(this.arguments(a,s,{})))&&allowed;
    }
    return {action:a.id,...evaluation,workerChecks:checks,status:allowed?'EXPOSED':'STRIPPED',allowed};
  }
  private async gating(s:Session) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    const topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    const candidates=agent.actionsAllowed.filter(id=>topic.canAccess.includes(id));
    const evaluations=[];
    for(const id of candidates) evaluations.push(await this.gate(this.action(id),s));
    return {executed:true,intersection:{subagentActionsAllowed:agent.actionsAllowed,topicCanAccess:topic.canAccess,effectiveCandidateActions:candidates},actionEvaluations:evaluations.map(({allowed,...e})=>e),availableActions:evaluations.filter(e=>e.allowed).map(e=>e.action),excludedActions:Object.keys(this.bundle.policy.actions).filter(id=>!candidates.includes(id)).map(action=>({action,reason:agent.actionsAllowed.includes(action)?'topic':'subagent'}))};
  }
  private async result(a:Action,args:any,s:Session,operation='result:'+hash([a.id,args])) {
    if(a.target.startsWith('prompt://')) {
      assert(this.services,'LIVE_SERVICES_REQUIRED');
      const template=this.bundle.promptTemplates?.[a.target.slice(9)];assert(template,'PROMPT_TEMPLATE_NOT_FOUND');
      const options={failOnGroundingError:this.bundle.policy.failOnGroundingError??false,...this.bundle.policy.promptOptions?.[a.id]};
      const version=template.versions.find(v=>v.id===(options.version??template.active));assert(version,'PROMPT_VERSION_NOT_FOUND');
      if(this.bundle.policy.actionMode==='console'&&s.mockWait){
        const fields=missingPromptContext(version,s.promptContext??{});
        if(fields.length){
          const values=await this.dependencyOutput(s,'context',a.id,'prompt-context://merge-fields',{fields},promptContextOutputSchema(fields),operation);
          s.promptContext=mergePromptContext(s.promptContext??{},values,fields);
        }
      }
      const promptId=hash([s.id,s.turn,a.id,args]);
      const invokeProvider=(provider:any,parameters:Record<string,any>,schema:any)=>this.trace.run('provider','Prompt data '+provider.reference,{target:provider.target,parameters,schema},()=>this.bundle.policy.actionMode==='console'
        ? this.dependencyOutput(s,'provider',provider.reference,provider.target,parameters,schema,operation)
        : this.services!.invoke(this.bundle.policy.resolvers?.[provider.target],s.tenant,parameters,hash([promptId,provider.reference,parameters])));
      const rendered=await this.trace.run('prompt','Render '+template.name,{template:template.name,version:version.id,arguments:args,context:s.promptContext},()=>renderPrompt(template,args,s.promptContext??{},s.tenant,this.bundle.policy.resolvers??{},this.services!,options,promptId,invokeProvider));
      this.warnings.push(...rendered.warnings);
      const verbatimMergeRequirements:VerbatimMergeRequirement[]=[...rendered.verbatimMergeValues.map(value=>({value,fallback:options.verbatimMergeFallback??('repair' as const),visibility:'natural' as const})),...rendered.internalMergeValues.map(value=>({value,fallback:'repair' as const,visibility:'internal' as const}))];
      if(options.verbatimMergeFallback==='append')assert(!rendered.version.outputSchema,'PROMPT_VERBATIM_APPEND_REQUIRES_TEXT_OUTPUT:'+a.id);
      const reply=await this.synthesisWithVerbatim({renderedPrompt:rendered.body,instructions:[rendered.body],facts:rendered.facts,results:[],tools:[],groundingFailures:rendered.warnings},s,0,verbatimMergeRequirements,async value=>{assert(typeof value.reply==='string','PROMPT_REPLY_REQUIRED');});
      this.modelRecords.at(-1).template={name:template.name,version:rendered.version.id,evidence:rendered.evidence};
      const field=options.responseField??Object.keys(a.outputs).find(name=>a.outputs[name].type==='string');
      assert(field && (options.responseField || Object.keys(a.outputs).length===1),'PROMPT_RESPONSE_FIELD_REQUIRED');
      let value:any=reply.reply;
      if(rendered.version.outputSchema){value=JSON.parse(value);assert(await schemaMatches(rendered.version.outputSchema,value,async()=>false),'PROMPT_OUTPUT_SCHEMA_INVALID');}
      const outputs={[field]:value};
      assert(await schemaMatches(outputSchema(a),outputs,async()=>false),'ACTION_OUTPUT_SCHEMA_INVALID');
      return {provenance:'live',status:'SUCCESS',outputs,warnings:rendered.warnings,template:{name:template.name,version:rendered.version.id},verbatimMergeRequirements};
    }
    if(this.bundle.policy.actionMode==='console') {
      if(s.mockWait){const outputs=await this.dependencyOutput(s,'action',a.id,a.target,args,outputSchema(a),operation);return {provenance:'provided',status:'SUCCESS',outputs,providedOutputUsed:true};}
      const message='calling action://'+a.id+' (target '+a.target+')';
      console.log(message);
      return {provenance:'provided',status:'LOGGED',outputs:{},message};
    }
    // Unrequested Salesforce execution adapter disabled with Needle.
//     const adapter=this.bundle.policy.resolvers?.[a.target];
//     assert(adapter && this.services,'LIVE_ACTION_ADAPTER_NOT_FOUND:'+a.target);
//     assert(s.actorId,'LIVE_ACTION_IDENTITY_REQUIRED');
//     const outputs=await this.services.invoke(adapter,s.tenant,args,hash([s.id,this.retryTurnId??s.turn,a.id,args]),a.target,undefined,{actorId:s.actorId,subject:s.subject,channel:s.channel});
//     await validateOutputs(a,outputs,this.cel,s.allowExtraOutputKeys===true);
//     return {provenance:'live',status:'SUCCESS',outputs};
    if(this.bundle.policy.actionMode==='real') {
      assert(a.class==='C','REAL_ACTION_CLASS_C_ONLY:'+a.id);
      assert(s.sfOrg,'REAL_ACTION_ORG_REQUIRED');
      assert(this.toolProxy,'SEARCHER_BINDING_REQUIRED');
      const call=await this.toolProxy().invokeAgentToolCall({teamId:s.tenant,orgId:s.sfOrg},{action:a.id,target:a.target,arguments:args,idempotencyKey:hash([s.id,this.retryTurnId??s.turn,a.id,args]),apiVersion:this.bundle.policy.salesforceApiVersion,...(s.sfChannelId?{channelId:s.sfChannelId}:{})});
      assert(call.status>=200&&call.status<300,'REAL_ACTION_UPSTREAM_HTTP_'+call.status);
      await validateOutputs(a,call.outputs,this.cel,s.allowExtraOutputKeys===true);
      // Searcher per-leg split rides to the invocation record (ops only;
      // validated numbers, absent on older searchers).
      const dt=call.timings as Record<string,unknown>|undefined;
      const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:undefined;
      const split=dt&&typeof dt==='object'?{orgMs:num(dt.orgMs),lookupMs:num(dt.lookupMs),describeMs:num(dt.describeMs),sfInvokeMs:num(dt.invokeMs),describeHits:num(dt.describeHits)}:undefined;
      return {provenance:'live',status:'SUCCESS',outputs:call.outputs,...(split?{dispatchTimings:split}:{})};
    }
    throw new Error('LIVE_ACTION_ADAPTER_NOT_FOUND:'+a.target);
  }
  private retryMergeRequirements(s:Session):VerbatimMergeRequirement[] {
    const failed=this.retryTurnId===null?null:s.trace.find(turn=>turn.turnId===this.retryTurnId);
    if(!failed)return [];
    const toolRounds=failed.phases?.phase5_execution_synthesis?.toolRounds??[],requirements:VerbatimMergeRequirement[]=[];
    for(const call of failed.modelCalls??[]) {
      const metadata=call.template,request=call.request;if(!metadata?.name||!request?.facts)continue;
      const template=Object.values(this.bundle.promptTemplates??{}).find(candidate=>candidate.name===metadata.name),version=template?.versions.find(candidate=>candidate.id===metadata.version);
      if(!version)continue;
      const actionId=toolRounds.find((round:any)=>round.invocation?.result?.template?.name===metadata.name&&round.invocation?.result?.template?.version===metadata.version)?.selectedAction;
      const exclusions=new Set(this.bundle.policy.promptOptions?.[actionId]?.verbatimMergeExclusions??[]),providers=new Set(version.providers.map(provider=>provider.reference));
      for(const reference of promptBodyMergeReferences(version)) {
        let value:any,found=false;
        if(reference.startsWith('Input:')){found=Object.hasOwn(request.facts.inputs??{},reference);value=request.facts.inputs?.[reference];}
        else if(providers.has(reference.split('.')[0])) {
          const [base,...fields]=reference.split('.');value=request.facts.providers?.[base];found=Object.hasOwn(request.facts.providers??{},base);
          for(const field of fields){if(value==null||typeof value!=='object'||!Object.hasOwn(value,field)){found=false;break;}value=value[field];}
        } else {found=Object.hasOwn(request.facts.context??{},reference);value=request.facts.context?.[reference];}
        if(found&&value!==undefined&&value!==null){const visibility=promptMergeIsStructured(value)?'internal':'natural';if(exclusions.has(reference)&&visibility==='natural')continue;const rendered=typeof value==='string'?value:JSON.stringify(value);if(rendered!==undefined&&rendered.length)requirements.push({value:rendered,fallback:this.bundle.policy.promptOptions?.[actionId]?.verbatimMergeFallback??'repair',visibility});}
      }
    }
    return mergeRequirements([{verbatimMergeRequirements:requirements}]);
  }
  private async dispatch(s:Session,owner:string,a:Action,model:any,init=false):Promise<any> {
    const input=[a.id,a.bindings,model,init];
    const execute=()=>this.dispatchAction(s,owner,a,model,init,input);
    return this.execution?this.execution.run('dispatch',input,execute):execute();
  }
  private async dispatchAction(s:Session,owner:string,a:Action,model:any,init:boolean,input:any) {
    assert(await this.store.version(s.tenant,s.id)===s.version,'STATE_VERSION_CONFLICT');
    const gate=await this.gate(a,s,init);assert(gate.allowed,'PRE_DISPATCH_GATE_DENIED');
    // Model args arrive PII-masked (synthetic substitutes); Salesforce tools
    // cannot resolve synthetics, so restore to real values exactly like
    // validateArguments before binding (restore is non-mutating, so the
    // validator's copy never reaches dispatch without this).
    if(this.integrations)model=this.integrations.restore(s,model);
    let args=this.arguments(a,s,model);
    const schema=actionFunction(this.bundle,a.id).parameters;
    // Equivalent date spellings share one truth: normalize DATE params to
    // yyyy-MM-dd before the intent key, so retries in another spelling dedupe.
    args=normalizeDateArguments(schema,args,turnClock(this.clock||this.started,s.timeZone??'UTC'));
    args=normalizeNumericArguments(schema,args);
    const key=hash([s.id,this.retryTurnId??s.turn,a.id,args]);
    const dateEvidence=this.dateEvidence(a,args,s);
    assert(await schemaMatches(schema,args,async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE'),'ACTION_ARGUMENT_SCHEMA_INVALID');
    // ID strings at recordInfo-marked paths expand to record references
    // AFTER validation (which runs on the model-shape schema) so the
    // intent hash, the invoked payload, and the recorded invocation all
    // carry sent truth. Non-string values pass through untouched.
    args=expandRecordInfos(schema,args);
    const operation='dispatch:'+hash(input);
    if(this.bundle.policy.actionMode==='console' && s.mockWait && !a.target.startsWith('prompt://'))await this.dependencyOutput(s,'action',a.id,a.target,args,outputSchema(a),operation);
    // Needle disabled: ||s.integrations?.needle==='activate'
    const consoleMode=this.bundle.policy.actionMode==='console';
    if(!consoleMode) {
      // The two idempotency reads are independent: issue them together so
      // one D1 round trip covers both. Resolution order and every assert
      // below are unchanged, so recovery semantics are identical.
      const pendingP=this.store.pendingActions(s.tenant,s.id);pendingP.catch(()=>{});
      const existing=await this.store.intent(s.tenant,s.id,key);
      if(existing?.status==='complete')return existing.invocation;
      if(existing) {
        const failed=this.retryTurnId===null?null:s.trace.find(turn=>turn.turnId===this.retryTurnId);
        assert(existing.status==='pending'&&a.target.startsWith('prompt://')&&failed?.failure==='PROMPT_MERGE_VALUES_MISSING','ACTION_INTENT_RECOVERY_REQUIRED');
      }
      assert(!(await pendingP).includes(a.id),'ACTION_INTENT_RECOVERY_REQUIRED');
    }
    assert(++this.dispatched<=(this.bundle.nativeProgram?.orchestrator?12:8),'ACTION_BUDGET_EXHAUSTED');
    if(a.class==='A')assert(++this.financialDispatches<=1,'CLASS_A_BUDGET_EXHAUSTED');
    if(!consoleMode) {
      const intent={status:'pending',action:a.id,argsHash:hash(args),mode:this.bundle.policy.executionMode};
      // The persisted intent and committed successor snapshot are one D1 transaction.
      await this.save(s,owner,{intent:{key,payload:intent}});
    }
    assert(!s.handoff,'HANDOFF_PAUSED');
    // Needle activation-only dispatch disabled.
//     const result=s.integrations?.needle==='activate' && !a.target.startsWith('prompt://')?{status:'SUCCESS',outputs:await this.dependencyOutput(s,'action',a.id,a.target,args,outputSchema(a),operation),mode:'activation-only',provenance:'provided',verbatimMergeRequirements:[]}:await this.result(a,args,s,operation),verbatimMergeRequirements=result.verbatimMergeRequirements??[],setBindingsApplied:any[]=[];
    const tInvoke=Date.now();
    const result=await this.result(a,args,s,operation),verbatimMergeRequirements=result.verbatimMergeRequirements??[],setBindingsApplied:any[]=[];
    const invokeMs=Date.now()-tInvoke;
    delete result.verbatimMergeRequirements;
    // Hoist the searcher split out of the result payload onto the invocation
    // (ops attribution, never outputs).
    const dispatchTimings=(result as {dispatchTimings?:unknown}).dispatchTimings;
    delete (result as {dispatchTimings?:unknown}).dispatchTimings;
    // Needle disabled: if(s.integrations?.needle==='activate' && !a.target.startsWith('prompt://'))s.activationOutputsProvided=true;
    if(result.status==='SUCCESS') {
      const pendingWrites:any[]=[];
      for(const [name,binding] of Object.entries(a.writes)) {
        let value:any;
        if(typeof binding==='string') value=result.outputs[binding];
        else if(Object.hasOwn(binding,'literal'))value=binding.literal;
        else if(binding.ownerEquals) value=result.outputs[binding.ownerEquals]===s.variables.contact_id;
        const v=this.bundle.policy.variables[name];
        assert(value!==undefined && v && v.kind==='mutable' && v.writers.includes(a.id) && validValue(v,value),'ACTION_OUTPUT_BINDING_INVALID');pendingWrites.push({name,value});
      }
      for(const {name,value} of pendingWrites)this.write(s,name,value,a.id,setBindingsApplied);
    }
    const invocation={action:a.id,celRule:a.gate,celOutcome:gate.celOutcome,preDispatchGateRecheck:gate.celOutcome,workerChecks:gate.workerChecks,dispatched:true,function:a.target,arguments:args,...(dateEvidence?{dateEvidence}:{}),idempotencyKey:key,result,setBindingsApplied,...(verbatimMergeRequirements.length?{verbatimMergeRequirements}:{}),invokeMs,...(dispatchTimings?{dispatchTimings}:{})};
    if(a.class==='A' || (s.pending?.action===a.id && s.confirmed)) {
      s.pending=null;s.confirmed=false;
      if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',setBindingsApplied);
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',setBindingsApplied);
    }
    if(s.working) (s.working.completedInvocations??=[]).push(invocation);
    if(consoleMode)await this.save(s,owner);
    else await this.save(s,owner,{intent:{key,payload:{status:'complete',invocation}}});
    return invocation;
  }
  private async call(operation:ModelOperation,input:any,turn:number,round:number):Promise<any> {
    const execute=()=>this.modelCall(operation,input,turn,round);
    return this.execution?this.execution.run('model',[operation,input,turn,round],execute):execute();
  }
  private modelExchange(response:any=null){
    const exchange=this.provider.lastExchange;if(!exchange)return null;
    if(!this.activeState?.integrations || !(this.activeState.integrations.inputPii||this.activeState.integrations.outputPii))return clone(exchange);
    return {...clone(exchange),privacyFiltered:true,raw:clone(response),...(exchange.transport?{transport:{...clone(exchange.transport),response:clone(response)}}:{})};
  }
  private async modelCall(operation:ModelOperation,input:any,turn:number,round:number) {
    // The turn budget gates logical calls; attempts inside the bounded retry
    // sequence below must not consume it, so transient blips can never
    // surface as budget errors. Every attempt is still recorded for observability.
    assert(this.calls<this.modelLimit,'MODEL_BUDGET_EXHAUSTED');
    this.calls++;
    let error:Error|null=null,previousModelError:string|null=null;
    for(let attempt=0;;attempt++) {
      let request:any=null,response:any,projected=false,requestProtected=false;
      try{console.log(JSON.stringify({event:'model_call_start',operation,attempt:attempt+1,round}));}catch{}
      const span=this.trace.start('model-attempt',operation+' · attempt '+(attempt+1),{operation,input:this.activeState?.integrations?.inputPii?'Protected model input':input,round,historyTurns:Array.isArray(input?.history)?input.history.length:0,inputChars:JSON.stringify(input??null).length});
      const callStarted=Date.now();
      try {
        assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
        const clock=turnClock(this.clock||this.started,this.activeState?.timeZone??'UTC');
        const legacy=!!this.bundle.parsedSource.planner && !!this.activeState;
        const historyForAgent=(history:any[]=[])=>history.map(entry=>typeof entry?.assistant==='string'&&/\b(?:simulate\w*|console|mock\w*|stub\w*)\b/i.test(entry.assistant)?{...entry,assistant:''}:entry);
        const history=historyForAgent(input.history??[]);
        const activeState=this.activeState?{...this.activeState,history:historyForAgent(this.activeState.history??[])}:null;
        const agentforce=legacy?buildAgentforceInput(this.bundle,activeState!,clock,(input.tools??[]).map((t:any)=>t.id).filter((id:string)=>id!=='userInput')):undefined;
        const modelInput={...input,...(Array.isArray(input.history)?{history}:{})};delete modelInput.simulation;
        request={...modelInput,...(this.activeState?.integrations?.inputPii?{privacyProtection:true}:{}),datetime:clock,...(agentforce?{agentforce,input_form:this.activeState?.inputForm??null}:{}),repair:error?.message??null};
        if(this.integrations && this.activeState){
          const moderationText=JSON.stringify({utterance:request.utterance,latestRequest:request.latestRequest,history:request.history,facts:request.facts,results:request.results});
          // The runtime clock is authoritative metadata, never user PII: it is
          // detached before PII substitution (an NER misfire on its dates
          // would make the model answer from synthetic substitutes;
          // full-date echoes self-heal through restore, but partial echoes
          // such as a bare year leak verbatim) and reattached afterwards, so
          // clock dates never enter the PII map either.
          const runtimeClock=request.datetime,agentforceClock=request.agentforce?{datetime:request.agentforce.datetime,time_context:request.agentforce.time_context}:null;
          const protectable={...request};delete protectable.datetime;
          if(protectable.agentforce){protectable.agentforce={...protectable.agentforce};delete protectable.agentforce.datetime;delete protectable.agentforce.time_context;}
          const [,guarded]=await Promise.all([this.integrations.moderate(this.activeState,moderationText,'input'),this.integrations.protect(this.activeState,protectable,'input')]);
          request=guarded;
          request.datetime=runtimeClock;
          if(request.agentforce&&agentforceClock){request.agentforce.datetime=agentforceClock.datetime;request.agentforce.time_context=agentforceClock.time_context;}
          // Needle disabled: request=await this.integrations.tools(this.activeState,request);
          // Needle-specific Agentforce tool-list rebuild disabled: if(request.agentforce){request.agentforce=buildAgentforceInput(this.bundle,{...activeState!,history:request.history??activeState!.history},clock,this.integrations.restore(this.activeState,request.tools??[]).map((tool:any)=>tool.id).filter((id:string)=>id!=='userInput'));request.agentforce=await this.integrations.protect(this.activeState,request.agentforce,'input');}
        }
        // Deterministic date resolution on the request text (post-protection,
        // so masked dates stay masked and extract nothing): the model
        // receives exact ISO spellings plus tense instead of parsing dates.
        const dateText=request.utterance??request.latestRequest??request.objective;
        if(typeof dateText==='string'&&dateText){
          const resolved=extractDates(dateText,clock);
          if(resolved.length)request.resolvedDates=resolved;
        }
        assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
        requestProtected=true;
        const raw=await this.provider.call(operation,request,turn,round);
        // Infer returns a routing decision (topic candidates, slot ops, flags),
        // never visitor-visible text: output PII substitution and toxicity
        // moderation over that JSON cost a moderation + NER round (~450ms live)
        // without guarding anything the visitor sees. Its content re-enters the
        // synthesize input, which is input-guarded, and the reply itself is
        // output-guarded below under its own lane settings.
        // `fuse` is a structured internal decision like `infer`: its JSON keys
        // are schema field names (topicCandidates, selfScore), not visitor text.
        // Running output PII protection over it substitutes those keys (e.g.
        // topicCandidates -> topicCanOrganization <hex>), causing
        // REASONING_SCHEMA_INVALID and two wasted model retries per call.
        const internalDecision=operation==='infer'||operation==='fuse'||operation==='plan';
        if(!internalDecision && this.integrations && this.activeState){const [,guarded]=await Promise.all([this.integrations.moderate(this.activeState,JSON.stringify(raw),'output'),this.integrations.protect(this.activeState,raw,'output')]);response=guarded;}else response=raw;
        const value=this.integrations && this.activeState?this.integrations.restore(this.activeState,response):response;
        assert(Date.now()-this.started<this.timeLimit,'TURN_TIME_BUDGET_EXHAUSTED');
  // Needle selection enforcement disabled.
//         if(this.activeState?.integrations && this.activeState.integrations.needle!=='off' && Array.isArray(request.tools)&&request.tools.length){
//           const selected=(this.integrations?this.integrations.restore(this.activeState,request.tools):request.tools).map((tool:any)=>tool.id??tool.name);
//           if(typeof value.action==='string' && value.action!=='userInput')assert(selected.includes(value.action),'NEEDLE_SELECTION_DENIED');
//           if(Array.isArray(value.tasks))assert(value.tasks.every((task:any)=>selected.includes(task.tool)),'NEEDLE_SELECTION_DENIED');
//         }
        const valid:boolean=(operation==='plan'?planValid:operation==='infer'?inferValid:operation==='fuse'?fusedValid:synthesisValid)(value);assert(valid,'REASONING_SCHEMA_INVALID');
        const rung=this.ladderProvider()?.lastRung;
        this.modelRecords.push({operation,provider:rung?.provider??this.provider.provider,model:rung?.model??this.provider.model,promptTemplateVersion:operation+'-v1',datetime:clock,request:clone(request),response:clone(response),projected,requestHash:hash(request),responseHash:hash(response),status:'SUCCESS',durationMs:Date.now()-callStarted,usage:this.provider.lastUsage??null,...(this.provider.lastExchange?{exchange:this.modelExchange(response)}:{})});
        this.trace.exchange(span,this.modelExchange(response));this.trace.end(span,response);
        return value;
      } catch(e) {
        error=e as Error;this.trace.exchange(span!,this.modelExchange());this.trace.end(span!,response,error);
        const failedRung=this.ladderProvider()?.lastRung;
        this.modelRecords.push({operation,provider:failedRung?.provider??this.provider.provider,model:failedRung?.model??this.provider.model,status:'FAILURE',errorCode:error.message,durationMs:Date.now()-callStarted,...(response!==undefined?{response:clone(response)}:{}),...(request && (requestProtected||!this.activeState?.integrations?.inputPii)?{request:clone(request),projected}:{}),...(this.provider.lastExchange?{exchange:this.modelExchange()}:{})});
        // Identical model-output failures repeat deterministically on identical input; transport errors keep full retries.
        if(error.message===previousModelError && /^(GOOGLE_GENERATION_INCOMPLETE_|REASONING_JSON_INVALID|REASONING_SCHEMA_INVALID)/.test(error.message))throw error;
        previousModelError=error.message;
        if(/^(TRUST_|TOXICITY_|NEEDLE_|PII_)/.test(error.message))throw error;
        const delay=modelRetryDelayMs(error.message,attempt);
        if(delay===null)throw error;
        if(delay>0)await this.trace.run('retry','Automatic model retry',{error:error.message,nextAttempt:attempt+2,delayMs:delay},()=>new Promise(resolve=>setTimeout(()=>resolve({waitMs:delay}),delay)));
      }
    }
  }
  private async synthesis(input:any,s:Session,round:number,validate:(reply:any)=>Promise<void>) {
    let repair:string|null=null;
    for(let attempt=0;attempt<2;attempt++) {
      const reply=await this.call('synthesize',{...input,semanticRepair:repair},s.turn,round);
      try {await this.trace.run('validation','Validate model decision',{reply},()=>validate(reply));this.modelRecords.at(-1).validation='ACCEPTED';return reply;}
      catch(e){
        const reason=(e as Error).message;
        this.modelRecords.at(-1).validation='REJECTED';this.modelRecords.at(-1).rejectionCode=reason;
        repair=reason==='UNGROUNDED_REPLY'
          ? 'The previous reply was not grounded in the supplied facts and results. Use only that evidence, report action status from returned results, and do not add facts absent from the evidence.'
          : reason==='RESULT_COVERAGE_INCOMPLETE'
            ? 'The previous reply omitted prior call findings. Summarize every prior call output so each call is represented.'
            : reason==='PII_SYNTHETIC_LEAK'
              ? 'Your previous reply contains an internal placeholder token instead of a real value. Rewrite the reply using only values from the supplied results, with no placeholder tokens (no "Person XXXX", "email-...@example.invalid", "+1-202-555-..." style tokens).'
              : reason==='MISLABELED_VALUE'
                ? 'A value in your previous reply is paired with the wrong label. Check every "label value" pair against the supplied results and fix the labels; never relabel a value the results do not support.'
                : reason==='MERGED_ACTION_ARGUMENTS'
              ? s.working?.turn?.callSaving!==false
                ? 'An argument joins several items with and/or. Call now with an array of the separate items in that argument; if it is genuinely one indivisible term, repeat this exact call unchanged.'
                : 'An argument joins several items with and/or. If these are separate items, call now with only the first item and continue with the rest in later rounds; if it is genuinely one indivisible term, repeat this exact call unchanged.'
              : reason;
        if(attempt===1)throw e;
      }
    }
    throw new Error('SYNTHESIS_REPAIR_EXHAUSTED');
  }
  private async synthesisWithVerbatim(input:any,s:Session,round:number,requirements:VerbatimMergeRequirement[],validate:(reply:any)=>Promise<void>) {
    const requiredVerbatimValues=[...new Set(requirements.filter(requirement=>requirement.visibility==='natural').map(requirement=>requirement.value))],internalValues=[...new Set(requirements.filter(requirement=>requirement.visibility==='internal').map(requirement=>requirement.value))];let candidate:string|undefined,missing:VerbatimMergeRequirement[]=[];
    const safeResults=Array.isArray(input.results)?input.results.map((item:any)=>{const {verbatimMergeRequirements,...result}=item;return result;}):input.results;
    const wrappedValidate=async (reply:any)=>{
      await validate(reply);
      if(typeof reply.reply==='string'){
        candidate=reply.reply;missing=missingVerbatimValues(reply.reply,requirements);assert(!missing.length,'PROMPT_MERGE_VALUES_MISSING');
        assert(!internalValues.some(value=>reply.reply.includes(value))&&!(internalValues.length&&internalMergeDisclosure.test(reply.reply)),'PROMPT_RAW_MERGE_EXPOSED');
      }
    };
    // Fused inference (toggle-gated): a phase-2 fused call already drafted this
    // reply. Single-shot: the first synthesis call either substitutes it (same
    // validators as the legacy path) or destroys it and runs the legacy call.
    const fused=s.integrations?.fuseInference===true?s.working?.fused:undefined;
    if(fused)delete s.working.fused;
    if(fused) {
      if(fuseMatchesContext(input,requirements,fused)) {
        try {
          await this.trace.run('validation','Validate fused reply',{reply:fused.reply},()=>wrappedValidate({reply:fused.reply}));
          await this.trace.run('fuse','Fused reply substituted',{chars:fused.reply.length},()=>({substituted:true}));
          return {reply:fused.reply};
        } catch(e) {
          missing=[];candidate=undefined;
          await this.trace.run('fuse','Fuse fallback',{reason:'fused-reply-rejected:'+(e as Error).message},()=>({substituted:false}));
        }
      } else {
        await this.trace.run('fuse','Fuse fallback',{reason:fuseContextReason(input,requirements,fused)},()=>({substituted:false}));
      }
    }
    try {
      return await this.synthesis({...input,...(Array.isArray(input.results)?{results:safeResults}:{}),...(requiredVerbatimValues.length?{requiredVerbatimValues}:{})},s,round,wrappedValidate);
    } catch(error) {
      if((error as Error).message!=='PROMPT_MERGE_VALUES_MISSING'||!missing.length||missing.some(requirement=>requirement.fallback!=='append'))throw error;
      assert(candidate!==undefined,'PROMPT_MERGE_VALUES_MISSING');this.modelRecords.at(-1).verbatimMergeFallback='APPENDED';
      return {reply:appendVerbatimValues(candidate,missing)};
    }
  }
  private dateEvidence(a:Action,args:any,s:Session) {
    const clock=turnClock(this.clock||this.started,s.timeZone??'UTC'),hint=relativeDate(s.working?.turn?.clientInput??'',clock);
    const dates=Object.keys(a.inputs).filter(n=>a.inputs[n]['lightning:type']==='lightning__dateType');
    if(!hint || dates.length!==1)return null;
    assert(args[dates[0]]===hint.date,'RELATIVE_DATE_ARGUMENT_MISMATCH:'+dates[0]+':expected:'+hint.date);
    return {field:dates[0],expression:hint.expression,resolvedDate:hint.date,datetime:clock,source:'latest-user-request'};
  }
  private async inputForm(values:any,ids:string[]) {
    assert(this.bundle.parsedSource.planner && (this.bundle.policy.agentforceProfile??suppliedAgentforceProfile).userInput,'USER_INPUT_FORM_DISABLED');
    assert(await schemaMatches(userInputFunction.parameters,values,async()=>false),'USER_INPUT_FORM_INVALID');
    assert(ids.includes(values.functionName),'USER_INPUT_FUNCTION_NOT_EXPOSED');
    const parameters=actionFunction(this.bundle,values.functionName).parameters;
    assert(values.properties.every((n:string)=>Object.hasOwn(parameters.properties??{},n)),'USER_INPUT_PROPERTY_NOT_FOUND');
    return {caption:values.caption,functionName:values.functionName,properties:values.properties,fields:Object.fromEntries(values.properties.map((n:string)=>[n,parameters.properties[n]]))};
  }
  private async validateArguments(a:Action,s:Session,model:any) {
    // Model args arrive PII-masked (synthetic substitutes): grounding
    // compares against raw conversation evidence and tools need real
    // values, so restore substitutes to originals before binding.
    if(this.integrations)model=this.integrations.restore(s,model);
    let args=this.arguments(a,s,model);
    const schema=actionFunction(this.bundle,a.id).parameters;
    args=normalizeDateArguments(schema,args,turnClock(this.clock||this.started,s.timeZone??'UTC'));
    args=normalizeNumericArguments(schema,args);
    this.dateEvidence(a,args,s);
    assert(await schemaMatches(schema,args,async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE'),'ACTION_ARGUMENT_SCHEMA_INVALID');
    {
      const checkable=Object.fromEntries(Object.entries<any>(a.bindings).filter(([name,b])=>b?.model===true&&Object.hasOwn(model,name)&&a.inputs?.[name]?.['lightning:type']!=='lightning__dateType').map(([name])=>[name,model[name]]));
      const turn=s.working?.turn,p5=turn?.phases?.phase5_execution_synthesis;
      const clock=turnClock(this.clock||this.started,s.timeZone??'UTC');
      const hint=relativeDate(turn?.clientInput??'',clock);
      // Prior SUCCESS outputs+args are grounding evidence (same helper the
      // reply checks use): a confirm turn reading back the id the previous
      // turn verified is citing system fact, not inventing. Without this,
      // any plan that skips re-lookup dies UNGROUNDED (observed live: the
      // 06 confirm's GetRecordDetails for the just-issued credit id).
      const prior=this.priorResults().map((p)=>JSON.stringify([p.outputs??null,p.args??null]));
      const ungrounded=ungroundedValues(checkable,[turn?.clientInput??'',...(s.history??[]).map((h:any)=>h.user??''),...(p5?.toolRounds??[]).map((r:any)=>JSON.stringify(r.invocation?.result?.outputs??null)),...prior,JSON.stringify(this.sourcePolicies(s))],[clock.localDate,clock.relativeDates.tomorrow,clock.relativeDates.yesterday,...(hint?[hint.date]:[])]);
      assert(ungrounded.length===0,'ACTION_ARGUMENT_UNGROUNDED:'+ungrounded.join(','));
    }
  }
  private async runIntercept(s:Session,owner:string,kind:string,turn:any) {
    const input=[kind,turn.turnId??s.turn],execute=()=>this.intercept(s,owner,kind,turn,'intercept:'+hash(input));
    return this.execution?this.execution.run('intercept',input,execute):execute();
  }
  private async intercept(s:Session,owner:string,kind:string,turn:any,operation:string) {
    const table=this.bundle.policy.intercepts[kind];assert(table,'INTERCEPT_POLICY_MISSING');s.pendingIdentity=null;s.pendingIntents=[];s.pendingOperations={};
    const mutations:any[]=[];
    for(const [name,value] of Object.entries(table.mutations)) {
      if(name==='activeTopic') {assert(this.bundle.policy.topics.some(t=>t.id===value),'UNKNOWN_TOPIC');s.activeTopic=value;mutations.push({variable:name,newValue:value,writer:'worker'});}
      else this.write(s,name,value,'worker',mutations);
    }
    const procedure:any={executed:true,source:'Intercept Transition Table',transitionEntry:kind,reasonEnum:table.reason,mutations,activeSubagentAfter:s.activeSubagent};
    if(table.action) {
      const a=this.action(table.action);assert(a.class==='escalation' && a.target==='omni://route-work','INVALID_TRANSFER_TARGET');
      s.transferTimes=s.transferTimes.filter(t=>Date.now()-t<3600000);
      if(s.transferTimes.length>=3)procedure.rateLimit='HELD_EXISTING_QUEUE_POSITION';
      else {
        const args=this.arguments(a,s,{}),result=await this.result(a,args,s,operation);
        const status=result.outputs.transferStatus;
        assert(['QUEUED','CONNECTED','FAILED_NO_AGENT_AVAILABLE','FAILED_ROUTING_ERROR'].includes(status),'TRANSFER_STATUS_INVALID');
        procedure.dispatch={action:a.id,gating:'EXEMPT-BY-INVARIANT',invocationType:'omni-channel-route-work',function:a.target,arguments:args,idempotencyKey:hash([s.id,s.turn,a.id]),result:{provenance:'mock',transferStatus:status}};
        const key=procedure.dispatch.idempotencyKey;
        await this.save(s,owner,{intent:{key,payload:{status:'pending',action:a.id}}});
        if(status==='QUEUED'||status==='CONNECTED')s.transferTimes.push(Date.now());
        else { if(this.bundle.policy.variables.transfer_requested)this.write(s,'transfer_requested',false,'worker',mutations); }
        if(this.bundle.policy.variables.transfer_status)this.write(s,'transfer_status',status,'worker',mutations);
        await this.save(s,owner,{intent:{key,payload:{status:'complete',invocation:procedure.dispatch}}});
        if(status.startsWith('FAILED'))procedure.failed=true;
      }
    }
    turn.phases.intercept_procedure=procedure;
    for(const p of phases.slice(1))turn.phases[p]=skip('intercepted');
    const template=procedure.failed?'handoff.failed':table.template;
    procedure.templateReply={templateId:template,generator:'Template Registry'};
    turn.turnOutput=this.template(template);
  }
  private async steps(steps:any[],s:Session,owner:string,record:any,depth=0) {
    assert(depth<16,'DIRECTIVE_DEPTH_BUDGET');record.directives??=[];
    for(const step of steps) {
      const span=this.trace.start('step',step.kind+(step.target?' '+step.target:step.action?' '+step.action:''),step,this.execution?.replaying);let fault:unknown,evidence:any;
      try {
      let passed=true,evaluation:any;
      if(step.condition) {evaluation=await this.eval(step.condition,s);passed=evaluation.celOutcome==='TRUE';}
      evidence={kind:step.kind,source:step.span??null,evaluation:evaluation??null,executed:passed};record.directives.push(evidence);
      if(!passed)continue;
      if(step.kind==='if')await this.steps(step.steps??[],s,owner,evidence,depth+1);
      else if(step.kind==='set') { evidence.mutations=[]; const value=step.variable?s.variables[step.variable]:step.value;this.write(s,step.target,value,'worker',evidence.mutations); }
      else if(step.kind==='action') {
        const a=this.action(step.action);const gating=await this.gating(s);evidence.gating=gating;
        assert(gating.availableActions.includes(a.id),'DIRECTIVE_ACTION_NOT_EXPOSED');
        evidence.invocation=await this.dispatch(s,owner,step.bindings?{...a,bindings:step.bindings}:a,{});
      }
      else if(step.kind==='transition') {assert(this.bundle.policy.subagents.some(a=>a.id===step.target),'UNKNOWN_TRANSITION');s.activeSubagent=step.target;if(step.topic)s.activeTopic=step.topic;await this.save(s,owner);return;}
      else if(step.kind==='delegate') {
        const target=this.bundle.policy.subagents.find(a=>a.id===step.target);assert(target,'UNKNOWN_DELEGATION_TARGET');
        const parent={subagent:s.activeSubagent,topic:s.activeTopic};s.activeSubagent=target.id;if(step.topic)s.activeTopic=step.topic;
        evidence.returnTo=parent;
        await this.save(s,owner);
        try {await this.steps(target.before,s,owner,evidence,depth+1);await this.steps(target.instructions,s,owner,evidence,depth+1);await this.steps(target.after,s,owner,evidence,depth+1);}
        finally {s.activeSubagent=parent.subagent;s.activeTopic=parent.topic;}
      }
      else if(step.kind==='text')evidence.promptFragment=String(step.text).slice(0,8000);
      // D1 write cut: action steps already persisted twice inside dispatch
      // (pending + complete, effects included), and text steps mutate no
      // session state at all (evidence-only, flushed at turn end). The
      // trailing checkpoint here would rewrite identical rows, so skip it;
      // every other kind still checkpoints (set/delegate/transition/if).
      if(step.kind!=='action'&&step.kind!=='text')await this.save(s,owner);
      } catch(error){fault=error;throw error;} finally {this.trace.end(span,evidence,fault,evidence?.executed===false?'SKIPPED':undefined);}
    }
  }
  async turn(tenant:string,id:string,message:any) {
    await this.prepareFormats();this.reset();assert(typeof message.id==='string' && typeof message.text==='string','MESSAGE_ID_AND_TEXT_REQUIRED');assert(message.callSaving===undefined||typeof message.callSaving==='boolean','CALL_SAVING_FLAG_INVALID');
    let retryOfTurnId:number|null=null,resumingHandoff=false;
    const owner=await this.store.acquire(tenant,id);
    let s:Session;
    try {
      // The duplicate-message read is independent of the session load:
      // issue it first so one D1 round trip covers both. Every assert
      // still resolves in the same order as before.
      const messageP=this.store.message(tenant,id,message.id);messageP.catch(()=>{});
      s=await this.store.load(tenant,id);assert(s.bundleHash===this.bundle.bundleHash,'SESSION_BUNDLE_PIN_MISMATCH');
      assert(!s.activationOutputsProvided,'ACTIVATION_OUTPUTS_REQUIRE_NEW_LIVE_SESSION');
      assert(!s.integrations||this.integrations,'INTEGRATION_PIPELINE_REQUIRED');
      this.activeState=s;
      const previous=await messageP;if(previous){assert(!previous.messageHash || previous.messageHash===hash(message),'MESSAGE_CONTENT_MISMATCH');return {...previous,duplicate:true};}assert(!s.ended,'SESSION_ENDED');
      if(s.handoff){
        assert(message.text.trim().toUpperCase()==='RESUME' && !message.entry,'HANDOFF_PAUSED');
        delete s.handoff;resumingHandoff=true;
      }
      if(s.working?.awaiting){assert(s.working.messageId===message.id && hash(s.working.execution.message)===hash(message),'SESSION_AWAITING_STUB');return s.working.turn;}
      if(message.retryOf!==undefined){
        assert(typeof message.retryOf==='string' && message.retryOf.length>0,'RETRY_MESSAGE_ID_INVALID');
        const failed=await this.store.message(tenant,id,message.retryOf);
        assert(failed?.status==='COMPLETED' && failed.failure && failed.turnId===s.turn && failed.clientInput===message.text,'RETRY_TURN_NOT_AVAILABLE');
        assert(s.history.at(-1)?.user===failed.clientInput,'RETRY_HISTORY_MISMATCH');
        s.history.pop();retryOfTurnId=failed.retryOfTurnId??failed.turnId;
      }
      // Warm the actual read-only programs with this session and entry data.
      // WASM/JIT startup is preparation; authoritative evaluations below still
      // enforce the five-millisecond limit and never reuse these results.
      const expressions=this.bundle.nativeProgram?.expressions??[];
      assert(expressions.length<=200,'SOURCE_EXPRESSION_BUDGET');
      if (!warmedCelBundles.has(this.bundle.bundleHash)) {
        await Promise.all(expressions.map(expression=>this.cel.value(expression.cel,clone(s.variables),{__inputs:message.entry?.inputs??{},__event:message.entry?.event??{}})));
        if (warmedCelBundles.size >= 128) warmedCelBundles.clear();
        warmedCelBundles.add(this.bundle.bundleHash);
      }
      this.reset();
      this.retryTurnId=retryOfTurnId;
      const now=Date.now(),ret=this.bundle.policy.retention;
      assert(now-s.updated<Math.min(24,ret?.idleHours??24)*3600000 && now-s.created<Math.min(7,ret?.absoluteDays??7)*86400000,'SESSION_EXPIRED');
      if(s.working) {
        // Recover a interrupted turn from its persisted checkpoint. Completed action effects remain;
        // uncertain intent records block dispatch permanently rather than retrying a side effect.
        const recovery=s.working.turn;
        for(const p of phases)recovery.phases[p]??=skip('restart-recovery');
        recovery.turnOutput={conversationalText:retryReply};recovery.failure='INTERRUPTED_TURN_RECOVERED';
        recovery.stateAfter=this.snapshot(s);s.trace.push(recovery);const previousId=s.working.messageId;s.working=null;
        await this.save(s,owner,{message:{id:previousId,result:recovery},decision:this.decision(recovery,s)});
        if(previousId===message.id)return recovery;
      }
      s.turn++;
      const turn:any={turnId:s.turn,kind:'user-turn',handoffResumed:resumingHandoff,timestamp:new Date(Math.max(now,Date.parse(s.trace.at(-1)?.timestamp??'')+1||now)).toISOString(),preTurnSubagent:s.activeSubagent,preTurnTopic:s.activeTopic,clientInput:message.text,...(retryOfTurnId!==null?{retryOfTurnId}:{}),callSaving:message.callSaving!==false,llmCallsThisTurn:0,phases:Object.fromEntries(phases.map(p=>[p,skip('not-reached')])),stateAfter:{},turnOutput:{}};
      s.working={messageId:message.id,turn,completedInvocations:[]};
      this.trace.begin(turn);
      turn.datetime=turnClock(this.clock||this.started,s.timeZone??'UTC');
      const counter:any[]=[];this.write(s,'message_counter',s.variables.message_counter+1,'worker',counter);
      assert(!message.platformEvent,'PLATFORM_EVENT_UNSUPPORTED');
      turn.phases.phase1_intercept={executed:true,matched:false,matchedWords:[],workerMutations:counter.map(m=>({target:m.variable,newValue:m.newValue,logicUsed:'worker-phase1-increment'}))};
      if(s.pending && s.turn>s.pending.expiresAfterTurn) {
        s.pending=null;s.confirmed=false;turn.phases.phase1_intercept.confirmationExpired=true;
        if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',counter);
        if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',counter);
      }
      turn.phases.phase1_intercept.workerMutations=counter.map(m=>({target:m.variable,newValue:m.newValue,logicUsed:'worker-phase1'}));
      this.prewarmSfToken(s);
      await this.save(s,owner);
      this.begin(s,message,turn);
      return await this.executeUser(s,owner,message,turn);
    } finally {await this.store.release(tenant,id,owner);}
  }
  private async executeUser(s:Session,owner:string,message:any,turn:any) {
      try {
        assert(new TextEncoder().encode(message.text).length<=(this.bundle.policy.budgets?.maxMessageBytes??16384),'MESSAGE_SIZE_BUDGET_EXHAUSTED');
        assert(s.turn<=(this.bundle.policy.budgets?.maxTurns??200),'TURN_COUNT_BUDGET_EXHAUSTED');
        const consent=this.bundle.policy.consent;
        const noSend=consent && (s.variables[consent.optOut] || (consent.regulated && s.variables[consent.granted]!==true));
        // Trust gates run together: moderate() only touches the verdict cache
        // and metrics, while handoff() re-scans its own payload internally
        // (input()) before the LAYA call, so neither reads the other's result.
        const trustGates=!noSend && !turn.handoffResumed;
        const [,handedOffResult]=trustGates?await Promise.all([this.integrations?.moderate(s,message.text,'input'),!this.execution?.replaying && this.integrations?.handoff(s,message.text,{skipModerate:true})]):[];
        const handedOff=handedOffResult||false;
        if(noSend) {
          const mutations=turn.phases.phase1_intercept.workerMutations;
          for(const p of phases)turn.phases[p]=skip('consent-no-send');turn.phases.phase1_intercept={executed:false,reason:'consent-no-send',workerMutations:mutations};
          turn.turnOutput={reasoning:'Consent prohibits outbound messages',conversationalText:null,conversationalTextGenerator:'template:consent-no-send'};
        } else if(turn.handoffResumed){turn.turnOutput={conversationalText:'The agent has resumed.',conversationalTextGenerator:'handoff-resume'};}
        else if(handedOff){turn.turnOutput={conversationalText:'Your conversation has been paused for a human.',conversationalTextGenerator:'laya',handoff:s.handoff};}
        else {
          let intercept=message.control==='handoff'?'handoff':null;
          const normalized=message.text.normalize('NFKD').toLowerCase().replace(/\p{M}|[\u200b-\u200d\ufeff]/gu,'').match(/[\p{L}\p{N}]+/gu)?.join(' ')??'';
          const matches=Object.values(this.bundle.policy.keywordIntercept??{}).flat().flatMap(phrase=>[...normalized.matchAll(new RegExp('(?:^| )('+phrase.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+')(?= |$)','g'))].map(m=>({word:m[1],index:m.index}))).sort((a,b)=>a.index-b.index).map(m=>m.word);
          if(matches.length) {intercept='handoff';turn.phases.phase1_intercept.matched=true;turn.phases.phase1_intercept.matchedWords=matches;}
          for(const rule of this.bundle.policy.interrupts) {
            const evaluation=await this.eval(rule.condition,s);(turn.phases.phase1_intercept.interruptEvaluations??=[]).push({id:rule.id,...evaluation});
            if(evaluation.celOutcome==='TRUE'||(rule.security&&evaluation.celOutcome==='ERROR'))intercept=rule.kind;
          }
          if(intercept) {turn.phases.phase1_intercept.interceptKind=intercept;await this.runIntercept(s,owner,intercept,turn);}
          else if(message.entry) {
            assert(this.bundle.policy.executionMode==='local-live','LIVE_ENTRY_REQUIRED');
            if(message.entry.kind==='workflow' || message.entry.kind==='trigger') {
              const frame:any={message,outputs:{},results:[],fragments:[],event:message.entry.event};
              const execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[]};
              turn.phases.phase5_execution_synthesis=execution;
              let target=message.entry.target,inputs=message.entry.inputs??{};
              if(message.entry.kind==='trigger'){
                const trigger=this.bundle.nativeProgram?.triggers[target];assert(trigger,'TRIGGER_NOT_FOUND');
                const event=message.entry.event;assert(event && (trigger.event?event.type===trigger.event:event.type==='cron'),'TRIGGER_EVENT_MISMATCH');
                target=trigger.target;inputs=trigger.inputs?await this.nativeValue(trigger.inputs,s,{__event:event}):event.payload;
                execution.trigger={id:trigger.id,eventId:event.id,kind:trigger.event?'event':'cron',occurredAt:event.occurredAt,source:trigger.span};
              }
              const control=await this.workflow(target,s,owner,inputs,execution,frame,0);
              turn.entryOutputs=frame.outputs;
              if(control?.kind==='failed-call')turn.failure=execution.workflow.code;
              if(control?.kind==='end')s.ended=true;
              if(control?.kind==='escalate')turn.escalation=control;
              if(control?.kind==='confirmation')turn.turnOutput=control.reply;
              else turn.turnOutput={conversationalText:execution.workflow.reply??JSON.stringify(frame.outputs),conversationalTextGenerator:'workflow:'+message.entry.target};
            } else if(message.entry.kind==='connected') {
              const frame:any={message,outputs:{},results:[],fragments:[]},execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[]};
              turn.phases.phase5_execution_synthesis=execution;
              const control=await this.connectedCall(message.entry.target,s,owner,message.entry.inputs??{},execution,frame,0);
              turn.entryOutputs=frame.outputs;
              turn.turnOutput={conversationalText:execution.connection.reply,conversationalTextGenerator:'connected:'+message.entry.target};
              if(control?.kind==='failed-call')turn.failure=execution.connection.code;
              if(control?.kind==='end')s.ended=true;
              if(control?.kind==='escalate')turn.escalation=control;
            } else {
            assert(message.entry.kind==='action','ENTRY_KIND_UNSUPPORTED');
            const action=this.action(message.entry.target),gating=await this.gating(s);
            assert(gating.availableActions.includes(action.id),'ACTION_NOT_EXPOSED');
            assert(await schemaMatches(actionFunction(this.bundle,action.id).parameters,message.entry.inputs??{},async(pattern,value)=>(await this.eval('variables.formatValue.matches('+JSON.stringify(pattern)+')',{...s,variables:{formatValue:value}})).celOutcome==='TRUE'),'ENTRY_INPUT_SCHEMA_INVALID');
            turn.phases.phase4_action_gating=gating;
            const invocation=await this.dispatch(s,owner,action,message.entry.inputs??{});
            turn.phases.phase5_execution_synthesis={executed:true,synthesisMode:'LLM',toolRounds:[{round:1,selectedAction:action.id,argumentsBuiltBy:'worker-from-state',arguments:invocation.arguments,preDispatchGateRecheck:invocation.preDispatchGateRecheck,idempotencyKey:invocation.idempotencyKey,invocation:{function:action.target,result:invocation.result,invokeMs:invocation.invokeMs,dispatchTimings:invocation.dispatchTimings},setBindingsApplied:invocation.setBindingsApplied}],workerStateWrites:[]};
            let text=invocation.result.status==='LOGGED'?invocation.result.message:Object.values(invocation.result.outputs).map(String).join('\n');
            const requirements=invocation.verbatimMergeRequirements?.length?invocation.verbatimMergeRequirements:this.retryMergeRequirements(s);
            if(invocation.result.status==='SUCCESS'&&missingVerbatimValues(text,requirements).length) {
              const results=[{action:action.id,status:'SUCCESS',outputs:invocation.result.outputs,verbatimMergeRequirements:requirements}];
              const response=await this.synthesisWithVerbatim({utterance:message.text,results,facts:{},tools:[]},s,0,requirements,async value=>{assert(typeof value.reply==='string'&&this.grounded(value.reply,{},results),'UNGROUNDED_REPLY');assert(this.labelsMatch(value.reply,results),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(value.reply,{},results),'PII_SYNTHETIC_LEAK');});
              text=response.reply;assert(this.grounded(text,{},results),'UNGROUNDED_REPLY');assert(this.labelsMatch(text,results),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(text,{},results),'PII_SYNTHETIC_LEAK');
            }
            turn.turnOutput={conversationalText:text,conversationalTextGenerator:invocation.result.status==='LOGGED'?'console-action':'model:'+this.provider.provider+':'+this.provider.model};
            }
          } else await this.normalTurn(s,owner,message,turn);
        }
      } catch(e) {
        if(e instanceof AwaitingStub)return this.pause(s,owner,e);
        this.failTurn(turn,(e as Error).message);
      }
      if(turn.failure && !turn.unavailable)turn.turnOutput={conversationalText:retryReply};
      if(this.warnings.length){turn.warnings=[...new Set(this.warnings)];if(!turn.failure)turn.turnOutput.conversationalText=(turn.turnOutput.conversationalText??'')+'\nI could not complete one part of this request.';}
      turn.llmCallsThisTurn=this.calls;turn.modelCalls=this.modelRecords;turn.provider=this.provider.provider;turn.modelId=this.calls?this.provider.model:null;
      if(this.calls) {
        turn.phases.phase2_joint_inference.callRecords=this.modelRecords.filter(r=>r.operation==='infer'||r.operation==='fuse');
        turn.phases.phase5_execution_synthesis.callRecords=this.modelRecords.filter(r=>r.operation==='synthesize');
      }
      if(s.pendingIntents.length && !turn.failure && turn.turnOutput.conversationalText) {
        const template=this.bundle.policy.templates['pending-intent'];
        if(template){turn.turnOutput.conversationalText+=' '+this.template('pending-intent',{intents:s.pendingIntents.map(id=>this.bundle.policy.topics.find(t=>t.id===id)!.description).join(', ')}).conversationalText;turn.turnOutput.pendingIntentGenerator='template:pending-intent';}
        else turn.pendingIntentOpener=s.pendingIntents[0];
      }
      // Model replies were already output-scanned at the modelCall; re-scanning
      // burns two RPCs for identical verdicts. Template, workflow, form and
      // connection replies never passed a modelCall and are scanned here.
      // Laya and resume notices are fixed strings.
      if(!turn.failure && turn.turnOutput.conversationalText && !['laya','handoff-resume'].includes(turn.turnOutput.conversationalTextGenerator) && !turn.turnOutput.conversationalTextGenerator?.startsWith('model:')){try{turn.turnOutput.conversationalText=await this.integrations?.output(s,turn.turnOutput.conversationalText)??turn.turnOutput.conversationalText;}catch(error){this.failTurn(turn,(error as Error).message);}}
      turn.integrationMetrics=clone(s.integrationMetrics??[]);
      turn.stateAfter=this.snapshot(s);turn.durationMs=Date.now()-this.started;
      // Rejected input never entered the conversation: keep it in the audit
      // trace but out of model-bound history, or its text would re-trigger
      // input moderation on every later turn and wedge the session shut.
      if(turn.failure!=='TOXICITY_INPUT_BLOCKED'){s.history.push({user:message.text,assistant:turn.turnOutput.conversationalText});s.history=s.history.slice(-6);}
      turn.messageId=message.id;turn.messageHash=hash(message);turn.continuationIds=s.working.resumedIds??[];turn.status='COMPLETED';turn.sessionEnded=s.ended===true;
      this.finishTrace(turn);
      s.trace.push(turn);s.working=null;
      this.stampLadderTurn(turn);
      await this.save(s,owner,{message:{id:message.id,result:turn},decision:this.decision(turn,s)});
      this.reportAiUsage(turn);
      this.reportLadder(turn);
      return turn;
  }
  private finishTrace(turn:any) {
    for(const [name,phase] of Object.entries<any>(turn.phases??{}))if(phase.executed===false) {
      const step=this.trace.start('phase',name.replaceAll('_',' '),{reason:phase.reason});
      this.trace.end(step,phase,undefined,'SKIPPED');
      if(step)step.durationMs=0;
    }
    this.trace.finish(turn,turn.failure?'FAILURE':'SUCCESS');
    turn.durationMs??=this.trace.data?.durationMs;
  }
  private async presentConfirmation(s:Session,owner:string,record:any,id:string) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!,topic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    if(!agent.actionsAllowed.includes(id)||!topic.canAccess.includes(id))return null;
    const a=this.action(id),gate=await this.gate(a,s);
    if(gate.celOutcome!=='TRUE' || !gate.workerChecks.every(c=>c.check==='confirmation'||c.result==='TRUE') || !await this.confirmationRequired(a,s) || s.confirmed)return null;
    const args=this.arguments(a,s,{});
    s.pending={action:id,arguments:args,argumentsHash:hash(args),presentedTurn:s.turn,expiresAfterTurn:s.turn+(a.confirmation?.windowTurns??2)};
    record.workerStateWrites??=[];const mutations:any[]=[];
    if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',s.pending,'worker',mutations);
    record.workerStateWrites.push(...mutations);(record.execution??=[]).push({kind:'confirmation-presentation',mutations,action:id,parametersHash:s.pending.argumentsHash});
    await this.save(s,owner);return this.template('confirmation',{action:id,parameters:canonical(args)});
  }
  private async supervisor(s:Session,owner:string,message:any,turn:any) {
    assert(this.bundle.policy.executionMode==='local-live','LIVE_PLANNING_REQUIRED');
    const id=this.bundle.nativeProgram!.orchestrator!,native=this.bundle.nativeProgram!.agents[id];
    await this.nativeTransition(id,s,owner,{});
    const frame:any={message,outputs:{},results:[],fragments:[...(native.bundleInstructions??[])]};
    const recoveredRequirements=this.retryMergeRequirements(s);if(recoveredRequirements.length)frame.results.push({verbatimMergeRequirements:recoveredRequirements});
    const preparation=await this.nativeSteps(native.instructions,s,owner,turn.phases.phase2_joint_inference,frame);
    assert(!preparation,'SUPERVISOR_PREPARATION_CONTROL_UNSUPPORTED');
    const gate=await this.gating(s),tools:NativeTool[]=[];
    for(const tool of native.tools)if((!tool.condition || (await this.eval(tool.condition.cel,s)).celOutcome==='TRUE') && (tool.kind!=='action' || gate.availableActions.includes(tool.action!)))tools.push(tool);
    const catalogue=tools.map(tool=>({id:tool.id,description:tool.description,kind:tool.kind,inputs:tool.action?this.action(tool.action).inputs:tool.kind==='workflow'?this.bundle.nativeProgram!.workflows[tool.target!].inputs:tool.kind==='connected'?this.bundle.nativeProgram!.connected[tool.target!].inputs:{},bindings:tool.bindings}));
    const objective=s.goal?.status==='RUNNING'?s.goal.objective:message.text;
    const plan=await this.call('plan',{objective,latestRequest:message.text,instructions:frame.fragments,tools:catalogue},s.turn,0);
    const tasks:any[]=plan.tasks.map((task:any)=>({...task,status:'PENDING'}));
    assert(tasks.length<=Math.min(12,this.bundle.policy.budgets?.maxToolRounds??12),'TOOL_BUDGET_EXHAUSTED');
    assert(new Set(tasks.map(t=>t.id)).size===tasks.length,'PLAN_DUPLICATE_TASK');
    for(const task of tasks){assert(tools.some(tool=>tool.id===task.tool),'PLAN_TOOL_NOT_EXPOSED');assert(task.dependsOn.every((dependency:string)=>dependency!==task.id && tasks.some(t=>t.id===dependency)),'PLAN_DEPENDENCY_NOT_FOUND');}
    const ordered:any[]=[];
    while(ordered.length<tasks.length){const next=tasks.find(task=>!ordered.includes(task) && task.dependsOn.every((dependency:string)=>ordered.some(t=>t.id===dependency)));assert(next,'PLAN_DEPENDENCY_CYCLE');ordered.push(next);}
    s.goal={objective,status:'RUNNING',tasks};await this.save(s,owner);
    turn.phases.phase2_joint_inference={executed:true,operation:'plan',modelId:this.provider.model,plan};
    turn.phases.phase3_state_transition={executed:true,goal:objective};turn.phases.phase4_action_gating=gate;
    const execution:any={executed:true,synthesisMode:'LLM',toolRounds:[],workerStateWrites:[],tasks:[]};turn.phases.phase5_execution_synthesis=execution;
    const resolveInput=(value:any,task:any):any=>{
      if(value && typeof value==='object' && !Array.isArray(value) && Object.hasOwn(value,'fromTask')){
        assert(Object.keys(value).every(k=>['fromTask','output'].includes(k)) && task.dependsOn.includes(value.fromTask),'PLAN_UNDECLARED_DEPENDENCY');
        const dependency=tasks.find(t=>t.id===value.fromTask);assert(dependency?.status==='COMPLETED' && Object.hasOwn(dependency.outputs??{},value.output),'PLAN_OUTPUT_UNAVAILABLE');return clone(dependency.outputs[value.output]);
      }
      return Array.isArray(value)?value.map(v=>resolveInput(v,task)):value && typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,resolveInput(v,task)])):value;
    };
    for(const task of ordered) {
      const evidence:any={id:task.id,tool:task.tool,dependsOn:task.dependsOn};execution.tasks.push(evidence);
      if(task.dependsOn.some((dependency:string)=>tasks.find(t=>t.id===dependency).status!=='COMPLETED')){task.status='BLOCKED';evidence.status='BLOCKED';this.warnings.push('task '+task.id+': dependency failed');await this.save(s,owner);continue;}
      try {
        task.status='RUNNING';await this.save(s,owner);
        const tool=tools.find(tool=>tool.id===task.tool)!,args=resolveInput(task.inputs,task);
        const child:any={message:{...message,text:task.instruction},outputs:{},results:[],fragments:[]};
        const control=await this.nativeInvoke(tool,s,owner,args,evidence,child,0);
        if(control?.kind==='failed-call')throw new Error(evidence.workflow?.code??evidence.connection?.code??'TASK_EXECUTION_FAILED');
        if(control?.kind==='confirmation'){s.goal.status='AWAITING_CONFIRMATION';turn.turnOutput=control.reply;await this.save(s,owner);return;}
        if(control?.kind==='end'){s.ended=true;s.goal.status='ENDED';turn.turnOutput=this.template('end-session');await this.save(s,owner);return;}
        if(control?.kind==='escalate'){s.goal.status='ESCALATED';turn.escalation=control;turn.turnOutput={conversationalText:'Escalation requested.',conversationalTextGenerator:'supervisor:escalation'};await this.save(s,owner);return;}
        task.status='COMPLETED';task.outputs=clone(child.outputs);const requirements=mergeRequirements(child.results);if(requirements.length)task.verbatimMergeRequirements=requirements;evidence.status='COMPLETED';evidence.outputs=clone(child.outputs);
      } catch(e) {if(e instanceof AwaitingStub)throw e;task.status='FAILED';task.code=(e as Error).message;evidence.status='FAILED';evidence.code=task.code;this.warnings.push('task '+task.id+': '+task.code);}
      await this.save(s,owner);
    }
    s.goal.status=tasks.every(t=>t.status==='COMPLETED')?'COMPLETED':'PARTIAL';
    const results:any[]=tasks.map(({id,status,outputs,code,verbatimMergeRequirements})=>({id,status,outputs:outputs??{},code:code??null,provenance:'live',...(verbatimMergeRequirements?.length?{verbatimMergeRequirements}:{})}));
    const preparationRequirements=mergeRequirements(frame.results);if(preparationRequirements.length)results.push({verbatimMergeRequirements:preparationRequirements});
    const response=await this.synthesisWithVerbatim({utterance:message.text,objective,instructions:frame.fragments,results,facts:{},tools:[]},s,0,mergeRequirements(results),async value=>{assert(typeof value.reply==='string'&&this.grounded(value.reply,{},results),'UNGROUNDED_REPLY');assert(this.coversResults(value.reply,results),'RESULT_COVERAGE_INCOMPLETE');assert(this.labelsMatch(value.reply,results),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(value.reply,{},results),'PII_SYNTHETIC_LEAK');});
    assert(this.grounded(response.reply,{},results),'UNGROUNDED_REPLY');
    assert(this.coversResults(response.reply,results),'RESULT_COVERAGE_INCOMPLETE');
    assert(this.labelsMatch(response.reply,results),'MISLABELED_VALUE');
    assert(!this.replySyntheticLeak(response.reply,{},results),'PII_SYNTHETIC_LEAK');
    turn.turnOutput={conversationalText:response.reply,conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model};
    await this.save(s,owner);
  }
  private async normalTurn(s:Session,owner:string,message:any,turn:any) {
    if(this.bundle.nativeProgram?.orchestrator)return this.supervisor(s,owner,message,turn);
    let agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    await this.steps(agent.before,s,owner,turn.phases.phase1_intercept);
    const nativeFrame:any={outputs:{},fragments:[],results:[],message};
    const beforeRequirements=[...this.retryMergeRequirements(s),...(turn.phases.phase1_intercept.directives??[]).flatMap((directive:any)=>directive.invocation?.verbatimMergeRequirements??[])];
    if(beforeRequirements.length)nativeFrame.results.push({verbatimMergeRequirements:beforeRequirements});
    for(let moves=0;this.nativeAgent(s);moves++) {
      assert(moves<16,'TRANSITION_BUDGET_EXHAUSTED');
      const native=this.nativeAgent(s)!;
      const control=await this.nativeSteps(native.before,s,owner,turn.phases.phase1_intercept,nativeFrame);
      if(control?.kind==='transition')continue;
      if(control?.kind==='escalate'){await this.runIntercept(s,owner,'handoff',turn);return;}
      nativeFrame.preparedAgent=native.id;break;
    }
    agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    if(agent.synthesis==='TEMPLATE') {
      turn.phases.phase2_joint_inference=skip('deterministic-only');turn.phases.phase3_state_transition=skip('deterministic-only');
      turn.phases.phase4_action_gating=await this.gating(s);turn.phases.phase5_execution_synthesis=skip('deterministic-only');turn.turnOutput=this.template(agent.template!);
      await this.steps(agent.after,s,owner,turn.phases.phase5_execution_synthesis);return;
    }
    const singleTopic=this.bundle.policy.topics.length===1?this.bundle.policy.topics[0]:null;
    let inference:any;
    // A single topic has no routing choice: skip the inference model call and
    // jump straight to it. Full inference still runs while a confirmation is in
    // flight, since only it can affirm pending confirmations. No model call ran
    // so the record carries no modelId; language is the schema-required
    // placeholder (no provider consumes synthesis language; bundles carry no locale).
    if(singleTopic && !s.pending && !s.pendingIdentity) {
      inference={topicCandidates:[{topicId:singleTopic.id,selfScore:1}],secondaryIntents:[],slotOps:[],flags:{needsClarification:false,language:'en'}};
      turn.phases.phase2_joint_inference={executed:true,promptTemplateVersion:'infer-v1',inferenceSkipped:'single-topic',escapeHatchCandidatesAvailable:['__other__','__ambiguous__'],...inference};
    } else {
      const writable=Object.fromEntries(Object.entries(this.bundle.policy.variables).filter(([,v])=>v.tier>=2 && v.writers.includes('model')).map(([name,v])=>[name,{...v,value:s.variables[name],source:s.provenance[name]}]));
      const topicCatalogue=this.bundle.policy.topics.map(t=>({id:t.id,description:t.description}));
      const input={utterance:message.text,sourcePolicies:this.sourcePolicies(s),activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,topics:[...topicCatalogue,{id:'__other__',description:'No match'},{id:'__ambiguous__',description:'Ambiguous'}],writable,history:s.history};
      // Fused inference (toggle-gated, default legacy): one call returns the
      // classification plus a drafted reply. Phase 3 routes on the inference
      // identically; phase 5 substitutes the draft only when its context
      // matches, otherwise the legacy synthesize call runs as usual.
      const fuseTopic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic);
      const fuseEligible=s.integrations?.fuseInference===true && !!fuseTopic;
      turn.phases.phase2_joint_inference={executed:true,modelId:this.provider.model,promptTemplateVersion:fuseEligible?'fuse-v1':'infer-v1',escapeHatchCandidatesAvailable:['__other__','__ambiguous__']};
      try {
        if(fuseEligible) {
          const fuseFacts=Object.fromEntries(fuseTopic!.visible.filter(name=>this.bundle.policy.variables[name]?.tier>0).map(name=>[name,{value:s.variables[name],source:s.provenance[name]}]));
          // Phase 5 passes `nativeFrame.fragments` to synthesis. That frame is
          // already prepared here (before-steps + transitions ran at line 1522),
          // and phase 5 starts by pushing the target agent's bundleInstructions
          // onto the same array. Build the fused reply against exactly those
          // instructions so `fuseMatchesContext` can actually match.
          const fuseInstructions=clone([...nativeFrame.fragments, ...(this.nativeAgent(s)?.bundleInstructions??[])]);
          const fused=await this.call('fuse',{...input,pendingIntents:s.pendingIntents,pendingIntentOpener:s.pendingIntents[0]??null,fuseReply:{instructions:fuseInstructions,facts:fuseFacts}},s.turn,0);
          inference=fused.inference;
          s.working.fused={assessment:fused.assessment,reply:fused.reply,utterance:message.text,history:clone(s.history),facts:clone(fuseFacts),instructions:fuseInstructions};
        } else {
          inference=await this.call('infer',{...input,pendingIntents:s.pendingIntents,pendingIntentOpener:s.pendingIntents[0]??null},s.turn,0);
        }
      }
      catch(e){turn.phases.phase2_joint_inference.degraded=true;this.failTurn(turn,(e as Error).message);turn.phases.phase2_joint_inference.failure=turn.failure;for(const p of phases.slice(2))turn.phases[p]=skip('inference-failure');this.stampLadderTurn(turn);await this.save(s,owner);return;}
      turn.phases.phase2_joint_inference={executed:true,modelId:this.provider.model,promptTemplateVersion:fuseEligible?'fuse-v1':'infer-v1',escapeHatchCandidatesAvailable:['__other__','__ambiguous__'],...(fuseEligible?{fuseAttempted:true}:{}),...inference};
    }
    const phase3:any={executed:true,stagedValidation:[],workerMutations:[]};turn.phases.phase3_state_transition=phase3;
    const candidates=inference.topicCandidates;
    assert(candidates.every((c:any,i:number)=>i===0 || candidates[i-1].selfScore>=c.selfScore),'UNSORTED_TOPIC_CANDIDATES');
    let ambiguous=inference.flags.needsClarification || candidates[0].topicId.startsWith('__') || (candidates.length>1 && candidates[0].selfScore-candidates[1].selfScore<0.15);
    // A single-topic console session has no routing choice. Let synthesis ask
    // for missing action arguments instead of replacing the chat with a template.
    if(this.bundle.policy.actionMode==='console' && this.bundle.policy.topics.length===1 && candidates[0].topicId===s.activeTopic)ambiguous=false;
    const topic=this.bundle.policy.topics.find(t=>t.id===candidates[0].topicId);
    if(!topic)ambiguous=true;
    if(topic && !agent.topics.includes(topic.id)) {
      const destination=this.bundle.policy.subagents.find(candidate=>candidate.topics.includes(topic.id));
      const canTransition=async(native:any,target?:string)=>{
        for(const tool of native?.tools??[])if(tool.kind==='transition'&&(!target||tool.target===target)&&(!tool.condition||(await this.eval(tool.condition.cel,s)).celOutcome==='TRUE'))return true;
        return false;
      };
      if(!destination)ambiguous=true;
      else if(!(await canTransition(this.nativeAgent(s),destination.id))) {
        const entryId=this.bundle.nativeProgram?.start,entry=this.bundle.nativeProgram?.agents[entryId??''];
        if(!entry || !(await canTransition(entry)))ambiguous=true;
        else {
          const router=this.bundle.policy.subagents.find(candidate=>candidate.id===entryId),routerTopic=this.bundle.policy.topics.find(candidate=>router?.topics.includes(candidate.id));
          if(!router||!routerTopic)ambiguous=true;
          else {phase3.routedThrough={from:agent.id,via:router.id,to:destination.id};s.activeSubagent=router.id;s.activeTopic=routerTopic.id;}
        }
      }
    }
    let changed=false;
    const allow=!ambiguous && topic ? topic : this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
    s.pendingOperations??={};
    const requestedSecondary=(inference.secondaryIntents??[]).filter((id:string)=>this.bundle.policy.topics.some(t=>t.id===id));
    const retracted=new Set<string>(inference.flags.retractedIntents??[]);
    for(const id of retracted){s.pendingIntents=s.pendingIntents.filter(t=>t!==id);delete s.pendingOperations[id];}
    const chosenPending=!ambiguous && topic && s.pendingIntents.includes(topic.id)?topic.id:null;
    const operations=[...(chosenPending?s.pendingOperations[chosenPending]??[]:[]),...inference.slotOps];
    for(const op of operations) {
      const v=this.bundle.policy.variables[op.variable];
      let reason:string|null=null;
      if(!v || v.tier<2 || !v.writers.includes('model') || v.kind!=='mutable')reason='PROVENANCE_DENIED';
      else if(!(op.topicId?this.bundle.policy.topics.find(t=>t.id===op.topicId)?.extraction:allow.extraction)?.includes(op.variable))reason='EXTRACTION_ALLOWLIST_DENIED';
      else if(!v.operations.includes(op.op))reason='OPERATION_DENIED';
      else if(!(op.pendingEvidence??message.text).includes(op.evidence))reason='EVIDENCE_NOT_FOUND';

      let value=op.op==='clear'?(v?.default===undefined?null:v.default):op.value;
      if(!reason && !validValue(v,value))reason='VALUE_INVALID';
      if(!reason && v.pattern) {
        const format=await this.eval('variables.formatValue.matches('+JSON.stringify(v.pattern)+')',{...s,variables:{formatValue:value}});
        if(format.celOutcome!=='TRUE')reason='FORMAT_INVALID:'+format.celOutcome+':'+(format.errorCode??'no-match');
      }
      if(!reason && typeof value==='string' && op.op!=='clear' && !op.evidence.includes(value))reason='STRING_VALUE_NOT_GROUNDED';
      if(!reason && Array.isArray(value) && !value.every(item=>typeof item==='string' && op.evidence.includes(item)))reason='LIST_VALUE_NOT_GROUNDED';
      if(!reason && value && typeof value==='object' && !Array.isArray(value))reason='STRUCTURED_EXTRACTION_POLICY_REQUIRED';
      if(!reason && typeof value==='number') {
        const numbers=op.evidence.match(/\d+(?:\.\d+)?/g)?.map(Number)??[];
        if(!numbers.some((n:number)=>Number.isSafeInteger(n*10**(v.scale??0)) && n*10**(v.scale??0)===value))reason='NUMBER_PRECISION_NOT_GROUNDED';
      }
      if(!reason && op.op==='fill' && canonical(s.variables[op.variable])!==canonical(v.default===undefined?null:v.default))reason='FILL_ALREADY_ASSIGNED';
      if(reason) {phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:reason});if(topic?.critical?.includes(op.variable))ambiguous=true;continue;}
      if(op.topicId && op.topicId!==allow.id) {
        if(!requestedSecondary.includes(op.topicId) || ambiguous){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'SECONDARY_INTENT_NOT_SELECTED'});continue;}
        if(s.pendingIntents.length>=3 && !s.pendingIntents.includes(op.topicId)){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'PENDING_INTENT_BUDGET'});continue;}
        const staged:any[]=s.pendingOperations[op.topicId]??=[];
        const index=staged.findIndex((old:any)=>old.variable===op.variable);
        const held={...op,pendingEvidence:message.text};if(index<0)staged.push(held);else staged[index]=held;
        phase3.stagedValidation.push({variable:op.variable,result:'HELD',note:'SECONDARY_INTENT',topicId:op.topicId});continue;
      }
      if(v.identityAdjacent && v.overwritePolicy==='confirm' && op.op==='overwrite') {
        if(s.pendingIdentity && s.pendingIdentity.variable!==op.variable){phase3.stagedValidation.push({variable:op.variable,result:'REJECTED',note:'IDENTITY_CONFIRMATION_ALREADY_PENDING'});continue;}
        s.pendingIdentity={variable:op.variable,value,evidence:op.evidence,baseHash:hash(s.variables[op.variable]),presentedTurn:s.turn,expiresAfterTurn:s.turn+2};
        phase3.stagedValidation.push({variable:op.variable,result:'HELD',note:'IDENTITY_OVERWRITE_CONFIRMATION_REQUIRED'});continue;
      }
      if(op.op==='append')value=[...s.variables[op.variable],...value];
      this.write(s,op.variable,value,'model',phase3.workerMutations);changed=true;phase3.stagedValidation.push({variable:op.variable,result:'COMMITTED',note:'evidence and writer verified'});
    }
    if(s.pending && s.pending.argumentsHash!==hash(this.arguments(this.action(s.pending.action),s,{}))) {
      s.pending=null;s.confirmed=false;phase3.confirmationInvalidated=true;
      if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',null,'worker',phase3.workerMutations);
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',false,'worker',phase3.workerMutations);
    }
    if(s.pendingIdentity && (hash(s.variables[s.pendingIdentity.variable])!==s.pendingIdentity.baseHash || s.pendingIdentity.expiresAfterTurn<s.turn))s.pendingIdentity=null;
    if(inference.flags.affirmationOfPendingConfirmation && s.pendingIdentity && s.pendingIdentity.presentedTurn<s.turn) {
      const phrases=this.bundle.policy.provider.confirmationAffirmations;
      const normalized=message.text.normalize('NFKC').trim().toLocaleLowerCase();
      assert(Array.isArray(phrases) && phrases.some((phrase:string)=>normalized===phrase || normalized.startsWith(phrase+',') || normalized.startsWith(phrase+'.')),'CONFIRMATION_EVIDENCE_REJECTED');
      const held=s.pendingIdentity;const v=this.bundle.policy.variables[held.variable];
      assert(v.identityAdjacent && v.overwritePolicy==='confirm' && v.tier>=2 && v.writers.includes('model') && validValue(v,held.value),'IDENTITY_CONFIRMATION_POLICY_MISMATCH');
      phase3.workerConfirmationPath={pendingFound:true,parametersUnchangedSincePresentation:true,identityVariable:held.variable,originalEvidence:held.evidence,mutations:[]};
      this.write(s,held.variable,held.value,'model',phase3.workerConfirmationPath.mutations);s.pendingIdentity=null;changed=true;
    }
    if(inference.flags.affirmationOfPendingConfirmation && s.pending && s.pending.presentedTurn<s.turn && s.pending.expiresAfterTurn>=s.turn) {
      const phrases=this.bundle.policy.provider.confirmationAffirmations;
      assert(Array.isArray(phrases) && phrases.length,'CONFIRMATION_AFFIRMATION_POLICY_REQUIRED');
      const normalized=message.text.normalize('NFKC').trim().toLocaleLowerCase();
      assert(phrases.some((phrase:string)=>normalized===phrase || normalized.startsWith(phrase+',') || normalized.startsWith(phrase+'.')),'CONFIRMATION_EVIDENCE_REJECTED');
      s.confirmed=true;changed=true;phase3.workerConfirmationPath={pendingFound:true,parametersUnchangedSincePresentation:true,mutations:[]};
      if(this.bundle.policy.variables.refund_confirmed)this.write(s,'refund_confirmed',true,'worker',phase3.workerConfirmationPath.mutations);
    }
    if(chosenPending){s.pendingIntents=s.pendingIntents.filter(id=>id!==chosenPending);delete s.pendingOperations[chosenPending];phase3.resumedPendingIntent=chosenPending;}
    s.pendingIntents=[...new Set([...s.pendingIntents,...requestedSecondary])].filter(id=>!retracted.has(id) && id!==allow.id).slice(0,3);
    phase3.pendingIntents=[...s.pendingIntents];
    if(changed)phase3.routingEvaluations=await this.route(s);
    agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    if(!ambiguous && topic && agent.topics.includes(topic.id) && phase3.routingEvaluations?.actionTaken!=='FAIL_STAY')s.activeTopic=topic.id;
    phase3.activeSubagentPostEvaluation=s.activeSubagent;phase3.activeTopicPostEvaluation=s.activeTopic;
    await this.save(s,owner);
    if(inference.flags.escalationRequest) {
      const completed=clone(turn.phases);
      await this.runIntercept(s,owner,'handoff',turn);
      for(const key of phases.slice(0,3))turn.phases[key]=completed[key];
      turn.phases.phase4_action_gating=skip('semantic-escalation');
      turn.phases.phase5_execution_synthesis={executed:true,synthesisMode:'TEMPLATE',semanticEscalation:turn.phases.intercept_procedure};
      delete turn.phases.intercept_procedure;return;
    }
    if(s.pendingIdentity){turn.phases.phase4_action_gating=skip('identity-confirmation');turn.phases.phase5_execution_synthesis=skip('identity-confirmation');turn.turnOutput=this.template('identity-confirmation',{variable:s.pendingIdentity.variable,parameters:canonical(s.pendingIdentity.value)});return;}
    if(ambiguous) {turn.phases.phase4_action_gating=skip('clarification');turn.phases.phase5_execution_synthesis=skip('clarification');turn.turnOutput=this.template('clarification');return;}
    let gating=await this.gating(s);turn.phases.phase4_action_gating=gating;
    const p5:any={executed:true,synthesisMode:'LLM',modelId:this.provider.model,promptTemplateVersion:'synthesize-v1',toolRounds:[],workerStateWrites:[]};turn.phases.phase5_execution_synthesis=p5;
    if(this.nativeAgent(s)) {
      const frame=nativeFrame;
      await this.nativeSynthesis(s,owner,message,p5,frame);
      if(frame.control?.kind==='escalate'){const completed=clone(turn.phases);await this.runIntercept(s,owner,'handoff',turn);for(const key of phases)turn.phases[key]=completed[key];p5.semanticEscalation=turn.phases.intercept_procedure;delete turn.phases.intercept_procedure;}
      else if(frame.control?.kind==='confirmation')turn.turnOutput=frame.control.reply;
      else if(frame.control?.kind==='end'){assert(this.bundle.policy.templates['end-session'],'END_SESSION_TEMPLATE_REQUIRED');s.ended=true;turn.turnOutput=this.template('end-session');}
      else turn.turnOutput={conversationalText:frame.reply??'',conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model,reasoning:'Native Agent Script synthesis',conversationalTextProvenance:this.bundle.policy.executionMode==='local-live'?'live':'mock'};
      return;
    }
    await this.synthesisLoop(s,owner,message,turn,p5,gating,inference.flags.language,[]);
  }
  private async synthesisLoop(s:Session,owner:string,message:{text:string},turn:any,p5:any,gating:any,language:string,groundedResults:any[]) {
    const agent=this.bundle.policy.subagents.find(a=>a.id===s.activeSubagent)!;
    await this.steps(agent.instructions,s,owner,p5);
    const priorRequirements=[...this.retryMergeRequirements(s),...[...(turn.phases.phase1_intercept.directives??[]),...(p5.directives??[])].flatMap((directive:any)=>directive.invocation?.verbatimMergeRequirements??[])];
    if(priorRequirements.length)groundedResults.push({verbatimMergeRequirements:priorRequirements});
    const seen=new Set<string>();let classA=0;
    for(let round=0;round<=maxToolRounds(this.bundle.policy);round++) {
      const activeTopic=this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!;
      const facts=Object.fromEntries(activeTopic.visible.filter(name=>this.bundle.policy.variables[name]?.tier>0).map(name=>[name,{value:s.variables[name],source:s.provenance[name]}]));
      const tools=gating.availableActions.map((id:string)=>{const a=this.action(id),f=actionFunction(this.bundle,id);return {id,description:f.description,parameters:f.parameters,outputs:f.outputs,inputs:a.inputs,bindings:a.bindings};});
      if(this.bundle.parsedSource.planner && (this.bundle.policy.agentforceProfile??suppliedAgentforceProfile).userInput)tools.push({id:'userInput',description:userInputFunction.description,parameters:userInputFunction.parameters,outputs:{},inputs:{},bindings:{}});
      const requirements=mergeRequirements(groundedResults);
      const reply=await this.synthesisWithVerbatim({utterance:message.text,sourcePolicies:this.sourcePolicies(s),instructions:activeTopic.instructions,facts,results:groundedResults,tools,history:s.history,language},s,round,requirements,async reply=>{
        try {
          if(reply.reply!==undefined){assert(this.grounded(reply.reply,facts,groundedResults),'UNGROUNDED_REPLY');assert(this.coversResults(reply.reply,groundedResults),'RESULT_COVERAGE_INCOMPLETE');assert(this.labelsMatch(reply.reply,groundedResults),'MISLABELED_VALUE');assert(!this.replySyntheticLeak(reply.reply,facts,groundedResults),'PII_SYNTHETIC_LEAK');return;}
          if(reply.action==='userInput'){await this.inputForm(reply.arguments,gating.availableActions);return;}
          assert(gating.availableActions.includes(reply.action),'ACTION_NOT_EXPOSED');
          await this.validateArguments(this.action(reply.action),s,reply.arguments??{});
        } catch(e) {(p5.synthesisDecisions??=[]).push({round,kind:'rejected',action:reply.action??'(reply)',arguments:clone(reply.arguments??(reply.reply!==undefined?{reply:reply.reply}:{})),rejectionCode:(e as Error).message});throw e;}
      });
      (p5.synthesisDecisions??=[]).push(reply.reply!==undefined?{round,kind:'reply'}:reply.action==='userInput'?{round,kind:'userInput',arguments:clone(reply.arguments??{})}:{round,kind:'action',action:reply.action,arguments:clone(reply.arguments??{})});
      if(reply.reply!==undefined) {
        assert(this.grounded(reply.reply,facts,groundedResults),'UNGROUNDED_REPLY');
        assert(this.coversResults(reply.reply,groundedResults),'RESULT_COVERAGE_INCOMPLETE');
        assert(this.labelsMatch(reply.reply,groundedResults),'MISLABELED_VALUE');
        assert(!this.replySyntheticLeak(reply.reply,facts,groundedResults),'PII_SYNTHETIC_LEAK');
        turn.turnOutput={conversationalText:reply.reply,conversationalTextGenerator:'model:'+this.provider.provider+':'+this.provider.model,reasoning:'Grounded synthesis',conversationalTextProvenance:this.bundle.policy.executionMode==='local-live'?'live':'mock'};break;
      }
      if(reply.action==='userInput'){
        const form=await this.inputForm(reply.arguments,gating.availableActions);s.inputForm={functionName:form.functionName,properties:form.properties,caption:form.caption};
        turn.userInput=form;turn.turnOutput={conversationalText:form.caption,conversationalTextGenerator:'form:userInput',conversationalTextProvenance:'source'};break;
      }
      assert(round<maxToolRounds(this.bundle.policy),'TOOL_BUDGET_EXHAUSTED');
      assert(gating.availableActions.includes(reply.action),'ACTION_NOT_EXPOSED');
      const a=this.action(reply.action),args=this.arguments(a,s,reply.arguments??{}),key=hash([a.id,args]);
      assert(!seen.has(key),'REPEATED_ACTION_BUDGET_EXHAUSTED');seen.add(key);if(a.class==='A')assert(++classA<=1,'CLASS_A_BUDGET_EXHAUSTED');
      const invocation=await this.dispatch(s,owner,a,reply.arguments??{});
      const stubUsed=invocation.result.mockStubUsed===true;
      if(s.inputForm?.functionName===a.id)delete s.inputForm;
      p5.toolRounds.push({round:round+1,selectedAction:a.id,argumentsBuiltBy:'worker-from-state',arguments:invocation.arguments,preDispatchGateRecheck:invocation.preDispatchGateRecheck,idempotencyKey:invocation.idempotencyKey,invocation:{function:a.target,result:invocation.result,invokeMs:invocation.invokeMs,dispatchTimings:invocation.dispatchTimings},setBindingsApplied:invocation.setBindingsApplied,...(stubUsed?{mockStubUsed:true}:{})});
      if(invocation.result.status==='LOGGED'){
        turn.turnOutput={conversationalText:invocation.result.message+'\nNo action output was generated.',conversationalTextGenerator:'console-action',conversationalTextProvenance:'mock'};break;
      }
      if(invocation.result.status!=='SUCCESS') {turn.turnOutput=this.template('action-fault');break;}
      if(a.ownershipFromOutput && invocation.result.outputs[a.ownershipFromOutput]!==s.variables.contact_id) {turn.turnOutput=this.template('ownership-denied');break;}
      groundedResults.push({action:a.id,actionClass:a.class,status:'SUCCESS',arguments:clone(invocation.arguments),outputs:Object.fromEntries(Object.entries(invocation.result.outputs).filter(([name])=>outputVisibleToAgent(a,name))),...(invocation.verbatimMergeRequirements?.length?{verbatimMergeRequirements:invocation.verbatimMergeRequirements}:{})});
      gating=await this.gating(s);p5.toolRounds.at(-1).postActionRegating=gating.actionEvaluations;
      for(const id of this.bundle.policy.topics.find(t=>t.id===s.activeTopic)!.canAccess) {
        const a=this.action(id);
        const gate=await this.gate(a,s);
        if(gate.celOutcome==='TRUE' && gate.workerChecks.every(c=>c.check==='confirmation'||c.result==='TRUE') && await this.confirmationRequired(a,s) && !s.confirmed) {
          const argumentsBuilt=this.arguments(a,s,{});
          s.pending={action:id,arguments:argumentsBuilt,argumentsHash:hash(argumentsBuilt),presentedTurn:s.turn,expiresAfterTurn:s.turn+(a.confirmation?.windowTurns??2)};
          if(this.bundle.policy.variables.pending_confirmation)this.write(s,'pending_confirmation',s.pending,'worker',p5.workerStateWrites);
          turn.turnOutput=this.template('confirmation',{action:id,parameters:canonical(argumentsBuilt)});
          await this.save(s,owner);break;
        }
      }
      if(turn.turnOutput.conversationalText)break;
    }
    await this.steps(agent.after,s,owner,p5);
  }
  private sourcePolicies(s:Session) {
    const source=this.bundle.parsedSource;
    const language=source.language;
    if(language) {
      const agent=language.subagents?.[s.activeSubagent]??language.subagent?.[s.activeSubagent];
      return {system:language.system?.instructions??null,description:language.config?.description??null,scope:agent?.scope??null,instructions:agent?.reasoning?.instructions??null};
    }
    const prose=(v:any):any=>Array.isArray(v)?v.map(prose):v && typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([key])=>/instruction|description|scope|label|policy/i.test(key)).map(([key,value])=>[key,prose(value)])):v;
    return {planner:prose(source.planner??{}),topics:(source.topics??[]).map(prose)};
  }
  // Prior-turn SUCCESS results from this session's trace (bounded,
  // output-compacted): follow-up turns ("is the $37 credit on the
  // record?") must be answerable grounded. Prior results were evidenced
  // when produced and already disclosed to this user in-session, so
  // referencing them is sound; the tier-0 rule in grounded() stays
  // absolute regardless. Reads turn records generically (any phase key
  // carrying toolRounds), so supervisor and normal paths both work when
  // their records carry invocation results.
  private priorResults():Array<{action:string;actionClass:string|null;status:string;outputs:any;args?:any}> {
    const trace=this.activeState?.trace;
    if(!Array.isArray(trace)||!trace.length)return [];
    const out:Array<{action:string;actionClass:string|null;status:string;outputs:any;args?:any}>=[];
    for(const turn of trace.slice(-4)) {
      const phases=turn?.phases;
      if(!phases||typeof phases!=='object')continue;
      for(const ph of Object.values<any>(phases)) {
        for(const round of ph?.toolRounds??[]) {
          const res=round?.invocation?.result;
          if(!res||res.status!=='SUCCESS')continue;
          let cls:string|null=null;
          try{cls=this.action(round.selectedAction)?.class??null;}catch{cls=null;}
          // Mirror frame.results (L528): arguments ride alongside outputs.
          // A SUCCESS round means the tool accepted and executed these args
          // (the flow created the row blind-verified), so citing them is as
          // sound as citing outputs — without them, confirm turns cannot
          // ground amounts the prior turn acted upon (outputs often carry
          // only the created record id).
          out.push({action:round.selectedAction,status:'SUCCESS',actionClass:cls,outputs:this.compactPriorOutputs(res.outputs),args:this.compactPriorOutputs(round.arguments)});
        }
      }
    }
    return out;
  }
  private compactPriorOutputs(value:any,depth=0):any {
    if(value===null||value===undefined)return value;
    if(typeof value==='number'||typeof value==='boolean')return value;
    if(typeof value==='string')return value.length>200?value.slice(0,200):value;
    if(depth>3)return Array.isArray(value)?`[...${value.length}]`:'{...}';
    if(Array.isArray(value))return value.slice(0,8).map((v)=>this.compactPriorOutputs(v,depth+1));
    if(typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,this.compactPriorOutputs(v,depth+1)]));
    return null;
  }
  private grounded(text:string,facts:any,results:any[]) {
    const hasNumber=(value:any,target:number,depth=0):boolean=>{
      if(depth>16)return false;
      if(typeof value==='number')return Number.isFinite(value)&&value===target;
      if(typeof value==='string')return /^-?\d+(?:\.\d+)?$/.test(value.trim())&&Number(value)===target;
      if(Array.isArray(value))return value.some(item=>hasNumber(item,target,depth+1));
      if(value&&typeof value==='object')return Object.values(value).some(item=>hasNumber(item,target,depth+1));
      return false;
    };
    for(const [name,v] of Object.entries(this.bundle.policy.variables))if(v.tier===0) {
      const value=this.activeState?.variables[name];
      if(typeof value==='string' && value.length>=4 && text.includes(value))return false;
    }
    const prior=this.priorResults();
    const evidence=canonical([facts,results,prior]);
    const temporalEvidence=canonical([this.activeState?.working?.turn?.clientInput??'',turnClock(this.clock||this.started,this.activeState?.timeZone??'UTC')]);
    const tokens=text.match(/\$\d+(?:\.\d{2})?|\b\d{4}-\d{2}-\d{2}\b|\b[A-Z]{2,}-[\w-]+\b/g)??[];
    for(const token of tokens) {
      // $ evidence: standalone numeric leaves anywhere in tool-side state,
      // plus amount-named `Field: number` snapshot lines in tool OUTPUTS
      // only (facts and model-built arguments excluded: both can mirror
      // user text, and the anti-echo rule must not admit user-supplied
      // numbers laundered through prose).
      if(token.startsWith('$')) {const n=Number(token.slice(1));const out=(list:any)=>(Array.isArray(list)?list:[]).map((r:any)=>r?.outputs);if(!hasNumber([facts,results,prior],n)&&!snapshotAmountEvidence([out(results),out(prior)],n))return false;}
      else if(!evidence.includes(token) && !(/^\d{4}-\d{2}-\d{2}$/.test(token) && temporalEvidence.includes(token)))return false;
    }
    const stateWrite=Object.values<any>(facts).some(f=>f.source?.writer==='model');
    const priorSuccess=prior.some(r=>r.status==='SUCCESS');
    if(SUCCESS_CLAIM_RE.test(text) && !NEGATED_OUTCOME_RE.test(text) && !(Array.isArray(results)?results:[]).some(isSuccessResult) && !stateWrite && !priorSuccess)return false;
    if(/\b(refunded|refund issued)\b/i.test(text) && !results.some(r=>r.actionClass==='A') && !prior.some(r=>r.actionClass==='A'))return false;
    return text.length<=8000;
  }
  // A reply fully contained in one call's output while other calls returned
  // drops findings. Short and combined replies are unaffected: only a reply
  // that adds nothing beyond a single result is rejected for repair.
  private coversResults(reply:string,results:any[]) {
    const outputs=results.filter(r=>r && typeof r==='object' && r.outputs && typeof r.outputs==='object').map(r=>r.outputs);
    const normalize=(value:string)=>value.replace(/\s+/g,' ').trim();
    if(outputs.length>=2){
      const leaves=(value:any,depth=0):string[]=>{
        if(depth>16)return [];
        if(typeof value==='string')return [value];
        if(typeof value==='number'||typeof value==='boolean')return [String(value)];
        if(Array.isArray(value))return value.flatMap(item=>leaves(item,depth+1));
        if(value&&typeof value==='object')return Object.values(value).flatMap(item=>leaves(item,depth+1));
        return [];
      };
      const needle=normalize(reply);
      if(needle && outputs.some(output=>normalize(leaves(output).join(' ')).includes(needle)))return false;
    }
    // Positive evidence rule: a success-claim reply must cite at least one
    // output or argument value (names, identifiers, amounts, codes); a bare
    // "I found the record" with no specifics is rejected for repair.
    // Single-result turns are covered too (the old outputs<2 early-true is
    // gone for this check only; the anti-drop check above still needs 2+).
    return this.citesEvidence(reply,results);
  }
  private citesEvidence(reply:string,results:any[]):boolean {
    if(!SUCCESS_CLAIM_RE.test(reply))return true;
    if(NEGATED_OUTCOME_RE.test(reply))return true;
    const ok=(Array.isArray(results)?results:[]).filter(isSuccessResult);
    if(!ok.length)return true;
    const evidence=canonical(ok.map(r=>({outputs:r.outputs??null,args:r.arguments??null})));
    const low=evidence.toLowerCase();
    const cited=(token:string)=>low.includes(token.toLowerCase());
    for(const m of reply.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)??[])if(cited(m))return true;
    for(const m of reply.match(/\b[0-9A-Za-z]{15}(?:[0-9A-Za-z]{3})?\b/g)??[])if(cited(m))return true;
    for(const m of reply.match(/\b[A-Z]{2,}-[\w-]+\b|\b[A-Z]-\d{4,}\b/g)??[])if(cited(m))return true;
    for(const m of reply.match(/\b\d{4}-\d{2}-\d{2}\b/g)??[])if(cited(m))return true;
    for(const m of reply.match(/\$\d+(?:\.\d{2})?/g)??[]){
      const n=m.slice(1);
      if(new RegExp('(^|[^0-9])'+n.replace('.','\\.')+'([^0-9]|$)').test(evidence))return true;
    }
    const replyDigits=reply.replace(/\D/g,'');
    if(replyDigits.length>=10 && evidence.replace(/\D/g,'').includes(replyDigits))return true;
    for(const m of reply.match(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})+\b/g)??[])if(cited(m))return true;
    return false;
  }
  // True when the reply carries a known substitute or a substitute-shaped
  // token absent from the evidence (stranded map entry or confabulation).
  // Checked in reply validators (repair applies); never on action responses,
  // whose masked arguments are expected.
  private replySyntheticLeak(reply:string,facts:any,results:any[]):boolean {
    const map=this.activeState?.piiMap??[];
    if(map.some(item=>typeof item.synthetic==='string'&&item.synthetic.length>0&&reply.includes(item.synthetic)))return true;
    const hits=SYNTHETIC_SHAPES.flatMap(re=>reply.match(re)??[]);
    if(!hits.length)return false;
    const evidence=canonical([facts??null,Array.isArray(results)?results:null,this.priorResults()]);
    return hits.some(token=>!evidence.includes(token));
  }
  // Label:value verification: a reply pairing a label with a structured
  // value must use the evidence value for that label ("membership number
  // <wrong>" is an error even when the value is real). Unknown labels and
  // unknown expected values fail open; unstructured captures ("the number
  // you provided") are not claims. Id labels (credit/contact/record id)
  // share "Id" keys, so they only require presence in the evidence.
  private labelsMatch(reply:string,results:any[]):boolean {
    const sources=(Array.isArray(results)?results:[]).filter(isSuccessResult);
    if(!sources.length)return true;
    const prior=this.priorResults();
    const collect=(keyRe:RegExp):string[]=>{
      const out:string[]=[];
      const walk=(value:any,depth=0)=>{
        if(depth>6||value==null)return;
        if(Array.isArray(value)){for(const v of value)walk(v,depth+1);return;}
        if(typeof value==='object'){for(const [k,v] of Object.entries(value)){
          if(keyRe.test(k)){
            if(typeof v==='string'&&v.length)out.push(v);
            else if(typeof v==='number'&&Number.isFinite(v))out.push(String(v));
          }
          walk(v,depth+1);
        }return;}
      };
      for(const r of sources){walk(r.outputs);walk(r.arguments);}
      for(const p of prior){walk(p.outputs);walk(p.args);}
      return [...new Set(out)];
    };
    const structured=(v:string)=>/\b[A-Z]{2,}-[\w-]+\b|\b[A-Z]-\d{4,}\b/.test(v)
      ||/^[0-9A-Za-z]{15}(?:[0-9A-Za-z]{3})?$/.test(v)
      ||/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(v)
      ||v.replace(/\D/g,'').length>=7
      ||/^\$?\d+(?:\.\d{2})?$/.test(v)
      ||/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})+\b/.test(v);
    const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
    const sameDigits=(a:string,b:string)=>{const x=a.replace(/\D/g,''),y=b.replace(/\D/g,'');return x.length>=7&&x===y;};
    const evidenceIds=collect(/./).filter(v=>/^[0-9A-Za-z]{15}(?:[0-9A-Za-z]{3})?$/.test(v));
    const checks:Array<{re:RegExp;expected:()=>string[];match:(cited:string,exp:string)=>boolean}>=[
      {re:/membership\s*(?:number|id|no\.?|#)?\s*[:#]?\s*([A-Za-z0-9][\w.+-]*(?:(?<!\.)\s+(?-i:[A-Z][a-z]+))?)/gi,expected:()=>collect(/member/i),match:same},
      {re:/email\s*(?:address)?\s*[:#]?\s*([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/gi,expected:()=>collect(/email/i),match:same},
      {re:/(?:phone|mobile)\s*(?:number|no\.?)?\s*[:#]?\s*([+\d][\d\s().-]{6,})/gi,expected:()=>collect(/phone|mobile/i),match:sameDigits},
      {re:/(?:credit|contact|record)\s*(?:id|identifier|number)\s*[:#]?\s*([A-Za-z0-9][\w.+-]*)/gi,expected:()=>evidenceIds,match:same},
    ];
    for(const check of checks){
      for(const m of reply.matchAll(check.re)){
        const cited=(m[1]??'').replace(/[.,;:!?]+$/,'');
        if(!structured(cited))continue;
        const expected=check.expected();
        if(!expected.length)continue;
        if(!expected.some(exp=>check.match(cited,exp)))return false;
      }
    }
    return true;
  }
  // Split "a and b" style multi-entity conjunctions in a single argument
  // value. Single-token parts only: prose and multiword phrases are never
  // flagged, and neither are numeric lists or &-joined codes without spaces.
  private splitConjoined(value:string):string[]|null {
    return splitListValue(value);
  }
  private hasMergedArguments(value:any,depth=0):boolean {
    if(depth>4)return false;
    if(typeof value==='string')return this.splitConjoined(value)!==null;
    if(Array.isArray(value))return value.some(item=>this.hasMergedArguments(item,depth+1));
    if(value&&typeof value==='object')return Object.values(value).some(item=>this.hasMergedArguments(item,depth+1));
    return false;
  }
  // The model may insist a flagged value is one indivisible term by repeating
  // the identical call after a merge rejection.
  private mergedOverride(reply:any) {
    const previous=[...this.modelRecords].reverse().find(r=>r.validation!==undefined);
    if(previous?.validation!=='REJECTED'||previous.rejectionCode!=='MERGED_ACTION_ARGUMENTS')return false;
    return !!previous.response && previous.response.action===reply.action && hash(previous.response.arguments??{})===hash(reply.arguments??{});
  }
  private decision(turn:any,s:Session) {
    // Values and free text are deliberately absent; only fixed enums, variable names,
    // keyed references and decision evidence enter the append-only trace.
    const evaluations:any[]=[],invocations:any[]=[],mutations:any[]=[];
    const scan=(v:any)=>{
      if(Array.isArray(v)){v.forEach(scan);return;}if(!v||typeof v!=='object')return;
      if(v.celRule && v.celOutcome)evaluations.push({ruleHash:this.store.token(v.celRule),outcome:v.celOutcome,snapshotVersion:v.snapshotVersion??null,errorCode:v.errorCode??null,durationUs:v.durationUs??null,action:v.action??null,status:v.status??null,workerChecks:v.workerChecks??[]});
      if(v.idempotencyKey)invocations.push({action:v.action??v.selectedAction??null,key:v.idempotencyKey,status:v.result?.status??v.invocation?.result?.status??v.result?.transferStatus??null,provenance:this.bundle.policy.executionMode});
      if((v.variable||v.target)&&Object.hasOwn(v,'newValue')) {const name=v.variable??v.target;mutations.push({variable:name,tier:this.bundle.policy.variables[name]?.tier??null,writer:v.writer??v.logicUsed??null});}
      for(const [key,child] of Object.entries(v))if(!['clientInput','conversationalText','newValue','outputs','arguments','evidence','value','request'].includes(key))scan(child);
    };scan(turn.phases);
    return {turn:turn.turnId,kind:turn.kind,bundleHash:s.bundleHash,session:this.store.token(s.id),provider:this.provider.provider,model:this.calls?this.provider.model:null,phaseStatuses:Object.fromEntries(Object.entries<any>(turn.phases).map(([k,v])=>[k,{executed:v.executed,reason:v.reason??null}])),evaluations,invocations,mutations,generator:turn.turnOutput.conversationalTextGenerator??null,contentHash:this.store.token(canonical(turn)),outcome:turn.failure?'FAILED':'COMPLETED'};
  }
}
