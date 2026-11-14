import { assert } from './common.ts';
import { schemaMatches } from './schema.ts';
import { normalizedLightningType } from './agentforce-input.ts';
import type { Action } from './common.ts';
import type { Cel } from './cel.ts';

export function outputSchema(action: Partial<Action>) {
  return (action as any).outputSchema ?? {
    type: 'object', additionalProperties: false,
    properties: Object.fromEntries(Object.entries(action.outputs ?? {}).map(([name, { required, visible, ...field }]) => {
      const type=normalizedLightningType((action as any).sourceContract?.outputs?.[name]?.properties?.complex_data_type_name?.value);
      return [name,{...field,...(type?{type}:{})}];
    })),
    required: Object.entries(action.outputs ?? {}).filter(([, field]) => field.required).map(([name]) => name),
  };
}
export function outputVisibleToAgent(action: Partial<Action>, name: string) {
  const field:any=action.outputs?.[name];
  // Undeclared outputs never flow (the schema is the contract).
  if(!field)return false;
  // Displayability is for the person; filter_from_agent controls model access.
  const withheld=(action as any).sourceContract?.outputs?.[name]?.properties?.filter_from_agent?.value;
  if(typeof withheld==='boolean')return !withheld;
  const planner=field?.['copilotAction:isUsedByPlanner'];
  if(typeof planner==='boolean')return planner;
  if(typeof field?.visible==='boolean')return field.visible;
  // Unmarked-but-declared outputs default VISIBLE: Salesforce ships
  // standard actions (SummarizeRecord.recordSummary) with no markers,
  // and native Agentforce feeds them to the planner (observed live
  // 2026-11-05: default-hidden starved the model to outputs:{}, forcing
  // confabulation or honest inability on every summarize turn).
  return true;
}
export async function validateOutputs(action: Partial<Action>, outputs: unknown, cel: Cel, allowExtraKeys=false) {
  assert(outputs && typeof outputs === 'object' && !Array.isArray(outputs), 'ACTION_MOCK_OUTPUT_SCHEMA_INVALID');
  const schema=outputSchema(action),value=structuredClone(outputs);
  if(await schemaMatches(schema,value,async (pattern,item) =>
    (await cel.evaluate('variables.formatValue.matches(' + JSON.stringify(pattern) + ')', { formatValue:item })).celOutcome === 'TRUE',schema,0,allowExtraKeys))return;
  const outputKeys=Object.keys(schema?.properties??{}),inputKeys=Object.keys((action as any).inputSchema?.properties??action.inputs??{}),receivedKeys=Object.keys(value);
  const looksLikeInputs=receivedKeys.length>0&&receivedKeys.every(key=>inputKeys.includes(key)&&!outputKeys.includes(key));
  assert(false,'ACTION_MOCK_OUTPUT_SCHEMA_INVALID: expected output keys ['+outputKeys.join(', ')+']'+(looksLikeInputs?'; received keys match action inputs':''));
}
