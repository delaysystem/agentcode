import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { hostname, userInfo, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { read, write, loadSettings } from '../launcher.ts';
import { independentSession } from './live-prompts.ts';
await loadSettings();
const project=resolve(import.meta.dir,'..'),out=await mkdtemp(join(tmpdir(),'agentcode-input-form-')),tenant=hostname();
const source=join(project,'agents-example-2/retrieved-agent-definitions/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle');
const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
const context=await write(out,'context.json',{subject:userInfo().username,channel:'cli',timeZone:'UTC'}),messages=await write(out,'messages.json',['Please check the weather at the resort.',date]);
const child=Bun.spawn(['bun',join(project,'tester.ts'),source,'--non-interactive','--tenant',tenant,'--context',context,'--messages',messages,'--out',out],{stdout:'pipe',stderr:'pipe'});
const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);assert.equal(code,0,stderr||stdout);
// The chat mirrors a real conversation: the agent asks, the user answers with a
// plain message. Raw field interrogation and synthetic function-input messages
// are prohibited.
assert.ok(!stdout.includes('Inputs for '),stdout.slice(0,2000));
assert.ok(!stdout.includes('Function inputs for '),stdout.slice(0,2000));
assert.ok(stdout.includes('synth round0 -> userInput Check_Weather'),stdout);
assert.ok(stdout.includes('Pending form: Check_Weather [dateToCheck]'),stdout);
assert.ok(stdout.includes('contract Check_Weather: apex://tubot__CheckWeather inputs={"dateToCheck"'),stdout);
assert.ok(stdout.includes('sources={dateToCheck<=model}'),stdout);
assert.ok(stdout.includes('req.utterance: "Please check the weather at the resort."'),stdout);
assert.ok(stdout.includes('req.facts: '),stdout);
assert.ok(stdout.includes('req.tools: 10 tools ['),stdout);
assert.ok(stdout.includes('req.agentforce: '),stdout);
assert.ok(stdout.includes('--verbose to expand'),stdout);
assert.ok(stdout.includes('Agent: '),stdout);
const report=await read(join(out,'result.json')),s=await independentSession({project,state:join(out,'state'),tenant} as any,report.sessionId);
assert.equal(s.trace[1].userInput.functionName,'Check_Weather');assert.deepEqual(s.trace[1].userInput.properties,['dateToCheck']);
assert.equal(s.trace[1].phases.phase5_execution_synthesis.synthesisDecisions[0].kind,'userInput');
assert.equal(s.trace[1].modelCalls[0].request.utterance,'Please check the weather at the resort.');
assert.ok(s.trace[1].modelCalls.some((m:any)=>m.request.tools?.some((t:any)=>t.id==='Check_Weather')));
const call=s.trace[2].phases.phase5_execution_synthesis.toolRounds[0];assert.equal(call.selectedAction,'Check_Weather');assert.equal(call.arguments.dateToCheck,date);assert.equal(call.invocation.result.status,'LOGGED');assert.deepEqual(call.invocation.result.outputs,{});
assert.equal(s.trace[2].phases.phase5_execution_synthesis.synthesisDecisions.at(-1).action,'Check_Weather');
assert.equal(s.inputForm,undefined);
console.log('Real hosted model requested the source-declared date form, accepted a plain follow-up date and logged weather without business outputs; independently verified in D1. '+out);
