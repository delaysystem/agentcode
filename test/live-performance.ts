import { prepareLive, independentSession } from './live-prompts.ts';
import { strict as assert } from 'node:assert';
const live=await prepareLive();
const results:any[]=[];
try {
  const compiled=await live.harness.command('compile',{source:live.source,metadataRoot:live.root,metadata:live.metadata,policy:live.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  let resume:string|undefined;
  let transportRetries=0;
  for(let i=0;i<30;i++) {
    const kind=i%3===0?'conversation':i%3===1?'action':'workflow';
    const message={id:crypto.randomUUID(),text:kind==='conversation'?'Tell me what you can help me with.':'Report the current runtime database status.',...(kind==='action'?{entry:{kind:'action',target:'Status',inputs:{}}}:kind==='workflow'?{entry:{kind:'workflow',target:'status_report',inputs:{question:'Report the current runtime database status.'}}}:{})};
    const started=performance.now();
    const invoke=()=>live.harness.command('run',{bundle:compiled.bundle,tenant:live.tenant,context:live.context,actions:{mode:'local-live'},resume,messages:[message],...(!process.argv.includes('--full')?{responseMode:'turn'}:{})});
    let result:any;
    for(let attempt=0;attempt<3;attempt++){try{result=await invoke();break;}catch(error){if(!resume || attempt===2 || !/HARNESS_HTTP_50[234]_NON_JSON|SESSION_BUSY/.test((error as Error).message))throw error;transportRetries++;await Bun.sleep(500);}}
    const turn=result.turns.at(-1);assert.equal(turn.failure,undefined,JSON.stringify({kind,failure:turn.failure}));
    resume=result.sessionId;
    results.push({kind,durationMs:performance.now()-started,workerMs:turn.durationMs,modelMs:(turn.modelCalls??[]).reduce((n:number,c:any)=>n+(c.durationMs??0),0),modelCalls:turn.llmCallsThisTurn,responseBytes:Buffer.byteLength(JSON.stringify(result))});
    console.log(JSON.stringify({completed:i+1,...results.at(-1)}));
  }
  const persisted=await independentSession(live,resume!);assert.equal(persisted.variables.message_counter,30);assert.equal(persisted.variables.procedure_counter,10);
  const sorted=results.map(r=>r.durationMs).sort((a,b)=>a-b);
  const summary={medianMs:sorted[14],p95Ms:sorted[28],results,transportRetries,evidence:live.out};
  const output=process.argv.find(a=>a.startsWith('--out='))?.slice(6)??live.out+'/performance.json';
  await Bun.write(output,JSON.stringify(summary,null,2));
  console.log(JSON.stringify({medianMs:summary.medianMs,p95Ms:summary.p95Ms,evidence:live.out}));
} finally {await live.harness.close();}
