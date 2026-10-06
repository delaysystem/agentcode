import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { read, write } from '../launcher.ts';
import { prepareLive, independentSession } from './live-prompts.ts';
const live=await prepareLive();await live.harness.close();
async function command(args:string[]) {
  const child=Bun.spawn(['bun',join(live.project,'launcher.ts'),...args],{cwd:live.project,stdout:'pipe',stderr:'pipe',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);assert.equal(code,0,stderr||stdout);
}
const source=await write(live.out,'source.txt',{});
await Bun.write(source,live.metadata[live.source]+`
trigger:
  observed:
    event: "runtime.requested"
    target: @workflows.status_report
    inputs: {"question": @event.payload.request}
`);
const actualSource=join(live.out,'live.agent');await Bun.write(actualSource,await Bun.file(source).text());
const policy=await write(live.out,'policy.json',live.policy),context=await write(live.out,'context.json',live.context),inputs=await write(live.out,'inputs.json',{question:'Report actual runtime status.'});
await command(['compile','--source',actualSource,'--metadata-root',live.root,'--policy',policy,'--out',join(live.out,'bundle')]);
const bundle=join(live.out,'bundle/bundle.json');
await command(['workflow','--bundle',bundle,'--workflow','status_report','--inputs',inputs,'--context',context,'--tenant',live.tenant,'--state-dir',live.state,'--out',join(live.out,'workflow')]);
const summary=await read(join(live.out,'workflow/conversation-summary.yaml'));assert.equal(summary.outcome,'COMPLETED');assert.equal(summary.executionMode,'local-live');
assert.equal((await independentSession(live,summary.sessionId)).variables.procedure_counter,1);
const event=await write(live.out,'event.json',{id:crypto.randomUUID(),type:'runtime.requested',occurredAt:new Date().toISOString(),payload:{request:'Report actual runtime status.'}});
await command(['event','--bundle',bundle,'--event',event,'--context',context,'--tenant',live.tenant,'--state-dir',live.state,'--out',join(live.out,'event')]);
const delivered=await read(join(live.out,'event/event-results.json'));assert.equal(delivered.matched,1);assert.equal(delivered.deliveries[0].turn.failure,undefined);
assert.equal((await independentSession(live,delivered.deliveries[0].sessionId)).variables.procedure_counter,1);
console.log('Real Bun CLI compile, workflow and event commands plus independent D1 verification passed. '+live.out);
