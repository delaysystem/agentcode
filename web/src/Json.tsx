import { For, Show, createMemo, createSignal } from 'solid-js';

const bytes = (value: any): number => { try { return JSON.stringify(value)?.length ?? 0; } catch { return 0; } };
const isObj = (value: any): boolean => !!value && typeof value === 'object';

/** Collapsible JSON viewer. Full values always, nothing truncated. Every node starts collapsed unless startOpen. */
export function Json(props: { value: any; startOpen?: boolean }) {
  return <Node nodeKey={null} value={props.value} startOpen={props.startOpen} />;
}

function Node(props: { nodeKey: string | null; value: any; startOpen?: boolean }) {
  const value = () => props.value;
  const entries = createMemo(() => !isObj(value())?[]:Array.isArray(value()) ? (value() as any[]).map((item, i) => [String(i), item] as [string, any]) : Object.entries(value() as Record<string, any>));
  const [open,setOpen]=createSignal(props.startOpen===true);
  return (
    <Show when={isObj(value())} fallback={<span class="jline"><KeyLabel name={props.nodeKey} /><Primitive value={value()} /></span>}>
    <Show when={entries().length > 0} fallback={<span class="jline"><KeyLabel name={props.nodeKey} /><span class="jpun">{Array.isArray(value()) ? '[]' : '{}'}</span></span>}>
      <details class="jdetails" open={open()} onToggle={e=>setOpen(e.currentTarget.open)}>
        <summary class="jsummary">
          <KeyLabel name={props.nodeKey} />
          <span class="jpun">{Array.isArray(value()) ? '[' : '{'}</span>
          <span class="jcount">{entries().length} {Array.isArray(value()) ? (entries().length === 1 ? 'item' : 'items') : (entries().length === 1 ? 'key' : 'keys')} · {bytes(value()).toLocaleString()} bytes</span>
          <span class="jpun">{Array.isArray(value()) ? ']' : '}'}</span>
        </summary>
        <Show when={open()}><div class="jchildren">
          <For each={entries()}>{([key, item]) => <Node nodeKey={Array.isArray(value()) ? null : key} value={item} />}</For>
        </div></Show>
      </details>
    </Show>
    </Show>
  );
}

function KeyLabel(props: { name: string | null }) {
  return <Show when={props.name !== null}><span class="jkey">"{props.name}"</span><span class="jpun">: </span></Show>;
}

function Primitive(props: { value: any }) {
  const value=()=>props.value;
  return <span class={typeof value()==='string'?'jstr':typeof value()==='number'?'jnum':typeof value()==='boolean'?'jbool':'jnull'}>{typeof value()==='string'?'"'+value()+'"':String(value())}</span>;
}

/** Labeled collapsible section. */
export function Section(props: { title: string; count?: string; open?: boolean; children: any }) {
  const [open,setOpen]=createSignal(props.open===true);
  return (
    <details class="section" open={open()} onToggle={e=>setOpen(e.currentTarget.open)}>
      <summary class="sectionhead"><span class="sectiontitle">{props.title}</span><Show when={props.count}><span class="jcount">{props.count}</span></Show></summary>
      <Show when={open()}><div class="sectionbody">{props.children}</div></Show>
    </details>
  );
}

/** Optional JSON diagnostics share visibility and lazy mounting. */
export function JsonSection(props:{title:string;value:any;count?:string}) {
  return <Show when={props.value!==undefined}><Section title={props.title} count={props.count}><Json value={props.value} /></Section></Show>;
}
