import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { loadSettings } from '../launcher.ts';
import { GEMINI_3_5_FLASH_LITE_MODEL } from '../cli/providers.ts';
import { formatThinking } from '../cli/thinking.ts';
import { traceValue } from '../cli/trace.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
import { assertTrace } from './trace-check.ts';

await loadSettings();
const live=await prepareLive();
try {
  live.policy.provider={kind:'google',model:GEMINI_3_5_FLASH_LITE_MODEL};
  live.policy.actionMode='console';live.policy.synthetic=true;
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});assert.ok(compiled.bundle);
  const request={bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',actionMode:'console'},responseMode:'turn'};
  const paused=await live.harness.command('run',{...request,mockWait:true,messages:[{id:crypto.randomUUID(),text:'Report the current runtime database status.',entry:{kind:'workflow',target:'status_report',inputs:{question:'Report the current runtime database status.'}}}]});
  assert.equal(paused.sessionStatus,'AWAITING_STUB');assert.equal(paused.pendingAction.kind,'provider');
  const before=assertTrace(paused.turns[0]);assert.ok(before.steps.some(step=>step.kind==='workflow'));
  const persistedPause=await independentSession(live,paused.sessionId);assertTrace(persistedPause.working.turn);
  assert.ok(assertTrace(persistedPause.trace[0]).steps.some(step=>step.name==='Initialize session variables'));
  // Execute the configured read in the real target through Wrangler, rather than manufacturing a provider result.
  const target=live.policy.resolvers[paused.pendingAction.target];assert.equal(target.kind,'d1');
  const tenant=createHmac('sha256',process.env.AGENTCODE_STATE_KEY!).update(live.tenant).digest('hex');
  assert.deepEqual(target.parameters,['$tenant']);
  const query=target.query.replace('?',"'"+tenant+"'");
  const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
  const args=['bun','run',join(live.project,'node_modules/.bin/wrangler'),'d1','execute','agentcode-simulation','--local','--persist-to',live.state,'--config','wrangler.simulator.jsonc','--command',query,'--json'];
  const child=Bun.spawn(['bash','-o','pipefail','-c',args.map(quote).join(' ')+" | jq -c '[.[].results[]]'"],{cwd:live.project,stdout:'pipe',stderr:'pipe'});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);assert.equal(code,0,stderr);
  const actual=JSON.parse(stdout);assert.ok(actual[0].sessions>0);
  await live.harness.close();await live.harness.start(live.state,{hosted:true});
  const resumed=await live.harness.command('continue',{...request,resume:paused.sessionId,pendingId:paused.pendingAction.id,output:actual});
  const turn=resumed.turns[0];assert.equal(turn.failure,undefined);assert.equal(resumed.sessionStatus,'OPEN');
  assert.ok(!formatThinking(turn).some(line=>line.startsWith('turn.executionTrace:')));
  const after=assertTrace(turn);assert.ok(!after.steps.some(step=>step.status==='WAITING'));
  for(const prior of before.steps.filter(step=>step.status==='SUCCESS')) {
    const saved=after.steps.find(step=>step.id===prior.id);assert.ok(saved);assert.equal(saved.durationMs,prior.durationMs);
    assert.deepEqual(traceValue(after,turn,saved.output),traceValue(before,paused.turns[0],prior.output));
  }
  assertTrace((await independentSession(live,paused.sessionId)).trace.at(-1));
  console.log('Real Google + actual D1 query results: nested workflow pause, Worker restart, resume, preserved step timings, and CLI-verified persisted trace passed.');
  const failedPolicy=structuredClone(live.policy);
  failedPolicy.provider.model='agentcode-unavailable-'+crypto.randomUUID();
  const invalid=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:failedPolicy});assert.ok(invalid.bundle);
  const rejected=await live.harness.command('run',{...request,bundle:invalid.bundle,messages:[{id:crypto.randomUUID(),text:'What can you help me with?'}]});
  const failed=rejected.turns[0],trace=assertTrace(failed);
  assert.match(failed.failure,/^GOOGLE_HTTP_(400|404)/);
  const attempts=trace.steps.filter(step=>step.kind==='model-attempt');assert.equal(attempts.length,3);
  assert.equal(trace.steps.filter(step=>step.kind==='retry').length,2);
  for(const attempt of attempts){assert.equal(attempt.status,'FAILURE');const exchange:any=traceValue(trace,failed,attempt.exchange);assert.ok(exchange.transport.status>=400);assert.ok(exchange.transport.request.contents.length);assert.ok(exchange.transport.response.error);}
  assertTrace((await independentSession(live,rejected.sessionId)).trace.at(-1));
  console.log('Real Google HTTP rejection: all three failed attempts, two automatic retries, exact request/response payloads, and encrypted D1 persistence passed. '+live.out);
} finally {await live.harness.close();}
