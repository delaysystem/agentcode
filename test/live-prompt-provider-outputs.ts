// Runs an imported prompt through the hosted Gateway after resuming a real
// Worker/D1 session with the exact provider output queried from that D1.
import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { prepareLive, independentSession } from './live-prompts.ts';

const live=await prepareLive();
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
async function d1Status(tenant:string) {
  const tenantRef=createHmac('sha256',process.env.AGENTCODE_STATE_KEY!).update(tenant).digest('hex');
  const args=['bun','run',join(live.project,'node_modules/.bin/wrangler'),'d1','execute','agentcode-simulation','--local','--persist-to',live.state,'--config',join(live.project,'wrangler.simulator.jsonc'),'--command',`SELECT COUNT(*) AS sessions, MAX(version) AS latest_version FROM sessions WHERE tenant='${tenantRef}'`,'--json'];
  const command=args.map(quote).join(' ')+` | jq -c '.[] | .results[] | {sessions,latest_version}'`;
  const child=Bun.spawn(['bash','-o','pipefail','-c',command],{cwd:live.project,stdout:'pipe',stderr:'pipe'});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(code,0,stderr||stdout);
  return JSON.parse(stdout.trim());
}

try {
  live.policy.actionMode='console';live.policy.synthetic=true;live.policy.provider={...live.policy.provider,kind:'google'};
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  assert.ok(compiled.bundle.promptTemplates?.Runtime_Status,'CONSOLE_PROMPT_TEMPLATE_NOT_IMPORTED');
  const started=await live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',actionMode:'console'},mockWait:true,messages:[{id:crypto.randomUUID(),text:'Report the tenant runtime status.',entry:{kind:'action',target:'Status',inputs:{}}}]});
  const pending=started.pendingAction;assert.equal(started.sessionStatus,'AWAITING_STUB');
  assert.equal(pending?.kind,'provider');assert.equal(pending?.target,'d1://runtime-status');
  assert.deepEqual(pending.arguments,{});assert.deepEqual(pending.outputSchema.items.required,['sessions','latest_version']);

  const actualOutput=await d1Status(live.tenant);
  assert.equal(typeof actualOutput.sessions,'number');
  const invalid=await live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pending.id,output:{sessions:'invalid',latest_version:actualOutput.latest_version}}).then(()=>null,e=>e);
  assert.match(String(invalid?.message??invalid),/PROMPT_PROVIDER_OUTPUT_SCHEMA_INVALID/);
  assert.equal((await live.harness.command('turns',{tenant:live.tenant,resume:started.sessionId,after:-1})).pendingAction.id,pending.id);

  const continued=await live.harness.command('continue',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live',actionMode:'console'},resume:started.sessionId,pendingId:pending.id,output:[actualOutput]});
  const turn=continued.turns[0];assert.equal(turn.failure,undefined,JSON.stringify(turn));
  assert.ok(turn.turnOutput.conversationalText.length>0);
  assert.ok(turn.modelCalls.some((call:any)=>call.provider==='cloudflare-ai-gateway/google-ai-studio'&&call.status==='SUCCESS'));
  assert.ok(turn.modelCalls.some((call:any)=>call.template?.name==='Runtime_Status'&&call.template.version==='published-1'));
  const modelInput=JSON.stringify(turn.modelCalls.map((call:any)=>call.request));
  assert.doesNotMatch(modelInput,/console|stub|mock|simulation/i);

  const persisted=await independentSession(live,started.sessionId);
  assert.deepEqual(persisted.dependencyOutputs[pending.outputKey],[actualOutput]);
  assert.equal(persisted.working,null);
  assert.ok(persisted.trace.at(-1).modelCalls.some((call:any)=>call.template?.name==='Runtime_Status'));
  console.log('Real Worker/D1 session paused at an imported prompt provider, rejected invalid output, resumed with independently queried D1 data, and generated through Cloudflare AI Gateway without mode labels in model input. '+live.out);
} finally {await live.harness.close();}
