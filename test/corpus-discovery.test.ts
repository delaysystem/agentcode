import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isAgentSourceFile } from '../launcher.ts';
import { discoverCorpus } from '../web/bundle-corpora.ts';

const plannerXml = (plugin: string, fn: string) => `<?xml version="1.0" encoding="UTF-8"?>
<GenAiPlannerBundle xmlns="http://soap.sforce.com/2006/04/metadata">
    <genAiFunctions><genAiFunctionName>${fn}</genAiFunctionName></genAiFunctions>
    <genAiPlugins><genAiPluginName>${plugin}</genAiPluginName></genAiPlugins>
    <masterLabel>Discovery Probe</masterLabel>
</GenAiPlannerBundle>
`;
const botVersionXml = (planner: string) => `<?xml version="1.0" encoding="UTF-8" ?>
<BotVersion xmlns="http://soap.sforce.com/2006/04/metadata">
    <fullName>v1</fullName>
    <genAiPlannerName>${planner}</genAiPlannerName>
</BotVersion>
`;

test('entry predicate covers every agentforce source suffix and rejects components', () => {
  for (const name of ['A.agent', 'A.legacyagent', 'A.genAiPlannerBundle', 'A.genAiPlannerBundle.xml', 'A.genAiPlannerBundle-meta.xml', 'v1.botVersion-meta.xml', 'A.v1.botVersion-meta.xml']) {
    expect(isAgentSourceFile('any/dir/' + name)).toBe(true);
  }
  for (const name of ['A.bot-meta.xml', 'A.genAiPlugin-meta.xml', 'A.genAiPlugin.xml', 'A.genAiFunction-meta.xml', 'A.genAiPromptTemplate-meta.xml', 'A.genAiPromptTemplate', 'A.genAiPlannerBundleLocalAction-meta.xml', 'A.plugin', 'schema.json', 'notes.txt', 'yes.agentscript']) {
    expect(isAgentSourceFile('any/dir/' + name)).toBe(false);
  }
});

test('discovery finds unseen sources dynamically with system-dir roots', async () => {
  const project = await mkdtemp(join(tmpdir(), 'agentcode-discovery-'));
  const root = join(project, 'agents-probe-9'), system = join(root, 'system');
  const files: Record<string, string> = {
    [join(system, 'genAiPlannerBundles/Probe/Probe.genAiPlannerBundle.xml')]: plannerXml('Probe_Topic', 'Probe_Function'),
    [join(system, 'genAiPlannerBundles/ProbeMeta/ProbeMeta.genAiPlannerBundle-meta.xml')]: plannerXml('Probe_Topic', 'Probe_Function'),
    [join(root, 'retrieved/ProbeBare/ProbeBare.genAiPlannerBundle')]: plannerXml('Probe_Topic', 'Probe_Function'),
    [join(system, 'genAiPlugins/Probe_Topic.genAiPlugin-meta.xml')]: '<GenAiPlugin/>',
    [join(system, 'genAiFunctions/Probe_Function/Probe_Function.genAiFunction-meta.xml')]: '<GenAiFunction/>',
    [join(system, 'genAiFunctions/Probe_Function/input/schema.json')]: '{}',
    [join(system, 'bots/Probe/v1.botVersion-meta.xml')]: botVersionXml('Probe'),
    [join(system, 'bots/Probe/Probe.bot-meta.xml')]: '<Bot/>',
    [join(root, 'scripts/Probe.agent')]: 'variables: {}\n',
    [join(root, 'legacy/Probe.legacyagent')]: plannerXml('Probe_Topic', 'Probe_Function'),
    // Decoys: components and scratch that must never become sources.
    [join(system, 'genAiPlannerBundles/Probe/Probe.genAiPlannerBundleLocalAction-meta.xml')]: '<LocalAction/>',
    [join(system, 'genAiPromptTemplates/Probe.genAiPromptTemplate-meta.xml')]: '<GenAiPromptTemplate/>',
    [join(root, 'notes.txt')]: 'scratch',
  };
  for (const [path, content] of Object.entries(files)) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, content); }
  const { SOURCES, FILES } = await discoverCorpus(project, ['agents-probe-9']);
  const ids = SOURCES.map(s => s.id).sort();
  expect(ids).toEqual([
    'agents-probe-9/legacy/Probe.legacyagent',
    'agents-probe-9/retrieved/ProbeBare/ProbeBare.genAiPlannerBundle',
    'agents-probe-9/scripts/Probe.agent',
    'agents-probe-9/system/bots/Probe/v1.botVersion-meta.xml',
    'agents-probe-9/system/genAiPlannerBundles/Probe/Probe.genAiPlannerBundle.xml',
    'agents-probe-9/system/genAiPlannerBundles/ProbeMeta/ProbeMeta.genAiPlannerBundle-meta.xml',
  ]);
  // Split-layout XML shares one system root with its referenced metadata.
  const planner = SOURCES.find(s => s.id.endsWith('/Probe.genAiPlannerBundle.xml'))!;
  const bot = SOURCES.find(s => s.id.endsWith('/v1.botVersion-meta.xml'))!;
  expect(bot.root).toBe(planner.root);
  const under = Object.keys(FILES).filter(f => f.startsWith(planner.root + '/'));
  expect(under.some(f => f.includes('genAiPlugins/Probe_Topic.genAiPlugin-meta.xml'))).toBe(true);
  expect(under.some(f => f.includes('genAiFunctions/Probe_Function/input/schema.json'))).toBe(true);
  expect(under.some(f => f.includes('bots/Probe/v1.botVersion-meta.xml'))).toBe(true);
  // Every discovered entry resolves to a bundled file under its own root.
  for (const source of SOURCES) {
    expect(source.file.startsWith(source.root + '/')).toBe(true);
    expect(typeof FILES[source.file]).toBe('string');
  }
});

test('real corpus lists every agentforce script and xml', async () => {
  const project = resolve(import.meta.dir, '..');
  const { SOURCES } = await discoverCorpus(project);
  const ids = SOURCES.map(s => s.id);
  // Previously missing families are now listed.
  expect(ids.some(id => id.endsWith('coral-cloud-employee/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle.xml'))).toBe(true);
  expect(ids.some(id => id.endsWith('Coral_Cloud_Employee_Agent/v1.botVersion-meta.xml'))).toBe(true);
  expect(ids.some(id => id.endsWith('Salesforce_Skills_Gap_Analyzer_Planner.genAiPlannerBundle-meta.xml'))).toBe(true);
  expect(ids.some(id => id.endsWith('agents-example-3/example2.legacyagent'))).toBe(true);
  // Previously listed entries are preserved.
  expect(ids).toContain('agents-example-1/01-agent-script/agent-script-recipes/HelloWorld/HelloWorld.agent');
  expect(ids).toContain('agents-example-2/force-app/main/default/genAiPlannerBundles/CoolAgent_v1/CoolAgent_v1.genAiPlannerBundle');
  expect(ids).toContain('agents-example-3/example-definition-1.agent');
  // Components are never entries.
  for (const id of ids) {
    expect(isAgentSourceFile(id)).toBe(true);
    expect(id.endsWith('.bot-meta.xml')).toBe(false);
    expect(id.includes('.genAiPlugin')).toBe(false);
    expect(id.includes('.genAiFunction')).toBe(false);
    expect(id.includes('.genAiPromptTemplate')).toBe(false);
    expect(id.includes('LocalAction')).toBe(false);
  }
  expect(ids.length).toBeGreaterThan(61);
});
