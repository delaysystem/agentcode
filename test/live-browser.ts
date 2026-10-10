import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { assertTrace } from './trace-check.ts';

export interface BrowserScenario { source:string; actionMode:'auto'|'console'|'live'; tenant:string; linked?:Record<string,unknown>; subject?:string; channel?:string; message?:string; requireStub?:boolean; stubRetryMessages?:string[] }
export interface BrowserConversation { source:string;tenant:string;sessionId:string;workerSession:string;turnId:number;stubCount:number }

const lightningTypes:Record<string,string>={lightning__textType:'string',lightning__richTextType:'string',lightning__recordIdType:'string',lightning__dateType:'string',lightning__dateTimeType:'string',lightning__booleanType:'boolean',lightning__numberType:'number',lightning__integerType:'integer',lightning__objectType:'object',lightning__listType:'array'};
function generatedValue(schema:any,name='value'):any {
  if(schema?.const!==undefined)return schema.const;
  if(Array.isArray(schema?.enum)&&schema.enum.length)return schema.enum[0];
  if(schema?.anyOf?.length)return generatedValue(schema.anyOf[0],name);
  if(schema?.oneOf?.length)return generatedValue(schema.oneOf[0],name);
  const declaredType=schema?.type??lightningTypes[schema?.['lightning:type']]??schema?.['lightning:type'],type=Array.isArray(declaredType)?declaredType[0]:declaredType;
  if(type==='object')return Object.fromEntries(Object.entries<any>(schema.properties??{}).map(([key,value])=>[key,generatedValue(value,key)]));
  if(type==='array')return Array.from({length:Math.max(0,schema.minItems??0)},()=>generatedValue(schema.items,name));
  if(type==='integer')return Math.ceil(schema.minimum??1);
  if(type==='number')return schema.minimum??1;
  if(type==='boolean')return true;
  if(typeof schema?.['lightning:type']==='string'&&schema['lightning:type'].startsWith('c__'))return {};
  if(type==='string') {
    if(schema.format==='date')return new Date().toISOString().slice(0,10);
    if(schema.format==='date-time')return new Date().toISOString();
    if(schema.format==='email')return 'agentcode@example.invalid';
    if(schema.format==='uri'||schema.format==='url')return 'https://example.invalid';
    return name.padEnd(Math.max(1,schema.minLength??1),'x').slice(0,Math.max(1,schema.maxLength??128));
  }
  return null;
}

function schemaAtPath(schema:any,path:string) {
  return path.split('.').reduce((current,key)=>current?.properties?.[key],schema);
}

// Start and chat through the shipped SolidJS page in real Chromium. Action
// results come from each paused action's declared output schema.
export async function verifySetupScenarios(base:string,out:string,scenarios:BrowserScenario[],targetSuccesses=scenarios.length,providedOutputs=true):Promise<BrowserConversation[]> {
  const chrome=Bun.spawn(['setsid','google-chrome','--headless=new','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+join(out,'chrome-setup'),'about:blank'],{stdout:'ignore',stderr:'pipe'});
  let socket:WebSocket|undefined;
  try {
    const reader=(chrome.stderr as ReadableStream<Uint8Array>).getReader();let logs='';
    const endpoint=await Promise.race([(async()=>{while(true){const {value,done}=await reader.read();if(done)throw Error('CHROME_EXITED');logs+=new TextDecoder().decode(value);const found=logs.match(/DevTools listening on (ws:\/\/\S+)/);if(found){(async()=>{while(!(await reader.read()).done){}})();return found[1];}}})(),new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('CHROME_START_TIMEOUT')),15000))]);
    socket=new WebSocket(endpoint);await new Promise<void>((resolve,reject)=>{socket!.onopen=()=>resolve();socket!.onerror=()=>reject(Error('CHROME_SOCKET_FAILED'));});
    let next=0;const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>(),errors:string[]=[];
    socket.onmessage=event=>{const message=JSON.parse(String(event.data));if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.text);if(message.id){const p=pending.get(message.id);pending.delete(message.id);if(message.error)p?.reject(Error(message.error.message));else p?.resolve(message.result);}};
    const call=(method:string,params:any={},sessionId?:string)=>new Promise<any>((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket!.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
    const target=await call('Target.createTarget',{url:base+'/'}),attached=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true}),sessionId=attached.sessionId;
    await call('Runtime.enable',{},sessionId);await call('Page.enable',{},sessionId);
    const evaluate=async(expression:string)=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(result.exceptionDetails)throw Error(result.exceptionDetails.text);return result.result.value;};
    const until=async(expression:string,timeout=180000)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await evaluate(expression);if(value)return value;await Bun.sleep(100);}throw Error('BROWSER_WAIT_TIMEOUT: '+expression);};
    const setValue=async(selector:string,value:string,event='input')=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('ELEMENT_NOT_FOUND:'+${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));return true})()`);
    const completed:BrowserConversation[]=[];
    for(const scenario of scenarios) {
      await until("document.querySelector('.setup select[aria-label=\\\"Agent source\\\"]')");
      await setValue('select[aria-label="Agent source"]',scenario.source,'change');
      await setValue('select[aria-label="Action mode"]',scenario.actionMode,'change');
      await setValue('input[aria-label="Tenant"]',scenario.tenant);
      if(scenario.subject)await setValue('input[aria-label="Subject"]',scenario.subject);
      if(scenario.channel)await setValue('input[aria-label="Channel"]',scenario.channel);
      const linkedCount=Object.keys(scenario.linked??{}).length;
      if(linkedCount)await until(`document.querySelectorAll('.linked-field').length>=${linkedCount}`);
      for(const [source,value] of Object.entries(scenario.linked??{})) {
        if(value===null)await evaluate(`(()=>{const row=[...document.querySelectorAll('.linked-field')].find(e=>e.dataset.linkedTo===${JSON.stringify(source)}),input=row?.querySelector('.linked-empty input');if(!input)throw Error('LINKED_FIELD_NOT_FOUND:'+${JSON.stringify(source)});input.checked=true;input.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
        else await evaluate(`(()=>{const row=[...document.querySelectorAll('.linked-field')].find(e=>e.dataset.linkedTo===${JSON.stringify(source)}),input=row?.querySelector('input[aria-label^="Linked value:"]');if(!input)throw Error('LINKED_FIELD_NOT_FOUND:'+${JSON.stringify(source)});input.value=${JSON.stringify(String(value))};input.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
      }
      await until("document.querySelector('.setup button.primary')&&!document.querySelector('.setup button.primary').disabled");
      await evaluate("document.querySelector('.setup button.primary').click()");
      const started=await until("document.querySelector('.shell')?'started':document.querySelector('.setup .alert.bad')?'failed:'+document.querySelector('.setup .alert.bad').textContent:''");
      if(started!=='started'){
        if(scenario.requireStub)throw Error(scenario.source+': required action-stub scenario could not start: '+started);
        console.log('Skipped source that cannot start in this policy: '+scenario.source+' — '+started);continue;
      }
      const id=await evaluate("location.hash.match(/^#s=([0-9a-f-]{36})$/i)?.[1]");assert.ok(id,'SolidJS did not retain its session URL');
      const snapshot=async()=>{const response=await fetch(base+'/api/sessions/'+id);const value=await response.json() as any;assert.equal(response.status,200,JSON.stringify(value));return value;};
      const resolvePending=async(initial:any,count:number)=>{
        let state=initial,stubCount=count;
        if(state.pendingAction&&!providedOutputs)throw Error("LIVE_DEPENDENCY_REQUIRED");
        for(let pause=0;state.pendingAction&&pause<8;pause++) {
          await until("document.querySelector('.actionform .btn.primary')");
          const request=state.pendingAction,output=generatedValue(request.outputSchema,'result');
          if(request.kind==='context') {
            const fields=Array.isArray(request.arguments?.fields)?request.arguments.fields:[];
            for(const field of fields) {
              const value=generatedValue(schemaAtPath(request.outputSchema,field),String(field).split('.').at(-1));
              await setValue(`input[aria-label=${JSON.stringify(String(field))}]`,typeof value==='string'?value:JSON.stringify(value));
            }
          } else {
            stubCount++;
            await setValue('textarea[aria-label="Action output JSON"]',JSON.stringify(output));
          }
          await evaluate("[...document.querySelectorAll('.actionform .btn.primary')].at(-1)?.click()");
          const previous=state.revision,previousTurnCount=state.turnCount,previousPending=request.id;
          state=await untilAfterPause(snapshot,()=>evaluate("document.querySelector('.actionform .alert.bad')?.textContent"),previous,previousPending,previousTurnCount,180000);
        }
        assert.equal(state.pendingAction,null,scenario.source+': action stubs exceeded the continuation limit');
        return {state,stubCount};
      };
      const initial=await snapshot();
      if(initial.pendingAction&&!providedOutputs){await evaluate("document.querySelector('.topactions .btn')?.click()");await until("document.querySelector('.setup')");continue;}
      let {state,stubCount}=await resolvePending(initial,0),turns:any,turn:any,message='';
      const latestTurn=async()=>{
        turns=await fetch(base+'/api/sessions/'+id+'/turns').then(r=>r.json());turn=turns.turns.at(-1)?.turn;
        assert.ok(turn,scenario.source+': no user turn persisted');
        assert.equal(turn.kind,'user-turn',scenario.source+': the browser only completed a startup turn');
        assert.equal(turn.clientInput,message,scenario.source+': the browser submitted a different user message');
      };
      const sendBrowserTurn=async(text:string)=>{
        message=text;await until("document.querySelector('input[aria-label=Message]')&&!document.querySelector('input[aria-label=Message]').disabled");
        const count=await evaluate("document.querySelectorAll('article.turn').length");
        await setValue('input[aria-label="Message"]',text);
        const composer=await evaluate("JSON.stringify({value:document.querySelector('input[aria-label=Message]')?.value,disabled:document.querySelector('input[aria-label=Message]')?.disabled,sendDisabled:document.querySelector('form.composer button[type=submit]')?.disabled})");
        assert.deepEqual(JSON.parse(composer),{value:text,disabled:false,sendDisabled:false},scenario.source+': SolidJS did not accept the message input');
        const deadline=Date.now()+180000;
        while(Date.now()<deadline) {
          if(await evaluate(`document.querySelectorAll('article.turn').length>${count}`))break;
          if(!await evaluate("document.querySelector('form.composer button[type=submit]')?.disabled"))await evaluate("document.querySelector('form.composer button[type=submit]').click()");
          await Bun.sleep(100);
        }
        assert.ok(await evaluate(`document.querySelectorAll('article.turn').length>${count}`),scenario.source+': SolidJS did not send the user message');
        state=await snapshot();({state,stubCount}=await resolvePending(state,stubCount));await latestTurn();
      };
      try {await sendBrowserTurn(scenario.message??'Hello. What can you help me with?');}
      catch(error){if(!providedOutputs&&(error as Error).message==='LIVE_DEPENDENCY_REQUIRED'){await evaluate("document.querySelector('.topactions .btn')?.click()");await until("document.querySelector('.setup')");continue;}throw error;}
      for(const retryMessage of scenario.stubRetryMessages??[]) {
        if(!scenario.requireStub||stubCount||turn.failure)break;
        await sendBrowserTurn(retryMessage);
      }
      if(turn.failure&&/^(?:GOOGLE_(?:HTTP_(?:429|5\d\d)|GENERATION_INCOMPLETE|RESPONSE_MISSING)|REASONING_(?:JSON_INVALID|SCHEMA_INVALID))/.test(turn.failure)) {
        console.log('Skipped agent after repeated hosted-provider failures: '+scenario.source+' — '+turn.failure);
        await evaluate("document.querySelector('.topactions .btn')?.click()");await until("document.querySelector('.setup')");continue;
      }
      if(scenario.requireStub)assert.ok(stubCount>0,scenario.source+': the hosted turn did not call an action requiring a generated result');
      assert.equal(turn.failure,undefined,scenario.source+': '+turn.failure);
      assert.ok((turn.modelCalls??[]).some((call:any)=>call.status==='SUCCESS'),scenario.source+': no successful hosted model call; browserError='+await evaluate("document.querySelector('.pagealert.alert.bad')?.textContent")+'; state='+JSON.stringify({turnCount:state.turnCount,revision:state.revision,pendingAction:state.pendingAction})+'; turn='+JSON.stringify({turnId:turn.turnId,kind:turn.kind,clientInput:turn.clientInput,failure:turn.failure,llmCallsThisTurn:turn.llmCallsThisTurn,calls:(turn.modelCalls??[]).map((call:any)=>({operation:call.operation,status:call.status,errorCode:call.errorCode,validation:call.validation})),reply:turn.turnOutput?.conversationalText}));
      assertTrace(turn);
      await verifyTracePanels(evaluate,until);
      completed.push({source:scenario.source,tenant:scenario.tenant,sessionId:id,workerSession:state.workerSession,turnId:turn.turnId,stubCount});
      await evaluate("document.querySelector('.topactions .btn')?.click()");
      await until("document.querySelector('.setup')");
      console.log('SolidJS live browser conversation '+completed.length+'/'+targetSuccesses+': '+scenario.source+(stubCount?' ('+stubCount+' generated action result'+(stubCount===1?'':'s')+')':''));
      if(completed.length>=targetSuccesses)break;
    }
    assert.equal(completed.length,targetSuccesses,'Only '+completed.length+' of '+targetSuccesses+' requested live browser conversations completed.');
    assert.equal(new Set(completed.map(conversation=>conversation.source)).size,targetSuccesses,'The browser corpus repeated an agent source.');
    if(providedOutputs)assert.ok(completed.some(conversation=>conversation.stubCount>0),'No generated action output was submitted in the live browser corpus.');
    assert.deepEqual(errors,[]);
    await call('Target.closeTarget',{targetId:target.targetId});
    return completed;
  } finally {socket?.close();try{process.kill(-chrome.pid,'SIGTERM');}catch{}await chrome.exited;}
}

async function untilSnapshot(snapshot:()=>Promise<any>,condition:(value:any)=>boolean,timeout:number) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){const value=await snapshot();if(condition(value))return value;await Bun.sleep(400);}
  throw Error('SESSION_STATE_WAIT_TIMEOUT');
}

async function untilAfterPause(snapshot:()=>Promise<any>,outputError:()=>Promise<string|undefined>,revision:number,pendingId:string,turnCount:number,timeout:number) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {
    const value=await snapshot();if(value.revision>revision&&(value.turnCount>turnCount||value.pendingAction&&value.pendingAction.id!==pendingId))return value;
    const error=await outputError();if(error)throw Error('GENERATED_OUTPUT_REJECTED:'+error);
    await Bun.sleep(400);
  }
  throw Error('CONTINUATION_WAIT_TIMEOUT');
}

async function verifyTracePanels(evaluate:(expression:string)=>Promise<any>,until:(expression:string,timeout?:number)=>Promise<any>) {
  const article="document.querySelectorAll('article.turn').item(document.querySelectorAll('article.turn').length-1)";
  const panel=article+".querySelector('.trace-detail')";
  assert.equal(await evaluate(article+".querySelectorAll('.trace-row').length"),0,'Closed traces must not mount their rows.');
  await evaluate(`[...${article}.querySelectorAll('summary')].find(s=>s.querySelector('.sectiontitle')?.textContent==='Execution trace').click()`);
  await until(article+".querySelectorAll('.trace-row').length>1");
  const count=await evaluate(article+".querySelectorAll('.trace-row').length");
  assert.ok(await evaluate(`[...${article}.querySelectorAll('.trace-row .trace-select')].some(button=>button.textContent.trim()==='Agent reasoning')`),'Agent steps must be visible by default.');
  assert.ok(await evaluate(`[...${article}.querySelectorAll('.trace-row .trace-select')].some(button=>button.textContent.trim()==='Model infer')`),'Children of Agent steps must be visible by default.');
  assert.equal(await evaluate(article+".querySelectorAll('[data-kind=\"model-attempt\"]').length"),0,'Non-Agent descendants must start collapsed.');
  await evaluate(article+".querySelector('.trace-toggle').click()");
  assert.equal(await evaluate(article+".querySelectorAll('.trace-row').length"),1,'Collapsing the root must hide its descendants.');
  await evaluate(article+".querySelector('.trace-toggle').click()");
  assert.equal(await evaluate(article+".querySelectorAll('.trace-row').length"),count);
  await evaluate(article+".querySelector('[data-kind=\"model\"] .trace-toggle').click()");
  await until(article+".querySelectorAll('[data-kind=\"model-attempt\"]').length>0");
  await evaluate(article+".querySelector('[data-kind=\"model-attempt\"] .trace-select').click()");
  assert.equal(await evaluate(panel+".querySelectorAll('details[open]').length"),0,'A newly selected step starts with hidden payloads.');
  await evaluate(`[...${panel}.querySelectorAll('summary')].find(s=>s.querySelector('.sectiontitle')?.textContent==='Input').click()`);
  await until(panel+".textContent.includes('Request sent to model')");
  await evaluate(`[...${panel}.querySelectorAll('summary')].find(s=>s.querySelector('.sectiontitle')?.textContent==='Output').click()`);
  await until(panel+".textContent.includes('Raw model response')");
  await evaluate(`[...${panel}.querySelectorAll('summary')].find(s=>s.querySelector('.sectiontitle')?.textContent==='Input').click()`);
  assert.equal(await evaluate(panel+".textContent.includes('Request sent to model')"),false);
  assert.equal(await evaluate(panel+".textContent.includes('Raw model response')"),true,'Output visibility must be independent of Input.');
}

// Actual Chromium over its native DevTools socket: no browser/API substitution.
export async function verifyBrowser(base:string,id:string,out:string) {
  const chrome=Bun.spawn(['setsid','google-chrome','--headless=new','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+join(out,'chrome'),'about:blank'],{stdout:'ignore',stderr:'pipe'});
  let socket:WebSocket|undefined;
  try {
    const reader=(chrome.stderr as ReadableStream<Uint8Array>).getReader();
    let logs='';
    const endpoint=await Promise.race([(async()=>{while(true){const {value,done}=await reader.read();if(done)throw Error('CHROME_EXITED');logs+=new TextDecoder().decode(value);const found=logs.match(/DevTools listening on (ws:\/\/\S+)/);if(found){(async()=>{while(!(await reader.read()).done){}})();return found[1];}}})(),new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('CHROME_START_TIMEOUT')),15000))]);
    socket=new WebSocket(endpoint);await new Promise<void>((resolve,reject)=>{socket!.onopen=()=>resolve();socket!.onerror=()=>reject(Error('CHROME_SOCKET_FAILED'));});
    let next=0;
    const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
    const errors:string[]=[];
    socket.onmessage=event=>{const message=JSON.parse(String(event.data));if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.text);if(message.id){const p=pending.get(message.id);pending.delete(message.id);if(message.error)p?.reject(Error(message.error.message));else p?.resolve(message.result);}};
    const call=(method:string,params:any={},sessionId?:string)=>new Promise<any>((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});socket!.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
    const target=await call('Target.createTarget',{url:base+'/#s='+id});
    const attached=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true});
    const sessionId=attached.sessionId;
    await call('Runtime.enable',{},sessionId);await call('Page.enable',{},sessionId);
    const evaluate=async(expression:string)=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(result.exceptionDetails)throw Error(result.exceptionDetails.text);return result.result.value;};
    const until=async(expression:string,timeout=30000)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await evaluate(expression))return;await Bun.sleep(100);}throw Error('BROWSER_WAIT_TIMEOUT: '+expression);};
    await until("document.querySelectorAll('article.turn').length>=2");
    const exposedFailures=await evaluate("[...document.querySelectorAll('article.turn')].filter(a=>a.querySelector('.turnhead .badge')?.textContent==='FAILED').map(a=>({latest:a===document.querySelectorAll('article.turn').item(document.querySelectorAll('article.turn').length-1),reply:a.querySelector('.bubble.agent p')?.textContent,visible:a.textContent,buttons:[...a.querySelectorAll('button')].map(b=>b.textContent.trim())}))");
    for(const failure of exposedFailures){assert.equal(failure.reply,"I couldn't complete that after automatic retries.");assert.match(failure.visible,/Final error: [A-Z0-9_]+/);assert.ok(!failure.buttons.some((label:string)=>/try again|retry/i.test(label)));if(failure.latest)assert.ok(failure.buttons.includes('Continue conversation'));}
    assert.equal(await evaluate("[...document.querySelectorAll('button')].some(button=>/try again|retry/i.test(button.textContent))"),false,'The browser must not offer manual retry controls.');
    assert.equal(await evaluate("document.querySelectorAll('.sectionbody').length"),0);
    await evaluate("document.querySelector('details.section > summary').click()");
    await until("document.querySelectorAll('.sectionbody').length===1");
    const turnCount=await evaluate("document.querySelectorAll('article.turn').length");
    await evaluate("const input=document.querySelector('input[aria-label=Message]');input.value='Hello again, what can you help me with?';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('form.composer').requestSubmit();");
    await until(`document.querySelectorAll('article.turn').length===${turnCount+1} && !document.querySelector('input[aria-label=Message]').disabled`,180000);
    assert.equal(await evaluate("document.querySelectorAll('.sectionbody').length"),1,'Previously opened diagnostics retain their DOM identity.');
    assert.equal(await evaluate("document.querySelectorAll('article.turn .alert.bad').length"),0);
    await verifyTracePanels(evaluate,until);
    await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false},sessionId);
    await evaluate("document.querySelector('article.turn:last-of-type .execution-trace').scrollIntoView({block:'center'})");
    const screenshot=await call('Page.captureScreenshot',{format:'png'},sessionId);await Bun.write(join(out,'browser.png'),Buffer.from(screenshot.data,'base64'));
    assert.deepEqual(errors,[]);
    await call('Target.closeTarget',{targetId:target.targetId});
    console.log('Real Chrome: reload, final errors, no retry controls, lazy diagnostics, stable turns, execution timelines and independently hideable inputs/outputs passed.');
  } finally {socket?.close();try{process.kill(-chrome.pid,'SIGTERM');}catch{}await chrome.exited;}
}
