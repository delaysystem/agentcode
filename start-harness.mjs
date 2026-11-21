#!/usr/bin/env node
// Wrangler's supported host starts workerd. This process contains no simulator logic.
import wrangler from 'wrangler';
const {unstable_dev,unstable_startWorker:startWorker}=wrangler;
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const project=fileURLToPath(new URL('.',import.meta.url));
const common={ip:'127.0.0.1',port:0,inspectorPort:0,local:true,logLevel:'error',experimental:{disableExperimentalWarning:true,showInteractiveDevSession:false,watch:false}};
const workers=[];
const scope=randomUUID().slice(0,8),celName='agentcode-cel-'+scope;
async function close(){for(const worker of workers.reverse())await worker.stop();process.exit(0);}
process.on('SIGTERM',close);process.on('SIGINT',close);
const extraServices=JSON.parse(process.env.AGENTCODE_SERVICES??'[]');
const frozenLocal=process.env.AGENTCODE_HOSTED_AI!=='true' && extraServices.length===0;
async function launch(script,options){
  if(!frozenLocal)return unstable_dev(script,options);
  const bindings=Object.fromEntries(Object.entries(options.vars??{}).map(([name,value])=>[name,{type:/KEY|SECRET/.test(name)?'secret_text':'plain_text',value}]));
  for(const service of options.services??[])bindings[service.binding]={type:'service',service:service.service,entrypoint:service.entrypoint};
  const worker=await startWorker({config:options.config,entrypoint:script,name:options.name,bindings,dev:{outboundService:request=>globalThis.fetch(request.url,request),remote:false,watch:false,liveReload:false,logLevel:'error',server:{hostname:'127.0.0.1',port:0},inspector:false,registry:join(process.env.AGENTCODE_PERSIST_PATH,'registry'),persist:options.persist===false?false:process.env.AGENTCODE_PERSIST_PATH}});
  const url=await worker.url;
  return {address:url.hostname,port:Number(url.port),stop:()=>worker.dispose()};
}
try {
  workers.push(await launch(resolve(project,'../n-cel/src/index.ts'),{...common,name:celName,config:resolve(project,'../n-cel/wrangler.jsonc'),persist:false}));
  workers.push(await launch(resolve(project,'cli/worker.ts'),{...common,local:process.env.AGENTCODE_HOSTED_AI==="true"?undefined:true,name:'agentcode-simulator-'+scope,services:[{binding:'CEL',service:celName,entrypoint:'CelRpcService'},...JSON.parse(process.env.AGENTCODE_SERVICES??'[]')],config:resolve(project,'wrangler.simulator.jsonc'),env:process.env.AGENTCODE_HOSTED_AI==="true" ? "hosted" : undefined,accountId:process.env.CLOUDFLARE_ACCOUNT_ID,persist:true,persistTo:process.env.AGENTCODE_PERSIST_PATH,vars:{...(process.env.CLOUDFLARE_AI_GATEWAY_ID?{CLOUDFLARE_AI_GATEWAY_ID:process.env.CLOUDFLARE_AI_GATEWAY_ID}:{}),...(process.env.GOOGLE_API_KEY?{GOOGLE_API_KEY:process.env.GOOGLE_API_KEY}:{}),...(process.env.CEREBRAS_API_KEY?{CEREBRAS_API_KEY:process.env.CEREBRAS_API_KEY}:{}),...(process.env.MISTRAL_API_KEY?{MISTRAL_API_KEY:process.env.MISTRAL_API_KEY}:{}),SIMULATION_LOCAL:'true',HARNESS_SECRET:process.env.AGENTCODE_HARNESS_SECRET,CEL_ENGINE_VERSION:process.env.AGENTCODE_CEL_VERSION,STATE_ENCRYPTION_KEY:process.env.AGENTCODE_STATE_KEY??'',CONNECTED_CONFIG:process.env.AGENTCODE_CONNECTION??'null',LIVE_CONNECTION_SECRET:process.env.AGENTCODE_CONNECTION_SECRET??''}}));
  const worker=workers[1];process.stdout.write('AGENTCODE_READY '+JSON.stringify({address:worker.address,port:worker.port,name:'agentcode-simulator-'+scope})+'\n');
}catch(error){process.stderr.write(String(error)+'\n');await close();}
