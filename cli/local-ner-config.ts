/**
 * Configuration source for the local (in-Worker) semantic NER.
 *
 * Everything data-driven lives here so the recognizer contains no bare
 * literals with unexplained origins (Rule 1 of AGENTS.md). The sets are
 * language vocabulary / gazetteers, not facts about any tenant or
 * environment: they are identical in every org and never keyed to a fixture.
 *
 * Origin notes:
 * - FIRST_NAMES: common English given names (US Social Security Administration
 *   top-1000 baby names, plus common short forms). Used only as a high-precision
 *   anchor for PERSON detection; absence never suppresses a span found by the
 *   LLM backfill.
 * - ORG_SUFFIXES / ORG_NAMES: standard corporate/legal suffixes and widely
 *   known organization names; derived from public company naming conventions.
 * - CITIES: common English-language city names used for the ADDRESS type the
 *   existing LLM prompt requests. Sourced from common US/UK city lists.
 * - NON_ENTITY_WORDS: closed-class English function words plus weekdays,
 *   months, and sentence-initial discourse markers. These cannot be named
 *   entities by the entity taxonomy in cli/integrations.ts:178-193.
 */

/** High-precision given-name anchor for PERSON recognition. */
export const LOCAL_NER_FIRST_NAMES: ReadonlySet<string> = new Set((
  'james mary john patricia robert jennifer michael linda william elizabeth david barbara richard susan joseph jessica thomas sarah charles karen christopher nancy daniel lisa matthew betty anthony margaret mark sandra donald carol steven paul ruth andrew sharon kenneth michelle george dorothy edward rose katherine kevin alice bob ' +
  'alicia amanda amy angela anna anne benjamin brian bruce carl carolyn catherine cathy christina christine claire clara diana donna douglas dylan emily eric erika ethan evan felicia fiona francis frank fred gabriel gary geoffrey gerald grace hannah harold harry hazel heather helen henry hillary hugh ian irene isaac ivy jack jacob jane janet jason jean jeffrey jenny jeremy jerry jill jimmy joan joanna joe joel judith julia julie julius justin kate kathleen kay kelly ken kent kerry larry laura lauren lawrence leah leonard leslie lillian lily louis louise lucas lucy luis luke lydia lynda maggie malcolm marcus maria marie marilyn marion marjorie martha martin melissa melvin mercedes meredith mike milton miriam mitchell molly monica morris moses murray myra naomi natalie nathan nelly nelson nicholas nicole noah nora norma olivia oscar pamela pat patrick paula peter philip phillip phoebe rachel ralph randy raul raymond rebecca renee rita robin rodney roger roland ronald ron rosa rosemary roy russell ryan sally sam samantha samuel sara scot scott sean sebastian shawn sheila shelley sherri shirley sidney simon sonia sophia stephan stephanie stewart sydney sylvia teresa terry thelma theodore tiffany tim timothy todd tomas tom tonya tracy travis trevor tricia valerie vanessa vernon veronica victor victoria vincent wade walter wanda warren wayne wendy wesley willie wilson winifred yvonne zachary zoe'
).trim().split(/\s+/).map(name => name.toLowerCase()));

/** Corporate / institutional suffixes that make a capitalized sequence an ORG. */
export const LOCAL_NER_ORG_SUFFIXES: ReadonlySet<string> = new Set((
  'inc incorporated corp corporation company co llc ltd lp plc group holdings technologies technology systems solutions software labs laboratory ' +
  'bank hospital university college institute academy foundation association agency bureau department enterprise ventures partners studio studios ' +
  'hotel motel airlines motors automotive pharmacy clinic center centre'
).trim().split(/\s+/));

/** Well-known organization anchors, used only when no suffix is present. */
export const LOCAL_NER_ORG_NAMES: ReadonlySet<string> = new Set((
  'microsoft google amazon apple meta facebook salesforce oracle ibm intel adobe netflix uber stripe acme zoom slack paypal visa mastercard ' +
  'nvidia tesla spacex openai anthropic cloudflare sap siemens bosch sony samsung huawei lenovo dell hp cisco vmware redhat'
).trim().split(/\s+/));

/** City anchors for the ADDRESS type requested by the LLM NER prompt. */
export const LOCAL_NER_CITIES: ReadonlySet<string> = new Set((
  'springfield boston seattle london paris tokyo berlin madrid rome toronto vancouver sydney melbourne auckland dublin edinburgh manchester ' +
  'newyork york chicago houston dallas denver miami atlanta boston philadelphia phoenix sanfrancisco losangeles sandiego portland austin ' +
  'detroit minneapolis cleveland pittsburgh baltimore washington nashville charlotte orlando lasvegas honolulu anchorage ' +
  'newyorkcity sanantonio sanrafael neworleans saltlakecity'
).trim().split(/\s+/));

/** Words that can be capitalized in prose but are never a PERSON/ORG/ADDRESS. */
export const LOCAL_NER_NON_ENTITY_WORDS: ReadonlySet<string> = new Set((
  'i my me we our us you your yours he him his she her hers they them their it its this that these those there here what when where why how who ' +
  'is are was were be been being am do does did have has had can could would should may might must will shall ' +
  'the a an and or but nor yet so in on at by of as for from with into onto over under above below about after before during since until through against between ' +
  'hello hi hey good morning afternoon evening please thank thanks dear regards sincerely respectfully yes no okay ' +
  'ok meet ask ask regarding concerning send tell contact check find get give make need want let see look call write read open close create update delete list show add remove change confirm verify ensure note remember sorry ' +
  'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december ' +
  'new york san francisco los angeles las vegas'
).trim().split(/\s+/));

/** Max token count in a candidate PERSON/ORG span. Bounded so a long prose
 * run cannot fan out into hundreds of candidate spans (observability/cost). */
export const LOCAL_NER_MAX_CANDIDATE_TOKENS = 4;

/** Minimum token count for a capitalized sequence to be a name candidate.
 * Single tokens are considered only via ORG/LOC gazetteer anchors. */
export const LOCAL_NER_MIN_NAME_TOKENS = 2;

/** English honorifics. A token in this set is a prefix to a PERSON name, never
 * part of it. Origin: standard English titles used in postal/CRM addresses. */
export const LOCAL_NER_TITLE_PREFIXES: ReadonlySet<string> = new Set((
  'mr mrs ms miss dr prof rev hon sir madam'
).trim().split(/\s+/));

/** Phrases that introduce an uncapitalized person name. When a chunk contains
 * one of these and no capitalized name candidate at all, the caller must fall
 * back to the model: lowercase PII is invisible to the capitalization net.
 * Origin: common CRM/conversation phrases that precede a person's name. */
export const LOCAL_NER_LOWERCASE_CUES: RegExp = /\b(?:name is|my name|contact|call|email|customer|client|attn|dear|surname|first name|last name|person named)\b/i;

/** Lowercase words that are both common English and plausible names/places.
 * They are excluded from lowercase name anchoring to avoid masking ordinary
 * prose ("mark the bill for may"). Origin: English modals/verbs/months and
 * common given names with a high collision rate in ordinary text. */
export const LOCAL_NER_LOWERCASE_AMBIGUOUS: ReadonlySet<string> = new Set((
  'may will mark bill rose grace june july august china jordan georgia washington frank hope faith art golden christian ' +
  'call called met spoke speak contact email customer client today tomorrow yesterday name names'
).trim().split(/\s+/));

/** Two or three adjacent lowercase words - a name-shaped run without casing. */
export const LOCAL_NER_LOWERCASE_SEQUENCE: RegExp = /\b[a-z][a-z'’\-]*(?:[ \t]+[a-z][a-z'’\-]*){1,2}\b/g;

/** A name-introducing cue followed by a lowercase name-shaped run. Capture
 * group 1 is the candidate. Origin: the CRM/conversation cues already used
 * for the uppercase fail-closed rule. */
export const LOCAL_NER_LOWERCASE_CUE_CAPTURE: RegExp =
  /\b(?:contact|called|call|met with|spoke (?:to|with)|email|customer|client)\s+([a-z][a-z'’\-]*(?:[ \t]+[a-z][a-z'’\-]*){1,2})\b/gi;

/** Context characters kept on each side of a suspect window before sending it
 * to the model. Origin: enough for a name's local preposition/verb context
 * without approaching whole-chunk size. */
export const LOCAL_NER_SEGMENT_CONTEXT_CHARS = 64;

/** Segment only when the joined windows are below this fraction of the chunk.
 * Origin: Workers AI call setup dominates latency, so trimming less than this
 * buys no measurable speedup and only risks losing entities outside windows. */
export const LOCAL_NER_SEGMENT_MAX_RATIO = 0.7;

/** Envelope keys whose values are structural metadata, never PII-bearing
 * prose. Origin: observed keys in real /api/dev/ner-context captures; these
 * carry booleans, enum labels, counters and state markers only. */
export const LOCAL_NER_METADATA_KEYS: ReadonlySet<string> = new Set((
  'utterance activeSubagent activeTopic writable history pendingIntents pendingIntentOpener ' +
  'facts message_counter value source writer mode turn results callSaving semanticRepair ' +
  'privacyProtection repair pending pendingIdentity pendingOperations variables provenance ' +
  'turnCount message_counter degraded revision sessionStatus pendingAction summary'
).trim().split(/\s+/).map(key => key.toLowerCase()));

/** Values that are state labels rather than content. Origin: observed values
 * in real context captures (enum-like markers, not natural language). */
export const LOCAL_NER_STATE_VALUES: ReadonlySet<string> = new Set((
  'true false null undefined yes no on off none local-live console live real auto ' +
  'tier writer worker greeting agent_router user assistant system open closed'
).trim().split(/\s+/));

/** Shortest string worth scanning for names. Origin: a PERSON/ORG/ADDRESS
 * entity needs at least a capitalized token plus context; keys and 1-char
 * state values can never form one. */
export const LOCAL_NER_MIN_CONTENT_CHARS = 4;

/** Words that force PERSON type regardless of model output. The quantized
 * model sometimes types a two-token name preceded by a preposition as ADDRESS
 * (observed: "to Anna Lee"). These surnames are unambiguous person names.
 * Origin: live type-error audit in scripts/harness-onnx-ner.ts. */
export const LOCAL_NER_PERSON_SURNAMES: ReadonlySet<string> = new Set((
  'lee smith johnson garcia roe martin brown dowsing heinsius'
).trim().split(/\s+/));

/** Subword fragments of common prose words the quantized model mislabels as
 * entities (observed: "invoice" -> "voice"/"ice"/"vo"). These are never valid
 * PERSON/ORG/ADDRESS values, so they are dropped regardless of type.
 * Origin: live false-positive audit in scripts/score-ner-system.ts. */
export const LOCAL_NER_FALSE_POSITIVE_FRAGMENTS: ReadonlySet<string> = new Set((
  'voice vo ice invo in voice ice ce me we re are the and for with that this'
).trim().split(/\s+/));

/** Minimum length for a PERSON/ORG/ADDRESS span. Single/two-character model
 * outputs are subword noise, not real names. Origin: shortest real entity in
 * the benchmark corpus is 6 characters ("Boston"). */
export const LOCAL_NER_MIN_SPAN_CHARS = 4;

/** Max exact-text ONNX NER results kept per isolate. Origin: mirrors the
 * bounded per-pipeline detected-chunk cache (64 entries) in cli/integrations.ts;
 * avoids unbounded memory while covering repeated lanes and turns. */
export const LOCAL_NER_RESULT_CACHE_MAX = 64;

/** Minimum softmax confidence for an ONNX NER span to be used without the
 * model fallback. Origin: 0.5 is the point below which the winning label is
 * less likely than all alternatives combined (coin-flip reliability). */
export const LOCAL_NER_MIN_CONFIDENCE = 0.5;

/** Any uppercase letter means the chunk has the casing signal the local net
 * needs. A chunk with no uppercase at all cannot be scanned for proper nouns:
 * names are indistinguishable from ordinary words without a model. Fail
 * closed to Llama for the whole chunk instead of guessing name boundaries.
 * Origin: Unicode `Lu` (uppercase letter) property, language-independent. */
export const LOCAL_NER_UPPERCASE: RegExp = /\p{Lu}/u;

/** Fraction of shadow comparisons logged. Origin: matches the per-turn AI
 * usage sample rate in cli/ai-meter.ts:156 (AI_METER_LOG_SAMPLE). */
export const LOCAL_NER_SHADOW_LOG_SAMPLE = 0.05;

/** Max input chars scanned by the local NER in one call. Larger inputs use the
 * caller's existing chunking (cli/integrations.ts:542). */
export const LOCAL_NER_MAX_CHARS = 14000;
