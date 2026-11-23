// Lazy corpus access (COST-22), split out so bun tests can import it:
// gateway-core.ts pulls the compiler graph, which only resolves under
// workerd/wrangler. The only runtime import is the generated bundle itself,
// loaded lazily: Salesforce-snapshot turns (the proxy path) never touch it,
// so cold isolates skip its 6MB evaluation.
import type { CorpusSource } from '../web/corpora.gen.ts';

type CorpusModule = typeof import('../web/corpora.gen.ts');
let corpusPromise: Promise<CorpusModule> | null = null;
let corpusColdLogged = false;
export const loadCorpus = () => (corpusPromise ??= (async () => {
  const started = Date.now();
  const module = await import('../web/corpora.gen.ts');
  if (!corpusColdLogged) {
    corpusColdLogged = true;
    console.log(JSON.stringify({ event: 'corpus_cold_load', loadMs: Date.now() - started, sources: module.SOURCES.length }));
  }
  return module;
})());
let corpusIndex: Map<string, CorpusSource> | null = null;
/** O(1) id lookup (was an O(n) SOURCES.find per resolveScript call); the
 * index builds once and shares across all callers in the isolate. */
export async function corpusById(id: string): Promise<CorpusSource | undefined> {
  const { SOURCES } = await loadCorpus();
  corpusIndex ??= new Map(SOURCES.map((s) => [s.id, s]));
  return corpusIndex.get(id);
}
let corpusIdList: string[] | null = null;
/** Shared script-id list (one map per isolate, not one per listScripts call). */
export async function corpusIds(): Promise<string[]> {
  return corpusIdList ??= (await loadCorpus()).SOURCES.map((s) => s.id);
}
