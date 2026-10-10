import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { Harness, loadSettings, metadataFiles } from '../launcher.ts';

await loadSettings();
const project=resolve(import.meta.dir,'..');
const source=resolve(project,'agents-example-2/retrieved-agent-definitions/genAiPlannerBundles/CoolAgent_v1/agentScript/CoolAgent_v1_definition.agent');
const root=dirname(source);
const metadata=await metadataFiles(root,source);
const state=await mkdtemp(resolve(tmpdir(),'agentcode-coolagent-source-'));
const harness=await new Harness().start(state,{hosted:true});
try {
  const described=await harness.command('describe-source',{source,metadataRoot:root,metadata,actionMode:'console'});
  assert.equal(described.policyError,null,described.policyError);
  assert.ok(described.policy);
  assert.equal(described.description.actions.AnswerQuestionsWithKnowledge.outputs.knowledgeSummary.type,'string');
  assert.equal(described.policy.actions.AnswerQuestionsWithKnowledge.outputs.knowledgeSummary.type,'string');
  assert.equal(described.policy.variables.authenticationKey.kind,'mutable');
  assert.equal(Object.hasOwn(described.policy.variables.authenticationKey,'default'),false);
  const compiled=await harness.command('compile',{source,metadataRoot:root,metadata,policy:described.policy});
  assert.ok(compiled.bundle,JSON.stringify(compiled.diagnostics));
  assert.equal(Object.hasOwn(compiled.bundle.policy.variables.authenticationKey,'default'),false);
  await assert.rejects(harness.command('run',{
    bundle:compiled.bundle,
    tenant:userInfo().username+':'+crypto.randomUUID(),
    context:{mode:'local-live',subject:userInfo().username,channel:'web',linked:{},initialVariables:{}},
    actions:{mode:'local-live',actionMode:'console'},
    messages:[],
  }),/LINKED_BINDING_OR_DEFAULT_INVALID:EndUserId/);
  console.log('Retrieved CoolAgent AgentScript compiles through the live Worker, initializes no-default fields, and still requires linked Salesforce context.');
} finally {
  await harness.close();
  await rm(state,{recursive:true,force:true});
}
