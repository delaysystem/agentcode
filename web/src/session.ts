import { createSignal, onCleanup, onMount } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { closeSession, continueSession as continueAction, createSession, getTurns, patchSession, sendMessage } from './api';
import type { CreateSessionInput, SessionSnapshot, SessionUpdate, TurnEntry, TurnsPage } from '../contracts';

type PendingMessage={id:string;text:string};

export function useSession() {
  const [session,setSession]=createSignal<SessionSnapshot|null>(null);
  const [entries,setEntries]=createStore<Record<string,TurnEntry>>({});
  const [order,setOrder]=createSignal<string[]>([]);
  const [input,setInput]=createSignal('');
  const [status,setStatus]=createSignal<'idle'|'starting'|'sending'|'refreshing'|'continuing'|'settings'>('idle');
  const [error,setError]=createSignal(''),[notice,setNotice]=createSignal('');
  let generation=0;
  const busy=()=>status()!=='idle' && status()!=='starting';
  const starting=()=>status()==='starting';
  const key=(id:string)=>'agentcode-pending:'+id;
  const pendingFor=(id:string):PendingMessage|null=>{try{const value=JSON.parse(sessionStorage.getItem(key(id))??'null');return typeof value?.id==='string'&&typeof value?.text==='string'?{id:value.id,text:value.text}:null;}catch{return null;}};
  const apply=(data:SessionUpdate|TurnsPage)=>{
    if(session()?.id===data.id && session()!.revision>data.revision)return;
    setSession(data);
    const updates='turns' in data?data.turns:data.turn?[{turn:data.turn,thinking:data.thinking??[]}]:[];
    for(const entry of updates){const id=String(entry.turn.turnId);setEntries(id,reconcile(entry));}
    setOrder(Object.keys(entries).sort((a,b)=>Number(a)-Number(b)));
  };
  const run=async(kind:'starting'|'sending'|'refreshing'|'continuing'|'settings',work:(seq:number)=>Promise<void>)=>{
    if(status()!=='idle')return false;
    const seq=++generation;setStatus(kind);setError('');setNotice('');
    try {await work(seq);return seq===generation;}
    catch(e){if(seq===generation)setError(e instanceof Error?e.message:String(e));return false;}
    finally {if(seq===generation)setStatus('idle');}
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
        const pending=pendingFor(current.id);
        message=pending?.text===text?pending:{id:crypto.randomUUID(),text};sessionId=current.id;
        sessionStorage.setItem(key(sessionId),JSON.stringify(message));
      }
      setInput(message.text);
      const result=await sendMessage(sessionId,message!);if(seq!==generation)return;
      apply(result);setInput(result.turn?.failure?message.text:'');sessionStorage.removeItem(key(sessionId));
    });
  };
  const continueSession=async()=>{
    const current=session();
    if(!current){setError('');setNotice('Update the settings and start a session.');return;}
    if(status()!=='idle')return;
    const seq=++generation;setStatus('refreshing');setNotice('');
    try{
      const result=await getTurns(current.id);if(seq!==generation)return;
      apply(result);sessionStorage.removeItem(key(current.id));setInput('');setError('');setNotice(result.pendingAction?'Session refreshed. Complete the pending action to continue.':'Session refreshed. Continue with a new message.');
    }catch(e){
      if(seq===generation)setError(e instanceof Error?e.message:String(e));
    }finally{if(seq===generation)setStatus('idle');}
  };
  const continueAfterTurnFailure=()=>{
    const current=session();if(current)sessionStorage.removeItem(key(current.id));
    setInput('');setError('');setNotice('The session is still open. Send a new message to continue.');
  };
  const continueWithOutput=(outputs:unknown)=>run('continuing',async seq=>{
    const current=session();if(!current)return;
    const pending=current.pendingAction;if(!pending)return;
    const result=await continueAction(current.id,pending.id,outputs);if(seq!==generation)return;
    const next=result.pendingAction,fields=next?.kind==='context'&&Array.isArray(next.arguments.fields)?next.arguments.fields.join(', '):'';
    apply(result);setNotice(next?(fields?'Waiting for prompt variables: '+fields+'.':'Waiting for output from '+(next.target??next.action)+'.'):'Output accepted and the agent continued.');
  });
  const flipExtraOutputKeys=(allowExtraOutputKeys:boolean)=>run('settings',async seq=>{
    const current=session();if(!current)return;
    const result=await patchSession(current.id,{allowExtraOutputKeys});if(seq===generation)apply(result);
  });
  const end=async()=>{
    const current=session();++generation;
    try{if(current)await closeSession(current.id);}
    catch(e){setError(e instanceof Error?e.message:String(e));setStatus('idle');return;}
    if(current)sessionStorage.removeItem(key(current.id));
    setSession(null);setEntries(reconcile({}));setOrder([]);setInput('');setError('');setNotice('');setStatus('idle');location.hash='';
  };
  onMount(async()=>{
    const id=location.hash.match(/^#s=([0-9a-f-]{36})$/i)?.[1];if(!id)return;
    await run('starting',async seq=>{
      const result=await getTurns(id);if(seq!==generation)return;apply(result);
      const pending=pendingFor(id);
      if(pending){setInput(pending.text);const completed=await sendMessage(id,pending);if(seq===generation){apply(completed);setInput(completed.turn?.failure?pending.text:'');sessionStorage.removeItem(key(id));}}
      setNotice('Reattached to the saved session.');
    });
  });
  onCleanup(()=>{generation++;});
  return {session,turns:()=>order().map(id=>entries[id]),input,setInput,status,busy,starting,error,setError,notice,start,send,continueSession,continueAfterTurnFailure,continueWithOutput,flipExtraOutputKeys,end};
}
