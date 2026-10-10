import { For, Show, createEffect, createSignal } from 'solid-js';
import { Json, JsonSection, Section } from './Json';
import { ExchangeView } from './Exchange';

const pretty = (value: any): string => { try { const out = JSON.stringify(value); return out === undefined ? 'undefined' : out; } catch { return '[unserializable]'; } };
const retryReply="I'm sorry, I couldn't complete that just now. Please try again, or send another message.";
function contextOutput(fields:string[], values:Record<string,string>) {
  const output:Record<string,any>={};
  for(const field of fields) {
    const path=field.split('.');
    if(path.some(part=>!part||part==='__proto__'||part==='prototype'||part==='constructor'))throw Error('INVALID_PROMPT_VARIABLE_PATH: '+field);
    let current=output;
    for(const part of path.slice(0,-1)) {
      if(!Object.prototype.hasOwnProperty.call(current,part))current[part]={};
      if(typeof current[part]!=='object'||current[part]===null||Array.isArray(current[part]))throw Error('INVALID_PROMPT_VARIABLE_PATH: '+field);
      current=current[part];
    }
    const key=path[path.length-1];
    if(Object.prototype.hasOwnProperty.call(current,key))throw Error('INVALID_PROMPT_VARIABLE_PATH: '+field);
    current[key]=values[field]??'';
  }
  return output;
}

export function TurnView(props: { entry: { turn: any; thinking: string[] }; index: number; isLatest: boolean; busy: boolean; onContinueOutput: (output:unknown) => Promise<boolean>; onContinueSession: () => void; onRetryTurn: (text:string,messageId:string) => Promise<boolean> }) {
  const turn = () => props.entry.turn ?? {};
  const pending = () => turn().pendingAction ?? null;
  const pendingContextFields = ():string[] => {const fields=pending()?.arguments?.fields;return pending()?.kind==='context'&&Array.isArray(fields)?fields.filter((field:unknown):field is string=>typeof field==='string'):[];};
  const pendingFields = () => {const fields=pending()?.arguments?.fields;return pending()?.kind==='context'&&Array.isArray(fields)?fields.join(', '):'';};
  const pendingLabel = () => pending()?.kind==='context'?pendingFields():pending()?.target ?? pending()?.action ?? 'action';
  const [outputText, setOutputText] = createSignal('{\n  \n}');
  const [contextValues, setContextValues] = createSignal<Record<string,string>>({});
  const [outputError, setOutputError] = createSignal(''),[outputFor,setOutputFor] = createSignal('');
  createEffect(()=>{
    const dependency=pending();if(!dependency||dependency.id===outputFor())return;
    if(dependency.kind==='context')setContextValues(Object.fromEntries(pendingContextFields().map(field=>[field,''])));
    else setOutputText(dependency.outputSchema?.type==='array'?'[\n  {}\n]':'{\n  \n}');
    setOutputFor(dependency.id);setOutputError('');
  });
  const submitOutput = async () => {
    let output: unknown;
    try { output = pending()?.kind==='context'?contextOutput(pendingContextFields(),contextValues()):JSON.parse(outputText()); }
    catch(error) { setOutputError(error instanceof SyntaxError?'Please enter valid JSON.':'That value could not be accepted. Review it and try again.'); return; }
    setOutputError('');
    if (await props.onContinueOutput(output)) setOutputText('{\n  \n}');
  };
  const phases = () => turn().phases ?? {};
  const p5 = () => phases().phase5_execution_synthesis ?? {};
  const p4 = () => phases().phase4_action_gating ?? {};
  const modelCalls = () => (Array.isArray(turn().modelCalls) ? turn().modelCalls : []);
  const toolRounds = () => (Array.isArray(p5().toolRounds) ? p5().toolRounds : []);
  const decisions = () => (Array.isArray(p5().synthesisDecisions) ? p5().synthesisDecisions : []);
  const gates = () => (Array.isArray(p4().actionEvaluations) ? p4().actionEvaluations : []);
  const initRouting = () => phases().init_routing;
  const needsRecovery = () => !!turn().failure || !!turn().warnings?.length || modelCalls().some((call:any)=>call.status!=='SUCCESS');
  const status = () => (turn().status==='AWAITING_STUB'?'AWAITING_STUB':turn().failure ? 'TRY AGAIN' : 'OK');
  return (
    <article class="turn">
      <header class="turnhead">
        <span class="turnid">Turn {turn().turnId ?? props.index} · {turn().kind ?? '?'}</span>
        <span class="turnmeta">{turn().modelId ?? turn().provider ?? ''} · {turn().llmCallsThisTurn ?? 0} model calls{turn().durationMs !== undefined ? ' · ' + turn().durationMs + 'ms' : ''}</span>
        <span class={'badge ' + (turn().failure ? 'warn' : 'good')}>{status()}</span>
      </header>

      <Show when={turn().clientInput !== undefined && turn().clientInput !== null}>
        <div class="bubble user"><span class="who">You</span><p>{String(turn().clientInput)}</p></div>
      </Show>
      <div class="bubble agent">
        <span class="who">Agent{!turn().failure&&turn().turnOutput?.generator ? ' · ' + turn().turnOutput.generator : ''}{!turn().failure&&turn().turnOutput?.reasoning ? ' · ' + turn().turnOutput.reasoning : ''}</span>
        <p>{turn().failure ? retryReply : turn().turnOutput?.conversationalText ?? '[no outbound message]'}</p>
      </div>
      <Show when={turn().failure}><div class="alert warn">That didn't go through. You can try again or continue the conversation.</div></Show>
      <Show when={props.isLatest && turn().failure}>
        <div class="row">
          <button class="btn primary" disabled={props.busy} onClick={() => props.onRetryTurn(String(turn().clientInput ?? ''),String(turn().messageId ?? ''))}>Try again</button>
          <button class="btn" disabled={props.busy} onClick={props.onContinueSession}>Continue conversation</button>
        </div>
      </Show>
      <Show when={Array.isArray(turn().warnings) && turn().warnings.length > 0}><div class="alert warn">I couldn't complete one part just now. You can ask me to try again.</div></Show>
      <Show when={pending()}>
        <div class="alert warn">{pending()?.kind==='context'?<>The prompt needs these values: <strong>{pendingLabel()}</strong>. Enter them to continue.</>:<>Waiting for output from <strong>{pendingLabel()}</strong>. Enter its JSON result to continue.</>}</div>
        <JsonSection title="Dependency arguments and output schema" value={pending()} />
        <Show when={props.isLatest}>
          <div class="actionform">
            <Show when={pending()?.kind==='context'} fallback={<textarea class="textin mockin" rows={8} value={outputText()} onInput={e => setOutputText(e.currentTarget.value)} disabled={props.busy} aria-label="Action output JSON" />}>
              <div class="variablefields">
                <For each={pendingContextFields()}>{field=><label class="variablefield">{field}<input class="textin" type="text" value={contextValues()[field]??''} onInput={e=>setContextValues(values=>({...values,[field]:e.currentTarget.value}))} disabled={props.busy} aria-label={field} /></label>}</For>
              </div>
            </Show>
            <Show when={outputError()}><div class="alert bad">{outputError()}</div></Show>
            <button class="btn primary" disabled={props.busy} onClick={() => submitOutput()}>{pending()?.kind==='context'?'Submit variables and continue':'Submit output and continue'}</button>
          </div>
        </Show>
      </Show>

      <Show when={!needsRecovery()}>
        <Section title="Thinking trace" count={(props.entry.thinking ?? []).length + ' lines'}>
          <pre class="trace">{(props.entry.thinking ?? []).join('\n')}</pre>
        </Section>

        <Show when={toolRounds().length > 0 || decisions().length > 0}>
          <Section title="Action calls" count={toolRounds().length + ' dispatched · ' + decisions().length + ' decisions'}>
            <For each={toolRounds()}>{(round: any) => (
              <div class="action">
                <div class="actionhead">round {round.round} · <strong>{round.selectedAction}</strong> → {round.invocation?.function ?? '?'} <span class="jcount">built {round.argumentsBuiltBy ?? '?'} · gate {round.preDispatchGateRecheck ?? '?'}</span></div>
                <div class="actionsub">AI arguments (full JSON input):</div>
                <Json value={round.arguments ?? {}} />
                <JsonSection title="Invocation result" count={round.invocation?.result?.status ?? ''} value={round.invocation?.result ?? null} />
                <div class="meta">idempotency {String(round.idempotencyKey ?? '?').slice(0, 32)}… · bindings {pretty(round.setBindingsApplied ?? [])}</div>
              </div>
            )}</For>
            <For each={decisions()}>{(d: any) => (
              <div class={'decision ' + (d.kind === 'rejected' ? 'rejected' : d.kind)}>
                <span>round {d.round} · {d.kind}{d.action ? ' · ' + d.action : ''}{d.rejectionCode ? ' · ' + d.rejectionCode : ''}</span>
                <Show when={d.arguments !== undefined}><Json value={d.arguments} /></Show>
              </div>
            )}</For>
          </Section>
        </Show>

        <Show when={modelCalls().length > 0}>
          <Section title="Model calls" count={modelCalls().length + ' calls'}>
            <For each={modelCalls()}>{(call: any) => (
              <div class="modelcall">
                <div class="actionhead">
                  <span class={'badge ' + (call.status === 'SUCCESS' ? 'good' : 'warn')}>{call.status === 'SUCCESS' ? 'SUCCESS' : 'INCOMPLETE'}</span>
                  <span> [{call.operation}] {call.model ?? call.provider}{call.durationMs !== undefined ? ' · ' + call.durationMs + 'ms' : ''}</span>
                  <Show when={call.usage}><span class="jcount">in={call.usage.inputTokens} out={call.usage.outputTokens}</span></Show>
                  <Show when={call.projected}><span class="jcount">projected</span></Show>
                </div>
                <Show when={call.errorCode}><div class="alert warn">This attempt did not complete.</div></Show>
                <Show when={call.validation}><div class="meta">validation {call.validation}{call.rejectionCode ? ' · ' + call.rejectionCode : ''}</div></Show>
                <JsonSection title="Full request JSON" count={String(call.requestHash ?? '').slice(0, 24)} value={call.request} />
                <Show when={call.exchange?.parameters}><Section title="Raw AI exchange"><ExchangeView exchange={call.exchange} /></Section></Show>
                <div class="meta">req {String(call.requestHash ?? '?').slice(0, 24)}… · res {String(call.responseHash ?? '?').slice(0, 24)}…</div>
              </div>
            )}</For>
          </Section>
        </Show>

        <EvidenceTable title="Action gating (CEL)" rows={gates()} columns={{
          Action:g=>g.action, 'CEL rule':g=>g.celRule, Outcome:g=>g.celOutcome, Status:g=>g.status,
          Time:g=>(g.durationUs??'?')+'µs', 'Worker checks':g=>(g.workerChecks??[]).map((c:any)=>c.check+'='+c.result).join(', '),
        }} />
        <EvidenceTable title="Init routing (CEL)" rows={initRouting()?.evaluations??[]} columns={{
          Target:e=>e.targetSubagent, Priority:e=>e.priority, 'CEL rule':e=>e.celRule, Outcome:e=>e.celOutcome,
        }} count={'winner '+(initRouting()?.winner??'?')} />

        <JsonSection title="Raw turn JSON" value={turn()} />
      </Show>
    </article>
  );
}

function EvidenceTable(props:{title:string;rows:any[];columns:Record<string,(row:any)=>any>;count?:string}) {
  return <Show when={props.rows.length}><Section title={props.title} count={props.rows.length+' rows'+(props.count?' · '+props.count:'')}>
    <table class="gates">
      <thead><tr><For each={Object.keys(props.columns)}>{title=><th>{title}</th>}</For></tr></thead>
      <tbody><For each={props.rows}>{row=><tr><For each={Object.values(props.columns)}>{cell=><td>{cell(row)}</td>}</For></tr>}</For></tbody>
    </table>
  </Section></Show>;
}
