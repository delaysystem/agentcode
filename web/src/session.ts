import { createSignal, onCleanup, onMount } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { closeSession, continueSession as continueAction, createSession, getTurns, isTransportError, patchSession, sendMessage } from './api';
import type { CreateSessionInput, SessionSnapshot, SessionUpdate, TurnEntry, TurnsPage } from '../contracts';

type PendingMessage={id:string;text:string;retryOf?:string};

export function useSession() {
  const [session,setSession]=createSignal<SessionSnapshot|null>(null);
  const [entries,setEntries]=createStore<Record<string,TurnEntry>>({});
  const [order,setOrder]=createSignal<string[]>([]);
  const [input,setInput]=createSignal('');
  const [status,setStatus]=createSignal<'idle'|'starting'|'sending'|'recovering'|'continuing'|'settings'>('idle');
  const [error,setError]=createSignal(''),[notice,setNotice]=createSignal('');
  let generation=0;
  let retryAction:(()=>void)|null=null;
  const busy=()=>status()!=='idle' && status()!=='starting';
  const starting=()=>status()==='starting';
  const key=(id:string)=>'agentcode-pending:'+id;
  const apply=(data:SessionUpdate|TurnsPage)=>{
    if(session()?.id===data.id && session()!.revision>data.revision)return;
    setSession(data);
    const updates='turns' in data?data.turns:data.turn?[{turn:data.turn,thinking:data.thinking??[]}]:[];
    for(const entry of updates){const id=String(entry.turn.turnId);setEntries(id,reconcile(entry));}
    setOrder(Object.keys(entries).sort((a,b)=>Number(a)-Number(b)));
  };
  const run=async(kind:'starting'|'sending'|'recovering'|'continuing'|'settings',work:(seq:number)=>Promise<void>)=>{
    if(status()!=='idle')return false;
    const seq=++generation;retryAction=null;setStatus(kind);setError('');setNotice('');
    try {await work(seq);return seq===generation;}
    catch(e){if(seq===generation){setError(e instanceof Error?e.message:String(e));retryAction=()=>{void run(kind,work);};}return false;}
    finally {if(seq===generation)setStatus('idle');}
  };
  const retry=async<T,>(operation:()=>Promise<T>,seq:number):Promise<T>=>{
    for(let attempt=0;attempt<30;attempt++){
      if(seq!==generation)throw new Error('REQUEST_CANCELLED');
      try{return await operation();}
      catch(e){const message=e instanceof Error?e.message:String(e);if(!isTransportError(message)&&message!=='SESSION_BUSY')throw e;}
      setStatus('recovering');
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    throw new Error('TURN_UNCONFIRMED: retry safely with the same request ID.');
  };
  const start=(settings:CreateSessionInput)=>run('starting',async seq=>{
    const result=await createSession(settings);if(seq!==generation)return;
    setEntries(reconcile({}));apply(result);location.hash='#s='+result.id;
  });
  const send=()=>{
    let message:PendingMessage|null=null,sessionId='';
    return run('sending',async seq=>{
      const current=session();if(!current)return;
      if(current.pendingAction)throw new Error('SESSION_AWAITING_INPUT: complete the pending request to continue.');
      if(!message){
        const text=input().trim();if(!text)return;
        let pending:PendingMessage|null=null;
        try{pending=JSON.parse(sessionStorage.getItem(key(current.id))??'null');}catch{}
        message=pending?.text===text?pending:{id:crypto.randomUUID(),text};sessionId=current.id;
        sessionStorage.setItem(key(sessionId),JSON.stringify(message));
      }
      setInput(message.text);
      const result=await retry(()=>sendMessage(sessionId,message!),seq);if(seq!==generation)return;
      apply(result);setInput(result.turn?.failure?message.text:'');sessionStorage.removeItem(key(sessionId));
    });
  };
  const retryTurn=(text:string,turnMessageId:string)=>run('sending',async seq=>{
    const current=session();if(!current||!text.trim())return;
    let pending:PendingMessage|null=null;
    try{pending=JSON.parse(sessionStorage.getItem(key(current.id))??'null');}catch{}
    const message=pending?.text===text&&pending.retryOf===turnMessageId?pending:{id:crypto.randomUUID(),text,retryOf:turnMessageId};
    setInput(text);sessionStorage.setItem(key(current.id),JSON.stringify(message));
    const result=await retry(()=>sendMessage(current.id,message),seq);if(seq!==generation)return;
    apply(result);setInput(result.turn?.failure?text:'');sessionStorage.removeItem(key(current.id));
  });
  const continueSession=async()=>{
    const current=session();
    if(!current){retryAction=null;setError('');setNotice('Update the settings and try again.');return;}
    if(status()!=='idle')return;
    const seq=++generation;retryAction=null;setStatus('recovering');setNotice('');
    try{
      const result=await getTurns(current.id);if(seq!==generation)return;
      apply(result);sessionStorage.removeItem(key(current.id));setInput('');setError('');setNotice(result.pendingAction?'Session refreshed. Complete the pending action to continue.':'Session refreshed. Continue with a new message.');
    }catch(e){
      if(seq===generation){setError(e instanceof Error?e.message:String(e));retryAction=()=>{void continueSession();};}
    }finally{if(seq===generation)setStatus('idle');}
  };
  const continueAfterTurnFailure=()=>{
    const current=session();if(current)sessionStorage.removeItem(key(current.id));
    setInput('');setError('');setNotice('The session is still open. Send a new message to continue.');
  };
  const continueWithOutput=(outputs:unknown)=>run('continuing',async seq=>{
    const current=session();if(!current)return;
    const pending=current.pendingAction;if(!pending)return;
    const result=await retry(()=>continueAction(current.id,pending.id,outputs),seq);if(seq!==generation)return;
    const next=result.pendingAction,fields=next?.kind==='context'&&Array.isArray(next.arguments.fields)?next.arguments.fields.join(', '):'';
    apply(result);setNotice(next?(fields?'Waiting for prompt variables: '+fields+'.':'Waiting for output from '+(next.target??next.action)+'.'):'Output accepted and the agent continued.');
  });
  const flipExtraOutputKeys=(allowExtraOutputKeys:boolean)=>run('settings',async seq=>{
    const current=session();if(!current)return;
    const result=await retry(()=>patchSession(current.id,{allowExtraOutputKeys}),seq);if(seq===generation)apply(result);
  });
  const end=async()=>{
    const current=session();++generation;retryAction=null;
    try{if(current)await closeSession(current.id);}
    catch(e){setError(e instanceof Error?e.message:String(e));retryAction=()=>{void end();};setStatus('idle');return;}
    if(current)sessionStorage.removeItem(key(current.id));
    setSession(null);setEntries(reconcile({}));setOrder([]);setInput('');setError('');setNotice('');setStatus('idle');location.hash='';
  };
  const retryLast=()=>retryAction?.();
  onMount(async()=>{
    const id=location.hash.match(/^#s=([0-9a-f-]{36})$/i)?.[1];if(!id)return;
    await run('starting',async seq=>{
      const result=await getTurns(id);if(seq!==generation)return;apply(result);
      let pending:PendingMessage|null=null;try{pending=JSON.parse(sessionStorage.getItem(key(id))??'null');}catch{}
      if(pending){setInput(pending.text);const completed=await retry(()=>sendMessage(id,pending!),seq);if(seq===generation){apply(completed);setInput(completed.turn?.failure?pending.text:'');sessionStorage.removeItem(key(id));}}
      setNotice('Reattached to the saved session.');
    });
  });
  onCleanup(()=>{generation++;});
  return {session,turns:()=>order().map(id=>entries[id]),input,setInput,status,busy,starting,error,setError,notice,start,send,retryLast,retryTurn,continueSession,continueAfterTurnFailure,continueWithOutput,flipExtraOutputKeys,end};
}
