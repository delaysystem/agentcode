import { assert, canonical, type Bundle } from './common.ts';
import type { Session, Store } from './store.ts';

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
  const terminalState={activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,linkedVariables:Object.fromEntries(Object.entries(bundle.policy.variables).filter(([,v])=>v.kind==='linked').map(([name])=>[name,s.genesis[name]])),userVariables:Object.fromEntries(Object.entries(s.variables).filter(([name])=>bundle.policy.variables[name].kind!=='linked'))};
  const terminal={activeSubagent:s.activeSubagent,activeTopic:s.activeTopic,...s.variables};
  assert(s.trace.length>0 && canonical(s.trace.at(-1).stateAfter)===canonical(terminal),'SUMMARY_TERMINAL_STATE_CLOSURE_FAILED');
  const summary={summaryVersion:'1',sessionStatus:s.ended?'ENDED':'OPEN',provider:s.reasoning?.provider??null,model:s.reasoning?.model??null,bundle:{hash:bundle.bundleHash,sourceHash:bundle.sourceHash,compilerVersion:bundle.compilerVersion,irVersion:bundle.irVersion,celEngine:bundle.celEngine},executionMode:bundle.policy.executionMode,...(bundle.policy.actionMode?{actionMode:bundle.policy.actionMode}:{}),sessionReference:store.token(s.id),sessionId:s.id,synthetic,initialState:synthetic?s.genesis:redact(s.genesis),conversation:s.trace.map(t=>synthetic?t:{turnId:t.turnId,kind:t.kind,phases:decisionView(t.phases),provider:t.provider??null,modelId:t.modelId??null,clientInput:'[REDACTED]',turnOutput:{conversationalText:'[REDACTED]',conversationalTextGenerator:t.turnOutput.conversationalTextGenerator??null},stateAfter:redact(t.stateAfter),failure:t.failure??null,warnings:t.warnings??[],entryOrigin:t.phases.phase5_execution_synthesis?.trigger?.kind??null}),terminalState:synthetic?terminalState:redact(terminalState),outcome:s.trace.some(t=>t.failure)?'FAILED':s.trace.some(t=>t.warnings?.length)?'COMPLETED_WITH_WARNINGS':'COMPLETED',integrity:await store.verify(s.tenant,s.id)};
  return {summary,sessionId:s.id};
}
