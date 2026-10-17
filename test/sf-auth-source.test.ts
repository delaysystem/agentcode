import { expect, test } from 'bun:test';
import { parseSfAuthSelector, sfSnapshotSource, type SfAgentSnapshot } from '../cli/sf-auth.ts';

const ORG = '00Dxx0000000001EAE';
const SHA = 'a'.repeat(64);

function snapshot(files: Array<{ path: string; content?: string }>, agentName = 'ServiceAgent'): SfAgentSnapshot {
  return {
    agentName, jobId: 'job-1', sha: SHA, manifest: null,
    files: files.map((f, i) => ({ path: f.path, sha256: 'b'.repeat(64), byteSize: (f.content ?? '').length, content: f.content ?? `<xml>${i}</xml>` })),
  };
}

test('parseSfAuthSelector accepts org with optional agent', () => {
  expect(parseSfAuthSelector({ org: ORG })).toEqual({ org: ORG, agent: undefined });
  expect(parseSfAuthSelector({ org: ORG, agent: 'Service_Agent.v2' })).toEqual({ org: ORG, agent: 'Service_Agent.v2' });
});

test('parseSfAuthSelector rejects malformed input', () => {
  expect(() => parseSfAuthSelector(null)).toThrow('sf_auth_selector_invalid');
  expect(() => parseSfAuthSelector('x')).toThrow('sf_auth_selector_invalid');
  expect(() => parseSfAuthSelector({})).toThrow('rpc_org_not_configured');
  expect(() => parseSfAuthSelector({ org: 'short' })).toThrow('rpc_org_not_configured');
  expect(() => parseSfAuthSelector({ org: ORG, agent: '' })).toThrow('sf_auth_agent_invalid');
  expect(() => parseSfAuthSelector({ org: ORG, agent: '../evil' })).toThrow('sf_auth_agent_invalid');
  expect(() => parseSfAuthSelector({ org: ORG, agent: 'x'.repeat(256) })).toThrow('sf_auth_agent_invalid');
});

test('sfSnapshotSource builds attributable synthetic source', () => {
  const { source, metadata } = sfSnapshotSource(snapshot([
    { path: 'bots/ServiceAgent/v1.botVersion-meta.xml' },
    { path: 'bots/ServiceAgent/v3.botVersion-meta.xml' },
    { path: 'unpackaged/genAiPlannerBundles/Other/Other.genAiPlannerBundle.xml' },
  ]), ORG);
  expect(source.id).toBe(`sf-auth/${ORG}/ServiceAgent@${SHA}`);
  expect(source.root).toBe(`/sf-auth/${ORG}/${'a'.repeat(12)}`);
  expect(source.policy).toBeNull();
  // Highest own bot version wins; unpackaged/ prefix stripped everywhere.
  expect(source.file).toBe(source.root + '/bots/ServiceAgent/v3.botVersion-meta.xml');
  expect(Object.keys(metadata)).toHaveLength(3);
  expect(metadata[source.root + '/genAiPlannerBundles/Other/Other.genAiPlannerBundle.xml']).toContain('<xml>');
});

test('sfSnapshotSource falls back through planner, agent, xml, first file', () => {
  const only = (paths: string[]) => sfSnapshotSource(snapshot(paths.map(path => ({ path }))), ORG).source.file;
  const root = `/sf-auth/${ORG}/${'a'.repeat(12)}`;
  expect(only(['genAiPlannerBundles/ServiceAgent_v1/ServiceAgent_v1.genAiPlannerBundle', 'notes.txt']))
    .toBe(root + '/genAiPlannerBundles/ServiceAgent_v1/ServiceAgent_v1.genAiPlannerBundle');
  expect(only(['bots/Other/v1.botVersion-meta.xml', 'def.agent'])).toBe(root + '/bots/Other/v1.botVersion-meta.xml');
  expect(only(['def.agent', 'z.xml'])).toBe(root + '/def.agent');
  expect(only(['z.xml', 'a.txt'])).toBe(root + '/z.xml');
  expect(only(['b.txt', 'a.txt'])).toBe(root + '/a.txt');
});

test('sfSnapshotSource surfaces manifest excludedStandardReferences', () => {
  const base = snapshot([{ path: 'a.xml' }]);
  expect(sfSnapshotSource(base, ORG).excludedReferences).toEqual([]);
  const withManifest = sfSnapshotSource(
    { ...base, manifest: { excludedStandardReferences: ['GenAiFunction:EmployeeCopilot__QueryRecords', 42, ''] } },
    ORG,
  );
  expect(withManifest.excludedReferences).toEqual(['GenAiFunction:EmployeeCopilot__QueryRecords']);
  expect(sfSnapshotSource({ ...base, manifest: { excludedStandardReferences: 'nope' } }, ORG).excludedReferences).toEqual([]);
});

test('sfSnapshotSource rejects hostile or broken payloads', () => {
  expect(() => sfSnapshotSource(snapshot([]), ORG)).toThrow('sf_snapshot_empty');
  expect(() => sfSnapshotSource({ ...snapshot([{ path: 'a.xml' }]), sha: 'zz' }, ORG)).toThrow('sf_snapshot_sha_invalid');
  expect(() => sfSnapshotSource(snapshot([{ path: '../escape.xml' }]), ORG)).toThrow('sf_snapshot_path_invalid');
  expect(() => sfSnapshotSource(snapshot([{ path: '/abs.xml' }]), ORG)).toThrow('sf_snapshot_path_invalid');
  expect(() => sfSnapshotSource(snapshot([{ path: 'a.xml' }, { path: 'unpackaged/a.xml' }]), ORG)).toThrow('sf_snapshot_path_collision');
  expect(() => sfSnapshotSource(snapshot([{ path: 'a.xml' }]), 'bad')).toThrow('rpc_org_not_configured');
});
