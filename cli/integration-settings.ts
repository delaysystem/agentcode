function assert(condition:unknown,code:string):asserts condition {if(!condition)throw new Error(code);}
export interface IntegrationSettings {
  // Needle disabled: needle: 'off' | 'activate' | 'execute';
  laya: boolean;
  routingRules: string;
  inputPii: boolean;
  inputToxicity: boolean;
  outputPii: boolean;
  outputToxicity: boolean;
  /** Fuse phase-2 inference + phase-5 reply into one model call on tool-free turns (default false = legacy two-call path). */
  fuseInference: boolean;
  /** Answer from local trust layers (flagged degraded) when every AI engine fails (default false = fail closed with 503). */
  trustAllowDegraded: boolean;
  /** Fast NER: small-model semantic extraction in-agentcode plus deterministic trust layers (default true). False selects full server-side Llama NER. */
  trustFastNer: boolean;
}
export const defaultIntegrations: IntegrationSettings = {
  // Needle disabled: needle:'off',
  laya:false,routingRules:'',inputPii:true,inputToxicity:true,outputPii:true,outputToxicity:true,fuseInference:false,trustAllowDegraded:false,trustFastNer:true};
export const legacyIntegrations: IntegrationSettings = {...defaultIntegrations,inputPii:false,inputToxicity:false,outputPii:false,outputToxicity:false};
/** Default handoff routing rules for Salesforce-snapshot sessions. Snapshot
 * sources carry no @laya-routing marker and no policy rules, so without this
 * LAYA never engages on linked agents and "talk to a human" gets a normal
 * reply instead of a handoff. Bundle-declared rules always win; this only
 * fills the gap for rule-less snapshots (createSession, sfAuth path). */
export const DEFAULT_SNAPSHOT_HANDOFF_RULES =
  'Only escalate when the visitor explicitly requests to speak with a human agent, live person, representative, supervisor, or specific support queue. Do NOT escalate for greetings, product questions, bookings, reservations, or general assistance. Otherwise continue.';
/** Merges session integrations: explicit caller settings win; layaAuto fills
 * `laya: true` only when the caller left it unspecified AND the bundle
 * carries non-empty routing rules (so rule-less bundles never trip
 * HANDOFF_RULES_REQUIRED). Pure: unit-tested without D1/compile. */
export function resolveCreateIntegrations(
  requested: unknown, bundleRules: string, layaAuto: boolean,
): IntegrationSettings {
  let patch = requested ?? {};
  if (layaAuto && patch !== null && typeof patch === 'object' && !Array.isArray(patch)
    && !Object.hasOwn(patch, 'laya') && bundleRules.trim()) {
    patch = { ...patch, laya: true };
  }
  return integrationSettings(patch, { ...defaultIntegrations, routingRules: bundleRules });
}
export function integrationSettings(value: unknown, base = defaultIntegrations): IntegrationSettings {
  assert(value!==null && typeof value==='object' && !Array.isArray(value),'INTEGRATIONS_INVALID');
  const patch=value as Record<string,unknown>;
  assert(Object.keys(patch).every(key=>Object.hasOwn(defaultIntegrations,key)),'INTEGRATIONS_INVALID');
  // Strip retired settings from older persisted sessions.
  const {laya,routingRules,inputPii,inputToxicity,outputPii,outputToxicity,fuseInference=false,trustAllowDegraded=false,trustFastNer=true}=base;
  const result={laya,routingRules,inputPii,inputToxicity,outputPii,outputToxicity,fuseInference,trustAllowDegraded,trustFastNer,...patch};
  // Needle disabled: assert(['off','activate','execute'].includes(result.needle),'NEEDLE_MODE_INVALID');
  for(const key of ['laya','inputPii','inputToxicity','outputPii','outputToxicity','fuseInference','trustAllowDegraded','trustFastNer'] as const)assert(typeof result[key]==='boolean','INTEGRATIONS_INVALID');
  assert(typeof result.routingRules==='string' && result.routingRules.length<=8192,'HANDOFF_RULES_INVALID');
  assert(!result.laya || !!result.routingRules.trim(),'HANDOFF_RULES_REQUIRED');
  return result as IntegrationSettings;
}
