import { For, Show, createEffect, createResource, createSignal, onCleanup } from 'solid-js';
import { friendlyError, getSourceSetup, isTransportError, listSources } from './api';
import { useSession } from './session';
import { TurnView } from './TurnView';
import type { CreateSessionInput } from '../contracts';

export default function App() {
  const [sources]=createResource(listSources);
  const [source,setSource]=createSignal(''),[customSource,setCustomSource]=createSignal('');
  const [sourceFilter,setSourceFilter]=createSignal('');
  const visibleSources=()=>{const query=sourceFilter().trim().toLowerCase(),list=sources()?.sources??[];return query?list.filter(s=>s.toLowerCase().includes(query)):list;};
  const activeSource=()=>customSource().trim()||source();
  const [sourceSetup]=createResource(activeSource,id=>id?getSourceSetup(id):Promise.resolve({source:'',linkedVariables:[]}));
  const [linkedValues,setLinkedValues]=createSignal<Record<string,string>>({}),[emptyLinked,setEmptyLinked]=createSignal<Record<string,boolean>>({});
  const [tenant,setTenant]=createSignal('web'),[subject,setSubject]=createSignal('web-tester'),[channel,setChannel]=createSignal('web');
  const [timeZone,setTimeZone]=createSignal(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [actionMode,setActionMode]=createSignal<CreateSessionInput['actionMode']>('auto');
  const [follow,setFollow]=createSignal(true),[elapsed,setElapsed]=createSignal(0);
  const controller=useSession();
  const {session,turns,input,setInput,busy,starting,status,error,notice,send,continueSession,continueAfterTurnFailure,continueWithOutput,flipExtraOutputKeys,end}=controller;
  let scrollBox:HTMLDivElement|undefined,messageInput:HTMLInputElement|undefined,customSourceInput:HTMLInputElement|undefined;
  let previousSource='';
  createEffect(()=>{const list=sources()?.sources??[];if(list.length && !source())setSource(list[0]);});
  createEffect(()=>{const list=visibleSources();if(list.length && source() && !list.includes(source()))setSource(list[0]);});
  createEffect(()=>{const current=activeSource();if(current!==previousSource){previousSource=current;setLinkedValues({});setEmptyLinked({});}});
  createEffect(()=>{turns();if(follow()&&scrollBox)scrollBox.scrollTop=scrollBox.scrollHeight;});
  createEffect(()=>{
    if(!starting()&&!busy())return;
    setElapsed(0);const started=Date.now(),timer=setInterval(()=>setElapsed(Math.floor((Date.now()-started)/1000)),500);
    onCleanup(()=>clearInterval(timer));
  });
  const linkedBindings=()=>[...new Map((sourceSetup()?.linkedVariables??[]).map(field=>[field.linkedTo,field])).values()];
  const linkedReady=()=>linkedBindings().every(field=>field.hasDefault||emptyLinked()[field.linkedTo]||!!linkedValues()[field.linkedTo]?.trim());
  const linkedContext=()=>{
    const values:Record<string,unknown>={};
    for(const field of linkedBindings())if(emptyLinked()[field.linkedTo])values[field.linkedTo]=null;else if(linkedValues()[field.linkedTo]?.trim())values[field.linkedTo]=linkedValues()[field.linkedTo].trim();
    return values;
  };
  const start=()=>controller.start({source:activeSource(),tenant:tenant().trim(),subject:subject().trim(),channel:channel().trim(),timeZone:timeZone().trim(),actionMode:actionMode(),mockWait:actionMode()==='console',linked:linkedContext()});
  const continueInSession=async()=>{await continueSession();messageInput?.focus();};
  const continueTurn=()=>{continueAfterTurnFailure();messageInput?.focus();};
  const editSetup=async()=>{await continueSession();customSourceInput?.focus();};
  return (
    <Show when={!session()} fallback={
      <div class="shell">
        <header class="topbar">
          <div>
            <h1>Agent Web Tester</h1>
            <p class="sub">{session()?.bundle?.source ?? ''} · {session()?.bundle?.actions?.length ?? 0} actions · {session()?.workerSession ?? ''}</p>
          </div>
          <div class="topactions">
            <Show when={session()?.bundle?.actionMode==='console'}><label class="follow" title="Allow additional output keys while still requiring every declared field"><input type="checkbox" checked={session()?.allowExtraOutputKeys===true} disabled={busy()} onChange={e => flipExtraOutputKeys(e.currentTarget.checked)} /> allow extra output keys</label></Show>
            <label class="follow"><input type="checkbox" checked={follow()} onChange={e => setFollow(e.currentTarget.checked)} /> follow</label>
            <span class={'badge ' + (session()?.summary?.sessionStatus === 'ENDED' ? 'warn' : 'good')}>{session()?.summary?.sessionStatus ?? ''}</span>
            <button class="btn" onClick={end}>End session</button>
          </div>
        </header>
        <Show when={error()}>
          <div class="alert bad pagealert">
            {friendlyError(error())}
            <code>{error()}</code>
            <button class="btn" disabled={busy()} onClick={() => { void continueInSession(); }}>Continue conversation</button>
          </div>
        </Show>
        <Show when={notice()}><div class="alert good pagealert">{notice()}</div></Show>
        <div class="turns" ref={scrollBox}>
          <For each={turns()}>{(entry, i) => <TurnView entry={entry} index={i()} isLatest={i() === turns().length - 1} busy={busy()} onContinueOutput={continueWithOutput} onContinueSession={continueTurn} />}</For>
          <Show when={busy() && status() === 'sending'}><div class="alert warn">Running turn… {elapsed()}s</div></Show>
          <Show when={busy() && status() === 'continuing'}><div class="alert warn">Resuming with the supplied output… {elapsed()}s</div></Show>
          <Show when={busy() && status() === 'settings'}><div class="alert warn">Saving session settings… {elapsed()}s</div></Show>
          <Show when={busy() && status() === 'refreshing'}><div class="alert warn">Refreshing the session… {elapsed()}s</div></Show>
        </div>
        <form class="composer" onSubmit={e => { e.preventDefault(); send(); }}>
          <input class="textin" ref={messageInput} value={input()} onInput={e => setInput(e.currentTarget.value)} placeholder="Message the agent…" disabled={busy() || !!session()?.pendingAction} aria-label="Message" />
          <button class="btn primary" type="submit" disabled={busy() || !!session()?.pendingAction || !input().trim()}>Send</button>
        </form>
      </div>
    }>
      <div class="setup">
        <h1>Agent Web Tester</h1>
        <p class="sub">Inspect execution steps, latency, model requests and action results.</p>
        <Show when={!sources.loading && (sources.error || isTransportError(error()))}>
          <div class="alert bad">
            <strong>Backend unreachable.</strong> The page cannot fetch {location.origin}/api.<br />
            1) In agentcode/, run: <span class="mono">bun run web</span><br />
            2) Open <span class="mono">http://127.0.0.1:3107/</span> — do not open web/dist/index.html directly.<br />
            The worker retries transient execution failures automatically. Reload this page after the worker is available again.<br />
            <Show when={error()}><code>{error()}</code></Show>
            <button class="btn" onClick={() => customSourceInput?.focus()}>Use a custom source</button>
          </div>
        </Show>
        <Show when={error() && !isTransportError(error())}><div class="alert bad">{friendlyError(error())} <code>{error()}</code><button class="btn" disabled={busy()} onClick={() => { void editSetup(); }}>Edit setup</button></div></Show>
        <label>Filter sources ({visibleSources().length} of {sources()?.sources.length ?? 0})
          <input class="textin" aria-label="Filter sources" value={sourceFilter()} onInput={e => setSourceFilter(e.currentTarget.value)} placeholder="Type to filter, e.g. yes.agent" disabled={starting()} />
        </label>
        <label>Agent source
          <select aria-label="Agent source" value={source()} onChange={e => setSource(e.currentTarget.value)} disabled={starting()}>
            <For each={visibleSources()}>{s => <option value={s}>{s}</option>}</For>
          </select>
        </label>
        <label>Custom source path (overrides selection)
          <input class="textin" ref={customSourceInput} value={customSource()} onInput={e => setCustomSource(e.currentTarget.value)} placeholder="agents-example-2/…/Agent.genAiPlannerBundle" disabled={starting()} />
        </label>
        <Show when={sourceSetup.loading}><p class="sub">Reading the linked context required by this agent…</p></Show>
        <Show when={sourceSetup.error}><div class="alert bad">I couldn't read this agent's setup. <code>{sourceSetup.error instanceof Error ? sourceSetup.error.message : String(sourceSetup.error)}</code></div></Show>
        <Show when={linkedBindings().length>0}>
          <section class="linked-setup" aria-label="Agent context">
            <h2>Agent context</h2>
            <p class="sub">Provide the values this agent receives from its connected session.</p>
            <For each={linkedBindings()}>{field=><label class="linked-field" data-linked-to={field.linkedTo}>
              <span>{field.name}</span>
              <input class="textin" aria-label={'Linked value: '+field.name} value={linkedValues()[field.linkedTo]??''} onInput={e=>setLinkedValues(values=>({...values,[field.linkedTo]:e.currentTarget.value}))} placeholder={field.type==='object'||field.type.startsWith('list')?'JSON value':'Enter value'} disabled={starting()||emptyLinked()[field.linkedTo]} />
              <small>{field.description||field.linkedTo}</small>
              <span class="linked-empty"><input type="checkbox" checked={emptyLinked()[field.linkedTo]===true} onChange={e=>setEmptyLinked(values=>({...values,[field.linkedTo]:e.currentTarget.checked}))} disabled={starting()} /> The linked source has no value</span>
            </label>}</For>
          </section>
        </Show>
        <div class="grid">
          <label>Tenant<input class="textin" aria-label="Tenant" value={tenant()} onInput={e => setTenant(e.currentTarget.value)} disabled={starting()} /></label>
          <label>Subject<input class="textin" aria-label="Subject" value={subject()} onInput={e => setSubject(e.currentTarget.value)} disabled={starting()} /></label>
          <label>Channel<input class="textin" aria-label="Channel" value={channel()} onInput={e => setChannel(e.currentTarget.value)} disabled={starting()} /></label>
          <label>Timezone<input class="textin" aria-label="Timezone" value={timeZone()} onInput={e => setTimeZone(e.currentTarget.value)} disabled={starting()} /></label>
          <label>Action mode
            <select aria-label="Action mode" value={actionMode()} onChange={e => setActionMode(e.currentTarget.value as CreateSessionInput['actionMode'])} disabled={starting()}>
              <option value="auto">auto</option><option value="console">supplied action results</option><option value="live">live</option>
            </select>
          </label>
        </div>
        <Show when={actionMode()==='console'}><p class="sub">Actions pause for supplied results. Prompt templates still run through the hosted model.</p></Show>
        <button class="btn primary" onClick={start} disabled={starting()||sourceSetup.loading||!!sourceSetup.error||!sourceSetup()||!linkedReady()}>{starting() ? 'Compiling + starting session… ' + elapsed() + 's' : 'Start session'}</button>
        <Show when={starting()}><p class="sub">Compile and session init take ~10–30s against live services.</p></Show>
      </div>
    </Show>
  );
}
