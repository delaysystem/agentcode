import { IntegrationControls } from './IntegrationControls';
import { defaultIntegrations } from '../../cli/integration-settings';
import { For, Show, createEffect, createResource, createSignal, onCleanup } from 'solid-js';
import { friendlyError, getSfSourceSetup, getSourceSetup, isTransportError, listSfAgents, listSources } from './api';
import type { SfAgentSummary } from '../../cli/sf-auth';
import { useSession } from './session';
import { TurnView } from './TurnView';
import type { CreateSessionInput } from '../contracts';

export default function App() {
  const [sources]=createResource(listSources);
  const [source,setSource]=createSignal(''),[customSource,setCustomSource]=createSignal('');
  const [sourceFilter,setSourceFilter]=createSignal('');
  const [sfOrg,setSfOrg]=createSignal(''),[sfAgents,setSfAgents]=createSignal<SfAgentSummary[]>([]),[sfAgent,setSfAgent]=createSignal('');
  const [sfLoading,setSfLoading]=createSignal(false),[sfLoaded,setSfLoaded]=createSignal(false),[sfError,setSfError]=createSignal('');
  const loadSfAgents=async()=>{
    setSfLoading(true);setSfLoaded(false);setSfError('');setSfAgents([]);setSfAgent('');
    try{
      const res=await listSfAgents(sfOrg().trim(),tenant().trim());
      setSfAgents(res.agents);setSfLoaded(true);
      if(res.agents.length)setSfAgent(res.agents[0].agentName);
    }catch(e){setSfError(e instanceof Error?e.message:String(e));}
    finally{setSfLoading(false);}
  };
  const visibleSources=()=>{const query=sourceFilter().trim().toLowerCase(),list=sources()?.sources??[];return query?list.filter(s=>s.toLowerCase().includes(query)):list;};
  const activeSource=()=>sfAgent()? '':(customSource().trim()||source());
  const setupKey=()=>sfAgent()? 'sf:'+sfOrg().trim()+':'+sfAgent()+':'+tenant().trim()+':'+actionMode():activeSource()?actionMode()+':'+activeSource():'';
  const [sourceSetup]=createResource(setupKey,id=>{
    if(!id)return Promise.resolve({source:'',linkedVariables:[]});
    if(id.startsWith('sf:')){const [,org,agent,team,mode]=id.split(':');return getSfSourceSetup(org,agent,team,mode);}
    const mode=id.slice(0,id.indexOf(':'));
    return getSourceSetup(id.slice(mode.length+1),mode);
  });
  const [linkedValues,setLinkedValues]=createSignal<Record<string,string>>({}),[emptyLinked,setEmptyLinked]=createSignal<Record<string,boolean>>({});
  const [tenant,setTenant]=createSignal('web'),[subject,setSubject]=createSignal('web-tester'),[channel,setChannel]=createSignal('web');
  const [timeZone,setTimeZone]=createSignal(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [actionMode,setActionMode]=createSignal<CreateSessionInput['actionMode']>('auto');
  const [follow,setFollow]=createSignal(true),[elapsed,setElapsed]=createSignal(0);
  const [integrations,setIntegrations]=createSignal({...defaultIntegrations});
  const controller=useSession();
  const {session,turns,input,setInput,busy,starting,status,error,errorDetails,notice,send,continueSession,continueAfterTurnFailure,continueWithOutput,flipExtraOutputKeys,end}=controller;
  const debugDetails=()=>{
    const d=errorDetails();
    if(!d)return null;
    const diagnostics=Array.isArray(d.diagnostics)?(d.diagnostics as Array<Record<string,unknown>>):[];
    const files=Array.isArray(d.snapshotFiles)?(d.snapshotFiles as string[]):[];
    return {requestId:typeof d.requestId==='string'?d.requestId:'',source:typeof d.source==='string'?d.source:'',diagnostics,files};
  };
  let scrollBox:HTMLDivElement|undefined,messageInput:HTMLInputElement|undefined,customSourceInput:HTMLInputElement|undefined;
  let previousSource='',previousRuleSource='';
  createEffect(()=>{const setup=sourceSetup();const key=sfAgent()?(setup?.source??''):activeSource();if(setup&&key&&setup.source===key&&setup.source!==previousRuleSource){previousRuleSource=setup.source;setIntegrations(previous=>({...previous,routingRules:setup.routingRules??''}));}});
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
  const start=()=>controller.start({source:activeSource(),tenant:tenant().trim(),subject:subject().trim(),channel:channel().trim(),timeZone:timeZone().trim(),actionMode:actionMode(),mockWait:actionMode()==='console',linked:linkedContext(),integrations:integrations(),...(sfAgent()?{sfAuth:{org:sfOrg().trim(),agent:sfAgent()}}:actionMode()==='real'?{sfOrg:sfOrg().trim()}:{})});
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
        <IntegrationControls value={session()!.integrations} disabled={busy() || !!session()?.pendingAction} onChange={controller.configureIntegrations} />
        <Show when={session()?.handoff}><div class="alert warn pagealert">Human handoff requested: {session()?.handoff?.channel}. Autonomous execution is paused. <button class="btn" disabled={busy()} onClick={controller.resumeHandoff}>Resume agent</button> You can also send RESUME.</div></Show>
        {/* Needle disabled: <Show when={session()?.activationOutputsProvided}><p class="sub">This session contains caller-supplied action results. Start a new session for live execution.</p></Show> */}
        {/* Needle disabled: <Show when={session()?.activatedTools.length}><p class="sub">Activated tools: {session()?.activatedTools.join(", ")}</p></Show> */}
        <Show when={error()}>
          <div class="alert bad pagealert">
            {friendlyError(error())}
            <code>{error()}</code>
            <Show when={debugDetails()}>
              <details><summary>Debug details{debugDetails()!.requestId?' · '+debugDetails()!.requestId:''}</summary>
                <Show when={debugDetails()!.source}><div class="mono">source: {debugDetails()!.source}</div></Show>
                <For each={debugDetails()!.diagnostics}>{d=><div class="mono">{String(d.code)}: {String(d.message)}{(d as {span?:{file?:string;line?:number}}).span?' @ '+String((d as {span:{file?:string;line?:number}}).span.file)+':'+String((d as {span:{file?:string;line?:number}}).span.line):''}</div>}</For>
                <Show when={debugDetails()!.files.length}><div class="mono">snapshot files ({debugDetails()!.files.length}): {debugDetails()!.files.join(', ')}</div></Show>
              </details>
            </Show>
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
        <Show when={error() && !isTransportError(error())}><div class="alert bad">{friendlyError(error())} <code>{error()}</code>
          <Show when={debugDetails()}>
            <details><summary>Debug details{debugDetails()!.requestId?' · '+debugDetails()!.requestId:''}</summary>
              <Show when={debugDetails()!.source}><div class="mono">source: {debugDetails()!.source}</div></Show>
              <For each={debugDetails()!.diagnostics}>{d=><div class="mono">{String(d.code)}: {String(d.message)}</div>}</For>
              <Show when={debugDetails()!.files.length}><div class="mono">snapshot files ({debugDetails()!.files.length}): {debugDetails()!.files.join(', ')}</div></Show>
            </details>
          </Show>
          <button class="btn" disabled={busy()} onClick={() => { void editSetup(); }}>Edit setup</button></div></Show>
        <IntegrationControls value={integrations()} disabled={starting()} onChange={patch=>setIntegrations({...integrations(),...patch})} />
        <label>Filter sources ({visibleSources().length} of {sources()?.sources.length ?? 0})
          <input class="textin" aria-label="Filter sources" value={sourceFilter()} onInput={e => setSourceFilter(e.currentTarget.value)} placeholder="Type to filter, e.g. yes.agent" disabled={starting()||!!sfAgent()} />
        </label>
        <label>Agent source
          <select aria-label="Agent source" value={source()} onChange={e => setSource(e.currentTarget.value)} disabled={starting()||!!sfAgent()}>
            <For each={visibleSources()}>{s => <option value={s}>{s}</option>}</For>
          </select>
        </label>
        <label>Custom source path (overrides selection)
          <input class="textin" ref={customSourceInput} value={customSource()} onInput={e => setCustomSource(e.currentTarget.value)} placeholder="agents-example-2/…/Agent.genAiPlannerBundle" disabled={starting()||!!sfAgent()} />
        </label>
        <section class="linked-setup" aria-label="Salesforce saved agent">
          <h2>Salesforce saved agent</h2>
          <p class="sub">Run an agentscript saved in Salesforce D1 instead of a bundled source. Listed under the session tenant below.</p>
          <label>Salesforce org id
            <input class="textin" aria-label="Salesforce org id" value={sfOrg()} onInput={e => setSfOrg(e.currentTarget.value)} placeholder="00D…" disabled={starting()||sfLoading()} />
          </label>
          <button class="btn" onClick={loadSfAgents} disabled={starting()||sfLoading()||!sfOrg().trim()}>{sfLoading()?'Listing…':'List saved agents'}</button>
          <Show when={sfError()}><div class="alert bad">{friendlyError(sfError())} <code>{sfError()}</code></div></Show>
          <Show when={sfLoaded()&&!sfAgents().length&&!sfError()}><p class="sub">No saved agents for this org and tenant.</p></Show>
          <Show when={sfAgents().length>0}>
            <label>Saved agent
              <select aria-label="Saved agent" value={sfAgent()} onChange={e => setSfAgent(e.currentTarget.value)} disabled={starting()}>
                <option value="">(bundled source instead)</option>
                <For each={sfAgents()}>{a=><option value={a.agentName}>{a.agentName} · {a.status}</option>}</For>
              </select>
            </label>
          </Show>
        </section>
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
              <option value="auto">auto</option><option value="console">supplied action results</option><option value="live">live</option><option value="real">real Salesforce actions</option>
            </select>
          </label>
        </div>
        <Show when={actionMode()==='console'}><p class="sub">Actions pause for supplied results. Prompt templates still run through the hosted model.</p></Show>
        <Show when={actionMode()==='real'}><p class="sub">Actions execute for real in the Salesforce org id above via 1action-searcher. Enter the org id first; no stubs, no supplied results.</p></Show>
        <button class="btn primary" onClick={start} disabled={starting()||sourceSetup.loading||!!sourceSetup.error||!sourceSetup()||!linkedReady()||(actionMode()==='real'&&!sfOrg().trim())}>{starting() ? 'Compiling + starting session… ' + elapsed() + 's' : 'Start session'}</button>
        <Show when={starting()}><p class="sub">Compile and session init take ~10–30s against live services.</p></Show>
      </div>
    </Show>
  );
}
