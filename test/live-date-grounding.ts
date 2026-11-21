import { strict as assert } from 'node:assert';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir, hostname, userInfo } from 'node:os';
import { resolve, join } from 'node:path';
import { loadSettings, read, write } from '../launcher.ts';
import { independentSession } from './live-prompts.ts';
await loadSettings();
const project=resolve(import.meta.dir,'..'),out=await mkdtemp(join(tmpdir(),'agentcode-dates-')),tenant=hostname();
const source=join(project,'agents-example-2/retrieved-agent-definitions/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle');
const future=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
const context=await write(out,'context.json',{subject:userInfo().username,channel:'cli',timeZone:'UTC'});
const messages=await write(out,'messages.json',['Check the weather for '+future,'Check the weather for tomorrow','Check the weather for today','Check the weather for yesterday']);
const child=Bun.spawn(['bun',join(project,'tester.ts'),source,'--metadata-root',join(project,'agents-example-2/retrieved-agent-definitions'),'--non-interactive','--tenant',tenant,'--context',context,'--messages',messages,'--out',out],{stdout:'pipe',stderr:'pipe'});
const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);assert.equal(code,0,stderr||stdout);
const result=await read(join(out,'result.json')),session=await independentSession({project,state:join(out,'state'),tenant} as any,result.sessionId);
for(const [index,turn] of session.trace.slice(1).entries()) {
  const calls=turn.phases.phase5_execution_synthesis.toolRounds;assert.equal(calls.length,index<2?1:0,JSON.stringify(turn.turnOutput));
  if(index>=2){assert.match(turn.turnOutput.conversationalText,/future|past|today|current/i);continue;}
  assert.equal(calls[0].selectedAction,'Check_Weather');
  const clock=turn.datetime;
  assert.equal(clock.timeZone,'UTC');for(const call of turn.modelCalls)assert.equal(clock.instant,call.datetime.instant);
  assert.equal(calls[0].arguments.dateToCheck,index===0?future:clock.relativeDates.tomorrow);
}
console.log('Actual UTC clock and future→tomorrow arguments verified through real hosted reasoning and independent D1 queries. '+out);
const rejected=Bun.spawn(['bun',join(project,'tester.ts'),'--setup',join(out,'setup.json'),'--resume',result.sessionId,'--messages',messages,'--time-zone','Pacific/Tahiti'],{stdout:'pipe',stderr:'pipe'});
const [error,rejectedCode]=await Promise.all([new Response(rejected.stderr).text(),rejected.exited]);assert.equal(rejectedCode,1);assert.ok(error.includes('SESSION_TIME_ZONE_MISMATCH'));
assert.equal((await independentSession({project,state:join(out,'state'),tenant} as any,result.sessionId)).variables.message_counter,4);
