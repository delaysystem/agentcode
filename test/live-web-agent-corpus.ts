import { strict as assert } from 'node:assert';
import { mkdtemp, readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadSettings } from '../launcher.ts';
import { SOURCES } from '../web/corpora.gen.ts';
import { verifySetupScenarios, type BrowserScenario } from './live-browser.ts';
import { independentSession } from './live-prompts.ts';

await loadSettings();
const project=resolve(import.meta.dir,'..'),out=await mkdtemp(join(tmpdir(),'agentcode-web-corpus-')),state=join(out,'state');
const local=parseEnv(await readFile(join(project,'.dev.vars'),'utf8'));
for(const name of ['AGENTCODE_STATE_KEY','CLOUDFLARE_ACCOUNT_ID'])if(local[name]!==undefined)process.env[name]=local[name];
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
const orgAlias=process.env.AGENTCODE_SF_TARGET_ORG;
assert.ok(orgAlias&&/^[A-Za-z0-9._-]+$/.test(orgAlias),'Set AGENTCODE_SF_TARGET_ORG to a connected Salesforce CLI org alias.');
async function filteredCli(command:string) {
  const child=Bun.spawn(['bash','-o','pipefail','-c',command],{cwd:project,stdout:'pipe',stderr:'pipe'});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(code,0,stderr||stdout);return stdout.trim();
}
async function sfJson<T>(command:string):Promise<T> {
  const output=await filteredCli(command);return JSON.parse(output) as T;
}
async function recordFor(alias:string,object:string,fields:string[],where='') {
  assert.match(object,/^[A-Za-z][A-Za-z0-9_]*$/);assert.ok(fields.every(field=>/^[A-Za-z][A-Za-z0-9_]*$/.test(field)));
  const soql='SELECT '+[...new Set(['Id',...fields])].join(',')+' FROM '+object+(where?' WHERE '+where:'')+' LIMIT 1';
  return sfJson<Record<string,unknown>|null>(`sf data query --target-org ${quote(alias)} --query ${quote(soql)} --json | jq -c '.result.records[0] // null'`);
}
const org=await sfJson<{id:string}>(`sf org display --target-org ${quote(orgAlias)} --json | jq -c '{id:.result.id}'`);
assert.match(org.id,/^[A-Za-z0-9]{15,18}$/,'Salesforce CLI did not return a connected org ID.');

let child:ReturnType<typeof Bun.spawn>|undefined;
async function migrate() {
  const command=['bun','run',join(project,'node_modules/.bin/wrangler'),'d1','migrations','apply','agentcode-simulation','--local','--persist-to',state,'--config','wrangler.web.jsonc'];
  const process=Bun.spawn(command,{cwd:project,stdout:'pipe',stderr:'pipe'});
  const [stdout,stderr,code]=await Promise.all([new Response(process.stdout).text(),new Response(process.stderr).text(),process.exited]);
  assert.equal(code,0,stderr||stdout);
}
async function startWorker() {
  child=Bun.spawn(['setsid','bun','run','web','--persist-to',state,'--port','0','--inspector-port','0'],{cwd:project,stdout:'pipe',stderr:'pipe',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  let logs='';const errors=new Response(child.stderr).text(),reader=(child.stdout as ReadableStream<Uint8Array>).getReader();
  return Promise.race([(async()=>{while(true){const {value,done}=await reader.read();if(done)throw Error('WEB_EXITED: '+await errors);logs+=new TextDecoder().decode(value);const found=logs.match(/Ready on (http:\/\/[^\s\u001b]+)/);if(found){(async()=>{while(!(await reader.read()).done){}})();return found[1];}}})(),new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('WEB_START_TIMEOUT')),45000).unref())]);
}
async function stopWorker() {
  if(!child)return;try{process.kill(-child.pid,'SIGTERM');}catch{}const timer=setTimeout(()=>{try{process.kill(-child!.pid,'SIGKILL');}catch{}},5000);await child.exited;clearTimeout(timer);child=undefined;
}
async function api(base:string,path:string) {
  const response=await fetch(base+path,{signal:AbortSignal.timeout(180000)}),value=await response.json() as any;
  assert.equal(response.status,200,JSON.stringify(value));return value;
}
const definitions=new Map(SOURCES.map(source=>[source.id,source]));
const actionModeFor=(id:string):BrowserScenario['actionMode']=>{
  const source=definitions.get(id);
  if(source?.policy)return source.policy.actionMode==='console'?'console':'auto';
  return 'console';
};
function linkedPath(value:string) {
  const path=value.replace(/^@/,'').split('.');
  assert.equal(path.length,2,'Unsupported linked source path in live corpus test: '+value);
  return {object:path[0],field:path[1]};
}
async function realLinkedValues(alias:string,fields:{linkedTo:string}[]) {
  const paths=fields.map(field=>({binding:field.linkedTo,...linkedPath(field.linkedTo)}));
  const anchor=paths.find(path=>path.field==='Id');assert.ok(anchor,'Linked source has no live record identity binding.');
  const primaryFields=paths.filter(path=>path.object===anchor.object).map(path=>path.field);
  const primary=await recordFor(alias,anchor.object,primaryFields);
  assert.ok(primary,'No real '+anchor.object+' record exists in the connected org.');
  const records:Record<string,Record<string,unknown>>={[anchor.object]:primary};
  for(const object of new Set(paths.map(path=>path.object))) {
    if(object===anchor.object)continue;
    const lookup=primaryFields.find(field=>field.toLowerCase()===object.toLowerCase()+'id');
    const id=lookup?primary[lookup]:undefined;
    assert.equal(typeof id,'string','No real relationship ID is available for linked source '+object);
    assert.match(id as string,/^[A-Za-z0-9]{15,18}$/,'Salesforce returned an invalid related record ID.');
    const selected=paths.filter(path=>path.object===object).map(path=>path.field);
    const record=await recordFor(alias,object,selected,"Id='"+(id as string)+"'");
    assert.ok(record,'No real '+object+' record matches the connected session.');records[object]=record;
  }
  return Object.fromEntries(paths.map(path=>[path.binding,records[path.object][path.field]??null]));
}

try {
  await migrate();const base=await startWorker();
  const sourceIds=(await api(base,'/api/sources')).sources as string[],scenarios:BrowserScenario[]=[];
  const linkedAgent=sourceIds.find(source=>source.includes('/retrieved-agent-definitions/')&&source.endsWith('/CoolAgent_v1_definition.agent'));
  assert.ok(linkedAgent,'The retrieved CoolAgent source is not in the web corpus.');
  const linkedSetup=await api(base,'/api/source-setup?source='+encodeURIComponent(linkedAgent)+'&actionMode=console');
  assert.ok(linkedSetup.linkedVariables.length,'The linked Salesforce source did not describe its context bindings.');
  assert.equal(linkedSetup.policyError,null,linkedSetup.policyError);
  const linked=await realLinkedValues(orgAlias,linkedSetup.linkedVariables);
  const missing=linkedSetup.linkedVariables.find((field:any)=>!field.hasDefault);assert.ok(missing,'The linked source did not expose a required binding.');
  const subjectBinding=linkedSetup.linkedVariables.find((field:any)=>field.linkedTo.replace(/^@/,'').endsWith('.MessagingEndUserId'))?.linkedTo;
  const channelBinding=linkedSetup.linkedVariables.find((field:any)=>field.linkedTo.replace(/^@/,'').endsWith('.ChannelType'))?.linkedTo;
  const actualSubject=subjectBinding?linked[subjectBinding]:undefined,actualChannel=channelBinding?linked[channelBinding]:undefined;
  assert.equal(typeof actualSubject,'string','The connected MessagingSession has no end-user identity.');
  assert.equal(typeof actualChannel,'string','The connected MessagingSession has no channel value.');
  const reproduced=await fetch(base+'/api/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:linkedAgent,tenant:org.id,subject:actualSubject,channel:actualChannel,timeZone:'UTC',actionMode:'console',mockWait:true})});
  const reproBody=await reproduced.json() as any;assert.equal(reproduced.status,400,JSON.stringify(reproBody));assert.equal(reproBody.error,'LINKED_BINDING_OR_DEFAULT_INVALID:'+missing.name);
  console.log('Reproduced missing linked binding from the parsed source: '+reproBody.error);
  const weatherAgent=sourceIds.find(source=>source.includes('/retrieved-agent-definitions/')&&source.endsWith('/Coral_Cloud_Employee_Agent.genAiPlannerBundle'));
  if(weatherAgent&&weatherAgent!==linkedAgent) {
    try {
      const setup=await api(base,'/api/source-setup?source='+encodeURIComponent(weatherAgent)+'&actionMode=console');
      if(!setup.policyError) {
        const weatherLinked=setup.linkedVariables.length?await realLinkedValues(orgAlias,setup.linkedVariables):{};
        const date=new Date(Date.now()+86400000).toISOString().slice(0,10);
        scenarios.push({source:weatherAgent,actionMode:'console',tenant:org.id,subject:actualSubject as string,channel:actualChannel as string,linked:weatherLinked,message:'Please check the weather at the resort for '+date+'.',requireStub:true,stubRetryMessages:['Please use the Check Weather action to check the resort forecast for '+date+'.','Use the resort weather action to check weather at the resort for '+date+'.']});
      }
    } catch {}
  }
  scenarios.push({source:linkedAgent,actionMode:'console',tenant:org.id,subject:actualSubject as string,channel:actualChannel as string,linked,message:'Hello. How can you help me today?'});

  for(const source of sourceIds) {
    if(source===linkedAgent)continue;
    if(!source.endsWith('.agent')&&!source.endsWith('.genAiPlannerBundle'))continue;
    const actionMode=actionModeFor(source);let setup:any;
    try{setup=await api(base,'/api/source-setup?source='+encodeURIComponent(source)+'&actionMode='+actionMode);}catch{continue;}
    const definition=definitions.get(source);
    if(setup.linkedVariables.length||!definition?.policy&&setup.policyError)continue;
    if(definition?.policy&&(definition.policy.executionMode!=='local-live'||!['workers-ai','google'].includes(definition.policy.provider?.kind)||definition.policy.synthetic!==(definition.policy.actionMode==='console')))continue;
    scenarios.push({source,actionMode,tenant:org.id+':browser-'+crypto.randomUUID(),message:'Please help me with a simple request and tell me what you can do.'});
  }
  assert.ok(scenarios.length>=20,'Only '+scenarios.length+' eligible agent files have no required linked context in this corpus.');
  console.log('Starting 20 distinct agent files through the SolidJS browser with live Google calls; linked regression uses live Salesforce context from '+orgAlias+'.');
  const conversations=await verifySetupScenarios(base,out,scenarios,20);
  assert.equal(conversations.length,20);
  assert.equal(new Set(conversations.map(conversation=>conversation.source)).size,20,'The browser corpus did not cover 20 distinct agent files.');
  assert.ok(conversations.reduce((count,conversation)=>count+conversation.stubCount,0)>0,'No generated action result was exercised in the real browser.');
  for(const conversation of conversations) {
    const persisted=await independentSession({project,state,tenant:conversation.tenant} as any,conversation.workerSession);
    assert.ok(persisted.trace.length>=2,conversation.source+': conversation was not persisted to D1');
    assert.ok(persisted.trace.some((turn:any)=>turn.turnId===conversation.turnId),conversation.source+': completed browser turn is absent from D1');
  }
  console.log('20 SolidJS conversations and the linked-binding reproduction passed; independently verified encrypted D1 state. '+out);
} finally {await stopWorker();}
