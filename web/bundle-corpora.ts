#!/usr/bin/env bun
// Bundles agent corpora into web/corpora.gen.ts so the web worker can serve
// describe/compile without filesystem access. Mirrors metadataFiles() exactly:
// same roots, same walk skips, same extension filter, source content included.
// Entry discovery is dynamic: every file matching isAgentSourceFile() under a
// corpus root becomes a source, so new agent scripts and XML exports appear
// without bundler changes.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, access } from 'node:fs/promises';
import { resolve, dirname, join, relative } from 'node:path';
import { isAgentSourceFile } from '../launcher.ts';

export const CORPUS_ROOTS = ['agents-example-1', 'agents-example-2', 'agents-example-3', 'examples'];
const SKIP = new Set(['node_modules', '.git', '.wrangler', '.agentcode-tests']);
const EXT = /\.(agent|xml|json|legacyagent|genAiPlugin|genAiFunction|botVersion|genAiPlannerBundle|genAiPromptTemplate|plugin)$/;
// Split-layout systems keep references beside the source bundle dir:
// genAiPlannerBundles/X/ + genAiPlugins/ + genAiFunctions/ + bots/ siblings.
const SYSTEM_MARKERS = new Set(['genAiPlannerBundles', 'genAiPlugins', 'genAiFunctions', 'bots']);
// Retrieved bundle layout keeps everything (agentScript, schemas) beside the
// source, so the source dir alone is a complete metadata root.
const BUNDLE_DIRS = new Set(['agentScript', 'localActions', 'plannerActions']);

async function walk(root: string): Promise<string[]> {
  const result: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const path = join(root, e.name);
    if (e.isDirectory()) result.push(...await walk(path));
    else if (e.isFile()) result.push(path);
  }
  return result.sort();
}
const exists = async (p: string) => { try { await access(p); return true; } catch { return false; } };
const forward = (p: string) => p.split('\\').join('/');
const U2028 = String.fromCharCode(0x2028), U2029 = String.fromCharCode(0x2029);

// Metadata root for one source: .agent files and self-contained bundle dirs
// use the source dir; split-layout XML uses the nearest ancestor holding the
// referenced metadata so planner/plugin/function links resolve. Never escapes
// the corpus root.
async function metadataDir(top: string, sourceAbs: string): Promise<string> {
  const dir = dirname(sourceAbs);
  if (sourceAbs.endsWith('.agent')) return dir;
  const kids = (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
  if (kids.some(name => BUNDLE_DIRS.has(name))) return dir;
  let current = dir;
  for (;;) {
    const names = (await readdir(current, { withFileTypes: true })).map(e => e.name);
    if (names.some(name => SYSTEM_MARKERS.has(name))) return current;
    if (current === top) return dir;
    const parent = dirname(current);
    if (parent === current || parent.length < top.length) return dir;
    current = parent;
  }
}

export interface CorpusSource { id: string; file: string; root: string; policy: any | null }
export async function discoverCorpus(project: string, roots: string[] = CORPUS_ROOTS) {
  const PROMPT_FILES: Record<string, Record<string, string>> = {};
  for (const root of roots) {
    const path = join(project, root); if (!await exists(path)) continue;
    PROMPT_FILES[root] = Object.fromEntries(await Promise.all((await walk(path)).filter(file => /\.genAiPromptTemplate(?:-meta\.xml|\.xml)?$/.test(file)).map(async file => [forward(relative(path, file)), await readFile(file, 'utf8')])));
  }
  const found = new Set<string>();
  for (const root of roots) {
    const path = join(project, root); if (!await exists(path)) continue;
    for (const file of await walk(path)) if (isAgentSourceFile(file)) found.add(forward(relative(project, file)));
  }
  const ids = [...found].sort();
  if (ids.length > 200) console.warn('corpora: ' + ids.length + ' sources exceed the 200-source bundle cap; truncating');
  // One virtual root per distinct metadata dir (dedupes shared bundle dirs).
  const roots_seen = new Map<string, number>();
  const FILES: Record<string, string> = {};
  const SOURCES: CorpusSource[] = [];
  for (const id of ids.slice(0, 200)) {
    const abs = join(project, id), dir = await metadataDir(join(project, id.split('/')[0]), abs);
    let index = roots_seen.get(dir);
    if (index === undefined) {
      index = roots_seen.size; roots_seen.set(dir, index);
      const vroot = '/corpora/' + index;
      for (const p of (await walk(dir)).filter(p => EXT.test(p))) {
        FILES[vroot + '/' + forward(relative(dir, p))] = await readFile(p, 'utf8');
      }
    }
    const vroot = '/corpora/' + index, vfile = vroot + '/' + forward(relative(dir, abs));
    FILES[vfile] ??= await readFile(abs, 'utf8');
    const sibling = join(dirname(abs), 'policy.json');
    SOURCES.push({ id, file: vfile, root: vroot, policy: await exists(sibling) ? JSON.parse(await readFile(sibling, 'utf8')) : null });
  }
  return { SOURCES, FILES, PROMPT_FILES };
}

if (import.meta.main) {
  const project = resolve(import.meta.dir, '..');
  const { SOURCES, FILES, PROMPT_FILES } = await discoverCorpus(project);
  const wasm = await readFile(join(project, '..', 'n-cel', 'src', 'cel_engine.wasm'));
  const version = 'n-cel-wasm:' + createHash('sha256').update(wasm).digest('hex');
  const safe = (v: any) => JSON.stringify(v).split(U2028).join('\\u2028').split(U2029).join('\\u2029');
  await writeFile(join(import.meta.dir, 'cel-version.gen.ts'),
    '// GENERATED by `bun run web:corpora` — do not edit.\n' +
    '// Split from corpora.gen.ts so the gateway (which serves Salesforce\n' +
    '// snapshots, never the local corpus) pays bytes for the version string\n' +
    '// without evaluating 6MB of corpus literals on every cold isolate.\n' +
    'export const CEL_ENGINE_VERSION = ' + JSON.stringify(version) + ';\n');
  await writeFile(join(import.meta.dir, 'corpora.gen.ts'),
    '// GENERATED by `bun run web:corpora` — do not edit.\n' +
    'export { CEL_ENGINE_VERSION } from \'./cel-version.gen.ts\';\n' +
    'export interface CorpusSource { id: string; file: string; root: string; policy: any | null }\n' +
    'export const SOURCES: CorpusSource[] = ' + safe(SOURCES) + ';\n' +
    'export const FILES: Record<string, string> = ' + safe(FILES) + ';\n' +
    'export const PROMPT_FILES: Record<string, Record<string, string>> = ' + safe(PROMPT_FILES) + ';\n');
  console.log('corpora: ' + SOURCES.length + ' sources, ' + Object.keys(FILES).length + ' files, version ' + version.slice(0, 24) + '...');
}
