// Emit conversation-summary.yaml for one corpus fixture via the real worker.
// Usage: bun test/corpus-summary.ts --spec <fixture-id> --out <dir> [--source <agent-file>] [--tenant <name>]
// --source is required for .agent specs (path to the live source); legacy specs
// resolve their sources from the fixture's meta.json. Exits non-zero unless COMPLETED.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { stringify } from 'yaml';
import { Harness, read } from '../launcher.ts';

const args: Record<string, string> = {};
const argv = process.argv.slice(2);
while (argv.length) {
  const name = argv.shift()!;
  if (!name.startsWith('--') || !argv.length) throw new Error('Usage: bun test/corpus-summary.ts --spec <id> --out <dir> [--source <file>] [--tenant <name>]');
  args[name.slice(2)] = argv.shift()!;
}
if (!args.spec || !args.out) throw new Error('Usage: bun test/corpus-summary.ts --spec <id> --out <dir> [--source <file>] [--tenant <name>]');
const spec = args.spec, out = resolve(args.out), tenant = args.tenant ?? 'synthetic-corpus-tenant';

process.env.AGENTCODE_STATE_KEY = randomBytes(32).toString('hex');
const project = resolve(import.meta.dir, '..');
const dir = join(project, 'test/fixtures/corpus', spec);
const harness = await new Harness().start(await mkdtemp(join(tmpdir(), 'agentcode-corpus-summary-')));
try {
  const policy = await read(join(dir, 'policy.json'));
  const context = await read(join(dir, 'context.json'));
  const actions = await read(join(dir, 'actions.json'));
  const messages = await read(join(dir, 'messages.json'));
  const metadataRoot = '/corpus/' + spec;
  let source: string;
  const metadata: Record<string, string> = {};
  let meta: any = null;
  try { meta = await read(join(dir, 'meta.json')); } catch { meta = null; }
  if (meta) {
    source = meta.sourceKey;
    for (const [k, v] of Object.entries<string>(meta.files as any)) metadata[k] = readFileSync(v.startsWith('/') ? join(project, v.slice(1)) : join(dir, v), 'utf8');
  } else {
    if (!args.source) throw new Error('Missing --source <agent-file> for non-legacy spec ' + spec);
    source = metadataRoot + '/source.agent';
    metadata[source] = readFileSync(resolve(args.source), 'utf8');
  }
  const compiled = await harness.command('compile', { source, metadataRoot, metadata, policy });
  if (!compiled.bundle) throw new Error('COMPILATION_REJECTED: ' + JSON.stringify(compiled.diagnostics));
  const result = await harness.command('run', { bundle: compiled.bundle, tenant, context, actions, messages, reasoning: (context as any).reasoning });
  await mkdir(out, { recursive: true });
  const file = join(out, 'conversation-summary.yaml');
  await writeFile(file, stringify(result.summary));
  console.log(JSON.stringify({ spec, outcome: result.summary.outcome, turns: result.summary.conversation.length, file }));
  if (result.summary.outcome !== 'COMPLETED') process.exitCode = 1;
} finally {
  await harness.close();
}
