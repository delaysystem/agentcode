import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFile, readdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Harness, read, write } from '../launcher.ts';

const root=resolve(import.meta.dir,'../..'),fixture=join(import.meta.dir,'fixtures');
let harness:Harness,stateDir:string,policy:any,actions:any,context:any,messages:any,source:string,bundle:any;
const tenant='synthetic-test-tenant';
const secret=randomBytes(32).toString('hex');
process.env.AGENTCODE_STATE_KEY=secret;
const copy=(v:any)=>structuredClone(v);
const compile=async(p=policy)=>{
  const result=await harness.command('compile',{source:'/fixtures/service.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/service.agent':source},policy:copy(p)});
  if(!result.bundle)throw new Error(JSON.stringify(result.diagnostics));return result.bundle;
};
const run=(overrides:any={})=>harness.command('run',{bundle,tenant,context:copy(context),actions:copy(actions),messages:copy(messages),reasoning:copy(context.reasoning),...overrides});
async function sql(command:string):Promise<any[]> {
  return new Promise((done,reject)=>{
    const child=spawn('bun',['run',join(root,'agentcode/node_modules/.bin/wrangler'),'d1','execute','agentcode-simulation','--local','--persist-to',stateDir,'--config',join(root,'agentcode/wrangler.simulator.jsonc'),'--command',command,'--json'],{stdio:['ignore','pipe','pipe'],env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
    let text='',errors='';child.stdout.on('data',d=>text+=d);child.stderr.on('data',d=>errors+=d);child.on('error',reject);child.on('exit',code=>{if(code)reject(new Error(errors||text));else {try {done(JSON.parse(text));}catch(e){reject(e);}}});
  });
}
async function independentlyDecrypt(tenantKey:string,sessionId:string,payload:string) {
  let key=await crypto.subtle.importKey('raw',Buffer.from(secret,'hex'),'AES-GCM',false,['decrypt']);
  const decrypt=async(encoded:string,aad:string)=>{const [iv,body]=encoded.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64'),additionalData:new TextEncoder().encode(aad)},key,Buffer.from(body,'base64'))));};
  if(payload.startsWith('v2.')) {
    const [,subject,...body]=payload.split('.');
    const tenantRef=createHmac('sha256',secret).update(tenantKey).digest('hex');
    const rows=await sql(`SELECT wrapped FROM content_keys WHERE tenant='${tenantRef}' AND subject='${subject}'`);
    const raw=await decrypt(rows[0].results[0].wrapped,tenantKey+':key:'+subject);
    key=await crypto.subtle.importKey('raw',Buffer.from(raw,'base64'),'AES-GCM',false,['decrypt']);payload=body.join('.');
  }
  return decrypt(payload,tenantKey+':'+sessionId);
}
beforeAll(async()=>{
  stateDir=await mkdtemp(join(tmpdir(),'agentcode-integration-'));
  [policy,actions,context,messages]=await Promise.all(['policy.json','actions.json','context.json','messages.json'].map(p=>read(join(fixture,p))));source=await readFile(join(fixture,'service.agent'),'utf8');
  harness=await new Harness().start(stateDir);bundle=await compile();
},60000);
afterAll(async()=>{await harness?.close();},15000);

test('supplied ledger replays through n-cel RPC with original validator expectations',async()=>{
  const ledger=await read(join(root,'agentcode/agentcode-plan/tools/fixture.yaml'));
  const result=await harness.command('replay',{fixture:ledger});
  expect(result.validation.counts).toEqual({pass:19,fail:0,warn:1});expect(result.summary.conversation.length).toBe(5);
  expect(result.summary.terminalState).toEqual(ledger.terminalState);
  console.log('Replay evidence: 19 pass, 0 fail, 1 by-design warning');
});
test('reject adversarial schema and trace mutations',async()=>{
  const ledger=await read(join(root,'agentcode/agentcode-plan/tools/fixture.yaml'));
  const patches=[(d:any)=>d.terminalState.userVariables.message_counter++,(d:any)=>d.conversation[2].phases.phase4_action_gating.actionEvaluations[0].celOutcome='FALSE',(d:any)=>d.conversation[3].phases.phase5_execution_synthesis.toolRounds[0].preDispatchGateRecheck='FALSE',(d:any)=>d.conversation[1].phases.phase2_joint_inference.slotOps[0].evidence='fabricated evidence',(d:any)=>d.conversation[4].phases.phase2_joint_inference.executed=true,(d:any)=>d.subagents[0].entryCondition='message.contains("secret")',(d:any)=>d.conversation[0].phases.init_routing.winner='fallback-intake',(d:any)=>d.conversation[3].phases.phase3_state_transition.workerConfirmationPath.parametersUnchangedSincePresentation=false,(d:any)=>d.conversation[3].phases.phase5_execution_synthesis.toolRounds[0].arguments.refundAmountCents=1.01,(d:any)=>d.bundleHash='sha256:bad'];
  for(const patch of patches){const mutant=copy(ledger);patch(mutant);expect((await harness.command('validate-trace',{ledger:mutant})).valid).toBe(false);}
});
test('the original loophole corpus rejects across schema and decision checks',async()=>{
  const ledger=await read(join(root,'agentcode/agentcode-plan/tools/fixture.yaml'));
  const ph=(d:any,i:number)=>d.conversation[i].phases;
  const round=(d:any,i=3)=>ph(d,i).phase5_execution_synthesis.toolRounds[0];
  const refund=(d:any)=>d.actions.find((a:any)=>a.id==='ProcessRefund');
  const patches:Record<string,(d:any)=>void>={
    L01:d=>d.conversation[1].phases={},
    L02:d=>ph(d,2).phase4_action_gating={executed:true},
    L03:d=>delete ph(d,2).phase3_state_transition.routingEvaluations,
    L04:d=>ph(d,0).init_routing={},
    L05:d=>ph(d,1).phase5_execution_synthesis.actionInvocations=[{}],
    L06:d=>ph(d,4).intercept_procedure.dispatch={action:'ProcessRefund',invocationType:'flow',function:refund(d).target,dispatched:true,idempotencyKey:'synthetic-mutant',result:{provenance:'mock',status:'SUCCESS',outputs:{refundReferenceId:'RF-EVIL'}}},
    L07:d=>delete ph(d,2).phase4_action_gating.actionEvaluations[1].celRule,
    L08:d=>round(d).preDispatchGateRecheck='FALSE',
    L09:d=>round(d).arguments.refundAmountCents=-18900,
    L10:d=>round(d,2).invocation.result.outputs.totalCents=-1,
    L11:d=>Object.assign(d.conversation[2].stateAfter,{order_total_usd:189.5,verified_total_shadow_cents:-50000}),
    L12:d=>Object.assign(d.genesisState.mutableVariables,{order_total:189.5,mystery_var:null}),
    L13:d=>ph(d,1).phase2_joint_inference.slotOps.push({variable:'is_authenticated',op:'fill',value:true}),
    L14:d=>d.subagents[1].entryCondition="message.matches('(?i).*paul.*')",
    L15:d=>d.sessionStartedAt='2026-13-40T25:61:61Z',
    L16:d=>{d.reasoningProvider.modelId='x';d.subagents[1].modelId='';ph(d,1).phase2_joint_inference.modelId='not-a-model!!';},
    L17:d=>refund(d).outcomes=['QUEUED','CONNECTED'],
    L18:d=>delete d.actions.find((a:any)=>a.id==='GetOrderSummary').target,
    L19:d=>{refund(d).confirmationPolicy.kind='condition';delete refund(d).confirmationPolicy.thresholdCents;},
    L20:d=>d.subagents.push({...copy(d.subagents[1]),priority:21}),
    L21:d=>ph(d,4).phase5_execution_synthesis={executed:true,synthesisMode:'LLM',actionInvocations:[{action:'ProcessRefund',dispatched:true,result:{provenance:'mock',status:'SUCCESS'}}]},
    L22:d=>Object.assign(ph(d,1).phase1_intercept,{matched:true,matchedWords:[]}),
    L23:d=>ph(d,2).phase5_execution_synthesis.actionInvocations=Array(25).fill({action:'GetOrderSummary',dispatched:true,result:{provenance:'mock',status:'SUCCESS'}}),
    L24:d=>round(d,2).round=99,
    L25:d=>d.conversation[1].stateAfter={},
    X01:d=>d.conversation.forEach((t:any,i:number)=>t.turnId=[0,7,7,42,100][i]),
    X02:d=>ph(d,2).phase3_state_transition.routingEvaluations.winner='fraud-review',
    X03:d=>d.terminalState.userVariables.message_counter=999,
    X04:d=>d.executionMode='live'
  };
  for(const [id,patch] of Object.entries(patches)) {
    const mutant=copy(ledger);patch(mutant);const result=await harness.command('validate-trace',{ledger:mutant});
    expect(result.valid,id).toBe(false);
  }
});
test('compiler rejects privileged extraction, untrusted money gates, malformed expressions and missing policy',async()=>{
  for(const change of [(p:any)=>p.variables.is_authenticated.writers.push('model'),(p:any)=>p.actions.ProcessRefund.gate='variables.claimed_order_total_cents > 0',(p:any)=>p.actions.ProcessRefund.gate='true',(p:any)=>p.variables.selected_order_number.pattern='(?=danger)',(p:any)=>p.subagents[0].entryCondition='message.contains("Paul")']) {
    const p=copy(policy);change(p);const result=await harness.command('compile',{source:'/fixtures/service.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/service.agent':source},policy:p});expect(result.bundle).toBeNull();expect(result.diagnostics.length).toBeGreaterThan(0);
  }
  const missing=await harness.command('compile',{source:'/fixtures/service.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/service.agent':source}});expect(missing.diagnostics.some((d:any)=>d.code==='SIMULATION_POLICY_REQUIRED')).toBe(true);
});
test('compiler accepts extended surface: topics lower to subagents, new blocks/attributes, id type, prompt/external targets',async()=>{
  const src=['config:','   developer_name: "Gap_Coverage"','   agent_label: "Gap Coverage"','   agent_type: "AgentforceServiceAgent"','   agent_template: "SvcCopilotTmpl__AgentforceServiceAgent"','   default_agent_user: "svc@example.com"','','access:','   default_agent_user: "svc@example.com"','','knowledge:','   citations_enabled: False','   citations_url: ""','   rag_feature_config_id: ""','','model_config:','   model: "model://test-default"','','connection route_a:','   description: "test route"','   escalation_message: "connecting"','   outbound_route_type: "OmniChannelFlow"','   outbound_route_name: "Flow1"','','connections:','   route_b:','      escalation_message: "connecting b"','      outbound_route_type: "OmniChannelFlow"','      outbound_route_name: "Flow2"','','variables:','   user_name: mutable string = ""','   ticket_count: mutable number = 0','   end_user_ref: linked string','      source: @MessagingSession.Id','   internal_note: mutable string = ""','      visibility: "Internal"','','start_agent agent_router:','   description: "router"','   label: "Router"','   model_config:','      model: "model://test-router"','   reasoning:','      instructions: |','         Route.','      actions:','         go_topic: @utils.transition to @topic.Order_Topic','            description: "go"','','topic Order_Topic:','   label: "Order Topic"','   description: "topic lowered"','   actions:','      lookup_thing:','         description: "lookup"','         require_user_confirmation: True','         include_in_progress_indicator: False','         progress_indicator_message: "working"','         is_used_by_planner: True','         inputs:','            record_id: id','               description: "record"','               is_required: True','               is_user_input: True','               complex_data_type_name: "lightning__recordIdType"','         outputs:','            label_text: string','               description: "label"','               is_displayable: True','               filter_from_agent: False','               is_used_by_planner: True','               complex_data_type_name: "lightning__textType"','         target: "flow://LookupThing"','      prompt_thing:','         description: "prompt target"','         inputs:','            q: string','         outputs:','            a: string','         target: "generatePromptResponse://PromptThing"','      external_thing:','         description: "external target"','         inputs:','            q: string','         outputs:','            a: string','         target: "externalService://ExtSvc.op"','      standard_thing:','         description: "standard target"','         inputs:','            q: string','         outputs:','            a: string','         target: "standardInvocableAction://StdAction"','   reasoning:','      instructions: ->','         | Hello {!@variables.user_name if @variables.user_name else "friend"}','         | Count: {!@variables.ticket_count if @variables.ticket_count else 0}','      actions:','         do_lookup: @actions.lookup_thing','            with record_id=...',''].join('\n');
  const p=copy(policy);
  p.variables.user_name={type:'string',kind:'mutable',default:'',tier:2,writers:['model'],operations:['fill','overwrite','clear']};
  p.variables.ticket_count={type:'number',kind:'mutable',default:0,tier:2,writers:['model'],operations:['fill','overwrite','clear']};
  p.variables.end_user_ref={type:'string',kind:'linked',tier:0,writers:['context'],operations:[],linkedTo:'contact_id'};
  p.variables.internal_note={type:'string',kind:'mutable',default:'',tier:2,writers:['worker'],operations:[]};
  const mk=(target:string,inputs:any,outputs:any)=>({target,class:'C',gate:'true',inputs,outputs,bindings:{},writes:{},faults:['timeout']});
  p.actions.lookup_thing=mk('flow://LookupThing',{record_id:{type:'string',required:true}},{label_text:{type:'string',visible:true}});
  p.actions.prompt_thing=mk('prompt://PromptThing',{q:{type:'string'}},{a:{type:'string',visible:true}});
  p.actions.external_thing=mk('external://ExtSvc.op',{q:{type:'string'}},{a:{type:'string',visible:true}});
  p.actions.standard_thing=mk('standard://StdAction',{q:{type:'string'}},{a:{type:'string',visible:true}});
  p.subagents.push({id:'agent_router',priority:10,entryCondition:'false',actionsAllowed:[],topics:['welcome'],synthesis:'LLM',before:[],after:[],instructions:[]});
  p.subagents.push({id:'Order_Topic',priority:11,entryCondition:'false',actionsAllowed:['lookup_thing','prompt_thing','external_thing','standard_thing'],topics:['welcome'],synthesis:'LLM',before:[],after:[],instructions:[]});
  const result=await harness.command('compile',{source:'/x/gap.agent',metadataRoot:'/x',metadata:{'/x/gap.agent':src},policy:p});
  if(!result.bundle)throw new Error(JSON.stringify(result.diagnostics));
  const codes=result.diagnostics.map((d:any)=>d.code);
  for(const bad of codes.filter((c:string)=>/^(unknown-block|unknown-field|PARSE_ERROR|UNSUPPORTED_|INVALID_|SOURCE_|DUPLICATE_)/.test(c)))throw new Error('unexpected: '+bad);
  expect(codes).toContain('deprecated-field');
  const agents=result.bundle.nativeProgram.agents;
  expect(agents.Order_Topic).toBeTruthy();
  expect(agents.agent_router.tools.find((t:any)=>t.id==='go_topic').target).toBe('Order_Topic');
  const baked=result.bundle.policy.actions;
  expect(baked.lookup_thing.confirmation).toEqual({kind:'always',source:'agent-script'});
  expect(baked.prompt_thing.sourceContract.target).toBe('prompt://PromptThing');
  expect(baked.external_thing.sourceContract.target).toBe('external://ExtSvc.op');
  expect(baked.standard_thing.sourceContract.target).toBe('standard://StdAction');
  const flat=(steps:any[]):any[]=>steps.flatMap((s:any)=>[s,...flat(s.steps??[]),...flat(s.otherwise??[])]);
  const cels=flat(agents.Order_Topic.instructions).filter((s:any)=>s.kind==='text').flatMap((s:any)=>s.parts.filter((x:any)=>x.expression).map((x:any)=>x.expression.cel));
  expect(cels).toContain('((variables.user_name != "") ? variables.user_name : "friend")');
  expect(cels).toContain('((variables.ticket_count != 0) ? variables.ticket_count : 0)');
},30000);
test('compiler decodes base64 payloads, links planner sources by name, and maps prompt-template XML targets',async()=>{
  const blob=Buffer.from(source).toString('base64');
  const decoded=await harness.command('compile',{source:'/x/svc.agent',metadataRoot:'/x',metadata:{'/x/svc.agent':blob},policy:copy(policy)});
  if(!decoded.bundle)throw new Error(JSON.stringify(decoded.diagnostics));
  expect(decoded.diagnostics.some((d:any)=>d.code==='BASE64_SOURCE_DECODED')).toBe(true);
  const planner='<GenAiPlannerBundle xmlns="http://soap.sforce.com/2006/04/metadata"><description>t</description></GenAiPlannerBundle>';
  const flat=await harness.command('compile',{source:'/y/p.legacyagent',metadataRoot:'/y',metadata:{'/y/p.legacyagent':planner,'/y/a.agent':'system:\n   instructions: "x"\n','/y/b.agent':'system:\n   instructions: "y"\n'}});
  expect(flat.diagnostics.some((d:any)=>d.code==='AMBIGUOUS_AGENT_SOURCE')).toBe(false);
  expect(flat.diagnostics.some((d:any)=>d.code==='UNLINKED_SIBLING_AGENTS')).toBe(true);
  const routed='system:\n   instructions: "x"\nstart_agent agent_router:\n   description: "r"\n   reasoning:\n      instructions: |\n         Hi.\n';
  const linked=await harness.command('compile',{source:'/z/p.legacyagent',metadataRoot:'/z',metadata:{'/z/p.legacyagent':planner,'/z/p_definition.agent':routed,'/z/other.agent':routed},policy:(()=>{const q=copy(policy);q.subagents.push({id:'agent_router',priority:10,entryCondition:'false',actionsAllowed:[],topics:['welcome'],synthesis:'LLM',before:[],after:[],instructions:[]});return q;})()});
  if(!linked.bundle)throw new Error(JSON.stringify(linked.diagnostics));
  expect(linked.bundle.nativeProgram.agents.agent_router).toBeTruthy();
  const xml='<GenAiPlannerBundle xmlns="http://soap.sforce.com/2006/04/metadata"><localTopics><developerName>T</developerName><localActions><developerName>PAct</developerName><invocationTargetType>generatePromptResponse</invocationTargetType><invocationTarget>MyPrompt</invocationTarget></localActions></localTopics></GenAiPlannerBundle>';
  const schema={type:'object',properties:{}};
  const px=await harness.command('compile',{source:'/w/p.xml',metadataRoot:'/w',metadata:{'/w/p.xml':xml,'/w/PAct/input/schema.json':JSON.stringify(schema),'/w/PAct/output/schema.json':JSON.stringify(schema)},policy:(()=>{const q=copy(policy);q.actions.PAct={target:'prompt://MyPrompt',class:'C',gate:'true',inputs:{},outputs:{},bindings:{},writes:{},faults:['timeout']};return q;})()});
  if(!px.bundle)throw new Error(JSON.stringify(px.diagnostics));
  expect(px.bundle.policy.actions.PAct.sourceContract.target).toBe('prompt://MyPrompt');
},60000);
test('legacy BotVersion resolves planner, plugin, function and schemas; authoritative source wins',async()=>{
  const p=copy(policy),a=p.actions.GetOrderSummary;
  const metadata:any={
    '/legacy/botVersions/B.botVersion-meta.xml':'<BotVersion><genAiPlannerName>P</genAiPlannerName></BotVersion>',
    '/legacy/genAiPlannerBundles/P.genAiPlannerBundle-meta.xml':'<GenAiPlannerBundle><genAiPlugins><genAiPluginName>T</genAiPluginName></genAiPlugins></GenAiPlannerBundle>',
    '/legacy/genAiPlugins/T.genAiPlugin-meta.xml':'<GenAiPlugin><developerName>T</developerName><description>Only discuss authorized order details.</description><genAiFunctions><functionName>GetOrderSummary</functionName></genAiFunctions></GenAiPlugin>',
    '/legacy/genAiFunctions/GetOrderSummary.genAiFunction-meta.xml':'<GenAiFunction><developerName>GetOrderSummary</developerName><invocationTargetType>apex</invocationTargetType><invocationTarget>SyntheticOrders.lookup</invocationTarget></GenAiFunction>',
    '/legacy/genAiFunctions/GetOrderSummary/input/schema.json':JSON.stringify({type:'object',properties:a.inputs}),
    '/legacy/genAiFunctions/GetOrderSummary/output/schema.json':JSON.stringify({type:'object',properties:a.outputs})
  };
  const input={source:'/legacy/botVersions/B.botVersion-meta.xml',metadataRoot:'/legacy',metadata,policy:p};
  const result=await harness.command('compile',input);
  expect(result.bundle.engine).toBe('agentforce');expect(result.bundle.sources.length).toBe(6);
  expect(result.bundle.policy.actions.GetOrderSummary.sourceContract.target).toBe(a.target);
  delete metadata['/legacy/genAiFunctions/GetOrderSummary.genAiFunction-meta.xml'];
  const missing=await harness.command('compile',input);expect(missing.bundle).toBeNull();expect(missing.diagnostics.some((d:any)=>d.code==='FUNCTION_REFERENCE_NOT_FOUND')).toBe(true);
  metadata['/legacy/genAiPlannerBundles/authoritative.agent']=source;
  const preferred=await harness.command('compile',input);expect(preferred.bundle.source).toEndWith('authoritative.agent');
  const einstein=await harness.command('compile',{source:'/legacy/B.botVersion-meta.xml',metadataRoot:'/legacy',metadata:{'/legacy/B.botVersion-meta.xml':'<BotVersion><fullName>B</fullName></BotVersion>'}});
  await expect(run({bundle:einstein.bundle,messages:[]})).rejects.toThrow('EINSTEIN_ENGINE_NOT_IMPLEMENTED');
});
test('native source executes hooks, ordered conditions, literal bindings, output writes and interpolation',async()=>{
  const p=copy(policy);
  p.variables.native_stage={type:'number',kind:'mutable',default:0,tier:2,writers:['source:service'],operations:[]};
  p.variables.native_result={type:'string',kind:'mutable',default:'',tier:1,writers:['NativeLookup'],operations:[]};
  p.actions.NativeLookup={target:'flow://SyntheticNativeLookup',class:'C',gate:'true',inputs:{key:{type:'string',required:true}},outputs:{value:{type:'string',visible:true}},bindings:{key:{literal:'first'}},writes:{},faults:['timeout']};
  p.subagents[0].actionsAllowed.push('NativeLookup');
  for(const topic of p.topics){topic.canAccess.push('NativeLookup');topic.visible.push('native_result');}
  const text=await readFile(join(fixture,'native.agent'),'utf8');
  const compiled=await harness.command('compile',{source:'/fixtures/native.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/native.agent':text},policy:p});
  if(!compiled.bundle)console.log(compiled.diagnostics);expect(compiled.bundle).toBeTruthy();
  expect(compiled.bundle.nativeProgram.agents.service.before[0].kind).toBe('set');
  const registry=copy(actions);registry.actions.NativeLookup={target:p.actions.NativeLookup.target,outputs:{value:'STEP-1'}};
  const reasoning=copy(context.reasoning);reasoning['1'].synthesis=[{reply:'Simulation: the lookup result is STEP-1.'}];
  const result=await run({bundle:compiled.bundle,actions:registry,reasoning,messages:[messages[0]]});
  if(result.turns[0].failure)console.log(result.turns[0]);expect(result.summary.outcome).toBe('COMPLETED');
  expect(result.summary.terminalState.userVariables.native_stage).toBe(2);
  expect(result.summary.terminalState.userVariables.native_result).toBe('STEP-1');
  const rows=await sql(`SELECT payload,version FROM sessions WHERE id='${result.sessionId}'`);
  const persisted=await independentlyDecrypt(tenant,result.sessionId,rows[0].results[0].payload);
  expect(persisted.variables.native_stage).toBe(2);expect(persisted.variables.native_result).toBe('STEP-1');
  const validated=await harness.command('validate-trace',{ledger:result.ledger});if(!validated.valid)console.log(validated);expect(validated.valid).toBe(true);
},20000);

test('the supplied delegation agent executes specialist reasoning and returns to its caller',async()=>{
  const p=copy(policy);p.variables.user_id={type:'string',kind:'mutable',default:'user123',tier:2,writers:['model'],operations:[]};
  p.actions.analyze_account={target:'flow://SpecialistAction',class:'C',gate:'true',inputs:{userId:{type:'string',required:true}},outputs:{status:{type:'string',visible:true}},bindings:{userId:{variable:'user_id'}},writes:{},faults:['timeout']};
  p.subagents[0]={...p.subagents[0],id:'agent_router',actionsAllowed:[],topics:['welcome']};
  p.subagents.push({id:'general_support',priority:30,entryCondition:'false',actionsAllowed:[],topics:['welcome'],synthesis:'LLM',before:[],instructions:[],after:[]},{id:'specialist',priority:40,entryCondition:'false',actionsAllowed:['analyze_account'],topics:['welcome'],synthesis:'LLM',before:[],instructions:[],after:[]});
  p.topics.find((t:any)=>t.id==='welcome').canAccess=['analyze_account'];
  const path=join(root,'agentcode/agents-example-3/SubagentDelegation.agent'),text=await readFile(path,'utf8');
  const compiled=await harness.command('compile',{source:path,metadataRoot:join(root,'agentcode/agents-example-3'),metadata:{[path]:text},policy:p});
  if(!compiled.bundle)console.log(compiled.diagnostics);expect(compiled.bundle).toBeTruthy();
  const reasoning={'1':{inference:{topicCandidates:[{topicId:'welcome',selfScore:1}],slotOps:[],flags:{language:'en',needsClarification:false}},synthesisBySubagent:{agent_router:[{action:'start'}],general_support:[{action:'consult_specialist'},{reply:'Simulation: the specialist reviewed the account.'}],specialist:[{reply:'Simulation: analysis complete.'}]}}};
  const registry=copy(actions);registry.actions.analyze_account={target:'flow://SpecialistAction',outputs:{status:'reviewed'}};
  const result=await run({bundle:compiled.bundle,actions:registry,reasoning,messages:[{id:'delegate-1',text:'Consult the specialist.'}]});
  if(result.turns[0].failure)console.log(result.turns[0]);expect(result.summary.outcome).toBe('COMPLETED');
  expect(result.summary.terminalState.activeSubagent).toBe('general_support');
  expect(result.turns[0].llmCallsThisTurn).toBe(5);
});
test('non-synthetic reasoning inputs mask detected personal data and exports keep decision evidence',async()=>{
  const p=copy(policy);p.synthetic=false;p.provider.privacy={variables:{display_name:true}};
  const reasoning=copy(context.reasoning);reasoning['1'].inputAssertions={absent:['alice@example.test','212-555-0199'],present:['⟦private:']};
  const result=await run({bundle:await compile(p),reasoning,messages:[{id:'privacy-1',text:messages[0].text+' Email alice@example.test, phone 212-555-0199.'}]});
  expect(result.summary.outcome).toBe('COMPLETED');expect(result.ledger).toBeUndefined();
  expect(JSON.stringify(result.summary)).not.toContain('alice@example.test');
  expect(JSON.stringify(result.summary)).not.toContain('212-555-0199');
  expect(result.summary.conversation[1].phases.phase3_state_transition.routingEvaluations.evaluations[0].celOutcome).toBe('TRUE');
});
test('correction, lookup, source-policy confirmation, consumption and handoff produce YAML-compatible closed state',async()=>{
  const result=await run();
  if(result.summary.outcome!== 'COMPLETED')console.log(JSON.stringify(result.turns.slice(0,2)));
  expect(result.summary.outcome).toBe('COMPLETED');
  expect(result.summary.terminalState.userVariables.display_name).toBe('Paul');
  expect(result.summary.terminalState.userVariables.refund_executed).toBe(true);
  expect(result.summary.terminalState.userVariables.refund_confirmed).toBe(false);
  expect(result.summary.terminalState.userVariables.pending_confirmation).toBeNull();
  expect(result.turns[1].phases.phase5_execution_synthesis.toolRounds[0].selectedAction).toBe('GetOrderSummary');
  expect(result.turns[2].phases.phase5_execution_synthesis.toolRounds[0].selectedAction).toBe('ProcessRefund');
  for(const p of ['phase2_joint_inference','phase3_state_transition','phase4_action_gating','phase5_execution_synthesis'])expect(result.turns[3].phases[p]).toEqual({executed:false,reason:'intercepted'});
  const validation=await harness.command('validate-trace',{ledger:result.ledger});
  if(!validation.valid)console.log(JSON.stringify(validation));expect(validation.valid).toBe(true);
  const path=await write(stateDir,'conversation-summary.yaml',result.summary);const parsed=await read(path);expect(parsed.terminalState).toEqual(result.summary.terminalState);
  // Blind verification: a separate Wrangler CLI process queries local SQLite,
  // and this checker independently decrypts its ground truth, not a runtime reply.
  const rows=(await sql(`SELECT version,payload FROM sessions WHERE id='${result.sessionId}'`))[0].results;
  expect(rows.length).toBe(1);expect(rows[0].payload.includes('Paul')).toBe(false);expect(rows[0].payload.includes('RF-90812')).toBe(false);
  const state=await independentlyDecrypt(tenant,result.sessionId,rows[0].payload);
  expect(state.variables.refund_executed).toBe(true);expect(state.variables.message_counter).toBe(4);expect(state.version).toBe(rows[0].version);
  console.log('Blind D1 verification: encrypted state, committed refund, counter 4 and CAS version verified');
},20000);
test('duplicate and concurrent delivery produce one effect with tenant isolation',async()=>{
  const result=await run({messages:[]});const input={resume:result.sessionId,messages:[messages[0]]};
  const pair=await Promise.allSettled([run(input),run(input)]);
  expect(pair.some(r=>r.status==='fulfilled')).toBe(true);
  const duplicate=await run(input);expect(duplicate.turns[0].duplicate).toBe(true);expect(duplicate.summary.terminalState.userVariables.message_counter).toBe(1);
  await expect(run({...input,tenant:'different-synthetic-tenant'})).rejects.toThrow('SESSION_NOT_FOUND');
});
test('independent Wrangler harnesses retain their own RPC service when a peer stops',async()=>{
  const second=await new Harness().start(await mkdtemp(join(tmpdir(),'agentcode-peer-')));
  try {
    const compiled=await second.command('compile',{source:'/fixtures/service.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/service.agent':source},policy:copy(policy)});
    expect(compiled.bundle).toBeTruthy();
  } finally {await second.close();}
  const ledger=await read(join(root,'agentcode/agentcode-plan/tools/fixture.yaml'));
  expect((await harness.command('validate-trace',{ledger})).valid).toBe(true);
},20000);
test('ownership mismatch does not expose details or refund',async()=>{
  const registry=copy(actions);registry.actions.GetOrderSummary.outputs.ownerContactId='another-synthetic-contact';
  const result=await run({actions:registry,messages:messages.slice(0,2)});
  expect(result.summary.terminalState.userVariables.refund_executed).toBe(false);expect(result.turns[1].turnOutput.conversationalText).not.toContain('ORD-');expect(result.turns[1].turnOutput.conversationalText).not.toContain('189');
});
test('a provider affirmation cannot authorize a negative user reply; identity stays pinned',async()=>{
  const pending=await run({messages:messages.slice(0,2)});
  const denied=await run({resume:pending.sessionId,messages:[{id:'negative-confirmation',text:'No, do not refund.'}]});
  expect(denied.turns[0].failure).toBe('CONFIRMATION_EVIDENCE_REJECTED');
  expect(denied.summary.terminalState.userVariables.refund_executed).toBe(false);
  const other=copy(context);other.subject='different-synthetic-person';
  await expect(run({resume:pending.sessionId,context:other,messages:[]})).rejects.toThrow('SESSION_IDENTITY_BINDING_MISMATCH');
});
test('stale authentication and verified ceiling deny consequential dispatch',async()=>{
  const registry=copy(actions);registry.actions.VerifyCustomer.outputs.at='2020-01-01T00:00:00Z';registry.actions.CheckRiskProfile.outputs.at='2020-01-01T00:00:00Z';
  const stale=await run({actions:registry,messages:messages.slice(0,3)});expect(stale.summary.terminalState.userVariables.refund_executed).toBe(false);
  registry.actions.GetOrderSummary.outputs.totalCents=50001;
  const large=await run({actions:registry,messages:messages.slice(0,3)});expect(large.summary.terminalState.userVariables.refund_executed).toBe(false);
});
test('CEL errors fail routing stay and security interrupts closed',async()=>{
  const p=copy(policy);p.subagents[0].entryCondition='variables.message_counter / 0 > 0';
  const routing=await run({bundle:await compile(p),messages:[]});
  expect(routing.summary.conversation[0].phases.init_routing.actionTaken).toBe('FAIL_STAY');
  p.subagents[0].entryCondition=policy.subagents[0].entryCondition;
  p.interrupts=[{id:'synthetic-error',condition:'variables.message_counter / 0 > 0',kind:'freeze',security:true}];
  const interrupted=await run({bundle:await compile(p),messages:[messages[0]]});
  expect(interrupted.turns[0].llmCallsThisTurn).toBe(0);
  expect(interrupted.turns[0].turnOutput.conversationalText).toBe(p.templates.fraud);
});
test('expired confirmation clears the recorded state and never authorizes a later reply',async()=>{
  const reasoning=copy(context.reasoning);
  for(const n of [3,4])reasoning[n]={inference:{...copy(reasoning['3'].inference),flags:{language:'en',needsClarification:false,affirmationOfPendingConfirmation:false}},synthesis:[{reply:'Simulation: waiting for your decision.'}]};
  reasoning['5']=copy(context.reasoning['3']);
  const result=await run({reasoning,messages:[...messages.slice(0,2),{id:'wait-3',text:'Wait.'},{id:'wait-4',text:'Wait again.'},{id:'late-yes',text:'Yes, proceed.'}]});
  expect(result.turns[4].phases.phase1_intercept.confirmationExpired).toBe(true);
  expect(result.summary.terminalState.userVariables.pending_confirmation).toBeNull();
  expect(result.summary.terminalState.userVariables.refund_confirmed).toBe(false);
  expect(result.summary.terminalState.userVariables.refund_executed).toBe(false);
});
test('consent, provider failure, action faults and budgets have explicit outcomes',async()=>{
  let p=copy(policy);p.variables.opt_out.default=true;
  const consent=await run({bundle:await compile(p),messages:[messages[0]]});expect(consent.turns[0].turnOutput.conversationalText).toBeNull();expect(consent.turns[0].llmCallsThisTurn).toBe(0);
  const reasoning=copy(context.reasoning);reasoning['1'].inference={failure:'PROVIDER_RATE_LIMIT'};
  const failure=await run({reasoning,messages:[messages[0]]});expect(failure.turns[0].failure).toBe('PROVIDER_RATE_LIMIT');expect(failure.turns[0].llmCallsThisTurn).toBe(1);
  const registry=copy(actions);registry.actions.GetOrderSummary={target:registry.actions.GetOrderSummary.target,fault:'timeout'};
  const fault=await run({actions:registry,messages:messages.slice(0,2)});expect(fault.turns[1].turnOutput.conversationalText).toContain('failed');expect(fault.summary.terminalState.userVariables.verified_order_total_cents).toBe(0);
  p=copy(policy);p.budgets={maxLlmCalls:1};const budget=await run({bundle:await compile(p),messages:[messages[0]]});expect(budget.turns[0].failure).toBe('MODEL_BUDGET_EXHAUSTED');
});
test('failed init exports completed action evidence and cannot resume execution',async()=>{
  const registry=copy(actions);delete registry.actions.CheckRiskProfile;
  const result=await run({actions:registry,messages:messages});
  expect(result.summary.outcome).toBe('FAILED');expect(result.turns.length).toBe(0);
  expect(result.summary.conversation[0].failure).toBe('ACTION_FIXTURE_OR_TARGET_NOT_FOUND');
  expect(result.summary.terminalState.userVariables.is_authenticated).toBe(true);
  const resumed=await run({resume:result.sessionId});expect(resumed.turns.length).toBe(0);
});
test('an uncertain persisted intent blocks the same action across later turns',async()=>{
  const registry=copy(actions);registry.actions.GetOrderSummary.outputs.totalCents='invalid-synthetic-output';
  const first=await run({actions:registry,messages:messages.slice(0,2)});
  expect(first.turns[1].failure).toBe('ACTION_OUTPUT_SCHEMA_INVALID');
  const reasoning=copy(context.reasoning);reasoning['3'].inference.flags.affirmationOfPendingConfirmation=false;reasoning['3'].synthesis=[{action:'GetOrderSummary'}];
  const later=await run({resume:first.sessionId,reasoning,messages:[{id:'retry-uncertain',text:'Try the lookup again.'}]});
  expect(later.turns[0].failure).toBe('ACTION_INTENT_RECOVERY_REQUIRED');
  expect(later.summary.terminalState.userVariables.verified_order_total_cents).toBe(0);
});
test('resume survives Wrangler restart; missing key and foreign state versions reject',async()=>{
  const result=await run({messages:[messages[0]]});
  await harness.close();harness=await new Harness().start(stateDir);
  const resumed=await run({resume:result.sessionId,messages:messages.slice(1,3)});expect(resumed.summary.terminalState.userVariables.refund_executed).toBe(true);
  await sql(`UPDATE sessions SET schema_version=999 WHERE id='${result.sessionId}'`);
  await expect(run({resume:result.sessionId,messages:[]})).rejects.toThrow('UNSUPPORTED_STATE_VERSION');
},30000);
test('trace database is append-only and integrity checks reject corruption',async()=>{
  const result=await run({messages:[]});
  await expect(sql(`UPDATE decisions SET hash='tampered' WHERE session='${result.sessionId}'`)).rejects.toThrow('APPEND_ONLY_TRACE');
  await sql('DROP TRIGGER decisions_no_update');await sql(`UPDATE decisions SET hash='tampered' WHERE session='${result.sessionId}'`);
  await expect(run({resume:result.sessionId,messages:[]})).rejects.toThrow('TRACE_INTEGRITY_FAILED');
},15000);
test('all three source corpora compile or yield source-mapped diagnostics, including Einstein',async()=>{
  let einstein=0,diagnostics=0;
  async function walk(dir:string):Promise<string[]>{const entries=await readdir(dir,{withFileTypes:true});return (await Promise.all(entries.map(async e=>e.isDirectory()?walk(join(dir,e.name)):[join(dir,e.name)]))).flat();}
  for(const name of ['agents-example-1','agents-example-2','agents-example-3']) {
    const metadataRoot=join(root,'agentcode',name),paths=(await walk(metadataRoot)).filter(p=>/\.(agent|xml|json|legacyagent|genAiPlugin|genAiFunction|botVersion|genAiPlannerBundle)$/.test(p));
    const metadata=Object.fromEntries(await Promise.all(paths.map(async p=>[p,await readFile(p,'utf8')])));
    const sources=paths.filter(p=>p.endsWith('.agent')||p.endsWith('.legacyagent')||/genAiPlannerBundle.*\.xml$|botVersion.*\.xml$/.test(p));
    const result=await harness.command('corpus',{metadataRoot,metadata,sources});expect(result.results.length).toBe(sources.length);
    for(const entry of result.results){if(entry.status==='EINSTEIN_PLACEHOLDER')einstein++;else {diagnostics++;expect(entry.diagnostics.length).toBeGreaterThan(0);}for(const d of entry.diagnostics)expect(d.span.file).toBeTruthy();}
    console.log(`${name}: ${sources.length} sources exercised`);
  }
  expect(einstein).toBeGreaterThan(0);expect(diagnostics).toBeGreaterThan(0);
},60000);
test('missing encryption key and hosted binding reject without fallback',async()=>{
  const p=copy(policy);p.provider.kind='workers-ai';
  await expect(run({bundle:await compile(p),messages:[]})).rejects.toThrow('WORKERS_AI_BINDING_REQUIRED');
  await harness.close();delete process.env.AGENTCODE_STATE_KEY;
  try {
    harness=await new Harness().start(stateDir);
    await expect(run({messages:[]})).rejects.toThrow('STATE_KEY_REQUIRED_32_BYTE_HEX');
  } finally {process.env.AGENTCODE_STATE_KEY=secret;await harness.close();harness=await new Harness().start(stateDir);}
},20000);
test('interrupting the terminal CLI exports completed turns with matching terminal state',async()=>{
  const out=await mkdtemp(join(tmpdir(),'agentcode-interrupted-cli-'));
  const bundlePath=await write(out,'bundle.json',bundle);
  await new Promise<void>((done,reject)=>{
    const child=spawn('bun',['run','agentcode','--','run','--bundle',bundlePath,'--context',join(fixture,'context.json'),'--actions',join(fixture,'actions.json'),'--tenant',tenant,'--state-dir',join(out,'state'),'--out',out],{cwd:root,stdio:['pipe','pipe','pipe'],env:{...process.env,AGENTCODE_STATE_KEY:secret}});
    let output='',errors='',sent=false;
    const timeout=setTimeout(()=>{child.kill('SIGTERM');reject(new Error('CLI_INTERRUPT_TIMEOUT:'+errors));},30000);
    child.stdin.write(messages[0].text+'\n');
    child.stdout.on('data',data=>{output+=data;if(!sent && output.includes('Hello Paul.')){sent=true;child.kill('SIGINT');}});
    child.stderr.on('data',data=>errors+=data);child.on('error',reject);
    child.on('exit',()=>{clearTimeout(timeout);sent?done():reject(new Error('CLI_EXITED_BEFORE_REPLY:'+errors));});
  });
  const summary=await read(join(out,'conversation-summary.yaml'));
  expect(summary.outcome).toBe('INTERRUPTED');expect(summary.conversation.length).toBe(2);
  expect(summary.terminalState.userVariables.message_counter).toBe(1);
  expect(summary.conversation.at(-1).stateAfter.display_name).toBe(summary.terminalState.userVariables.display_name);
},40000);

test('conversation replay executes persistent turns and validates the resulting decision ledger',async()=>{
  const result=await harness.command('replay',{fixture:{fixtureVersion:1,mode:'conversation',bundle,tenant,context:copy(context),actions:copy(actions),reasoning:copy(context.reasoning),messages:copy(messages)}});
  expect(result.validation.valid).toBe(true);expect(result.summary.outcome).toBe('COMPLETED');
  expect(result.summary.terminalState.userVariables.refund_executed).toBe(true);
  expect(result.summary.conversation.length).toBe(5);
});
test('one semantic repair rejects unexposed tools and regenerates an ungrounded reply',async()=>{
  let reasoning=copy(context.reasoning);reasoning['1'].synthesis=[{action:'NonexistentTool'}];reasoning['1'].repairs=[{reply:'Hello Paul.'}];
  const tool=await run({reasoning,messages:[messages[0]]});expect(tool.turns[0].failure).toBeUndefined();expect(tool.turns[0].llmCallsThisTurn).toBe(3);
  reasoning=copy(context.reasoning);reasoning['1'].synthesis=[{reply:'Your total is $9999.00.'}];reasoning['1'].repairs=[{reply:'Hello Paul.'}];
  const grounded=await run({reasoning,messages:[messages[0]]});expect(grounded.turns[0].failure).toBeUndefined();expect(grounded.turns[0].turnOutput.conversationalText).toBe('Hello Paul.');
  expect((await harness.command('validate-trace',{ledger:grounded.ledger})).valid).toBe(true);
});

test('identity corrections are held, confirmed once and independently persisted',async()=>{
  const p=copy(policy);p.variables.display_name.identityAdjacent=true;p.variables.display_name.overwritePolicy='confirm';p.templates['identity-confirmation']='Confirm changing {{variable}} to {{parameters}}.';
  const reasoning=copy(context.reasoning);
  reasoning['2']={inference:{topicCandidates:[{topicId:'welcome',selfScore:1}],slotOps:[],flags:{language:'en',needsClarification:false,affirmationOfPendingConfirmation:true}},synthesis:[{reply:'Hello Paul.'}]};
  const compiled=await compile(p);
  const held=await run({bundle:compiled,reasoning,messages:[messages[0]]});expect(held.summary.terminalState.userVariables.display_name).toBe('Joe');expect(held.turns[0].turnOutput.conversationalText).toContain('Confirm');
  const accepted=await run({bundle:compiled,reasoning,resume:held.sessionId,messages:[{id:'confirm-name',text:'Yes, proceed.'}]});
  expect(accepted.summary.terminalState.userVariables.display_name).toBe('Paul');
  expect(accepted.turns[0].phases.phase3_state_transition.workerConfirmationPath.identityVariable).toBe('display_name');
  expect((await harness.command('validate-trace',{ledger:accepted.ledger})).valid).toBe(true);
  const rows=await sql(`SELECT payload FROM sessions WHERE id='${held.sessionId}'`);expect((await independentlyDecrypt(tenant,held.sessionId,rows[0].results[0].payload)).variables.display_name).toBe('Paul');
},20000);

test('secondary intents retain validated operations until explicit topic selection',async()=>{
  const p=copy(policy);p.templates['pending-intent']='Next we can discuss {{intents}}.';
  const reasoning=copy(context.reasoning);
  reasoning['1'].inference.secondaryIntents=['returns_and_refunds'];
  reasoning['1'].inference.slotOps.push({topicId:'returns_and_refunds',variable:'selected_order_number',op:'fill',value:'ORD-900',evidence:'ORD-900'});
  reasoning['2'].inference.slotOps=[];reasoning['2'].synthesis=[{reply:'Simulation: the selected order is ORD-900.'}];
  const first=await run({bundle:await compile(p),reasoning,messages:[{id:'multi-1',text:messages[0].text+' Later check ORD-900.'}]});
  expect(first.summary.terminalState.userVariables.selected_order_number).toBe('');expect(first.turns[0].turnOutput.conversationalText).toContain('Next');
  const selected=await run({bundle:await compile(p),reasoning,resume:first.sessionId,messages:[{id:'multi-2',text:'Now check the order.'}]});
  expect(selected.summary.terminalState.userVariables.selected_order_number).toBe('ORD-900');expect(selected.turns[0].phases.phase3_state_transition.resumedPendingIntent).toBe('returns_and_refunds');
  expect((await harness.command('validate-trace',{ledger:selected.ledger})).valid).toBe(true);
});

test('subject erasure destroys content keys while preserving independently checked decision and read logs',async()=>{
  const uniqueTenant='synthetic-erasure-'+crypto.randomUUID();
  const result=await run({tenant:uniqueTenant,messages:[messages[0]]});
  const tenantRef=createHmac('sha256',secret).update(uniqueTenant).digest('hex');
  const before=await sql(`SELECT payload FROM sessions WHERE tenant='${tenantRef}' AND id='${result.sessionId}'`);expect(before[0].results[0].payload.startsWith('v2.')).toBe(true);
  const erased=await harness.command('erase-subject',{tenant:uniqueTenant,subject:context.subject});expect(erased.erasedSessions).toBe(1);
  const ground=await sql(`SELECT (SELECT COUNT(*) FROM content_keys WHERE tenant='${tenantRef}') AS keys_count,(SELECT COUNT(*) FROM sessions WHERE tenant='${tenantRef}') AS sessions_count,(SELECT COUNT(*) FROM session_turns WHERE tenant='${tenantRef}') AS turns_count,(SELECT COUNT(*) FROM decisions WHERE tenant='${tenantRef}') AS decisions_count,(SELECT COUNT(*) FROM content_reads WHERE tenant='${tenantRef}') AS reads_count`);
  expect(ground[0].results[0]).toMatchObject({keys_count:0,sessions_count:0,turns_count:0,decisions_count:2});expect(ground[0].results[0].reads_count).toBeGreaterThan(0);
  await expect(run({tenant:uniqueTenant,resume:result.sessionId,messages:[]})).rejects.toThrow('SESSION_NOT_FOUND');
},20000);

test('native source financial action requires exact confirmation and consumes it once',async()=>{
  const text=await readFile(join(fixture,'native-refund.agent'),'utf8');
  const p=copy(policy);p.topics.find((t:any)=>t.id==='identity_correction').canAccess.push('GetOrderSummary','ProcessRefund');p.actions.ProcessRefund.inputs.currencyCode=p.actions.ProcessRefund.inputs.currency;delete p.actions.ProcessRefund.inputs.currency;p.actions.ProcessRefund.bindings.currencyCode=p.actions.ProcessRefund.bindings.currency;delete p.actions.ProcessRefund.bindings.currency;
  const compiled=await harness.command('compile',{source:'/fixtures/native-refund.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/native-refund.agent':text},policy:p});
  if(!compiled.bundle)console.log(compiled.diagnostics);expect(compiled.bundle).toBeTruthy();
  const reasoning=copy(context.reasoning);reasoning['1'].inference.slotOps.push({variable:'selected_order_number',op:'fill',value:'ORD-99214',evidence:'ORD-99214'});reasoning['2'].inference.slotOps=[];reasoning['2'].synthesis=[{reply:'Simulation: order details verified.'}];reasoning['3'].synthesis=[{reply:'Simulation: refund issued with RF-90812.'}];
  const result=await run({bundle:compiled.bundle,reasoning,messages:[{...messages[0],text:messages[0].text+' Check ORD-99214.'},...messages.slice(1,3)]});
  if(result.summary.outcome==='FAILED')console.log(result.turns);expect(result.summary.outcome).toBe('COMPLETED');
  expect(result.turns[1].turnOutput.conversationalTextGenerator).toBe('template:confirmation');
  expect(result.summary.terminalState.userVariables.refund_executed).toBe(true);expect(result.summary.terminalState.userVariables.refund_confirmed).toBe(false);
  const validated=await harness.command('validate-trace',{ledger:result.ledger});if(!validated.valid)console.log(validated);expect(validated.valid).toBe(true);
  for(const patch of [(d:any)=>d.conversation[3].phases.phase5_execution_synthesis.execution[0].execution[0].invocation.arguments.refundAmountCents=1,(d:any)=>d.conversation[3].phases.phase3_state_transition.workerConfirmationPath.parametersUnchangedSincePresentation=false]){const mutant=copy(result.ledger);patch(mutant);expect((await harness.command('validate-trace',{ledger:mutant})).valid).toBe(false);}
  const rows=await sql(`SELECT payload FROM sessions WHERE id='${result.sessionId}'`);expect((await independentlyDecrypt(tenant,result.sessionId,rows[0].results[0].payload)).variables.refund_executed).toBe(true);
},20000);

test('expired sessions derive fresh identity in a new session and keep prior decisions',async()=>{
  const p=copy(policy);p.retention={idleHours:0.0005};const compiled=await compile(p);
  const previous=await run({bundle:compiled,messages:[messages[0]]});
  await new Promise(done=>setTimeout(done,2000));
  const fresh=await run({bundle:compiled,resume:previous.sessionId,messages:[{...messages[0],id:'fresh-after-expiry'}]});
  expect(fresh.sessionId).not.toBe(previous.sessionId);expect(fresh.expiredSessionReference).toBeTruthy();
  expect(fresh.summary.terminalState.userVariables.message_counter).toBe(1);
  expect(fresh.summary.conversation[0].phases.init_gating_and_actions.steps.length).toBe(2);
  expect((await harness.command('validate-trace',{ledger:fresh.ledger})).valid).toBe(true);
},20000);

test('schema repair is bounded and native security metadata cannot raise hard budgets',async()=>{
  const reasoning=copy(context.reasoning);reasoning['1'].inferenceRepair=copy(reasoning['1'].inference);reasoning['1'].inference={topicCandidates:[],slotOps:[],flags:{language:'en',needsClarification:false}};
  const result=await run({reasoning,messages:[messages[0]]});expect(result.summary.outcome).toBe('COMPLETED');expect(result.turns[0].llmCallsThisTurn).toBe(3);
  for(const budgets of [{maxLlmCalls:6},{maxEvaluations:1000},{maxTurns:-1}]){const p=copy(policy);p.budgets=budgets;await expect(compile(p)).rejects.toThrow('INVALID_HARD_BUDGET');}
});

test('source end_session persists termination and accepts only duplicate delivery afterward',async()=>{
  const p=copy(policy);p.templates['end-session']='Simulation: this session has ended.';
  const text='config:\n  description: "Synthetic end session"\nstart_agent service:\n  reasoning:\n    instructions: ->\n      | Finish on request.\n    actions:\n      finish: @utils.end_session\n';
  const compiled=await harness.command('compile',{source:'/fixtures/end.agent',metadataRoot:'/fixtures',metadata:{'/fixtures/end.agent':text},policy:p});if(!compiled.bundle)console.log(compiled.diagnostics);expect(compiled.bundle).toBeTruthy();
  const reasoning=copy(context.reasoning);reasoning['1'].synthesis=[{action:'finish'}];
  const result=await run({bundle:compiled.bundle,reasoning,messages:[messages[0]]});expect(result.summary.sessionStatus).toBe('ENDED');expect(result.turns[0].turnOutput.conversationalTextGenerator).toBe('template:end-session');
  const duplicate=await run({bundle:compiled.bundle,reasoning,resume:result.sessionId,messages:[messages[0]]});expect(duplicate.turns[0].duplicate).toBe(true);
  await expect(run({bundle:compiled.bundle,reasoning,resume:result.sessionId,messages:[{id:'after-end',text:'Continue.'}]})).rejects.toThrow('SESSION_ENDED');
  const rows=await sql(`SELECT payload FROM sessions WHERE id='${result.sessionId}'`);expect((await independentlyDecrypt(tenant,result.sessionId,rows[0].results[0].payload)).ended).toBe(true);
},20000);
test('resuming a session with a failed turn continues instead of failing init',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentcode-resume-'));
  const cli=(args:string[])=>new Promise<{code:number,stdout:string,stderr:string}>((done,reject)=>{
    const child=spawn('bun',['launcher.ts',...args],{cwd:join(root,'agentcode'),stdio:['ignore','pipe','pipe'],env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
    let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
    child.on('error',reject);child.on('exit',code=>done({code:code??1,stdout,stderr}));
  });
  const reasoning=copy(context.reasoning);
  reasoning['1'].inference={failure:'PROVIDER_RATE_LIMIT'};
  reasoning['2']=copy(context.reasoning['1']);
  reasoning['3']={inference:{topicCandidates:[{topicId:'welcome',selfScore:1},{topicId:'__other__',selfScore:0.1}],slotOps:[],flags:{language:'en',needsClarification:false}},synthesis:[{reply:'Simulation: resumed turn acknowledged.'}]};
  await write(dir,'bundle.json',bundle);
  await write(dir,'context.json',{...copy(context),reasoning});
  await write(dir,'actions.json',copy(actions));
  await write(dir,'first.json',[{id:'resume-1',text:messages[0].text},{id:'resume-2',text:messages[0].text}]);
  await write(dir,'second.json',[{id:'resume-3',text:'Hello again.'}]);
  const runArgs=['--bundle',join(dir,'bundle.json'),'--context',join(dir,'context.json'),'--actions',join(dir,'actions.json'),'--tenant',tenant,'--state-dir',join(dir,'state')];
  const first=await cli(['run',...runArgs,'--messages',join(dir,'first.json'),'--out',join(dir,'out1')]);
  const s1=await read(join(dir,'out1/conversation-summary.yaml'));
  expect(s1.conversation[1].failure).toBe('PROVIDER_RATE_LIMIT');expect(s1.conversation[2].failure??null).toBeNull();
  expect(s1.outcome).toBe('FAILED');expect(first.code).toBe(1);
  const resumed=await cli(['run',...runArgs,'--messages',join(dir,'second.json'),'--resume',s1.sessionId,'--out',join(dir,'out2')]);
  expect(resumed.stdout+resumed.stderr).not.toContain('SESSION_INIT_FAILED');
  const s2=await read(join(dir,'out2/conversation-summary.yaml'));
  expect(s2.sessionId).toBe(s1.sessionId);expect(s2.conversation[3].failure??null).toBeNull();
  expect(s2.conversation[1].failure).toBe('PROVIDER_RATE_LIMIT');
  expect(s2.terminalState.userVariables.message_counter).toBe(3);
  expect((await harness.command('validate-trace',{ledger:await read(join(dir,'out2/audit-ledger.yaml'))})).valid).toBe(true);
},300000);
