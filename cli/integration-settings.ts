function assert(condition:unknown,code:string):asserts condition {if(!condition)throw new Error(code);}
export interface IntegrationSettings {
  // Needle disabled: needle: 'off' | 'activate' | 'execute';
  laya: boolean;
  routingRules: string;
  inputPii: boolean;
  inputToxicity: boolean;
  outputPii: boolean;
  outputToxicity: boolean;
}
export const defaultIntegrations: IntegrationSettings = {
  // Needle disabled: needle:'off',
  laya:false,routingRules:'',inputPii:true,inputToxicity:true,outputPii:true,outputToxicity:true};
export const legacyIntegrations: IntegrationSettings = {...defaultIntegrations,inputPii:false,inputToxicity:false,outputPii:false,outputToxicity:false};
export function integrationSettings(value: unknown, base = defaultIntegrations): IntegrationSettings {
  assert(value!==null && typeof value==='object' && !Array.isArray(value),'INTEGRATIONS_INVALID');
  const patch=value as Record<string,unknown>;
  assert(Object.keys(patch).every(key=>Object.hasOwn(defaultIntegrations,key)),'INTEGRATIONS_INVALID');
  // Strip retired settings from older persisted sessions.
  const {laya,routingRules,inputPii,inputToxicity,outputPii,outputToxicity}=base;
  const result={laya,routingRules,inputPii,inputToxicity,outputPii,outputToxicity,...patch};
  // Needle disabled: assert(['off','activate','execute'].includes(result.needle),'NEEDLE_MODE_INVALID');
  for(const key of ['laya','inputPii','inputToxicity','outputPii','outputToxicity'] as const)assert(typeof result[key]==='boolean','INTEGRATIONS_INVALID');
  assert(typeof result.routingRules==='string' && result.routingRules.length<=8192,'HANDOFF_RULES_INVALID');
  assert(!result.laya || !!result.routingRules.trim(),'HANDOFF_RULES_REQUIRED');
  return result as IntegrationSettings;
}
