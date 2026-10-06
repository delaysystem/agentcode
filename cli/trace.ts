import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import schema from '../agentcode-plan/schema/audit-ledger.schema.json';
import { assert, canonical, clone, hash, VERSION, type Bundle } from './common.ts';
import { phases } from './runtime.ts';
import type { Cel } from './cel.ts';
import type { Session, Store } from './store.ts';

const ajv=new Ajv2020({strict:false,allErrors:true});addFormats(ajv);
const schemaValid=ajv.compile(schema);
const eq=(a:any,b:any)=>canonical(a)===canonical(b);
const mutation=(m:any)=>({target:m.target??m.variable,newValue:m.newValue,logicUsed:m.logicUsed??m.writer??'worker'});
const binding=(m:any)=>({variable:m.variable??m.target,newValue:m.newValue,writer:m.writer==='worker'?'worker-consumes-confirmation':'action-result'});
const workerChecks=(checks:any[])=>checks.map(c=>({check:['confirmation','ownership'].includes(c.check)?c.check:c.check==='fresh-authentication'?'auth-freshness':'class-assurance',result:c.result,note:c.check}));
const evaluation=(e:any)=>({action:e.action,celRule:e.celRule,celOutcome:e.celOutcome,status:e.status, ...(e.workerChecks?{workerChecks:workerChecks(e.workerChecks)}:{}),...(e.failingConjuncts?{failingConjuncts:e.failingConjuncts}:{})});
const confirmationPolicy=(a:any)=>({source:a.confirmation?.source?.startsWith('source-silent')?'source-silent-fallback':a.confirmation?.source==='legacy-xml'?'salesforce-metadata':'tenant-explicit',kind:a.confirmation?.kind??'always',appliesTo:a.confirmation?.amount??a.id??'action',confirmationWindowTurns:a.confirmation?.windowTurns??2,expiryRule:'Phase 1 every turn',...(a.confirmation?.threshold!==undefined?{thresholdCents:a.confirmation.threshold}:{}),...(a.confirmation?.condition?{condition:a.confirmation.condition}:{})});
export function ledgerFor(s:Session,bundle:Bundle) {
  const p=bundle.policy;
  const linked=Object.fromEntries(Object.entries(p.variables).filter(([,v])=>v.kind==='linked').map(([name])=>[name,s.genesis[name]]));
  const mutable=Object.fromEntries(Object.entries(s.genesis).filter(([name])=>p.variables[name].kind!=='linked'));
  const resolvedModel=s.reasoning?.model??(p.provider.kind==='scripted'?'scripted-fixture-v1':p.provider.model);
  // The supplied ledger uses provider-neutral IDs; the summary retains the exact binding model.
  const model=resolvedModel?.replace(/^@cf\//,'');
  assert(model,'RESOLVED_REASONING_MODEL_REQUIRED');
  const conversation=s.trace.map(raw=>{
    const t=clone(raw);
    for(const key of ['failure','durationMs','modelCalls','provider','modelId'])delete t[key];
    const ph=t.phases;
    for(const record of [ph.phase2_joint_inference,ph.phase5_execution_synthesis])if(record?.modelId)record.modelId=record.modelId.replace(/^@cf\//,'');
    if(ph.phase1_intercept)ph.phase1_intercept.variablePolicies=p.variables;
    const routing=(r:any)=>{r.budgetErrors=r.evaluations.filter((e:any)=>e.errorCode==='CEL_EVALUATION_TIME_BUDGET' && e.durationUs>5000).map((e:any)=>({targetSubagent:e.targetSubagent,code:e.errorCode,durationUs:e.durationUs}));r.snapshotVersion=String(r.snapshotVersion);r.evaluations=r.evaluations.map((e:any)=>({targetSubagent:e.targetSubagent,priority:e.priority,celRule:e.celRule,celOutcome:e.celOutcome}));return r;};
    if(ph.init_routing?.executed)routing(ph.init_routing);
    if(ph.init_gating_and_actions)for(const step of ph.init_gating_and_actions.steps) {
      for(const key of ['snapshotVersion','durationUs','allowed','workerChecks','errorCode'])delete step[key];
      step.setBindingsApplied=step.setBindingsApplied?.map(binding);
    }
    const p3=ph.phase3_state_transition;
    if(ph.phase2_joint_inference?.slotOps)ph.phase2_joint_inference.slotOps=ph.phase2_joint_inference.slotOps.map(({topicId,...op}:any)=>({...op,...(topicId?{note:'staged-for-topic:'+topicId}:{})}));
    if(p3?.stagedValidation){p3.heldOperations=p3.stagedValidation.filter((v:any)=>v.result==='HELD');p3.stagedValidation=p3.stagedValidation.map(({topicId,...v}:any)=>({...v,result:v.result==='HELD'?'DROPPED':v.result}));}
    if(p3?.routingEvaluations)routing(p3.routingEvaluations);
    if(p3?.workerConfirmationPath) p3.workerConfirmationPath.mutations=p3.workerConfirmationPath.mutations.map(mutation);
    if(ph.intercept_procedure) {
      ph.intercept_procedure.mutations=ph.intercept_procedure.mutations.map(mutation);
      delete ph.intercept_procedure.failed;
    }
    if(ph.phase4_action_gating?.actionEvaluations)ph.phase4_action_gating.actionEvaluations=ph.phase4_action_gating.actionEvaluations.map(evaluation);
    if(ph.phase5_execution_synthesis) {
      const p5=ph.phase5_execution_synthesis;
      if(p5.workerStateWrites)p5.workerStateWrites=p5.workerStateWrites.map(mutation);
      for(const round of p5.toolRounds??[]) {
        round.invocation.invocationType=round.invocation.function.split('://')[0];
        round.setBindingsApplied=round.setBindingsApplied.map(binding);
        if(round.postActionRegating)round.postActionRegating=round.postActionRegating.map(evaluation);
      }
    }
    return t;
  });
  return {scriptName:bundle.source.split('/').at(-1),traceSchemaVersion:'2.0',runtimeVersion:VERSION,irVersion:bundle.irVersion,compilerVersion:bundle.compilerVersion,salesforceApiVersion:p.salesforceApiVersion,bundleHash:bundle.bundleHash,sessionStartedAt:new Date(s.created).toISOString(),executionMode:p.executionMode??'simulated-mock',reasoningProvider:{interface:'ReasoningProvider',provider:p.provider.kind==='scripted'?'scripted':'cloudflare-workers-ai',modelId:model},genesisState:{linkedVariables:linked,mutableVariables:mutable},subagents:p.subagents.map(a=>({id:a.id,priority:a.priority,entryCondition:a.entryCondition,synthesis:a.synthesis,modelId:a.synthesis==='TEMPLATE'?null:model,actionsAllowed:a.actionsAllowed})),topics:p.topics.map(t=>({id:t.id,semanticDescription:t.description,canAccess:t.canAccess,actionGating:Object.fromEntries(t.canAccess.map(id=>[id,p.actions[id].gate])),...(t.kind?{kind:t.kind}:{})})),actions:Object.entries(p.actions).map(([id,a])=>({id,class:({'A':'A-financial','B':'B-pii-read','C':'C-standard','escalation':'escalation'} as any)[a.class!],target:a.target,gatingCondition:a.gate,writes:Object.keys(a.writes??{}),faults:a.faults,...(a.class==='A'?{confirmationRequired:true,confirmationPolicy:confirmationPolicy(a)}:{}),...(p.initActions.includes(id)?{declaredIn:'sessionInitActions'}:{})})),conversation,terminalState:{activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,linkedVariables:linked,userVariables:Object.fromEntries(Object.entries(s.variables).filter(([name])=>p.variables[name].kind!=='linked'))},...(p.keywordIntercept?{extensions:{keywordIntercept:{locales:p.keywordIntercept,rateLimitPerHour:3,routingPriority:'standard'}}}:{})};
}
export async function exportSession(s:Session,bundle:Bundle,store:Store) {
  assert(s.bundleHash===bundle.bundleHash,'SESSION_BUNDLE_PIN_MISMATCH');
  await store.auditRead(s.tenant,s.id,'export');
  const synthetic=bundle.policy.synthetic;
  const redact=(value:any):any=>Array.isArray(value)?value.map(redact):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redact(v)])):value===null?null:'[REDACTED]';
  const decisionView=(value:any,key=''):any=> {
    if(Array.isArray(value))return value.map(v=>decisionView(v,key));
    if(value && typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,decisionView(v,k)]));
    if(['executed','celOutcome','status','action','selectedAction','targetSubagent','writer','provenance','check','result','reason','kind','synthesisMode','priority','round'].includes(key))return value;
    return value===null?null:'[REDACTED]';
  };
  const ledger=ledgerFor(s,bundle);
  const terminal={activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,...s.variables};
  assert(s.trace.length>0 && eq(s.trace.at(-1).stateAfter,terminal),'SUMMARY_TERMINAL_STATE_CLOSURE_FAILED');
  const summary={summaryVersion:'1',sessionStatus:s.ended?'ENDED':'OPEN',provider:s.reasoning?.provider??null,model:s.reasoning?.model??null,bundle:{hash:bundle.bundleHash,sourceHash:bundle.sourceHash,compilerVersion:bundle.compilerVersion,irVersion:bundle.irVersion,celEngine:bundle.celEngine},executionMode:bundle.policy.executionMode??'simulated-mock',sessionReference:store.token(s.id),sessionId:s.id,synthetic,initialState:synthetic?s.genesis:redact(s.genesis),conversation:s.trace.map(t=>synthetic?t:{turnId:t.turnId,kind:t.kind,phases:decisionView(t.phases),provider:t.provider??null,modelId:t.modelId??null,clientInput:'[REDACTED]',turnOutput:{conversationalText:'[REDACTED]',conversationalTextGenerator:t.turnOutput.conversationalTextGenerator??null},stateAfter:redact(t.stateAfter),failure:t.failure??null,warnings:t.warnings??[],entryOrigin:t.phases.phase5_execution_synthesis?.trigger?.kind??null}),terminalState:synthetic?ledger.terminalState:redact(ledger.terminalState),outcome:s.trace.some(t=>t.failure)?'FAILED':s.trace.some(t=>t.warnings?.length)?'COMPLETED_WITH_WARNINGS':'COMPLETED',integrity:await store.verify(s.tenant,s.id)};
  return {summary,...(synthetic?{ledger}:{}),sessionId:s.id};
}
export async function validateLedger(doc:any,cel:Cel) {
  const results:any[]=[];
  const errors:Record<string,string[]> =Object.fromEntries(Array.from({length:20},(_,i)=>['R'+String(i+1).padStart(2,'0'),[]]));
  const issue=(rule:string,message:string)=>errors[rule].push(message);
  const valid:boolean=schemaValid(doc);
  if(!valid)return {valid:false,results:[{rule:'schema',verdict:'FAIL',errors:schemaValid.errors}]};
  const registry=new Map<string,any>(doc.actions.map((a:any)=>[a.id,a]));
  const topics=new Map<string,any>(doc.topics.map((t:any)=>[t.id,t]));
  const subagents=new Map<string,any>(doc.subagents.map((s:any)=>[s.id,s]));
  let state:any={...clone(doc.genesisState.linkedVariables),...clone(doc.genesisState.mutableVariables)};
  if(doc.executionMode!=='simulated-mock')issue('R18','Live traces are outside this simulator namespace');
  if(registry.size!==doc.actions.length || topics.size!==doc.topics.length || subagents.size!==doc.subagents.length)issue('R13','Duplicate registry identifiers');
  for(const a of doc.actions)if(!a.target)issue('R13','Action target missing');
  const names=new Set(Object.keys(state));let users=0,lastTimestamp=0;const keys=new Set<string>();
  const scan=(v:any)=>{
    if(Array.isArray(v)){v.forEach(scan);return;}if(!v||typeof v!=='object')return;
    for(const [k,x] of Object.entries<any>(v)) {
      if(['celRule','entryCondition','gatingCondition'].includes(k)||k==='actionGating') {
        for(const expression of typeof x==='string'?[x]:Object.values<string>(x)) {
          if(/\b(message|input|utterance)\b|\b(int|double)\s*\(/.test(expression))issue('R18','Forbidden expression binding or cast');
          for(const m of expression.matchAll(/variables\.(\w+)/g))if(!names.has(m[1]))issue('R18','Undeclared variable '+m[1]);
        }
      }else scan(x);
    }
  };scan(doc);
  for(const s of doc.subagents)for(const a of s.actionsAllowed)if(!registry.has(a))issue('R13','Unresolved subagent action');
  for(const t of doc.topics)for(const a of [...t.canAccess,...Object.keys(t.actionGating)])if(!registry.has(a) || (Object.hasOwn(t.actionGating,a)&&!t.canAccess.includes(a)))issue('R13','Unresolved topic action');
  const apply=(writes:any[] =[])=>{for(const w of writes){const name=w.target??w.variable;state[name]=clone(w.newValue);}};
  const key=(value:any)=>{if(value){if(keys.has(value))issue('R07','Duplicate idempotency key');keys.add(value);}};
  const measuredOutcome=(record:any,result:any)=>{
    const proof=(record.failingConjuncts??[]).map((s:string)=>s.match(/^CEL_EVALUATION_TIME_BUDGET:([0-9]+)$/)?.[1]).filter(Boolean).map(Number);
    const over=record.errorCode==='CEL_EVALUATION_TIME_BUDGET' && record.durationUs>5000 || proof.some((n:number)=>n>5000 && n<=60000000);
    if(over && record.celOutcome==='ERROR')result.celOutcome='ERROR';return result;
  };
  const route=async(run:any)=>{
    if(!run)return;
    if(!eq([...new Set(run.evaluations.map((e:any)=>e.targetSubagent))].sort(),[...subagents.keys()].sort()) || run.evaluations.length!==subagents.size)issue('R04','Partial routing run');
    const trueRules:any[]=[];let failed=false;
    for(const e of run.evaluations) {
      const definition=subagents.get(e.targetSubagent);
      if(!definition || definition.entryCondition!==e.celRule)issue('R04','Routing definition mismatch');
      const value=await cel.evaluate(e.celRule,state);
      const budget=run.budgetErrors?.find((b:any)=>b.targetSubagent===e.targetSubagent && b.code==='CEL_EVALUATION_TIME_BUDGET' && Number.isFinite(b.durationUs) && b.durationUs>5000 && b.durationUs<=60000000);
      if(budget && e.celOutcome==='ERROR')value.celOutcome='ERROR';
      if(value.celOutcome!==e.celOutcome)issue('R04','Routing outcome mismatch');
      if(e.priority!==definition?.priority)issue('R17','Routing priority mismatch');
      if(value.celOutcome==='TRUE')trueRules.push(e);if(value.celOutcome==='ERROR')failed=true;
    }
    const winner=failed?state.activeSubagent:trueRules.sort((a,b)=>a.priority-b.priority)[0]?.targetSubagent;
    if(winner && winner!==run.winner)issue('R04','Routing winner mismatch');if(winner)state.activeSubagent=winner;
  };
  const gates=async(evals:any[],available?:string[])=>{
    const exposed:string[]=[];
    for(const e of evals??[]) {
      const actual=measuredOutcome(e,await cel.evaluate(e.celRule,state));
      if(actual.celOutcome!==e.celOutcome)issue('R05','Gating outcome mismatch');
      const allowed=actual.celOutcome==='TRUE' && (e.workerChecks??[]).every((c:any)=>c.result==='TRUE');
      if((e.status==='EXPOSED')!==allowed)issue('R05','Gating decision mismatch');if(allowed)exposed.push(e.action);
      if(e.failingConjuncts) {
        const falseVars=[];
        for(const part of e.celRule.split('&&')) {const v=await cel.evaluate(part.trim(),state);if(v.celOutcome==='FALSE')falseVars.push(part.match(/variables\.(\w+)/)?.[1]);}
        const recorded=e.failingConjuncts.map((p:string)=>p.match(/^(\w+)/)?.[1]);if(!eq(falseVars.sort(),recorded.sort()))issue('R05','False conjunct mismatch');
      }
    }
    if(available && !eq([...available].sort(),exposed.sort()))issue('R05','Available actions mismatch');return exposed;
  };
  let nativeFinancial=0,nativeTurn=0,nativePolicies:any={};
  const native=async(record:any,outputs:any={}):Promise<any>=>{
    if(record.from && record.to){if(state.activeSubagent!==record.from)issue('R04','Native transition origin mismatch');state.activeSubagent=record.to;if(record.topicAfter)state.activeTopic=record.topicAfter;}
    if(record.delegation) {
      const parent=clone(state);await native(record.delegation,outputs);
      state.activeSubagent=parent.activeSubagent;state.activeTopic=parent.activeTopic;
    }
    if(record.gating && record.invocation)await gates(record.gating.actionEvaluations,record.gating.availableActions);
    if(record.availability){const result=measuredOutcome(record.availability,await cel.evaluate(record.availability.celRule,state));if(result.celOutcome!==record.availability.celOutcome)issue('R03','Native availability mismatch');}
    if(record.evaluation){const result=measuredOutcome(record.evaluation,await cel.evaluate(record.evaluation.celRule,state,0,outputs));if(result.celOutcome!==record.evaluation.celOutcome)issue('R04','Native condition mismatch');}
    const inv=record.invocation;
    if(inv?.dispatched) {
      const definition=registry.get(inv.action);
      if(!definition || definition.target!==inv.function || inv.preDispatchGateRecheck!=='TRUE' || (await cel.evaluate(inv.celRule,state)).celOutcome!=='TRUE' || inv.workerChecks.some((c:any)=>c.result!=='TRUE'))issue('R03','Ungated native invocation');
      if(inv.result?.provenance!=='mock')issue('R18','Native action result is outside simulation');
      if(definition?.class==='A-financial') {
        if(++nativeFinancial>1)issue('R20','Multiple consequential actions');
        const policy=definition.confirmationPolicy,pending=state.pending_confirmation;
        const required=policy.kind==='never'?false:policy.kind==='amount-threshold'?state[policy.appliesTo]>policy.thresholdCents:policy.kind==='condition'?(await cel.evaluate(policy.condition,state)).celOutcome!=='FALSE':true;
        if(required && (!state.refund_confirmed || !pending || pending.action!==inv.action || pending.presentedTurn>=nativeTurn || pending.expiresAfterTurn<nativeTurn || !eq(pending.arguments,inv.arguments) || pending.argumentsHash!==hash(inv.arguments)))issue('R20','Native invocation has no matching live confirmation');
      }
      key(inv.idempotencyKey);apply(inv.setBindingsApplied);outputs=inv.result.outputs??{};
    } else if(inv)outputs=await native(inv,outputs);
    if(record.expression && record.mutations) {
      const result=await cel.value(record.expression.cel,state,outputs);
      for(const m of record.mutations)if(!result.success || !eq(result.value,m.newValue))issue('R10','Native expression mutation mismatch');
    }
    for(const m of record.mutations??[]) {
      const policy=nativePolicies[m.variable];
      if(policy && (policy.kind!=='mutable' || !policy.writers.includes(m.writer) || m.writer==='model' && policy.tier<2))issue('R12','Native mutation writer denied');
    }
    apply(record.mutations);
    for(const event of record.execution??[])outputs=await native(event,outputs);
    return outputs;
  };
  for(const turn of doc.conversation) {
    nativeFinancial=0;nativeTurn=turn.turnId;
    const timestamp=Date.parse(turn.timestamp);if(timestamp<=lastTimestamp)issue('R06','Nonmonotonic timestamp');lastTimestamp=timestamp;
    if(turn.turnId===0 && turn.timestamp!==doc.sessionStartedAt)issue('R06','Session timestamp mismatch');
    const before=clone(state),ph=turn.phases;nativePolicies=ph.phase1_intercept?.variablePolicies??{};
    if(turn.turnId!==(turn.kind==='session-init'?0:users+1))issue('R07','Turn identifiers are not sequential');
    if(turn.kind==='session-init') {
      for(const step of ph.init_gating_and_actions?.steps??[]) {
        const actual=measuredOutcome(step,await cel.evaluate(step.celRule,state));
        if(actual.celOutcome!==step.celOutcome)issue('R04','Init gate outcome mismatch');
        if(step.dispatched && (step.celOutcome!=='TRUE'||step.status!=='EXPOSED'||step.preDispatchGateRecheck!=='TRUE'))issue('R03','Ungated init invocation');
        key(step.idempotencyKey);apply(step.setBindingsApplied);
      }
      await route(ph.init_routing);state.activeTopic=ph.init_routing?.topicAssignment?.activeTopic??turn.stateAfter.activeTopic;
      if(turn.llmCallsThisTurn!==0)issue('R08','Init model call');
    } else {
      users++;
      const p1=ph.phase1_intercept,p2=ph.phase2_joint_inference,p3=ph.phase3_state_transition,p4=ph.phase4_action_gating,p5=ph.phase5_execution_synthesis;
      const counter=(p1.workerMutations??[]).filter((w:any)=>w.target==='message_counter');
      if(counter.length!==1||counter[0].newValue!==users)issue('R02','Counter increment mismatch');apply(p1.workerMutations);if(p1.execution)await native(p1);
      const words=Object.values<string[]>(doc.extensions?.keywordIntercept?.locales??{}).flat();
      const normalized=(turn.clientInput??'').normalize('NFKD').toLowerCase().replace(/\p{M}|[\u200b-\u200d\ufeff]/gu,'').match(/[\p{L}\p{N}]+/gu)??[];
      const matched=[...new Set(normalized.filter((t:string)=>words.includes(t)))];
      if(p1.matched!==undefined && (!!p1.matched!==!!matched.length || !eq(p1.matchedWords??[],matched)))issue('R09','Keyword matches inconsistent');
      if(ph.intercept_procedure?.executed) {
        const proc=ph.intercept_procedure;
        for(const p of phases.slice(1))if(ph[p]?.executed!==false || ph[p]?.reason!=='intercepted')issue('R03','Intercept phase executed');
        apply(proc.mutations);apply(proc.dispatch?.setBindingsApplied);key(proc.dispatch?.idempotencyKey);
        if(proc.dispatch && proc.dispatch.gating!=='EXEMPT-BY-INVARIANT')issue('R03','Transfer exemption missing');
        state.activeSubagent=proc.activeSubagentAfter??state.activeSubagent;
        if(turn.llmCallsThisTurn!==0)issue('R08','Intercept model call');
      } else {
        for(const op of p2.slotOps??[])if(op.evidence && !turn.clientInput.includes(op.evidence))issue('R12','Slot evidence mismatch');
        const committed=new Set((p3.stagedValidation??[]).filter((v:any)=>v.result==='COMMITTED').map((v:any)=>v.variable));
        if((committed.size||p3.workerConfirmationPath) && !p3.routingEvaluations)issue('R04','Committed staging has no routing record');
        for(const op of p2.slotOps??[])if(committed.has(op.variable))state[op.variable]=op.op==='clear'?doc.genesisState.mutableVariables[op.variable]:op.value;
        apply(p3.workerMutations);apply(p3.workerConfirmationPath?.mutations);
        if(p3.workerConfirmationPath && (!p3.workerConfirmationPath.pendingFound || !p3.workerConfirmationPath.parametersUnchangedSincePresentation))issue('R16','Invalid confirmation acceptance');
        await route(p3.routingEvaluations);if(p3.activeTopicPostEvaluation)state.activeTopic=p3.activeTopicPostEvaluation;
        if(p3.activeSubagentPostEvaluation && state.activeSubagent!==p3.activeSubagentPostEvaluation)issue('R04','Post routing subagent mismatch');
        const candidates=p2.topicCandidates??[];
        if(candidates.some((c:any,i:number)=>i>0&&c.selfScore>candidates[i-1].selfScore))issue('R15','Unsorted candidates');
        if(p2.executed && !(p2.escapeHatchCandidatesAvailable??[]).includes('__other__'))issue('R15','Missing escape hatch');
        if(candidates.length && p3.executed && !candidates[0].topicId.startsWith('__') && candidates[0].topicId!==state.activeTopic && p3.routingEvaluations?.actionTaken!=='FAIL_STAY')issue('R15','Candidate and topic mismatch');
        let exposed=await gates(p4.actionEvaluations,p4.availableActions);
        if(p4.executed) {
          const expected=(subagents.get(state.activeSubagent)?.actionsAllowed??[]).filter((id:string)=>topics.get(state.activeTopic)?.canAccess.includes(id));
          if(!eq([...expected].sort(),[...(p4.intersection?.effectiveCandidateActions??[])].sort()))issue('R05','Intersection mismatch');
        }
        let financial=0;
        for(const round of p5.toolRounds??[]) {
          if(round.round!==(p5.toolRounds.indexOf(round)+1))issue('R17','Tool rounds are not sequential');
          const action=round.selectedAction,definition=registry.get(action),rule=topics.get(state.activeTopic)?.actionGating[action];
          if(!exposed.includes(action) || round.preDispatchGateRecheck!=='TRUE' || !rule || (await cel.evaluate(rule,state)).celOutcome!=='TRUE')issue('R03','Ungated tool dispatch');
          if(round.invocation?.function!==definition?.target)issue('R17','Invocation target mismatch');
          if(definition?.class==='A-financial') {
            if(++financial>1 || ++nativeFinancial>1)issue('R20','Multiple consequential actions');
            const pending=state.pending_confirmation,policy=definition.confirmationPolicy;
            const required=policy.kind==='amount-threshold'?state[policy.appliesTo]>policy.thresholdCents:policy.kind==='condition'?(await cel.evaluate(policy.condition,state)).celOutcome!=='FALSE':true;
            if(required && (!state.refund_confirmed || !pending || pending.presentedTurn>=turn.turnId || pending.expiresAfterTurn<turn.turnId))issue('R20','No live confirmation');
            if(policy.appliesTo && round.arguments?.refundAmountCents!==undefined && round.arguments.refundAmountCents!==state[policy.appliesTo])issue('R20','Dispatched amount differs from verified amount');
            if(pending?.arguments && !eq(pending.arguments,round.arguments))issue('R20','Confirmed parameters differ from invocation');
            if(pending?.amountCents!==undefined && pending.amountCents!==round.arguments.refundAmountCents)issue('R20','Confirmed amount differs from invocation');
          }
          key(round.idempotencyKey);apply(round.setBindingsApplied);apply(round.postDispatchWrites);
          if(round.postActionRegating)exposed=await gates(round.postActionRegating);
        }
        if(p5.execution)await native(p5);
        apply(p5.workerStateWrites);
        if(financial && state.refund_confirmed)issue('R20','Confirmation not consumed');
        const want=p2.callRecords||p5.callRecords?(p2.callRecords?.length??0)+(p5.callRecords?.length??0):(p2.executed?1:0)+(p5.executed && p5.synthesisMode==='LLM'?1+(p5.toolRounds?.length??0):0);
        if(turn.llmCallsThisTurn!==want)issue('R08','Model call accounting mismatch');
      }
    }
    for(const [name,value] of Object.entries(turn.stateAfter))if(!eq(state[name]??null,value))issue('R10','Unexplained snapshot value '+name);
    for(const name of Object.keys(state))if(!eq(before[name]??null,state[name])&&!Object.hasOwn(turn.stateAfter,name))issue('R10','Silent write '+name);
    if(turn.turnOutput.conversationalText && !turn.turnOutput.conversationalTextGenerator && !ph.phase5_execution_synthesis?.modelId && !ph.intercept_procedure?.templateReply?.templateId)issue('R19','Missing named generator');
    if(turn.turnOutput.conversationalText) {
      const text=turn.turnOutput.conversationalText;
      const tokens=text.match(/\$\d+(?:\.\d{2})?|\b\d{4}-\d{2}-\d{2}\b|\b[A-Z]{2,}-[\w-]+\b/g)??[];
      const evidence=canonical({phases:ph,stateAfter:turn.stateAfter});
      for(const token of tokens)if(!evidence.includes(token.startsWith('$')?String(Math.round(Number(token.slice(1))*100)):token))issue('R19','Reply has an ungrounded amount, date or identifier');
      const transfer=ph.intercept_procedure?.dispatch?.result?.transferStatus;
      if(transfer==='QUEUED' && /\b(connected|available now)\b/i.test(text))issue('R19','Reply overstates a queued transfer');
      if(transfer?.startsWith('FAILED')&&/\b(queued|connected)\b/i.test(text))issue('R19','Reply claims a failed transfer succeeded');
    }
    if(turn.kind==='session-init')for(const name of Object.keys(turn.stateAfter))if(!eq(state[name]??null,turn.stateAfter[name]))issue('R11','Unexplained init delta');
  }
  const terminal={...doc.terminalState.linkedVariables,...doc.terminalState.userVariables,activeTopic:doc.terminalState.activeTopic,activeSubagent:doc.terminalState.activeSubagent};
  if(!eq(state,terminal))issue('R01','Terminal state does not close over recorded writers');
  if(terminal.message_counter!==users)issue('R02','Terminal counter mismatch');
  for(const [rule,list] of Object.entries(errors))results.push({rule,verdict:list.length?'FAIL':rule==='R17'?'WARN':'PASS',evidence:list.length?list:rule==='R17'?'Canonical fixture uses distinct init, tool and exempt-transfer record shapes.':'Verified'});
  return {valid:results.every(r=>r.verdict!=='FAIL'),results,counts:{pass:results.filter(r=>r.verdict==='PASS').length,fail:results.filter(r=>r.verdict==='FAIL').length,warn:results.filter(r=>r.verdict==='WARN').length}};
}
export async function replay(fixture:any,cel:Cel) {
  assert(fixture.executionMode==='simulated-mock','REPLAY_SIMULATION_ONLY');
  const validation=await validateLedger(fixture,cel);assert(validation.valid,'TRACE_VALIDATION_FAILED:'+JSON.stringify(validation.results.filter(r=>r.verdict==='FAIL')));
  return {ledger:fixture,validation,summary:{summaryVersion:'1',executionMode:'simulated-mock',synthetic:true,bundle:{hash:fixture.bundleHash,compilerVersion:fixture.compilerVersion,irVersion:fixture.irVersion,celEngine:cel.version},provider:fixture.reasoningProvider.provider,model:fixture.reasoningProvider.modelId,sessionReference:fixture.genesisState.linkedVariables.messaging_session_id??'synthetic-replay',initialState:fixture.genesisState,conversation:fixture.conversation,terminalState:fixture.terminalState,outcome:'COMPLETED'}};
}
export function compareTraces(actual:any,expected:any) {
  const normalize=(v:any):any=>Array.isArray(v)?v.map(normalize):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([key])=>!['durationMs','durationUs','snapshotVersion','requestHash','responseHash','callRecords'].includes(key)).map(([key,value])=>[key,normalize(value)])):v;
  const decisions=(d:any)=>normalize((d.conversation??d.summary?.conversation??[]).map((t:any)=>({turnId:t.turnId,stateAfter:t.stateAfter,phases:t.phases,actions:t.phases?.phase5_execution_synthesis?.toolRounds?.map((r:any)=>({action:r.selectedAction,arguments:r.arguments}))??[]})));
  const a=decisions(actual),b=decisions(expected);const differences=[];
  for(let i=0;i<Math.max(a.length,b.length);i++)if(!eq(a[i]??null,b[i]??null))differences.push({turn:i,actual:a[i]??null,expected:b[i]??null});
  return {equal:!differences.length,differences,parityClaim:'unvalidated-until-compared-with-recorded-salesforce-sessions'};
}
