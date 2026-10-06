// Terminal/file transport only. Compilation, CEL, reasoning, storage, replay and
// verification execute inside Workers. No Bun HTTP or database APIs are used.
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { parseEnv } from 'node:util';
import YAML from 'yaml';

const project=fileURLToPath(new URL('.',import.meta.url)),root=resolve(project,'..');
const secret=Buffer.from(randomBytes(32)).toString('hex');
export async function read(path:string) {const text=await readFile(path,'utf8');return path.endsWith('.json')?JSON.parse(text):YAML.parse(text,{uniqueKeys:true,maxAliasCount:0});}
export async function write(dir:string,name:string,value:any) {await mkdir(dir,{recursive:true,mode:0o700});const path=join(dir,name);await writeFile(path,name.endsWith('.yaml')?YAML.stringify(value):JSON.stringify(value,null,2)+'\n',{mode:0o600});return path;}
async function walk(root:string):Promise<string[]> {const result:string[]=[];for(const e of await readdir(root,{withFileTypes:true})){if(['node_modules','.git','.wrangler','.agentcode-tests'].includes(e.name))continue;const path=join(root,e.name);if(e.isDirectory())result.push(...await walk(path));else if(e.isFile())result.push(path);}return result.sort();}
export async function metadataFiles(metadataRoot:string,source:string) {
  const paths=(await walk(metadataRoot)).filter(p=>/\.(agent|xml|json|legacyagent|genAiPlugin|genAiFunction|botVersion|genAiPlannerBundle|genAiPromptTemplate|plugin)$/.test(p));
  const metadata=Object.fromEntries(await Promise.all(paths.map(async p=>[p,await readFile(p,'utf8')])));
  metadata[source]??=await readFile(source,'utf8');return metadata;
}
export async function loadSettings() {
  let settings:Record<string,string>={};
  try {settings=Object.fromEntries(Object.entries(parseEnv(await readFile(join(project,'.dev.vars'),'utf8'))).filter((entry):entry is [string,string]=>typeof entry[1]==='string'));}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  for(const name of ['AGENTCODE_STATE_KEY','CLOUDFLARE_ACCOUNT_ID'])if(settings[name]!==undefined)process.env[name]=settings[name];
  return settings;
}
export class Harness {
  private child:ReturnType<typeof spawn>|null=null;
  private endpoint='';
  private workerName='';
  get url(){return this.endpoint;}
  get name(){return this.workerName;}
  async start(stateDir:string,options:{hosted?:boolean;connection?:any;connectionSecret?:string;services?:{binding:string;service:string}[]}={}) {
    stateDir=resolve(stateDir);await mkdir(stateDir,{recursive:true,mode:0o700});
    // Wrangler creates the local SQLite database and applies the supplied schema.
    const migration=await new Promise<number|null>((done,reject)=>{
      const child=spawn('bun',['run',join(project,'node_modules/.bin/wrangler'),'d1','migrations','apply','agentcode-simulation','--local','--persist-to',stateDir,'--config',join(project,'wrangler.simulator.jsonc')],{cwd:project,stdio:['ignore','pipe','pipe'],env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
      let output='',errors='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors+=d);child.on('error',reject);child.on('exit',code=>{if(code)reject(new Error('LOCAL_D1_INIT_FAILED:'+errors.slice(-1000)));else done(code);});
    });
    const wasm=await readFile(join(root,'n-cel/src/cel_engine.wasm'));
    const version='n-cel-wasm:'+createHash('sha256').update(wasm).digest('hex');
    try {
      this.child=spawn('bun',['run','simulator:harness'],{cwd:project,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe'],env:{...process.env,WRANGLER_SEND_METRICS:'false',AGENTCODE_HOSTED_AI:String(options.hosted===true),AGENTCODE_PERSIST_PATH:stateDir,AGENTCODE_HARNESS_SECRET:secret,AGENTCODE_CEL_VERSION:version,AGENTCODE_CONNECTION:JSON.stringify(options.connection??null),AGENTCODE_CONNECTION_SECRET:options.connectionSecret??process.env.AGENTCODE_CONNECTION_SECRET??'',AGENTCODE_SERVICES:JSON.stringify(options.services??[])}});
      const child=this.child;
      await new Promise<void>((done,reject)=>{
        let logs='',errors='';const timeout=setTimeout(()=>reject(new Error('WRANGLER_START_TIMEOUT:'+errors.slice(-500))),45000);
        child.stdout!.on('data',data=>{logs+=data;const match=logs.match(/AGENTCODE_READY (.+)\n/);if(match){const ready=JSON.parse(match[1]);this.endpoint='http://127.0.0.1:'+ready.port;this.workerName=ready.name;clearTimeout(timeout);done();}});
        child.stderr!.on('data',data=>errors+=data);child.on('error',reject);child.on('exit',()=>{clearTimeout(timeout);reject(new Error('WRANGLER_EXITED:'+errors.slice(-1000)));});
      });
      return this;
    } catch(e) {await this.close();throw e;}
  }
  async command(name:string,input:any):Promise<any> {
    const response=await fetch(this.endpoint+'/'+name,{method:'POST',headers:{'Content-Type':'application/json','X-Harness-Secret':secret},body:JSON.stringify(input),signal:AbortSignal.timeout(240000)});
    const result=await response.json() as any;
    if(!response.ok)throw new Error(result.error??'WORKER_COMMAND_FAILED');return result;
  }
  async close() {if(this.child){const child=this.child;await new Promise<void>(done=>{child.once('exit',()=>done());child.kill('SIGTERM');setTimeout(()=>{child.kill('SIGKILL');done();},5000).unref();});this.child=null;}}
}
async function main() {
  // Read launcher settings from the same local file Wrangler uses for bindings.
  // Local file values take precedence, matching Wrangler's binding resolution.
  const localSettings=await loadSettings();
  const argv=process.argv.slice(2).filter(a=>a!=='--'),command=argv.shift();const args:Record<string,string>={};
  while(argv.length){const name=argv.shift()!;if(!name.startsWith('--')||!argv.length)throw new Error('EXPECTED_NAMED_ARGUMENT');args[name.slice(2)]=argv.shift()!;}
  const required=(name:string)=>{if(!args[name])throw new Error('MISSING --'+name);return args[name];};
  if(!command||command==='help') {console.log('Commands: compile, run, action, workflow, event, cron, serve, replay, corpus, validate-trace, compare-traces, erase-subject. See agentcode/README.simulator.md for exact arguments.');return;}
  const out=resolve(required('out')),stateDir=resolve(args['state-dir']??join(out,'local-state'));
  const runBundle=['run','action','workflow','event','cron','serve'].includes(command)?await read(required('bundle')):undefined;
  const replayFixture=command==='replay'?await read(required('fixture')):undefined;
  const hosted=(runBundle??replayFixture?.bundle)?.policy?.provider?.kind==='workers-ai';
  let serving:any,connectionSecret:string|undefined;
  if(command==='serve') {
    const secretName=required('secret-env');connectionSecret=localSettings[secretName]??process.env[secretName];
    if(!connectionSecret || connectionSecret.length<32)throw new Error('LIVE_CREDENTIAL_REQUIRED');
    serving={target:required('connection-target'),tenant:required('tenant'),bundle:runBundle,context:await read(required('context')),entry:{kind:'workflow',target:required('workflow')}};
  }
  const harness=await new Harness().start(stateDir,{hosted,connection:serving,connectionSecret});
  let bundle:any,tenant:string|undefined,sessionId:string|undefined;
  const inputAbort=new AbortController();
  let interrupted=false;const abort=()=>{interrupted=true;inputAbort.abort();};process.on('SIGINT',abort);process.on('SIGTERM',abort);
  try {
    if(command==='compile'||command==='corpus') {
      const metadataRoot=resolve(required('metadata-root'));
      const paths=(await walk(metadataRoot)).filter(p=>/\.(agent|xml|json|legacyagent|genAiPlugin|genAiFunction|botVersion|genAiPlannerBundle|genAiPromptTemplate|plugin)$/.test(p));
      const metadata=Object.fromEntries(await Promise.all(paths.map(async p=>[p,await readFile(p,'utf8')])));
      const policy=args.policy?await read(args.policy):undefined;
      if(command==='compile') {
        const source=resolve(required('source'));metadata[source]??=await readFile(source,'utf8');
        const result=await harness.command(command,{source,metadataRoot,metadata,policy,policyPath:args.policy?resolve(args.policy):null});
        await write(out,'diagnostics.json',result.diagnostics);await write(out,'loss-report.json',result.lossReport);
        if(!result.bundle)throw new Error('COMPILATION_REJECTED: see '+join(out,'diagnostics.json'));
        console.log(await write(out,'bundle.json',result.bundle));
      } else {
        const sources=paths.filter(p=>p.endsWith('.agent')||p.endsWith('.legacyagent')||/genAiPlannerBundle.*\.xml$|botVersion.*\.xml$/.test(p));
        const result=await harness.command('corpus',{metadataRoot,metadata,sources,policy});console.log(await write(out,'corpus-report.json',result));
      }
    } else if(command==='serve') {
      const duration=Number(args['duration-ms']??60000);if(!Number.isInteger(duration)||duration<1||duration>3600000)throw new Error('INVALID_DURATION');
      console.log('Connected endpoint: '+harness.url+'/invoke');console.log('Service binding: '+harness.name);
      const deadline=Date.now()+duration;while(!interrupted && Date.now()<deadline)await new Promise(r=>setTimeout(r,Math.min(1000,deadline-Date.now())));
    } else if(command==='event'||command==='cron') {
      bundle=runBundle;tenant=required('tenant');const context=await read(required('context'));
      const duration=command==='event'?1:Number(args['duration-ms']??60000);if(!Number.isInteger(duration)||duration<1||duration>3600000)throw new Error('INVALID_DURATION');
      const deadline=Date.now()+duration;let lastMinute=-1;
      do {
        const minute=Math.floor(Date.now()/60000);
        if(command==='event'||minute!==lastMinute){
          const result=await harness.command(command,{bundle,tenant,context,...(args.trigger?{trigger:args.trigger}:{}),...(command==='event'?{event:await read(required('event'))}:{inputs:args.inputs?await read(args.inputs):{}})});
          console.log(await write(out,command==='event'?'event-results.json':'cron-'+minute+'.json',result));
          if(result.deliveries.some((d:any)=>d.turn.failure))process.exitCode=1;lastMinute=minute;
        }
        if(command==='event')break;
        if(Date.now()<deadline)await new Promise(r=>setTimeout(r,Math.min(1000,deadline-Date.now())));
      } while(!interrupted && Date.now()<deadline);
    } else if(['run','action','workflow'].includes(command)) {
      if(!/^[0-9a-f]{64}$/i.test(process.env.AGENTCODE_STATE_KEY??''))throw new Error('AGENTCODE_STATE_KEY_REQUIRED_32_BYTE_HEX');
      bundle=runBundle;tenant=required('tenant');const context=await read(required('context'));
      if(bundle.policy.executionMode==='local-live' && args.actions)throw new Error('LIVE_FIXTURES_FORBIDDEN');
      const actions=bundle.policy.executionMode==='local-live'?{mode:'local-live'}:await read(required('actions'));
      const reasoning=args.reasoning?await read(args.reasoning):context.reasoning??{};
      let result=await harness.command('run',{bundle,tenant,context,actions,reasoning,resume:args.resume,messages:[]});sessionId=result.sessionId;
      // Resume must survive failed user turns; only a failed session-init refuses to continue.
      if(result.summary.outcome==='FAILED'&&(!args.resume||result.summary.conversation[0]?.failure))throw new Error('SESSION_INIT_FAILED');
      const send=async(message:any)=>{
        for(let retry=0;retry<100;retry++) {
          try {result=await harness.command('run',{bundle,tenant,context,actions,reasoning,resume:sessionId,messages:[message]});sessionId=result.sessionId;break;}
          catch(e){if((e as Error).message!=='SESSION_BUSY'||retry===99)throw e;await new Promise(r=>setTimeout(r,100));}
        }
        const turn=result.turns.at(-1);console.log(turn.turnOutput.conversationalText??'[no outbound message]');
      };
      if(command==='action'||command==='workflow')await send({id:args['event-id']??crypto.randomUUID(),text:args.text??'Execute '+required(command),entry:{kind:command,target:required(command),inputs:args.inputs?await read(args.inputs):{}}});
      else if(args.messages)for(const message of await read(args.messages)){if(interrupted || result.summary.sessionStatus==='ENDED')break;await send(typeof message==='string'?{id:crypto.randomUUID(),text:message}:message);}
      else {
        const terminal=createInterface({input:process.stdin,output:process.stdout});
        try {while(!interrupted && result.summary.sessionStatus!=='ENDED'){const text=await terminal.question('You: ',{signal:inputAbort.signal});if(text==='/exit')break;await send({id:crypto.randomUUID(),text, ...(text==='/handoff'?{control:'handoff'}:{})});}}
        finally {terminal.close();}
      }
      if(interrupted)result.summary.outcome='INTERRUPTED';
      if(result.summary.outcome==='FAILED')process.exitCode=1;
      if(result.ledger)await write(out,'audit-ledger.yaml',result.ledger);
      console.log('Session: '+sessionId);console.log(await write(out,'conversation-summary.yaml',result.summary));
    } else if(command==='replay') {
      const result=await harness.command('replay',{fixture:replayFixture});await write(out,'validation.json',result.validation);if(result.ledger)await write(out,'audit-ledger.yaml',result.ledger);console.log(await write(out,'conversation-summary.yaml',result.summary));if(result.summary.outcome==='FAILED' || result.validation && !result.validation.valid)process.exitCode=1;
    } else if(command==='erase-subject'){console.log(await write(out,'erasure-result.json',await harness.command(command,{tenant:required('tenant'),subject:required('subject')})));
    } else if(command==='validate-trace') {
      const result=await harness.command(command,{ledger:await read(required('trace'))});console.log(await write(out,'validation.json',result));if(!result.valid)process.exitCode=1;
    } else if(command==='compare-traces') {
      const result=await harness.command(command,{actual:await read(required('actual')),expected:await read(required('expected'))});console.log(await write(out,'comparison.json',result));if(!result.equal)process.exitCode=1;
    } else throw new Error('UNKNOWN_COMMAND');
  } catch(e) {
    if(sessionId && tenant && bundle) {const result=await harness.command('export',{tenant,sessionId,bundle});result.summary.outcome=interrupted?'INTERRUPTED':'FAILED';result.summary.failure=(e as Error).message;console.log(await write(out,'conversation-summary.yaml',result.summary));}
    else if(command==='run'||command==='replay')console.log(await write(out,'conversation-summary.yaml',{summaryVersion:'1',executionMode:'simulated-mock',outcome:'FAILED',failure:(e as Error).message,conversation:[]}));
    throw e;
  } finally {await harness.close();process.off('SIGINT',abort);process.off('SIGTERM',abort);}
}
if(import.meta.main)main().catch(e=>{console.error((e as Error).message);process.exitCode=1;});
