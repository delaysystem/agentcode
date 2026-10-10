import { For, Show } from 'solid-js';
import { Json, Section } from './Json';

const tryParse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };

/** Raw AI exchange: exactly what was handed to the model and what came back. */
export function ExchangeView(props: { exchange: any }) {
  const parameters = () => props.exchange?.parameters ?? {};
  const messages = () => (Array.isArray(parameters().messages) ? parameters().messages : []);
  const systems = () => messages().filter((m: any) => m.role === 'system');
  const rest = () => messages().filter((m: any) => m.role !== 'system');
  const raw = () => props.exchange?.raw ?? null;
  const rawContent = (): string | null => {
    const r = raw();
    if (typeof r === 'string') return r;
    if (!r || typeof r !== 'object') return null;
    const c = r.response ?? r.choices?.[0]?.message?.content ?? r.choices?.[0]?.text ?? null;
    return typeof c === 'string' ? c : null;
  };
  const schema = () => parameters().response_format?.json_schema;
  return (
    <>
      <div class="actionsub">Input given to the AI — system instruction:</div>
      <For each={systems()}>{(m: any) => <Section title="System instruction" count={String(m.content ?? '').length.toLocaleString() + ' chars'}><pre class="trace small">{String(m.content ?? '')}</pre></Section>}</For>
      <div class="actionsub">Input given to the AI — conversation:</div>
      <For each={rest()}>{(message:any)=><div><span class="jcount">{message.role}</span><Content title={'Message · '+message.role} value={message.content} /></div>}</For>
      <div class="meta">
        temperature {String(parameters().temperature ?? '?')} · max tokens {String(parameters().max_completion_tokens ?? '?')}
        <Show when={schema()}> · schema {schema().name}{schema().strict ? ' (strict)' : ''}</Show>
      </div>
      <div class="actionsub">Raw output returned:</div>
      <Show when={raw()!==null} fallback={<div class="meta">no response received</div>}>
        <Content title="Raw text" value={rawContent()??raw()} />
      </Show>
      <Show when={raw()?.usage}><div class="meta">tokens in={raw().usage.prompt_tokens ?? '?'} out={raw().usage.completion_tokens ?? '?'}</div></Show>
    </>
  );
}

/** Strings and structured content follow the same display path in both directions. */
function Content(props:{title:string;value:any}) {
  const parsed=()=>typeof props.value==='string'?tryParse(props.value):props.value;
  return <Show when={parsed()!==null && typeof parsed()==='object'} fallback={
    <Section title={props.title} count={String(props.value??'').length.toLocaleString()+' chars'}><pre class="trace small">{String(props.value??'')}</pre></Section>
  }><Json value={parsed()} /></Show>;
}
