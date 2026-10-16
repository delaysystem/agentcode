import { For, createEffect, createSignal } from 'solid-js';
import type { IntegrationSettings } from '../../cli/integration-settings';

export function IntegrationControls(props:{value:IntegrationSettings;disabled:boolean;onChange:(patch:Partial<IntegrationSettings>)=>unknown}) {
  const [rules,setRules]=createSignal('');
  createEffect(()=>setRules(props.value.routingRules));
  return <fieldset class="integrations" disabled={props.disabled}>
    <legend>Integrations</legend>
    {/* Needle integration disabled.
    <label>Needle actions <select aria-label="Needle actions" value={props.value.needle} onChange={event=>props.onChange({needle:event.currentTarget.value as IntegrationSettings['needle']})}>
      <option value="off">Off</option><option value="activate">Activate / narrow tools only</option><option value="execute">Activate and execute</option>
    </select></label>
    */}
    <label>Human handoff routing rules <textarea aria-label="Human handoff routing rules" value={rules()} onInput={event=>setRules(event.currentTarget.value)} onBlur={()=>{if(rules()!==props.value.routingRules)props.onChange({routingRules:rules()});}} placeholder="Describe when to hand off and the destination channel." maxLength={8192} /></label>
    <label class="follow"><input type="checkbox" aria-label="Laya human handoff" checked={props.value.laya} onChange={event=>props.onChange({laya:event.currentTarget.checked,routingRules:rules()})} /> Laya human handoff</label>
    <div class="trust-lanes"><For each={['input','output'] as const}>{lane=><div><strong>{lane==='input'?'Input to models':'Output from models'}</strong><For each={['Pii','Toxicity'] as const}>{kind=>{
      const key=`${lane}${kind}` as 'inputPii'|'inputToxicity'|'outputPii'|'outputToxicity';
      return <label class="follow"><input type="checkbox" aria-label={(lane==='input'?'Input':'Output')+' '+(kind==='Pii'?'PII protection':'Toxicity blocking')} checked={props.value[key]} onChange={event=>props.onChange({[key]:event.currentTarget.checked})} /> {kind==='Pii'?'PII protection':'Toxicity blocking'}</label>;
    }}</For></div>}</For></div>
    <p class="sub">PII is replaced for models and restored for you. Saved changes apply to the next turn.</p>
    <label class="follow"><input type="checkbox" aria-label="Fused inference (one model call)" checked={props.value.fuseInference} onChange={event=>props.onChange({fuseInference:event.currentTarget.checked})} /> Fused inference (one model call)</label>
    <p class="sub">Draft the reply in the classification call; falls back to two calls when tools are needed.</p>
    <label class="follow"><input type="checkbox" aria-label="Trust degraded fallback (local layers)" checked={props.value.trustAllowDegraded} onChange={event=>props.onChange({trustAllowDegraded:event.currentTarget.checked})} /> Trust degraded fallback (local layers)</label>
    <p class="sub">When trust AI is down, mask with local layers and flag turns degraded instead of failing.</p>
  </fieldset>;
}
