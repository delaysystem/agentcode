#!/usr/bin/env node
// Wrangler's supported host starts workerd. This process contains no simulator logic.
import { unstable_dev } from 'wrangler';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const project=fileURLToPath(new URL('.',import.meta.url));
const common={ip:'127.0.0.1',port:0,inspectorPort:0,local:true,logLevel:'error',experimental:{disableExperimentalWarning:true,showInteractiveDevSession:false,watch:false}};
const workers=[];
const scope=randomUUID().slice(0,8),celName='agentcode-cel-'+scope;
async function close(){for(const worker of workers.reverse())await worker.stop();process.exit(0);}
process.on('SIGTERM',close);process.on('SIGINT',close);
try {
  workers.push(await unstable_dev(resolve(project,'../n-cel/src/index.ts'),{...common,name:celName,config:resolve(project,'../n-cel/wrangler.jsonc'),persist:false}));
  workers.push(await unstable_dev(resolve(project,'cli/worker.ts'),{...common,local:process.env.AGENTCODE_HOSTED_AI==="true"?undefined:true,name:'agentcode-simulator-'+scope,services:[{binding:'CEL',service:celName,entrypoint:'CelRpcService'},...JSON.parse(process.env.AGENTCODE_SERVICES??'[]')],config:resolve(project,'wrangler.simulator.jsonc'),env:process.env.AGENTCODE_HOSTED_AI==="true" ? "hosted" : undefined,accountId:process.env.CLOUDFLARE_ACCOUNT_ID,persist:true,persistTo:process.env.AGENTCODE_PERSIST_PATH,vars:{SIMULATION_LOCAL:'true',HARNESS_SECRET:process.env.AGENTCODE_HARNESS_SECRET,CEL_ENGINE_VERSION:process.env.AGENTCODE_CEL_VERSION,STATE_ENCRYPTION_KEY:process.env.AGENTCODE_STATE_KEY??'',CONNECTED_CONFIG:process.env.AGENTCODE_CONNECTION??'null',LIVE_CONNECTION_SECRET:process.env.AGENTCODE_CONNECTION_SECRET??''}}));
  const worker=workers[1];process.stdout.write('AGENTCODE_READY '+JSON.stringify({address:worker.address,port:worker.port,name:'agentcode-simulator-'+scope})+'\n');
}catch(error){process.stderr.write(String(error)+'\n');await close();}
