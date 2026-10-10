import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { userInfo, hostname } from 'node:os';
import { read, write } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();await live.harness.close();
const policy=await write(live.out,'policy.json',live.policy),out=join(live.out,'terminal');
const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
const command=['bun',join(live.project,'tester.ts'),live.source,'--out',out,'--state-dir',live.state,'--ui','tui'].map(quote).join(' ');
const child=Bun.spawn(['script','-q','-e','-c',command,'/dev/null'],{cwd:live.project,stdin:'pipe',stdout:'pipe',stderr:'pipe',env:{...process.env,TERM:'xterm-256color'}});
let buffer='',full='',ended=false;
const reading=(async()=>{for await(const chunk of child.stdout){const data=new TextDecoder().decode(chunk);buffer+=data;full+=data;}ended=true;})();
const errors=new Response(child.stderr).text();
const clean=(s:string)=>s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'').replaceAll('\r','');
async function answer(prompt:string,value:string,chat=false) {
  const deadline=Date.now()+180000;
  while(!(chat?clean(buffer).endsWith('You: '):clean(buffer).includes(prompt))) {
    if(ended||Date.now()>deadline)throw new Error('TERMINAL_PROMPT_NOT_REACHED:'+prompt);
    await new Promise(r=>setTimeout(r,50));
  }
  buffer='';child.stdin.write(value+'\n');await child.stdin.flush();
}
try {
  await answer('Agent file',live.source);
  await answer('Metadata root',live.root);
  await answer('Source preference','requested');
  await answer('Decode base64','no');
  await answer('Reject parser warnings','no');
  await answer('Policy file',policy);
  await answer('Tenant',live.tenant);
  await answer('Authenticated subject',userInfo().username);
  await answer('Channel','cli');
  await answer('Session timezone','UTC');
  await answer('Initial procedure_counter',String(process.pid));
  await answer('Initial status_text','""');
  await answer('User/Organization merge data',JSON.stringify({User:{FirstName:userInfo().username},Organization:{Name:hostname()}}));
  await answer('You','Explain the runtime database status using only known facts.',true);
  await answer('You','/workflow status_report {"question":"Report actual runtime status."}',true);
  await answer('You','/state',true);
  await answer('You','/status',true);
  child.stdin.write('\x1b[5~');await child.stdin.flush();await new Promise(r=>setTimeout(r,1500));
  assert.ok(clean(buffer).includes('newer hidden'),clean(buffer).slice(-500));
  child.stdin.write('\x1b[6~');await child.stdin.flush();await new Promise(r=>setTimeout(r,1500));
  await answer('You','/save',true);
  await answer('You','/exit',true);child.stdin.end();
  const code=await child.exited;await reading;
  const report=await read(join(out,'result.json'));assert.equal(code,0,JSON.stringify(report.turns)+' '+await errors);
  assert.ok(full.includes('\x1b[2J'));assert.ok(clean(full).includes('Agent: '));
  assert.equal(report.outcome,'COMPLETED');
  const saved=await read(join(out,'setup.json'));assert.equal(saved.parse.decodeBase64,false);assert.equal(saved.context.promptContext.User.FirstName,userInfo().username);
  const persisted=await independentSession(live,report.sessionId);assert.equal(persisted.variables.message_counter,2);assert.equal(persisted.variables.procedure_counter,process.pid+1);assert.ok(persisted.trace[1].llmCallsThisTurn>=1);assert.ok(persisted.trace[1].modelCalls.some((call:any)=>call.provider && call.durationMs>0));assert.ok(persisted.trace.at(-1).turnOutput.conversationalText.length>0);
  console.log('Actual PTY setup wizard, TUI chat, state/status/save commands and hosted conversation independently verified in D1. '+live.out);
} finally {if(!ended)child.kill();}
