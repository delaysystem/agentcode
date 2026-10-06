import { strict as assert } from 'node:assert';
import { join, relative } from 'node:path';
import { stat } from 'node:fs/promises';
import { read, write } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();await live.harness.close();
const tester=join(live.project,'tester.ts');
async function run(args:string[],expected=0) {
  const child=Bun.spawn(['bun',tester,...args],{cwd:live.project,stdout:'pipe',stderr:'pipe',env:process.env});
  const [output,error,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);assert.equal(code,expected,error||output);return {output,error};
}
const setup=await write(live.out,'profile.json',{version:1,source:live.source,metadataRoot:live.root,policy:live.policy,tenant:live.tenant,context:{...live.context,initialVariables:{procedure_counter:process.pid}},parse:{sourcePreference:'requested',decodeBase64:false,warningsAsErrors:false}});
const messages=await write(live.out,'conversation.json',{messages:[{id:crypto.randomUUID(),text:'Report actual runtime facts.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report actual runtime facts.'}}}]});
const out=join(live.out,'automated');
await run(['--setup',setup,'--messages',messages,'--state-dir',relative(live.project,live.state),'--out',relative(live.project,out),'--ui','plain']);
const report=await read(join(out,'result.json'));assert.equal(report.outcome,'COMPLETED');assert.equal((await independentSession(live,report.sessionId)).variables.procedure_counter,process.pid+1);assert.equal((await stat(join(out,'setup.json'))).mode&0o777,0o600);
const saved=await read(join(out,'setup.json'));assert.equal(saved.source,live.source);assert.equal(saved.parse.sourcePreference,'requested');
// Reuse the profile and session; initial values must not reset a resumed session.
const again=await write(live.out,'again.json',[{id:crypto.randomUUID(),text:'Report the current status again.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report current runtime facts.'}}}]);
await run(['--setup',join(out,'setup.json'),'--messages',again,'--resume',report.sessionId,'--ui','plain']);
assert.equal((await independentSession(live,report.sessionId)).variables.procedure_counter,process.pid+2);
const invalid=await write(live.out,'invalid.json',[{role:'assistant',content:'A prewritten result is forbidden.'}]);
const rejected=await run(['--setup',setup,'--messages',invalid,'--out',join(live.out,'rejected'),'--ui','plain'],1);assert.ok(rejected.error.includes('ONLY_USER_MESSAGES_ARE_EXECUTABLE'));
console.log('Agent-file tester JSON execution, private saved profiles, resume and invalid conversation rejection independently verified in D1. '+live.out);
