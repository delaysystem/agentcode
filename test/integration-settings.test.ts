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
