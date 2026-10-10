// The tester CLI must print full thinking: every phase decision, CEL outcome,
// subagent/topic routing verdict and every action input. Live worker behavior
// is exercised against real D1; rendering is asserted against real turns that
// were captured from a hosted-model run and blind-verified against encrypted
// D1 state (see test/fixtures/thinking-turns.json).
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { prepareLive, independentSession } from './live-prompts.ts';
import { formatThinking } from '../tester.ts';
import { metadataFiles, read, write } from '../launcher.ts';

const live=await prepareLive();
try {
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  const request={bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'}};
  const init=await live.harness.command('run',{...request,messages:[]});
  assert.ok(init.initTurn,'WORKER_INIT_TURN_REQUIRED');
  assert.equal(init.initTurn.turnId,0);
  assert.ok(init.initTurn.phases.init_routing.evaluations.length>0);
  const liveThinking=formatThinking(init.initTurn).join('\n');
  assert.ok(liveThinking.includes('Thinking turn 0 (session-init)'),liveThinking);
  assert.equal(init.initTurn.phases.init_routing.actionTaken,'SINGLE_SUBAGENT');
  assert.ok(liveThinking.includes('Init routing: winner=status action=SINGLE_SUBAGENT'),liveThinking);
  assert.match(liveThinking,/route: status pri=999 true => TRUE/);
  assert.ok(liveThinking.includes('Output: reasoning=SessionInit'),liveThinking);
  assert.ok(liveThinking.includes('State after:'),liveThinking);
  const resumed=await live.harness.command('run',{...request,resume:init.sessionId,messages:[]});
  assert.equal(resumed.initTurn,undefined);
  const persisted=await independentSession(live,init.sessionId);
  assert.equal(persisted.trace[0].phases.init_routing.winner,'status');
  // The CLI itself boots, compiles and writes its reports without a model call.
  const policyPath=await write(live.out,'policy.json',live.policy),contextPath=await write(live.out,'context.json',live.context);
  const child=Bun.spawn(['bun',join(live.project,'tester.ts'),live.source,'--non-interactive','--tenant',live.tenant,'--context',contextPath,'--metadata-root',live.root,'--policy',policyPath,'--out',join(live.out,'setup-only'),'--state-dir',join(live.out,'setup-only-state'),'--ui','plain','--setup-only'],{cwd:live.project,stdout:'pipe',stderr:'pipe'});
  const [output,error,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(code,0,error||output);
  assert.ok(output.includes('Compiled status.agent'),output);

  const golden=await read(join(live.project,'test/fixtures/thinking-turns.json'));
  const initThinking=formatThinking(golden.init).join('\n');
  assert.ok(initThinking.includes('Thinking turn 0 (session-init) | no provider/no model | 0 model calls'),initThinking);
  assert.ok(initThinking.includes('Init routing: winner=Customer_Service_Assistant_16jg500000150Ob action=FAIL_STAY'),initThinking);
  assert.ok(initThinking.includes('route: Customer_Service_Assistant_16jg500000150Ob pri=2 true => ERROR [CEL_EVALUATION_TIME_BUDGET'),initThinking);
  const chatThinking=formatThinking(golden.chat).join('\n');
  assert.ok(chatThinking.includes('Thinking turn 1 (user-turn) | cloudflare-workers-ai/@cf/nvidia/nemotron-3-120b-a12b | 2 model calls'),chatThinking);
  assert.ok(chatThinking.includes('Route: subagent Customer_Service_Assistant_16jg500000150Ob -> Customer_Service_Assistant_16jg500000150Ob'),chatThinking);
  assert.ok(chatThinking.includes('Phase2 inference: model=@cf/nvidia/nemotron-3-120b-a12b'),chatThinking);
  assert.ok(chatThinking.includes('topic: Customer_Service_Assistant_16jg500000150Ob score=0.85'),chatThinking);
  assert.ok(chatThinking.includes('topic: __other__ score=0.15'),chatThinking);
  assert.ok(chatThinking.includes('flags: {"affirmationOfPendingConfirmation":false'),chatThinking);
  assert.ok(chatThinking.includes('Phase4 gating: available=["AnswerQuestionsWithKnowledge","QueryRecords"'),chatThinking);
  assert.match(chatThinking,/gate QueryRecords: true => TRUE \[\d+us\] EXPOSED checks=\[transfer-not-pending=TRUE\]/);
  assert.ok(chatThinking.includes('Phase5 synthesis: mode=LLM'),chatThinking);
  assert.ok(chatThinking.includes('[infer] SUCCESS'),chatThinking);
  assert.ok(chatThinking.includes('[synthesize] SUCCESS')&&chatThinking.includes('ACCEPTED'),chatThinking);
  const actionThinking=formatThinking(golden.action).join('\n');
  assert.ok(actionThinking.includes('round 1: Check_Weather -> apex://tubot__CheckWeather inputs={"dateToCheck":"2026-10-08"}'),actionThinking);
  assert.ok(actionThinking.includes('calling action://Check_Weather (mock; target apex://tubot__CheckWeather)'),actionThinking);
  assert.ok(actionThinking.includes('result=LOGGED/mock'),actionThinking);
  assert.ok(actionThinking.includes('REJECTED:ACTION_ARGUMENT_SCHEMA_INVALID'),actionThinking);
  // Nothing may stay hidden: every phase of every real turn is rendered, and
  // every dispatched action appears with its full inputs.
  for(const [label,turn,thinking] of [['init',golden.init,initThinking],['chat',golden.chat,chatThinking],['action',golden.action,actionThinking]] as const) {
    for(const name of Object.keys(turn.phases)) {
      const rendered=name==='phase1_intercept'?'Phase1':name==='phase2_joint_inference'?'Phase2':name==='phase3_state_transition'?'Phase3':name==='phase4_action_gating'?'Phase4':name==='phase5_execution_synthesis'?'Phase5':name==='init_hydration'?'Init hydration':name==='init_gating_and_actions'?'Init gating':name==='init_routing'?'Init routing':name==='intercept_procedure'?'Intercept':name;
      assert.ok(thinking.includes(rendered),label+' hides '+name);
    }
    for(const round of turn.phases.phase5_execution_synthesis?.toolRounds??[]) {
      assert.ok(thinking.includes(round.selectedAction),label+' hides action '+round.selectedAction);
      assert.ok(thinking.includes(JSON.stringify(round.arguments)),label+' hides inputs of '+round.selectedAction);
    }
  }
  const coralSource=join(live.project,'agents-example-2/retrieved-agent-definitions/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle');
  const coralRoot=join(live.project,'agents-example-2/retrieved-agent-definitions');
  const described=await live.harness.command('describe-source',{source:coralSource,metadataRoot:coralRoot,metadata:await metadataFiles(coralRoot,coralSource),actionMode:'console'});
  assert.ok(described.policy,JSON.stringify(described.policyError));
  const contractThinking=formatThinking(golden.action,described.policy).join('\n');
  assert.ok(contractThinking.includes('contract Check_Weather: apex://tubot__CheckWeather inputs={"dateToCheck"'),contractThinking);
  assert.ok(contractThinking.includes('sources={dateToCheck<=model}'),contractThinking);
  assert.deepEqual(formatThinking(null)[0].slice(0,15),'--- Thinking tu');
  console.log('Tester thinking output renders full routing, gating and action inputs from real turns; worker initTurn and CLI setup verified live. '+live.out);
} finally {await live.harness.close();}
