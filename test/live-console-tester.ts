import { strict as assert } from 'node:assert';
import { mkdtemp, stat } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { loadSettings, read, write } from '../launcher.ts';
import { independentSession } from './live-prompts.ts';

await loadSettings();
const project=resolve(import.meta.dir,'..'),out=await mkdtemp(join(tmpdir(),'agentcode-console-test-'));
const source=join(project,'agents-example-2/force-app/main/default/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle');
const tenant=hostname(),context=await write(out,'context.json',{mode:'local-live',subject:userInfo().username,channel:'cli'});
const messages=await write(out,'messages.json',[
  'Use QueryRecords to find all Contact records.',
  {text:'Run QueryRecords',entry:{kind:'action',target:'QueryRecords',inputs:{query:'Find all Contact records.'}}},
  'Hello, what can you help me with?'
]);
async function run(args:string[],expected=0) {
  const child=Bun.spawn(['bun',join(project,'tester.ts'),source,'--non-interactive','--tenant',tenant,'--context',context,...args],{cwd:project,stdout:'pipe',stderr:'pipe'});
  const [output,error,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(code,expected,error||output);return {output,error};
}
const report=join(out,'report');
const actual=await run(['--messages',messages,'--out',report]);
assert.ok(actual.output.includes('calling action://QueryRecords'));
const setup=await read(join(report,'setup.json')),result=await read(join(report,'result.json'));
assert.equal(setup.actionMode,'console');assert.equal(result.outcome,'COMPLETED');
assert.equal(Object.keys(setup.policy.actions).length,9);assert.equal((await stat(join(report,'setup.json'))).mode&0o777,0o600);
const summary=await read(join(report,'conversation-summary.yaml'));assert.equal(summary.actionMode,'console');
// Verify actual encrypted session state through a separate Wrangler D1 query.
const session=await independentSession({project,state:join(report,'state'),tenant} as any,result.sessionId);
assert.equal(session.variables.message_counter,3);
for(const turn of session.trace.slice(1,3)) {
  const call=turn.phases.phase5_execution_synthesis.toolRounds[0];
  assert.equal(call.selectedAction,'QueryRecords');assert.equal(call.invocation.result.status,'LOGGED');
  assert.equal(call.invocation.result.provenance,'mock');assert.deepEqual(call.invocation.result.outputs,{});
  assert.deepEqual(call.setBindingsApplied,[]);
}
assert.ok(session.trace[1].modelCalls.some((m:any)=>m.operation==='synthesize'&&m.status==='SUCCESS'));
assert.ok(session.trace[3].modelCalls.some((m:any)=>m.operation==='synthesize'&&m.status==='SUCCESS'));
const live=await run(['--action-mode','live','--setup-only','--out',join(out,'live-rejected')],1);
assert.ok(live.error.includes('EXPLICIT_POLICY_REQUIRED_FOR_LEGACY_XML'));
console.log('Real Coral Cloud CLI conversation: hosted reasoning selected an action, console calls persisted without outputs, chat continued, and live mode remained explicit. Independently verified in D1. '+out);
