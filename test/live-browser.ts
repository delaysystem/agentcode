import { strict as assert } from 'node:assert';
import { join } from 'node:path';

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
    await until("document.querySelectorAll('article.turn').length===2");
    assert.equal(await evaluate("document.querySelectorAll('.sectionbody').length"),0);
    await evaluate("document.querySelector('details.section > summary').click()");
    await until("document.querySelectorAll('.sectionbody').length===1");
    await evaluate("const input=document.querySelector('input[aria-label=Message]');input.value='Hello again, what can you help me with?';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('form.composer').requestSubmit();");
    await until("document.querySelectorAll('article.turn').length===3 && !document.querySelector('input[aria-label=Message]').disabled",180000);
    assert.equal(await evaluate("document.querySelectorAll('.sectionbody').length"),1,'Previously opened diagnostics retain their DOM identity.');
    assert.equal(await evaluate("document.querySelectorAll('article.turn .alert.bad').length"),0);
    // Exercise the consolidated diagnostics against the actual hosted turn.
    await evaluate("[...document.querySelectorAll('article.turn')[1].querySelectorAll('details.section > summary')].find(s=>s.firstElementChild?.textContent==='Model calls').click()");
    await until("document.querySelectorAll('article.turn')[1].querySelectorAll('.modelcall').length>0");
    await evaluate("[...document.querySelectorAll('article.turn')[1].querySelectorAll('.modelcall details.section > summary')].find(s=>s.firstElementChild?.textContent==='Full request JSON').click()");
    await until("[...document.querySelectorAll('article.turn')[1].querySelectorAll('details.section[open]')].some(d=>d.querySelector('summary')?.firstElementChild?.textContent==='Full request JSON' && d.querySelector('.jdetails'))");
    await evaluate("[...document.querySelectorAll('article.turn')[1].querySelectorAll('.modelcall details.section > summary')].find(s=>s.firstElementChild?.textContent==='Raw AI exchange').click()");
    await until("document.querySelectorAll('article.turn')[1].textContent.includes('Raw output returned:')");
    assert.ok(await evaluate("document.querySelectorAll('article.turn')[1].textContent.includes('Input given to the AI — conversation:')"));
    await evaluate("[...document.querySelector('article.turn').querySelectorAll('details.section > summary')].find(s=>s.firstElementChild?.textContent==='Init routing (CEL)').click()");
    await until("document.querySelector('article.turn .gates tbody tr')");
    assert.ok(await evaluate("document.querySelector('article.turn .gates tbody').textContent.includes('TRUE')"));
    const screenshot=await call('Page.captureScreenshot',{format:'png'},sessionId);await Bun.write(join(out,'browser.png'),Buffer.from(screenshot.data,'base64'));
    assert.deepEqual(errors,[]);
    await call('Target.closeTarget',{targetId:target.targetId});
    console.log('Real Chrome: reload, lazy diagnostics, stable turns, unified model exchanges and CEL tables passed.');
  } finally {socket?.close();try{process.kill(-chrome.pid,'SIGTERM');}catch{}await chrome.exited;}
}
