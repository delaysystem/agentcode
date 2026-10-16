import type { IntegrationSettings } from '../../cli/integration-settings';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { closeSession, continueSession as continueAction, createSession, getTurns, isTransportError, patchSession, sendMessage } from './api';
import type { CreateSessionInput, SessionSnapshot, SessionUpdate, TurnEntry, TurnsPage } from '../contracts';

export function useSession() {
  const [session,setSession]=createSignal<SessionSnapshot|null>(null);
  const [entries,setEntries]=createStore<Record<string,TurnEntry>>({});
  const [order,setOrder]=createSignal<string[]>([]);
  const [input,setInput]=createSignal('');
  const [status,setStatus]=createSignal<'idle'|'starting'|'sending'|'refreshing'|'continuing'|'settings'>('idle');
  const [error,setError]=createSignal(''),[notice,setNotice]=createSignal('');
  const [errorDetails,setErrorDetails]=createSignal<Record<string,unknown>|null>(null);
  const capture=(e:unknown)=>{setError(e instanceof Error?e.message:String(e));const d=(e as Error & {details?:unknown}).details;setErrorDetails(d&&typeof d==='object'?(d as Record<string,unknown>):null);};
  let generation=0;
  const busy=()=>status()!=='idle' && status()!=='starting';
  const starting=()=>status()==='starting';
  const apply=(data:SessionUpdate|TurnsPage)=>{
    if(session()?.id===data.id && session()!.revision>data.revision)return;
    setSession(data);
    const updates='turns' in data?data.turns:data.turn?[{turn:data.turn}]:[];
    for(const entry of updates){const id=String(entry.turn.turnId);setEntries(id,reconcile(entry));}
    setOrder(Object.keys(entries).sort((a,b)=>Number(a)-Number(b)));
  };
  const run=async(kind:'starting'|'sending'|'refreshing'|'continuing'|'settings',work:(seq:number)=>Promise<void>)=>{
    if(status()!=='idle')return false;
    const seq=++generation;setStatus(kind);setError('');setErrorDetails(null);setNotice('');
    try {await work(seq);return seq===generation;}
    catch(e){if(seq===generation)capture(e);return false;}
    finally {if(seq===generation)setStatus('idle');}
  };
  const start=(settings:CreateSessionInput)=>run('starting',async seq=>{
    const result=await createSession(settings);if(seq!==generation)return;
    setEntries(reconcile({}));apply(result);location.hash='#s='+result.id;
  });
  const send=()=>{
    return run('sending',async seq=>{
      const current=session();if(!current)return;
      if(current.pendingAction)throw new Error('SESSION_AWAITING_INPUT: complete the pending request to continue.');
      const text=input().trim();if(!text)return;
      try {
        const result=await sendMessage(current.id,{id:crypto.randomUUID(),text});if(seq!==generation)return;
        apply(result);setInput(result.turn?.failure?text:'');
      } catch(e) {
        const message=e instanceof Error?e.message:String(e);
        if(!isTransportError(message))throw e;
        try {
          const refreshed=await getTurns(current.id);if(seq!==generation)return;
          apply(refreshed);setInput(text);
          setNotice(refreshed.pendingAction?'Connection dropped during send. Session refreshed — complete the pending action to continue.':'Connection dropped during send. Session refreshed — resend if your message is missing.');
        } catch { throw e; }
      }
    });
  };
  const continueSession=async()=>{
    const current=session();
    if(!current){setError('');setErrorDetails(null);setNotice('Update the settings and start a session.');return;}
    if(status()!=='idle')return;
    const seq=++generation;setStatus('refreshing');setNotice('');
    try{
      const result=await getTurns(current.id);if(seq!==generation)return;
      apply(result);setInput('');setError('');setErrorDetails(null);setNotice(result.pendingAction?'Session refreshed. Complete the pending action to continue.':'Session refreshed. Continue with a new message.');
    }catch(e){
      if(seq===generation)capture(e);
    }finally{if(seq===generation)setStatus('idle');}
  };
  const continueAfterTurnFailure=()=>{
    setInput('');setError('');setErrorDetails(null);setNotice('The session is still open. Send a new message to continue.');
  };
  const continueWithOutput=(outputs:unknown)=>run('continuing',async seq=>{
    const current=session();if(!current)return;
    const pending=current.pendingAction;if(!pending)return;
    try {
      const result=await continueAction(current.id,pending.id,outputs);if(seq!==generation)return;
      const next=result.pendingAction,fields=next?.kind==='context'&&Array.isArray(next.arguments.fields)?next.arguments.fields.join(', '):'';
      apply(result);setNotice(next?(fields?'Waiting for prompt variables: '+fields+'.':'Waiting for output from '+(next.target??next.action)+'.'):'Output accepted and the agent continued.');
    } catch(e) {
      const message=e instanceof Error?e.message:String(e);
      if(!isTransportError(message))throw e;
      try {
        const refreshed=await getTurns(current.id);if(seq!==generation)return;
        apply(refreshed);setNotice(refreshed.pendingAction?'Connection dropped while submitting output. Session refreshed — resubmit if the action is still pending.':'Connection dropped while submitting output. The output landed — session refreshed.');
      } catch { throw e; }
    }
  });
  const flipExtraOutputKeys=(allowExtraOutputKeys:boolean)=>run('settings',async seq=>{
    const current=session();if(!current)return;
    const result=await patchSession(current.id,{allowExtraOutputKeys});if(seq===generation)apply(result);
  });
  const configureIntegrations=(integrations:Partial<IntegrationSettings>)=>run('settings',async seq=>{
    const current=session();if(!current)return;
    const result=await patchSession(current.id,{integrations,revision:current.revision});if(seq===generation)apply(result);
  });
  const resumeHandoff=()=>run('settings',async seq=>{
    const current=session();if(!current)return;
    const result=await patchSession(current.id,{resumeHandoff:true,revision:current.revision});if(seq===generation)apply(result);
  });
  const end=async()=>{
    const current=session();++generation;
    try{if(current)await closeSession(current.id);}
    catch(e){capture(e);setStatus('idle');return;}
    setSession(null);setEntries(reconcile({}));setOrder([]);setInput('');setError('');setErrorDetails(null);setNotice('');setStatus('idle');location.hash='';
  };
  onMount(async()=>{
    const id=location.hash.match(/^#s=([0-9a-f-]{36})$/i)?.[1];if(!id)return;
    await run('starting',async seq=>{
      const result=await getTurns(id);if(seq!==generation)return;apply(result);
      setNotice('Reattached to the saved session.');
    });
  });
  onCleanup(()=>{generation++;});
  return {session,turns:()=>order().map(id=>entries[id]),input,setInput,status,busy,starting,error,setError,errorDetails,notice,start,send,continueSession,continueAfterTurnFailure,continueWithOutput,flipExtraOutputKeys,configureIntegrations,resumeHandoff,end};
}
