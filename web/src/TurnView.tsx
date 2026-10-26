import { For, Show, createEffect, createSignal } from 'solid-js';
import { JsonSection } from './Json';
import { ApiProof } from './ProofView';
import { TraceView } from './TraceView';
import type { TurnEntry } from '../contracts';

const retryReply="I couldn't complete that after automatic retries.";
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

export function TurnView(props: { entry: TurnEntry; index: number; isLatest: boolean; busy: boolean; onContinueOutput: (output:unknown) => Promise<boolean>; onContinueSession: () => void }) {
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
    catch(error) { setOutputError(error instanceof SyntaxError?'Please enter valid JSON.':'That value could not be accepted. Correct it and submit again.'); return; }
    setOutputError('');
    if (await props.onContinueOutput(output)) setOutputText('{\n  \n}');
  };
  const integrationFailure=()=>/^(TRUST_|TOXICITY_|NEEDLE_|LAYA_|PII_|INTEGRATION_|CONNECTED_MODEL_PROTECTION)/.test(String(turn().failure));
  const failureReply=()=>String(turn().failure).startsWith('TOXICITY_')?'This message was blocked by safety checks.':integrationFailure()?"An enabled integration couldn't complete this turn.":retryReply;
  const status = () => (turn().status==='AWAITING_STUB'?'AWAITING_STUB':turn().failure ? 'FAILED' : 'OK');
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
        <p>{turn().failure ? failureReply() : turn().turnOutput?.conversationalText ?? '[no outbound message]'}</p>
      </div>
      <ApiProof turn={turn()} />
      <Show when={turn().failure}><div class="alert warn" role="alert">{integrationFailure()?'The turn stopped before continuing.':'The worker retried this request automatically.'} Final error: <code>{String(turn().failure)}</code></div></Show>
      <Show when={props.isLatest && turn().failure}>
        <div class="row">
          <button class="btn" disabled={props.busy} onClick={props.onContinueSession}>Continue conversation</button>
        </div>
      </Show>
      <Show when={Array.isArray(turn().warnings) && turn().warnings.length > 0}><div class="alert warn">I couldn't complete one part of this request.</div></Show>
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

      <TraceView turn={turn()} />
      <JsonSection title="Raw turn JSON" value={turn()} />
    </article>
  );
}
