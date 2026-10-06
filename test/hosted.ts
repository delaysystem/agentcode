// Real hosted acceptance check. Bun only prepares files, launches CLI processes and checks exports/SQLite.
import { mkdtemp,readFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { createHmac } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { read,write } from '../launcher.ts';

const project=resolve(import.meta.dir,'..'),fixtures=join(import.meta.dir,'fixtures');
const out=process.argv[2]?resolve(process.argv[2]):await mkdtemp(join(tmpdir(),'agentcode-hosted-'));
const state=join(out,'state'),tenant='synthetic-hosted-acceptance';
async function command(args:string[]) {
  const child=Bun.spawn(['bun',...args],{cwd:project,stdout:'pipe',stderr:'pipe',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  if(code!==0)throw new Error(`Command failed (${code}): ${stderr||stdout}`);
  return stdout;
}
const cli=(args:string[])=>command(['launcher.ts',...args]);
const policy=await read(join(fixtures,'policy.json'));
policy.provider.kind='workers-ai';policy.initActions=[];policy.actions={GetOrderSummary:policy.actions.GetOrderSummary};policy.interrupts=[];policy.intercepts={};
policy.variables.auth_verified_at.default='1970-01-01T00:00:00.000Z';policy.variables.risk_evaluated_at.default='1970-01-01T00:00:00.000Z';
policy.topics=policy.topics.filter((t:any)=>['welcome','identity_correction'].includes(t.id));
policy.subagents=[{id:'fallback-intake',priority:999,entryCondition:'true',actionsAllowed:[],topics:policy.topics.map((t:any)=>t.id),synthesis:'LLM',before:[],after:[],instructions:[]}];
const context=await read(join(fixtures,'context.json'));delete context.reasoning;
await write(out,'policy.json',policy);await write(out,'context.json',context);
// No action responses or reasoning fixtures: both model operations call Cloudflare.
await write(out,'actions.json',{mode:'simulated-mock',seed:'synthetic-hosted',actions:{}});
await write(out,'messages.json',[{id:'hosted-greeting',text:'Hello, my name is Paul.'}]);
await cli(['compile','--source',join(fixtures,'service.agent'),'--metadata-root',fixtures,'--policy',join(out,'policy.json'),'--out',join(out,'bundle')]);
await cli(['run','--bundle',join(out,'bundle/bundle.json'),'--context',join(out,'context.json'),'--actions',join(out,'actions.json'),'--messages',join(out,'messages.json'),'--tenant',tenant,'--state-dir',state,'--out',join(out,'conversation')]);
const summaryPath=join(out,'conversation/conversation-summary.yaml'),summary=await read(summaryPath);
assert.equal(summary.outcome,'COMPLETED');assert.equal(summary.provider,'cloudflare-workers-ai');assert.equal(summary.model,'@cf/nvidia/nemotron-3-120b-a12b');
const turn=summary.conversation.find((t:any)=>t.kind==='user-turn');
assert.equal(turn.clientInput,'Hello, my name is Paul.');assert.equal(turn.llmCallsThisTurn,2);
assert.equal(turn.phases.phase5_execution_synthesis.synthesisMode,'LLM');
assert.equal(turn.phases.phase5_execution_synthesis.toolRounds.length,0);
assert.equal(turn.phases.phase4_action_gating.availableActions.length,0);
assert.ok(turn.turnOutput.conversationalText?.includes('Paul'));
assert.equal(summary.terminalState.userVariables.display_name,'Paul');assert.equal(summary.terminalState.userVariables.message_counter,1);
for(const call of turn.modelCalls){assert.equal(call.status,'SUCCESS');assert.ok(call.usage.inputTokens>0);assert.ok(call.usage.outputTokens>0);}
await cli(['validate-trace','--trace',join(out,'conversation/audit-ledger.yaml'),'--out',join(out,'validation')]);
assert.equal((await read(join(out,'validation/validation.json'))).valid,true);

// Independent Wrangler process reads the actual SQLite target; never rely on the run response.
const local=parseEnv(await readFile(join(project,'.dev.vars'),'utf8'));
const secret=local.AGENTCODE_STATE_KEY??process.env.AGENTCODE_STATE_KEY;assert.match(secret??'',/^[a-fA-F0-9]{64}$/);
const tenantRef=createHmac('sha256',secret!).update(tenant).digest('hex');
assert.match(summary.sessionId,/^[a-f0-9-]{36}$/);
async function sql(query:string) {
  const result=JSON.parse(await command(['run',join(project,'node_modules/.bin/wrangler'),'d1','execute','agentcode-simulation','--local','--persist-to',state,'--config',join(project,'wrangler.simulator.jsonc'),'--command',query,'--json']));
  return result[0].results;
}
const rows=await sql(`SELECT payload FROM sessions WHERE tenant='${tenantRef}' AND id='${summary.sessionId}'`);assert.equal(rows.length,1);
const [version,subject,iv,body]=rows[0].payload.split('.');assert.equal(version,'v2');assert.match(subject,/^[a-f0-9]{64}$/);
const keys=await sql(`SELECT wrapped FROM content_keys WHERE tenant='${tenantRef}' AND subject='${subject}'`);assert.equal(keys.length,1);
async function decrypt(key:CryptoKey,encoded:string,aad:string) {
  const [nonce,ciphertext]=encoded.split('.');
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(nonce,'base64'),additionalData:new TextEncoder().encode(aad)},key,Buffer.from(ciphertext,'base64'))));
}
const wrapping=await crypto.subtle.importKey('raw',Buffer.from(secret!,'hex'),'AES-GCM',false,['decrypt']);
const raw=await decrypt(wrapping,keys[0].wrapped,`${tenant}:key:${subject}`);
const contentKey=await crypto.subtle.importKey('raw',Buffer.from(raw,'base64'),'AES-GCM',false,['decrypt']);
const persisted=await decrypt(contentKey,`${iv}.${body}`,`${tenant}:${summary.sessionId}`);
assert.equal(persisted.variables.display_name,'Paul');assert.equal(persisted.variables.message_counter,1);assert.equal(persisted.variables.is_authenticated,false);
console.log(`Real Nemotron inference + synthesis passed; encrypted SQLite mutation independently verified.\nReply: ${turn.turnOutput.conversationalText}\n${summaryPath}`);
