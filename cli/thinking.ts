// One diagnostic renderer for CLI and web. Phase details come from the trace
// itself, so adding a runtime field does not require another display branch.
const pretty=(value:any):string=>{try{return JSON.stringify(value)??'undefined';}catch{return '[unserializable]';}};
const list=(value:any):any[]=>Array.isArray(value)?value:[];
const evaluation=(value:any)=>String(value.celRule??value.condition??'?')+' => '+String(value.celOutcome??'?')+(value.errorCode?' ['+value.errorCode+' '+String(value.durationUs??'?')+'us]':value.durationUs!==undefined?' ['+value.durationUs+'us]':'');
const phaseNames:Record<string,string>={init_hydration:'Init hydration',init_gating_and_actions:'Init gating',init_routing:'Init routing',phase1_intercept:'Phase1 intercept',phase2_joint_inference:'Phase2 inference',phase3_state_transition:'Phase3 state',phase4_action_gating:'Phase4 gating',phase5_execution_synthesis:'Phase5 synthesis',intercept_procedure:'Intercept'};

/** Human summaries plus complete structured phase details; never throws. */
export function formatThinking(turn:any,policy?:any,opts?:{verbose?:boolean}):string[] {
  try {
    const lines=[`--- Thinking turn ${turn?.turnId??'?'} (${turn?.kind??'?'}) | ${turn?.provider??'no provider'}/${turn?.modelId??'no model'} | ${turn?.llmCallsThisTurn??0} model calls, ${turn?.durationMs??'?'}ms ---`];
    const after=turn?.stateAfter??{},clock=turn?.datetime;
    if(clock)lines.push('Clock: '+pretty(clock));
    lines.push('Route: subagent '+(turn?.preTurnSubagent!==undefined?turn.preTurnSubagent+' -> ':'')+String(after.activeSubagent??'?')+' | topic '+(turn?.preTurnTopic!==undefined?turn.preTurnTopic+' -> ':'')+String(after.activeTopic??'?'));
    if(turn?.clientInput)lines.push('Input: '+turn.clientInput);
    const seen=new Set<string>();
    const routing=(node:any,label:string)=>{
      lines.push(label+': winner='+String(node.winner??'?')+' action='+String(node.actionTaken??'?')+(node.actionTaken==='SINGLE_SUBAGENT'?' fast path (routing CEL skipped: single subagent)':''));
      for(const e of list(node.evaluations))lines.push('  route: '+e.targetSubagent+' pri='+e.priority+' '+evaluation(e));
    };
    const inspect=(node:any,nested=false):void=>{
      if(!node||typeof node!=='object')return;
      const signature=pretty(node);if(seen.has(signature))return;seen.add(signature);
      if(node.kind && node.round!==undefined && ['reply','action','rejected','userInput'].includes(node.kind)) {
        const target=node.kind==='reply'?'reply':node.kind==='rejected'?'rejected '+node.action+' inputs='+pretty(node.arguments??{})+' ('+node.rejectionCode+')':node.kind==='userInput'?'userInput '+node.arguments?.functionName+' inputs='+pretty(node.arguments??{}):'action '+node.action+' inputs='+pretty(node.arguments??{});
        lines.push('  synth round'+node.round+' -> '+target+(nested?' (nested)':''));
      }
      const action=node.selectedAction??node.action,result=node.invocation?.result??node.result;
      if(action && result) {
        const args=node.arguments??node.inputs??{},definition=policy?.actions?.[action];
        const sources=definition?Object.keys(args).map(name=>{const b=definition.bindings?.[name];return name+'<='+(b?.variable?'variables.'+b.variable:Object.hasOwn(b??{},'literal')?'literal':b?.model?'model':'?');}):[];
        lines.push('  '+(node.round!==undefined?'round '+node.round:'call')+': '+action+' -> '+String(node.invocation?.function??node.function??definition?.target??'?')+' inputs='+pretty(args)+(sources.length?' sources={'+sources.join(', ')+'}':'')+' result='+result.status+'/'+String(result.provenance??'?')+(node.mockStubUsed||result.mockStubUsed?' stub':'')+(result.message?' msg='+pretty(result.message):'')+(result.outputs?' outputs='+pretty(result.outputs):''));
        if(definition)lines.push('  contract '+action+': '+definition.target+' inputs='+pretty(definition.inputs)+' outputs='+pretty(definition.outputs));
      }
      for(const [key,value] of Object.entries(node))if(key!=='callRecords') {
        if(Array.isArray(value))for(const child of value)inspect(child,nested||key!=='synthesisDecisions'&&key!=='toolRounds');
        else if(value&&typeof value==='object')inspect(value,true);
      }
    };
    for(const [name,node] of Object.entries<any>(turn?.phases??{})) {
      const label=phaseNames[name]??name;
      if(node?.executed===false)lines.push(label+': skipped ('+String(node.reason??'?')+')');
      else if(name==='init_routing')routing(node,label);
      else if(name==='phase2_joint_inference') {
        lines.push(label+': model='+String(node.modelId??'?')+(node.inferenceSkipped?' fast path (infer call skipped: '+node.inferenceSkipped+')':''));
        for(const candidate of list(node.topicCandidates))lines.push('  topic: '+candidate.topicId+' score='+candidate.selfScore);
        if(node.flags)lines.push('  flags: '+pretty(node.flags));
      } else if(name==='phase4_action_gating') {
        lines.push(label+': available='+pretty(node.availableActions??[]));
        for(const gate of list(node.actionEvaluations))lines.push('  gate '+gate.action+': '+evaluation(gate)+' '+gate.status+' checks=['+list(gate.workerChecks).map(c=>c.check+'='+c.result).join(', ')+']');
      } else lines.push(label+': '+(name==='phase5_execution_synthesis'?'mode='+String(node?.synthesisMode??'?'):'details'));
      if(node?.routingEvaluations)routing(node.routingEvaluations,'  routing');
      inspect(node);
      // Model records are printed once below. Fast-path explanations appear in
      // their summaries; all other phase fields remain visible without a schema.
      for(const [field,value] of Object.entries(node??{}))if(!['callRecords','routingSkipped','inferenceSkipped'].includes(field))
        lines.push('  '+field+': '+JSON.stringify(value,(key,child)=>key==='callRecords'?undefined:child));
    }
    if(list(turn?.modelCalls).length)lines.push('Model calls:');
    for(const call of list(turn?.modelCalls)) {
      lines.push('  ['+String(call.operation??'?')+'] '+String(call.status??'?')+' '+String(call.durationMs??'?')+'ms '+String(call.provider??'?')+'/'+String(call.model??'?')+(call.validation?' '+call.validation+(call.rejectionCode?':'+call.rejectionCode:''):'')+(call.errorCode?' err='+call.errorCode:'')+(call.usage?' usage='+pretty(call.usage):''));
      for(const [key,value] of Object.entries(call.request??{})) {
        if(!opts?.verbose && ['tools','agentforce'].includes(key)) {
          const tools=key==='tools'?list(value):list((value as any)?.functions),names=tools.map(t=>t.id??t.name??'?').join(', ');
          lines.push('    req.'+key+': '+tools.length+(key==='tools'?' tools':' functions')+' ['+names+'] ('+pretty(value).length+' bytes, --verbose to expand)');
        } else lines.push('    req.'+key+': '+pretty(value));
      }
      const {request,exchange,...metadata}=call;
      lines.push('    metadata: '+pretty(metadata));
      if(opts?.verbose && exchange)lines.push('    exchange: '+pretty(exchange));
    }
    const output=turn?.turnOutput??{};
    lines.push('Output: '+[['generator',output.conversationalTextGenerator],['reasoning',output.reasoning],['provenance',output.conversationalTextProvenance]].filter(([,value])=>value!==undefined).map(([key,value])=>key+'='+value).join(' '));
    lines.push('State after: '+pretty(after));
    for(const [key,value] of Object.entries(turn??{}))if(!['phases','modelCalls','stateAfter','clientInput','executionTrace'].includes(key))lines.push('turn.'+key+': '+pretty(value));
    return lines;
  } catch(error) {return ['Thinking render failed: '+(error as Error).message,'Raw turn: '+pretty(turn)];}
}
