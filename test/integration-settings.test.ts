import { test, expect } from 'bun:test';
import { defaultIntegrations, integrationSettings, legacyIntegrations } from '../cli/integration-settings';

test('new protection defaults and legacy compatibility remain distinct',()=>{
  expect(integrationSettings({})).toEqual(defaultIntegrations);
  expect(integrationSettings({},legacyIntegrations)).toEqual(legacyIntegrations);
  expect(defaultIntegrations.inputPii).toBe(true);
  expect(legacyIntegrations.inputPii).toBe(false);
});
test('partial lane changes preserve routing and the other protection lanes',()=>{
  const existing=integrationSettings({laya:true,routingRules:'Route human requests to support.'});
  const changed=integrationSettings({outputToxicity:false},existing);
  expect(changed).toEqual({...existing,outputToxicity:false});
  expect(existing.outputToxicity).toBe(true);
  expect(()=>integrationSettings({routingRules:''},existing)).toThrow('HANDOFF_RULES_REQUIRED');
});
test('untrusted settings cannot redirect providers or weaken checks through coercion',()=>{
  for(const input of [null,[],{inputPii:'false'},{inputToxicity:0},{outputPii:null},{outputToxicity:undefined},{laya:'true'},{needle:'live'},{needle:'activate'},{needle:'execute'},{needle:'off'},{apiKey:'caller-controlled'},{baseUrl:'https://untrusted.invalid'},{allowedCategories:['S1']}]){
    expect(()=>integrationSettings(input)).toThrow();
  }
  expect(()=>integrationSettings({laya:true})).toThrow('HANDOFF_RULES_REQUIRED');
  expect(()=>integrationSettings({routingRules:'x'.repeat(8193)})).toThrow('HANDOFF_RULES_INVALID');
});

test('retired Needle settings are stripped from persisted defaults',()=>{
  const retired={...defaultIntegrations,needle:'execute'};
  expect(integrationSettings({},retired)).toEqual(defaultIntegrations);
  expect(integrationSettings({},retired)).not.toHaveProperty('needle');
});
test('fuseInference defaults off (legacy) and accepts an explicit boolean',()=>{
  expect(defaultIntegrations.fuseInference).toBe(false);
  expect(legacyIntegrations.fuseInference).toBe(false);
  expect(integrationSettings({fuseInference:true}).fuseInference).toBe(true);
  expect(integrationSettings({fuseInference:false}).fuseInference).toBe(false);
  for(const input of [{fuseInference:'true'},{fuseInference:1},{fuseInference:null}]) {
    expect(()=>integrationSettings(input)).toThrow('INTEGRATIONS_INVALID');
  }
  const persistedWithoutFlag={laya:false,routingRules:'',inputPii:true,inputToxicity:true,outputPii:true,outputToxicity:true};
  expect(integrationSettings({},persistedWithoutFlag as any).fuseInference).toBe(false);
});
test('trustFastNer defaults off (fast path disabled) and accepts an explicit boolean',()=>{
  expect(defaultIntegrations.trustFastNer).toBe(false);
  expect(integrationSettings({trustFastNer:true}).trustFastNer).toBe(true);
  expect(integrationSettings({trustFastNer:false}).trustFastNer).toBe(false);
  for(const input of [{trustFastNer:'true'},{trustFastNer:1},{trustFastNer:null}]) {
    expect(()=>integrationSettings(input)).toThrow('INTEGRATIONS_INVALID');
  }
  const persistedWithoutFlag={laya:false,routingRules:'',inputPii:true,inputToxicity:true,outputPii:true,outputToxicity:true,fuseInference:false,trustAllowDegraded:false};
  expect(integrationSettings({},persistedWithoutFlag as any).trustFastNer).toBe(false);
});
test('trustAllowDegraded defaults off (fail closed) and accepts an explicit boolean',()=>{
  expect(defaultIntegrations.trustAllowDegraded).toBe(false);
  expect(legacyIntegrations.trustAllowDegraded).toBe(false);
  expect(integrationSettings({trustAllowDegraded:true}).trustAllowDegraded).toBe(true);
  expect(integrationSettings({trustAllowDegraded:false}).trustAllowDegraded).toBe(false);
  for(const input of [{trustAllowDegraded:'true'},{trustAllowDegraded:1},{trustAllowDegraded:null}]) {
    expect(()=>integrationSettings(input)).toThrow('INTEGRATIONS_INVALID');
  }
  const persistedWithoutFlag={laya:false,routingRules:'',inputPii:true,inputToxicity:true,outputPii:true,outputToxicity:true,fuseInference:false};
  expect(integrationSettings({},persistedWithoutFlag as any).trustAllowDegraded).toBe(false);
});
