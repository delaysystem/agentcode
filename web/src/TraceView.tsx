import { For, Show, createMemo, createSignal } from 'solid-js';
import { traceValue, type ExecutionTrace } from '../../cli/trace';
import { Json, JsonSection, Section } from './Json';

const ms=(value:number)=>value>=1000?(value/1000).toFixed(2)+'s':value.toFixed(value<1?2:0)+'ms';

/** The core supplies spans, hierarchy, timing and payload references; this component only renders. */
export function TraceView(props:{turn:any}) {
  const trace=():ExecutionTrace|undefined=>props.turn.executionTrace;
  const initiallyCollapsed=()=>{
    const steps=trace()?.steps??[],agents=new Set(steps.filter(item=>item.name.startsWith('Agent')).map(item=>item.id));
    return new Set(steps.flatMap(item=>item.parentId!==null&&!agents.has(item.parentId)?[item.parentId]:[]));
  };
  const [selected,setSelected]=createSignal(0),[hidden,setHidden]=createSignal<Set<number>>(initiallyCollapsed());
  const step=createMemo(()=>trace()?.steps.find(item=>item.id===selected())??trace()?.steps[0]);
  const parents=createMemo(()=>new Set(trace()?.steps.map(item=>item.parentId)));
  const payload=(id:number|undefined)=>trace()?traceValue(trace()!,props.turn,id):null;
  const visible=createMemo(()=>{
    const blocked=new Set<number>();
    return (trace()?.steps??[]).filter(item=>{
      const suppressed=item.parentId!==null&&blocked.has(item.parentId);
      if(suppressed||hidden().has(item.id))blocked.add(item.id);
      return !suppressed;
    });
  });
  const toggle=(id:number)=>setHidden(previous=>{const next=new Set(previous);next.has(id)?next.delete(id):next.add(id);return next;});
  return <Section title="Execution trace" count={trace()?trace()!.steps.length+' steps · '+ms(trace()!.durationMs):'not captured'}>
    <Show when={trace()} fallback={<p class="meta">This earlier turn has no recorded execution timeline. Its retained details are available in Raw turn JSON.</p>}>
      <div class="execution-trace">
        <div class="trace-timeline" aria-label="Execution timeline">
          <div class="trace-axis"><span>Step</span><span>Duration</span><span>0 → {ms(trace()!.durationMs)}</span></div>
          <For each={visible()}>{item=><div data-kind={item.kind} data-step-id={item.id} class={'trace-row '+item.status.toLowerCase()+(step()?.id===item.id?' selected':'')}>
            <div class="trace-label" style={{'padding-left':(item.depth*14+4)+'px'}}>
              <Show when={parents().has(item.id)} fallback={<span class="trace-leaf">·</span>}>
                <button class="trace-toggle" aria-label={(hidden().has(item.id)?'Expand ':'Collapse ')+item.name} aria-expanded={!hidden().has(item.id)} onClick={()=>toggle(item.id)}>{hidden().has(item.id)?'▸':'▾'}</button>
              </Show>
              <button class="trace-select" aria-pressed={step()?.id===item.id} title={item.name+' · '+item.status} onClick={()=>setSelected(item.id)}><span class="trace-dot" />{item.name}</button>
            </div>
            <button class="trace-duration" onClick={()=>setSelected(item.id)}>{ms(item.durationMs)}</button>
            <button class="trace-track" aria-label={'Inspect '+item.name} onClick={()=>setSelected(item.id)}><span class="trace-bar" style={{left:item.offsetPercent+'%',width:Math.min(item.durationPercent,100-item.offsetPercent)+'%'}} /></button>
          </div>}</For>
        </div>
        <Show when={step()}>{current=><aside class="trace-detail" aria-label="Selected step details">
          <h3>{current().name}</h3>
          <div class="meta">{current().kind} · {current().status} · {ms(current().durationMs)} · starts at {ms(current().startOffsetMs)}</div>
          <Show when={current().error}><div class="alert warn"><code>{current().error}</code></div></Show>
          <Show keyed when={current().id+1}>{id=> <>
            <Section title="Input"><Json value={payload(current().input)} /><Show when={current().exchange!==undefined}><JsonSection title="Request sent to model" value={(payload(current().exchange) as any)?.transport?.request??(payload(current().exchange) as any)?.parameters} /></Show></Section>
            <Section title="Output"><Json value={payload(current().output)} /><Show when={current().exchange!==undefined}><JsonSection title="Raw model response" value={(payload(current().exchange) as any)?.transport?.response??(payload(current().exchange) as any)?.raw} /></Show></Section>
          </>}</Show>
        </aside>}</Show>
      </div>
    </Show>
  </Section>;
}
