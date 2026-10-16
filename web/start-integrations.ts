// One real Wrangler runtime owns SolidUI and both RPC service entrypoints.
import { resolve } from 'node:path';

const root=resolve(import.meta.dir,'..');
const trust=resolve(root,'..','tubot-trust-layer');
const sfAuth=resolve(root,'..','tubot-sf-auth');
const data360=resolve(root,'..','tubot-sf-data360');
const args=process.argv.slice(2);
const prepared=args.includes('--prepared');
const forwarded=args.filter(arg=>arg!=='--prepared');
let state=resolve(root,'.wrangler/state');
for(let index=0;index<forwarded.length;index++){
  if(forwarded[index]==='--persist-to'){
    const value=forwarded[index+1];if(!value||value.startsWith('--'))throw new Error('PERSIST_PATH_REQUIRED');
    state=resolve(root,value);forwarded.splice(index,2);index--;
  }else if(forwarded[index].startsWith('--persist-to=')){
    const value=forwarded[index].slice('--persist-to='.length);if(!value)throw new Error('PERSIST_PATH_REQUIRED');
    state=resolve(root,value);forwarded.splice(index,1);index--;
  }
}
let child:ReturnType<typeof Bun.spawn>|undefined,stopping=false;
function terminate(signal:NodeJS.Signals='SIGTERM'){
  if(!child)return;
  try{if(process.platform==='win32')child.kill(signal);else process.kill(-child.pid,signal);}catch{/* Process already exited. */}
}
function stop(){stopping=true;terminate();}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
async function run(command:string[],cwd=root){
  if(stopping)throw new Error('DEV_INTERRUPTED');
  child=Bun.spawn(command,{cwd,stdin:'inherit',stdout:'inherit',stderr:'inherit',detached:process.platform!=='win32',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  const code=await child.exited;child=undefined;
  if(code!==0)throw new Error('DEV_PROCESS_FAILED_'+code);
}
try{
  if(!prepared){
    await run(['bun','run','web:corpora']);
    await run(['bun','run','web:build']);
    await run(['bun','x','--no-install','wrangler','d1','migrations','apply','agentcode-simulation','--local','--config','wrangler.web.jsonc','--persist-to',state]);
    // sf-auth shares its D1 with the panel in real envs; shim the panel-owned
    // tables its migrations expect, then apply (mirrors test/sf-agents-live.ts).
    const sfConfig=resolve(sfAuth,'wrangler.jsonc');
    const shim=['bun','x','--no-install','wrangler','d1','execute','DB','--local','--config',sfConfig,'--persist-to',state,'--command'];
    await run([...shim,'CREATE TABLE IF NOT EXISTS team(id TEXT PRIMARY KEY)'],sfAuth);
    await run([...shim,'CREATE TABLE IF NOT EXISTS oauth_token(id TEXT PRIMARY KEY)'],sfAuth);
    await run([...shim,'CREATE TABLE IF NOT EXISTS salesforce_auth_credential(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT NOT NULL, client_id TEXT NOT NULL, client_secret_cipher TEXT NOT NULL, client_secret_iv TEXT NOT NULL, integration_user_id TEXT NOT NULL, channel_secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id))'],sfAuth);
    await run(['bun','x','--no-install','wrangler','d1','migrations','apply','DB','--local','--config',sfConfig,'--persist-to',state],sfAuth);
    // Migration 0008 drops the legacy credential table by design (production
    // reads tenant scope from panel tables in the shared DB). Recreate it as
    // the dev-only ownership registry blob hydration checks locally.
    await run([...shim,'CREATE TABLE IF NOT EXISTS salesforce_auth_credential(team_id TEXT NOT NULL, org_id TEXT NOT NULL, channel_id TEXT NOT NULL, instance_url TEXT NOT NULL, client_id TEXT NOT NULL, client_secret_cipher TEXT NOT NULL, client_secret_iv TEXT NOT NULL, integration_user_id TEXT NOT NULL, channel_secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, org_id, channel_id))'],sfAuth);
  }
  // Trust Layer owns the sole custom build command; run it from its project.
  // Wrangler resolves assets, modules and .dev.vars against each absolute config.
  // Pin the launcher's own Wrangler: resolving by cwd would pick the Trust
  // project's older CLI, whose workerd rejects this stack's compatibility date.
  // Run it under Node, not Bun: multiworker proxy control messages use an
  // in-process http://dummy fetch that only Node's dispatcher intercepts.
  // Under Bun the proxy never learns its routes and every request hangs.
  const wranglerCli=resolve(root,'node_modules','wrangler','bin','wrangler.js');
  await run(['node',wranglerCli,'dev',
    '--config',resolve(root,'wrangler.web.jsonc'),
    '--config',resolve(root,'..','tubot-laya','wrangler.jsonc'),
    '--config',resolve(trust,'wrangler.jsonc'),
    '--config',resolve(sfAuth,'wrangler.jsonc'),
    '--config',resolve(data360,'wrangler.jsonc'),
    '--persist-to',state,...forwarded],trust);
}catch(error){if(!stopping){console.error((error as Error).message);process.exitCode=1;}}
finally{terminate();process.off('SIGINT',stop);process.off('SIGTERM',stop);}
