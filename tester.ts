#!/usr/bin/env bun
// File and terminal transport. Parsing, execution and state stay in Workers.
import { access, readFile } from 'node:fs/promises';
import YAML from 'yaml';
import { resolve, dirname, join, basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Harness, read, write, loadSettings, metadataFiles } from './launcher.ts';
import type { ParseOptions } from './cli/compiler.ts';
import { GEMINI_3_5_FLASH_LITE_MODEL } from './cli/providers.ts';
import { validateTimeZone } from './cli/time-context.ts';

interface Setup {
  version:1;source:string;metadataRoot?:string;policy?:string|Record<string,any>;
  tenant:string;context:any;parse?:ParseOptions;messages?:any[];
  output?:string;stateDir?:string;actionMode?:'console'|'live'|'real';
}
const help=`Agent file tester
  bun agentcode/tester.ts <agent-file>                      Setup wizard + chat
  bun agentcode/tester.ts --setup profile.json              Reuse setup + chat
  bun agentcode/tester.ts --setup profile.json --messages conversation.json
  bun agentcode/tester.ts <agent-file> --non-interactive --tenant <tenant>
    --context context.json --policy policy.json --messages conversation.json

Options:
  --metadata-root <folder>   Metadata, templates and package discovery
  --out <folder>             Private setup, bundle, diagnostics and reports
  --state-dir <folder>       Persistent local D1 state (default: <out>/state)
  --variables <json-file>    Initial mutable variable values
  --user-data <json-file>    Authorized User/Organization prompt context
  --time-zone <IANA-zone>    Session timezone for today/tomorrow (default: local timezone)
  --runtime-profile <json>  Explicit Agentforce runtime rules and allowed languages
  --compare-prompt <file>   Compare generated Agentforce input with a JSON/YAML capture
  --parse-options <json>    sourcePreference, decodeBase64, warningsAsErrors
  --ui tui|plain            Terminal view (default: tui on a terminal)
  --setup-only              Save and compile without running a conversation
  --inspect                 Parse and save schemas without a policy or conversation
  --action-mode console|live|real Log mocked actions, require live execution (XML defaults to console), or execute real tool calls via 1action-searcher
  --non-interactive         Use supplied values without wizard questions
  --resume <session-id>     Resume the same tenant, subject and bundle

Chat commands: /help /state /status /workflow <name> <JSON> /action <name> <JSON> /save /exit
JSON: an array, or {"messages":[...]}; strings and user-role messages are accepted.
Live execution requires Wrangler login, AGENTCODE_STATE_KEY and GOOGLE_API_KEY (Gemini 3.5 Flash-Lite) in the environment or private .dev.vars. AI Gateway uses the authenticated remote AI binding and the default gateway; CLOUDFLARE_AI_GATEWAY_ID optionally selects an existing gateway.
`;
function argumentsFor(argv:string[]) {
  const args:Record<string,string|boolean>={},flags=new Set(['help','non-interactive','setup-only','inspect','verbose']);
  const known=new Set(['source','setup','messages','context','policy','metadata-root','out','state-dir','variables','user-data','parse-options','ui','resume','tenant','subject','channel','action-mode','time-zone','runtime-profile','compare-prompt',...flags]);
  for(let i=0;i<argv.length;i++) {
    const value=argv[i];if(value==='--')continue;
    if(value==='-h'){args.help=true;continue;}
    if(!value.startsWith('--')){if(args.source)throw new Error('ONLY_ONE_AGENT_FILE_ALLOWED');args.source=value;continue;}
    const name=value.slice(2);if(!known.has(name))throw new Error('UNKNOWN_OPTION: '+value);
    if(Object.hasOwn(args,name))throw new Error('DUPLICATE_OPTION: '+value);
    if(flags.has(name))args[name]=true;
    else {if(!argv[i+1]||argv[i+1].startsWith('--'))throw new Error('OPTION_VALUE_REQUIRED: '+value);args[name]=argv[++i];}
  }
  return args;
}
const text=(value:any)=>String(value??'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').replace(/\r/g,'');
/** Clamp a viewport over total wrapped lines: page rows visible, offset rows hidden from the end. */
export function scrollWindow(total:number,page:number,offset:number):{start:number,end:number,offset:number} {
  const size=Math.max(1,page);const max=Math.max(0,total-size);
  const clamped=Math.min(Math.max(0,offset),max);const end=total-clamped;
  return {start:Math.max(0,end-size),end,offset:clamped};
}
class Terminal {
  private lines:string[]=[];
  private rl=createInterface({input:process.stdin,output:process.stdout,terminal:process.stdin.isTTY});
  private controller=new AbortController();
  private offset=0;private wrappedTotal=0;private promptQuery:string|null=null;
  private scrollable=false;
  status='Setup';session='';
  constructor(private tui:boolean,private source:string) {
    this.scrollable=tui&&process.stdin.isTTY===true;
    if(this.scrollable)process.stdin.on('keypress',this.onKeypress);
  }
  cancel=()=>this.controller.abort();
  private onKeypress=(_chunk:any,key:any)=>{
    if(!key||(key.name!=='pageup'&&key.name!=='pagedown'))return;
    const page=Math.max(1,Math.max(8,process.stdout.rows??24)-7);
    const max=Math.max(0,this.wrappedTotal-page);
    this.offset=key.name==='pageup'?Math.min(max,this.offset+page):Math.max(0,this.offset-page);
    this.render();
  };
  print(value:any){if(this.tui){this.offset=0;this.lines.push(...text(value).split('\n'));this.render();}else console.log(text(value));}
  render(){
    if(!this.tui)return;
    const width=Math.max(20,process.stdout.columns??80),height=Math.max(8,process.stdout.rows??24);
    const wrapped=this.lines.flatMap(line=>line.length?Array.from({length:Math.ceil(line.length/width)},(_,i)=>line.slice(i*width,(i+1)*width)):['']);
    this.wrappedTotal=wrapped.length;
    const view=scrollWindow(wrapped.length,height-7,this.offset);this.offset=view.offset;
    const pos=wrapped.length>height-7?` · ${view.start+1}-${view.end}/${wrapped.length}`:'';
    const state=this.offset>0?`${this.offset} newer hidden`:'following';
    process.stdout.write('\x1b[2J\x1b[H'+text('Agent: '+basename(this.source)+' | '+this.status).slice(0,width)+'\n'+text('Session: '+(this.session||'not started')).slice(0,width)+'\n'+('/help /state /status /workflow /action /save /exit').slice(0,width)+'\n'+'─'.repeat(width)+'\n'+wrapped.slice(view.start,view.end).join('\n')+'\n'+text(state+(this.scrollable?' · PgUp/PgDn':'')+pos).slice(0,width)+'\n');
    if(this.promptQuery!==null)process.stdout.write(this.promptQuery+this.rl.line);
  }
  async ask(label:string,fallback?:string) {
    const query=text(label)+(fallback!==undefined?' ['+text(fallback)+']':'')+': ';
    this.promptQuery=query;
    try {
      const result=await this.rl.question(query,{signal:this.controller.signal});
      return result.trim()||fallback||'';
    } finally {this.promptQuery=null;}
  }
  async json(label:string,fallback:any) {
    while(true)try{return JSON.parse(await this.ask(label,JSON.stringify(fallback)));}catch(e){if(this.controller.signal.aborted)throw e;this.print('Enter valid JSON.');}
  }
  close(){process.stdin.removeListener('keypress',this.onKeypress);this.rl.close();if(this.tui)process.stdout.write('\x1b[0m\n');}
}
async function existing(path:string){try{await access(path);return true;}catch{return false;}}
async function promptCapture(path:string){
  if(path.endsWith('.json'))return read(path);
  const docs=YAML.parseAllDocuments(await readFile(path,'utf8'),{uniqueKeys:true});
  for(const doc of docs)if(doc.errors.length)throw new Error('AGENTFORCE_CAPTURE_INVALID');
  const [expected,...rest]=docs.map(d=>d.toJS({maxAliasCount:0}));
  if(rest.length)expected.functions=rest.flatMap(d=>Array.isArray(d)?d:[d]).map(d=>d.function??d);
  return expected;
}
function object(value:any,code:string){if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(code);return value;}
function conversation(value:any) {
  const messages=Array.isArray(value)?value:value?.messages;
  if(!Array.isArray(messages)||messages.length>200)throw new Error('CONVERSATION_REQUIRES_AT_MOST_200_MESSAGES');
  const ids=new Set<string>();
  return messages.map((message:any)=>{
    if(typeof message==='string')message={text:message};
    object(message,'MESSAGE_INVALID');
    if(message.role!==undefined && message.role!=='user')throw new Error('ONLY_USER_MESSAGES_ARE_EXECUTABLE');
    const result={...message,id:message.id??crypto.randomUUID(),text:message.text??message.content};
    delete result.role;delete result.content;
    if(typeof result.id!=='string'||!result.id||typeof result.text!=='string'||new TextEncoder().encode(result.text).length>16384)throw new Error('MESSAGE_ID_OR_TEXT_INVALID');
    if(ids.has(result.id))throw new Error('CONVERSATION_DUPLICATE_MESSAGE_ID');ids.add(result.id);return result;
  });
}
import { formatThinking } from './cli/thinking.ts';
export { formatThinking };
export async function main(argv=process.argv.slice(2)) {
  const args=argumentsFor(argv);if(args.help){console.log(help);return;}
  const value=(key:string)=>typeof args[key]==='string'?args[key] as string:undefined;
  const setupPath=value('setup')?resolve(value('setup')!):undefined,base=setupPath?dirname(setupPath):process.cwd();
  let setup:Setup=setupPath?await read(setupPath):{version:1,source:value('source')??'',tenant:value('tenant')??'',context:{}};
  if(setup.version!==1)throw new Error('SETUP_VERSION_UNSUPPORTED');
  if(value('source'))setup.source=resolve(value('source')!);
  const wizard=!args['inspect']&&!args['non-interactive']&&!setupPath;
  if(wizard&&!process.stdin.isTTY)throw new Error('WIZARD_REQUIRES_TERMINAL: use --setup or --non-interactive');
  const ui=value('ui')??(process.stdin.isTTY&&process.stdout.isTTY?'tui':'plain');
  if(!['tui','plain'].includes(ui)||ui==='tui'&&(!process.stdin.isTTY||!process.stdout.isTTY))throw new Error('TUI_REQUIRES_TERMINAL');
  const terminal=new Terminal(ui==='tui',setup.source),harness=new Harness();let started=false,bundle:any,result:any,interrupted=false;
  const abort=()=>{interrupted=true;terminal.cancel();};process.on('SIGINT',abort);process.on('SIGTERM',abort);
  let out=value('out')?resolve(value('out')!):resolve(base,setup.output??join(process.cwd(),'.agentcode-tests',basename(setup.source||'agent').split('.')[0]));
  const fullTurns:any[]=[];
  const save=async()=>{if(result){await write(out,'conversation-summary.yaml',result.summary);await write(out,'full-turns.json',fullTurns);await write(out,'result.json',{sessionId:result.sessionId,outcome:result.summary.outcome,sessionStatus:result.summary.sessionStatus,integrity:result.summary.integrity,turns:(result.summary.conversation??[]).map((t:any)=>({turnId:t.turnId,kind:t.kind,failure:t.failure??null,warnings:t.warnings??[]}))});}};
  try {
    if(wizard){terminal.print('Agent test setup — values are saved in private files.');setup.source=await terminal.ask('Agent file',setup.source);}
    if(!setup.source)throw new Error('AGENT_FILE_REQUIRED');setup.source=resolve(base,setup.source);await access(setup.source);
    setup.metadataRoot=value('metadata-root')?resolve(value('metadata-root')!):resolve(base,setup.metadataRoot??dirname(setup.source));
    if(wizard)setup.metadataRoot=resolve(await terminal.ask('Metadata root',setup.metadataRoot));
    if(value('parse-options'))setup.parse=JSON.parse(value('parse-options')!);
    setup.parse??={sourcePreference:'auto',decodeBase64:true,warningsAsErrors:false};
    if(wizard){
      const preference=await terminal.ask('Source preference (auto/requested)',setup.parse.sourcePreference??'auto');if(!['auto','requested'].includes(preference))throw new Error('SOURCE_PREFERENCE_INVALID');setup.parse.sourcePreference=preference as 'auto'|'requested';
      setup.parse.decodeBase64=await terminal.ask('Decode base64 source (yes/no)',setup.parse.decodeBase64===false?'no':'yes')==='yes';
      setup.parse.warningsAsErrors=await terminal.ask('Reject parser warnings (yes/no)',setup.parse.warningsAsErrors?'yes':'no')==='yes';
    }
    const settings=await loadSettings();
    if(!/^[a-f0-9]{64}$/i.test(process.env.AGENTCODE_STATE_KEY??''))throw new Error('AGENTCODE_STATE_KEY_REQUIRED_32_BYTE_HEX: configure private agentcode/.dev.vars or environment');
    const metadata=await metadataFiles(setup.metadataRoot,setup.source);
    let policyPath=value('policy')?resolve(value('policy')!):typeof setup.policy==='string'?resolve(base,setup.policy):undefined;
    const sibling=join(dirname(setup.source),'policy.json');if(!policyPath&&!setup.policy&&await existing(sibling))policyPath=sibling;
    if(wizard){const chosen=await terminal.ask('Policy file (blank for automatic local draft)',policyPath??'');policyPath=chosen?resolve(chosen):undefined;}
    let policy=policyPath?await read(policyPath):typeof setup.policy==='object'?structuredClone(setup.policy):undefined;
    let actionMode=value('action-mode')??setup.actionMode??(policy?policy.actionMode==='console'?'console':policy.actionMode==='real'?'real':'live':'auto');
    if(!['auto','console','live','real'].includes(actionMode))throw new Error('ACTION_MODE_INVALID');
    if(policy && (policy.executionMode!=='local-live'||!['workers-ai','google'].includes(policy.provider?.kind)||policy.synthetic!==(policy.actionMode==='console')))throw new Error('LIVE_POLICY_REQUIRED');
    if(policy && (actionMode==='console')!==(policy.actionMode==='console'))throw new Error('ACTION_MODE_POLICY_MISMATCH');
    if(policy && (actionMode==='real')!==(policy.actionMode==='real'))throw new Error('ACTION_MODE_POLICY_MISMATCH');
    const state=value('state-dir')?resolve(value('state-dir')!):resolve(base,setup.stateDir??join(out,'state'));setup.output=out;setup.stateDir=state;terminal.status='Parsing';terminal.render();
    await harness.start(state,{hosted:true,connectionSecret:settings.LIVE_CONNECTION_SECRET??process.env.LIVE_CONNECTION_SECRET});started=true;
    const description=await harness.command('describe-source',{source:setup.source,metadataRoot:setup.metadataRoot,metadata,policy,parseOptions:setup.parse,actionMode});
    await write(out,'source-description.json',description);
    if(!description.description)throw new Error('SOURCE_PARSE_REJECTED: see source-description.json');
    if(args['inspect']){terminal.print('Parsed '+basename(setup.source)+': '+Object.keys(description.description.actions).length+' actions.\nSchemas and diagnostics: '+join(out,'source-description.json'));if(description.diagnostics.some((d:any)=>d.severity==='error'))process.exitCode=1;return;}
    policy??=description.policy;
    if(!policy){
      const targets=Object.entries<any>(description.description.actions).filter(([,a])=>!a.target.startsWith('prompt://')).map(([id,a])=>id+' ('+a.target+')');
      throw new Error((description.policyError??'EXPLICIT_POLICY_REQUIRED')+'\nThis source requires an explicit execution policy. Pass --policy /path/policy.json or select it in the wizard.\nParsed schemas: '+join(out,'source-description.json')+'\nTo inspect without executing, rerun with --inspect.'+(targets.length?'\nLive Salesforce action targets; an explicit policy with actionMode "real" and a configured 1action-searcher binding is required to execute them:\n'+targets.join('\n'):''));
    }
    policy.budgets={...policy.budgets,phaseTimeoutMs:policy.budgets?.phaseTimeoutMs??180000};
    policy.provider={...policy.provider,kind:'google',model:GEMINI_3_5_FLASH_LITE_MODEL};
    terminal.print('Reasoning provider: Cloudflare AI Gateway / Google AI Studio | '+policy.provider.model);
    setup.actionMode=policy.actionMode==='console'?'console':policy.actionMode==='real'?'real':'live';
    if(value('runtime-profile'))policy.agentforceProfile=await read(resolve(value('runtime-profile')!));
    if(setup.actionMode==='console')terminal.print('Console action mode: real model reasoning; every action is mocked and logged. No action result data or external changes.');
    if(setup.actionMode==='real')terminal.print('Real action mode: real model reasoning; actions execute against Salesforce via 1action-searcher dispatch. Mutations are real.');
    terminal.print('Found '+Object.keys(description.description.variables).length+' variables, '+Object.keys(description.description.actions).length+' actions and '+description.description.workflows.length+' workflows.');
    if(value('tenant'))setup.tenant=value('tenant')!;
    if(wizard)setup.tenant=await terminal.ask('Tenant',setup.tenant);
    if(!setup.tenant||typeof setup.tenant!=='string')throw new Error('TENANT_REQUIRED');
    setup.context=object(value('context')?await read(resolve(value('context')!)):setup.context??{},'CONTEXT_OBJECT_REQUIRED');
    if(setup.context.mode!==undefined&&setup.context.mode!=='local-live')throw new Error('LIVE_CONTEXT_REQUIRED');setup.context.mode='local-live';
    if(value('subject'))setup.context.subject=value('subject');if(value('channel'))setup.context.channel=value('channel');
    if(wizard){setup.context.subject=await terminal.ask('Authenticated subject',setup.context.subject??'');setup.context.channel=await terminal.ask('Channel',setup.context.channel??'cli');}
    if(!setup.context.subject||!setup.context.channel)throw new Error('SUBJECT_AND_CHANNEL_REQUIRED');
    setup.context.timeZone=value('time-zone')??setup.context.timeZone??Intl.DateTimeFormat().resolvedOptions().timeZone;
    if(wizard)setup.context.timeZone=await terminal.ask('Session timezone (IANA)',setup.context.timeZone);
    setup.context.timeZone=validateTimeZone(setup.context.timeZone);
    setup.context.initialVariables=object(value('variables')?await read(resolve(value('variables')!)):setup.context.initialVariables??{},'INITIAL_VARIABLES_OBJECT_REQUIRED');
    setup.context.linked=object(setup.context.linked??{},'LINKED_VALUES_OBJECT_REQUIRED');
    setup.context.promptContext=object(value('user-data')?await read(resolve(value('user-data')!)):setup.context.promptContext??{},'USER_DATA_OBJECT_REQUIRED');
    if(wizard){
      for(const [name,v] of Object.entries<any>(policy.variables)) {
        if(v.kind==='linked'){const key=v.linkedTo??name;setup.context.linked[key]=await terminal.json('Linked '+name+' ('+v.type+')',setup.context.linked[key]??null);}
        else if(v.kind==='mutable'&&v.tier>=2&&name!=='message_counter')setup.context.initialVariables[name]=await terminal.json('Initial '+name+' ('+v.type+')',setup.context.initialVariables[name]??v.default);
      }
      setup.context.promptContext=object(await terminal.json('User/Organization merge data',setup.context.promptContext),'USER_DATA_OBJECT_REQUIRED');
    }
    for(const name of Object.keys(setup.context.initialVariables)){const v=policy.variables[name];if(!v||v.kind!=='mutable'||v.tier<2||name==='message_counter')throw new Error('INITIAL_VARIABLE_OVERRIDE_DENIED:'+name);}
    setup.policy=policy;
    await write(out,'setup.json',setup);await write(out,'policy.json',policy);await write(out,'context.json',setup.context);
    const compiled=await harness.command('compile',{source:setup.source,metadataRoot:setup.metadataRoot,metadata,policy,policyPath,parseOptions:setup.parse});
    await write(out,'diagnostics.json',compiled.diagnostics);await write(out,'loss-report.json',compiled.lossReport);
    if(!compiled.bundle)throw new Error('COMPILATION_REJECTED: see diagnostics.json');bundle=compiled.bundle;await write(out,'bundle.json',bundle);
    if(bundle.parsedSource.planner){
      const variables=Object.fromEntries(Object.entries<any>(policy.variables).map(([n,v])=>[n,v.kind==='linked'?setup.context.linked[v.linkedTo??n]:setup.context.initialVariables[n]??v.default]));
      const preview=await harness.command('prompt-preview',{bundle,timeZone:setup.context.timeZone,variables,...(value('compare-prompt')?{expected:await promptCapture(resolve(value('compare-prompt')!))}:{})});
      await write(out,'agentforce-input.json',preview.prompt);
      if(preview.comparison){await write(out,'prompt-comparison.json',preview.comparison);terminal.print('Agentforce prompt comparison: '+preview.comparison.differences.length+' differences. See prompt-comparison.json.');}
    }else if(value('compare-prompt'))throw new Error('LEGACY_AGENTFORCE_REQUIRED_FOR_COMPARISON');
    terminal.print('Compiled '+basename(bundle.source)+'. Setup: '+join(out,'setup.json'));
    if(args['setup-only'])return;
    let messages=value('messages')?conversation(await read(resolve(value('messages')!))):setup.messages?conversation(setup.messages):undefined;
    if(!messages&&!process.stdin.isTTY)throw new Error('CONVERSATION_REQUIRED: pass --messages');
    const request={bundle,tenant:setup.tenant,context:setup.context,actions:{mode:'local-live',...(setup.actionMode==='console'?{actionMode:'console'}:setup.actionMode==='real'?{actionMode:'real'}:{})}};
    result=await harness.command('run',{...request,resume:value('resume'),messages:[]});terminal.session=result.sessionId;
    if(result.initTurn){fullTurns.push(result.initTurn);for(const line of formatThinking(result.initTurn,bundle.policy,{verbose:args.verbose===true}))terminal.print(line);}
    if(result.summary.outcome==='FAILED')throw new Error('SESSION_INIT_FAILED');
    const send=async(message:any):Promise<void>=>{
      terminal.status='Running';terminal.print('You: '+message.text);
      result=await harness.command('run',{...request,resume:result.sessionId,messages:[message]});terminal.session=result.sessionId;
      const turn=result.turns.at(-1);terminal.status=turn.failure?'Failed':result.summary.sessionStatus==='ENDED'?'Ended':'Ready';
      fullTurns.push(turn);
      for(const line of formatThinking(turn,bundle.policy,{verbose:args.verbose===true}))terminal.print(line);
      terminal.print('Agent: '+(turn.turnOutput.conversationalText??'[no outbound message]'));
      if(turn.failure)terminal.print('Failure: '+turn.failure);
      if(turn.warnings?.length)terminal.print('Warnings: '+turn.warnings.join('; '));
      await save();
    };
    if(messages)for(const message of messages){if(interrupted||result.summary.sessionStatus==='ENDED')break;await send(message);}
    else {terminal.status='Ready';terminal.render();while(!interrupted&&result.summary.sessionStatus!=='ENDED'){
      const input=await terminal.ask('You');if(!input)continue;
      if(input==='/exit')break;
      if(input==='/help'){terminal.print('Enter a message. /state: variables; /status: session; /save: report; /exit: close.\n/workflow NAME {"input":"value"} or /action NAME {"input":"value"}\nWorkflows: '+Object.keys(bundle.nativeProgram?.workflows??{}).join(', ')+'\nActions: '+Object.keys(bundle.policy.actions).join(', '));continue;}
      if(input==='/state'){const current=await harness.command('inspect',{tenant:setup.tenant,sessionId:result.sessionId});terminal.print(JSON.stringify(current.state,null,2));continue;}
      if(input==='/status'){terminal.print('Session '+result.sessionId+' | '+result.summary.sessionStatus+' | '+result.summary.outcome);continue;}
      if(input==='/save'){await save();terminal.print('Saved '+join(out,'conversation-summary.yaml'));continue;}
      const invocation=input.match(/^\/(workflow|action)\s+(\S+)(?:\s+([\s\S]+))?$/);
      if(invocation){let inputs:any;try{inputs=object(JSON.parse(invocation[3]??'{}'),'INPUTS_OBJECT_REQUIRED');}catch{terminal.print('Inputs must be a JSON object.');continue;}await send({id:crypto.randomUUID(),text:'Run '+invocation[1]+' '+invocation[2],entry:{kind:invocation[1],target:invocation[2],inputs}});continue;}
      if(input.startsWith('/')){terminal.print('Unknown command. Use /help.');continue;}
      await send({id:crypto.randomUUID(),text:input});
    }}
    if(interrupted)result.summary.outcome='INTERRUPTED';await save();
    if(result.summary.outcome==='FAILED')process.exitCode=1;
    terminal.print('Session: '+result.sessionId+'\nReport: '+join(out,'conversation-summary.yaml')+'\nFull turns: '+join(out,'full-turns.json'));
  } catch(e) {
    if(interrupted){if(result){result.summary.outcome='INTERRUPTED';await save();}process.exitCode=130;return;}
    if(result){result.summary.outcome='FAILED';result.summary.failure=(e as Error).message;await save();}
    await write(out,'error.json',{error:(e as Error).message,sessionId:result?.sessionId??null});throw e;
  } finally {terminal.close();if(started)await harness.close();process.off('SIGINT',abort);process.off('SIGTERM',abort);}
}
if(import.meta.main)main().catch(e=>{console.error(text((e as Error).message));process.exitCode=1;});
