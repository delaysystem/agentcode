// Own real processes and one isolated D1 directory for the whole live run.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const root=fileURLToPath(new URL('..',import.meta.url));
const state=await mkdtemp(join(tmpdir(),'agentcode-curl-'));
const env={...process.env,AGENTCODE_TEST_STATE:state,WRANGLER_SEND_METRICS:'false'};
let active:ReturnType<typeof Bun.spawn>|undefined,interrupted=false;
const stop=()=>{interrupted=true;active?.kill('SIGTERM');};
process.on('SIGINT',stop);process.on('SIGTERM',stop);
// Print only known diagnostic codes, never arbitrary Worker config/model payloads.
const codes=new Set<string>();
function diagnose(line:string){
  for(const code of ['EPERM','EACCES','EADDRINUSE','ENOTFOUND','ECONNREFUSED','FailedToOpenSocket','The service was stopped','The service is no longer running'])
    if(line.includes(code))codes.add(code);
}
async function consume(stream:ReadableStream<Uint8Array>,onLine:(line:string)=>void){
  const reader=stream.getReader(),decoder=new TextDecoder();let pending='';
  while(true){const item=await reader.read();if(item.done)break;pending+=decoder.decode(item.value,{stream:true});
    while(pending.includes('\n')){const end=pending.indexOf('\n');onLine(pending.slice(0,end));pending=pending.slice(end+1);}
    if(pending.length>65536)pending=pending.slice(-65536);
  }
  if(pending)onLine(pending);
}
async function phase(name:string,args:string[],ready?:(line:string)=>void){
  if(interrupted)throw new Error('LIVE_RUN_INTERRUPTED');
  codes.clear();console.log('LIVE: '+name);
  const child=Bun.spawn(args,{cwd:root,env,stdout:'pipe',stderr:'pipe'});active=child;
  const onLine=(line:string)=>{diagnose(line);ready?.(line);};
  const streams=[consume(child.stdout,onLine),consume(child.stderr,onLine)];
  const timer=setTimeout(()=>child.kill('SIGTERM'),180000);
  if(ready)return {child,streams,timer};
  try{
    const code=await child.exited;await Promise.all(streams);
    if(code!==0)throw new Error(name+'_FAILED exit='+code+' '+[...codes].join(','));
  }finally{clearTimeout(timer);}
}
try{
  // Exercise an actual socket before builds; no simulated readiness or fallback.
  await new Promise<void>((resolve,reject)=>{
    const socket=createServer();
    socket.once('error',()=>reject(new Error('LIVE_SOCKET_BIND_FAILED: this environment cannot listen on 127.0.0.1')));
    socket.listen(0,'127.0.0.1',()=>socket.close(error=>error?reject(error):resolve()));
  });
  await phase('BUILD_CORPORA',['bun','run','web:corpora']);
  await phase('BUILD_UI',['bun','run','web:build']);
  await phase('MIGRATE_D1',['bun','x','--no-install','wrangler','d1','migrations','apply','agentcode-simulation','--local','--persist-to',state,'--config','wrangler.web.jsonc']);
  let address:string|undefined;
  const server=(await phase('START_WORKERS',['bun','web/start-integrations.ts','--prepared','--port','0','--persist-to',state],line=>{
    // Remote-binding auxiliaries print their own Ready lines; the dev server
    // is the last non-auxiliary one. Keep overwriting so we land on it.
    const clean=line.replace(/\x1b\[[0-9;]*m/g,'');
    if(clean.includes('remote-bindings'))return;
    const match=clean.match(/Ready on (http:\/\/[^\s]+)/);if(match)address=match[1];
  }))!;
  try{
    const deadline=Date.now()+180000;
    while(!address){
      if(server.child.exitCode!==null)throw new Error('START_WORKERS_FAILED exit='+server.child.exitCode+' '+[...codes].join(','));
      if(interrupted||Date.now()>deadline)throw new Error('START_WORKERS_TIMEOUT');
      await Bun.sleep(100);
    }
    clearTimeout(server.timer);
    console.log('LIVE: CURL_ASSERTIONS');
    const test=Bun.spawn(['bun','test/live-integrations.ts'],{cwd:root,env:{...env,AGENTCODE_BASE_URL:address},stdout:'inherit',stderr:'inherit'});active=test;
    const timeout=setTimeout(()=>test.kill('SIGTERM'),15*60000);
    try{process.exitCode=await test.exited||0;}finally{clearTimeout(timeout);}
    if(server.child.exitCode!==null)throw new Error('WORKERS_EXITED_DURING_TEST');
  }finally{
    clearTimeout(server.timer);server.child.kill('SIGTERM');await server.child.exited;await Promise.all(server.streams);
  }
}catch(error){console.error((error as Error).message);process.exitCode=1;}
finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);await rm(state,{recursive:true,force:true});}
