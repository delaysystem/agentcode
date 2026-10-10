// Executes the runtime-status application against actual D1 and hosted AI.
import { mkdtemp, readFile, readdir, unlink } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { createHmac } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { strict as assert } from 'node:assert';
import { Harness, read, write } from '../launcher.ts';
import { assertTrace } from './trace-check.ts';

export async function prepareLive() {
  const project=resolve(import.meta.dir,'..');
  const local=parseEnv(await readFile(join(project,'.dev.vars'),'utf8'));
  for(const name of ['AGENTCODE_STATE_KEY','CLOUDFLARE_ACCOUNT_ID'])if(local[name]!==undefined)process.env[name]=local[name];
  assert.match(process.env.AGENTCODE_STATE_KEY??'',/^[a-f0-9]{64}$/i);
  const out=await mkdtemp(join(tmpdir(),'agentcode-live-')),state=join(out,'state');
  const tenant=userInfo().username+':'+crypto.randomUUID();
  const context={mode:'local-live',subject:userInfo().username,channel:'cli'};
  const source=join(project,'examples/runtime-status/status.agent'),root=join(project,'examples/runtime-status');
  const metadata=Object.fromEntries(await Promise.all((await readdir(root)).map(async name=>[join(root,name),await readFile(join(root,name),'utf8')])));
  const policy=await read(join(root,'policy.json'));policy.resolvers['d1://runtime-status'].tenants=[tenant];
  const harness=await new Harness().start(state,{hosted:true});
  return {project,out,state,tenant,context,source,root,metadata,policy,harness};
}

export async function independentSession(live:Awaited<ReturnType<typeof prepareLive>>,id:string) {
  assert.match(id,/^[a-f0-9-]{36}$/);
  const secret=process.env.AGENTCODE_STATE_KEY!;
  const tenantRef=createHmac('sha256',secret).update(live.tenant).digest('hex');
  const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
  async function sql(query:string) {
    // Wrangler-under-Bun truncates piped stdout at 64KB; large turn payloads
    // must round-trip through a file instead of a stdout pipe.
    const tmp=join(tmpdir(),`agentcode-sql-${crypto.randomUUID()}.json`);
    const args=['bun','run',join(live.project,'node_modules/.bin/wrangler'),'d1','execute','agentcode-simulation','--local','--persist-to',live.state,'--config',join(live.project,'wrangler.simulator.jsonc'),'--command',query,'--json'];
    const child=Bun.spawn(['bash','-o','pipefail','-c',args.map(quote).join(' ')+' > '+quote(tmp)],{cwd:live.project,stdout:'pipe',stderr:'pipe'});
    const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    try {
      assert.equal(code,0,stderr||stdout);
      return (JSON.parse(await readFile(tmp,'utf8')) as any[]).map(r=>r.results).flat();
    } finally {await unlink(tmp).catch(()=>{});}
  }
  const rows=await sql(`SELECT payload FROM sessions WHERE tenant='${tenantRef}' AND id='${id}'`);assert.equal(rows.length,1);
  const [version,subject,iv,body]=rows[0].payload.split('.');assert.equal(version,'v2');assert.match(subject,/^[a-f0-9]{64}$/);
  const keys=await sql(`SELECT wrapped FROM content_keys WHERE tenant='${tenantRef}' AND subject='${subject}'`);assert.equal(keys.length,1);
  async function decrypt(key:CryptoKey,text:string,aad:string) {
    const [iv,body]=text.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64'),additionalData:new TextEncoder().encode(aad)},key,Buffer.from(body,'base64'))));
  }
  const wrapping=await crypto.subtle.importKey('raw',Buffer.from(secret,'hex'),'AES-GCM',false,['decrypt']);
  const raw=await decrypt(wrapping,keys[0].wrapped,`${live.tenant}:key:${subject}`);
  const key=await crypto.subtle.importKey('raw',Buffer.from(raw,'base64'),'AES-GCM',false,['decrypt']);
  const session=await decrypt(key,`${iv}.${body}`,`${live.tenant}:${id}`);
  if(session.workingCompressed!==undefined){session.working=JSON.parse(gunzipSync(Buffer.from(session.workingCompressed,'base64')).toString());delete session.workingCompressed;}
  const turns=await sql(`SELECT turn,payload FROM session_turns WHERE tenant='${tenantRef}' AND session='${id}' ORDER BY turn`);
  session.trace=await Promise.all(turns.map(async(row:any)=>{
    const [,ref,...parts]=row.payload.split('.');assert.equal(ref,subject);
    return decrypt(key,parts.join('.'),`${live.tenant}:${id}:turn:${row.turn}`);
  }));
  assert.equal(session.trace.length,session.traceCount);
  return session;
}

async function main() {
  const live=await prepareLive();
  try {
    const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
    assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
    const result=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Report my runtime status.',entry:{kind:'action',target:'Status',inputs:{}}}]});
    const turn=result.turns[0];assert.equal(turn.failure,undefined);assert.ok(turn.turnOutput.conversationalText.includes('-')||turn.turnOutput.conversationalText.includes('•'));
    assert.equal(turn.modelCalls[0].template.evidence[0].status,'SUCCESS');assert.ok(turn.modelCalls[0].usage.inputTokens>0);
    assertTrace(turn);
    const persisted=await independentSession(live,result.sessionId);assert.equal(persisted.variables.message_counter,1);assertTrace(persisted.trace.at(-1));
    assert.equal(persisted.trace.at(-1).modelCalls[0].template.version,'published-1');
    const duplicate=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},resume:result.sessionId,messages:[{id:crypto.randomUUID(),text:'Reject undeclared inputs.',entry:{kind:'action',target:'Status',inputs:{unknown:true}}}]});
    assert.equal(duplicate.turns[0].failure,'ENTRY_INPUT_SCHEMA_INVALID');
    const rejected=await independentSession(live,result.sessionId);assert.equal(rejected.variables.message_counter,2);assert.equal(rejected.trace.at(-1).llmCallsThisTurn,0);assertTrace(rejected.trace.at(-1));
    delete live.policy.resolvers['d1://runtime-status'];
    const partialBundle=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(partialBundle.bundle);
    const partial=await live.harness.command('run',{bundle:partialBundle.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Report available runtime facts.',entry:{kind:'action',target:'Status',inputs:{}}}]});
    assert.equal(partial.turns[0].failure,undefined);assert.ok(partial.turns[0].warnings.some((warning:string)=>warning.includes('LIVE_TARGET_NOT_FOUND')));assertTrace(partial.turns[0]);
    assert.equal((await independentSession(live,partial.sessionId)).trace.at(-1).warnings.length,2);
    live.policy.failOnGroundingError=true;
    const strictBundle=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(strictBundle.bundle);
    const strict=await live.harness.command('run',{bundle:strictBundle.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},messages:[{id:crypto.randomUUID(),text:'Report runtime facts strictly.',entry:{kind:'action',target:'Status',inputs:{}}}]});
    assert.ok(strict.turns[0].failure.startsWith('PROMPT_GROUNDING_FAILED:'));assert.equal(strict.turns[0].llmCallsThisTurn,0);assertTrace(strict.turns[0]);
    assert.ok((await independentSession(live,strict.sessionId)).trace.at(-1).failure.startsWith('PROMPT_GROUNDING_FAILED:'));
    await write(live.out,'evidence.json',{session:result.sessionId,reply:turn.turnOutput.conversationalText,modelCalls:turn.modelCalls,persistedCounter:persisted.variables.message_counter});
    console.log('Live D1 grounding + hosted prompt generation + independent encrypted state verification passed. '+live.out);
  } finally {await live.harness.close();}
}
if(import.meta.main)await main();
