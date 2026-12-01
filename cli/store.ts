import { createHmac, randomBytes } from 'node:crypto';
import { assert, canonical, hash, type Bundle } from './common.ts';
import { integrationSettings, legacyIntegrations, type IntegrationSettings } from './integrations.ts';
import { outputSchema } from './action-output.ts';

const STORE_TEXT_ENCODER = new TextEncoder();
const STORE_TEXT_DECODER = new TextDecoder();

async function gzipBytes(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([canonical(value)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function gunzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<any> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}
async function gzip(value:unknown) {
  return Buffer.from(await gzipBytes(value)).toString('base64');
}
async function gunzip(value:string) {
  const buf = Buffer.from(value, 'base64');
  return gunzipBytes(new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
}

export interface Session {
  integrationMetrics?:{operation:string;lane?:'input'|'output';status:'success'|'failure';durationMs:number}[];
  // Salesforce adapter disabled: actorId?:string;
  // Real action mode (1action-searcher dispatch): validated at init from context.
  sfOrg?:string; sfChannelId?:string;
  // Legacy preview marker: never allow caller-provided facts into execution.
  activationOutputsProvided?:boolean;
  integrations?:IntegrationSettings;
  piiMap?:{original:string;synthetic:string;type:string}[];
  handoff?:{channel:string;pausedAt:number;reasoning?:string};
  // Needle disabled: activatedTools?:string[];
  timeZone?:string;
  inputForm?:{functionName:string;properties:string[];caption:string};
  schemaVersion: 1; id: string; tenant: string; subject: string; channel: string; bundleHash: string;
  version: number; created: number; updated: number; contentExpires: number;
  variables: Record<string,any>; provenance: Record<string,any>; activeSubagent: string; activeTopic: string;
  turn: number; pending: any; confirmed: boolean; degraded: boolean; pendingIntents: string[]; pendingIdentity?:any; pendingOperations?:Record<string,any[]>;
  history: any[]; trace: any[]; genesis: Record<string,any>; transferTimes: number[];
  working: any|null; promptContext?:Record<string,any>;
  mockWait?:boolean; allowExtraOutputKeys?:boolean; dependencyOutputs?:Record<string,any>;
  goal?:{objective:string;status:string;tasks:any[]};
  reasoning?: {provider:string;model:string};
  traceCount?:number; ended?:boolean;
  traceOffset?:number;
}
/** Minimum gap between retention-cleanup attempts per isolate. The D1
 * maintenance claim inside cleanup() already arbitrates globally (at most
 * one GC batch per minute), but without this guard every command — every
 * turn — still pays the claim UPSERT. Warm isolates skip it within the
 * window; GC still runs at least once per minute per active isolate. Same
 * pattern as the RPC nonce purge throttle in
 * tubot-sf-auth/src/rpc-signing.ts. */
const CLEANUP_ATTEMPT_INTERVAL_MS = 60_000;
let lastCleanupAttemptMs = Number.NEGATIVE_INFINITY;

/** Test isolation for the cleanup throttle. */
export function __resetStoreCleanupThrottleForTests(): void {
  lastCleanupAttemptMs = Number.NEGATIVE_INFINITY;
}

/** Owner -> acquire timestamp for the lease-refresh throttle in save().
 * Module-level (per isolate): owners never leave the execution chain that
 * acquired them, so a hit always means "this isolate acquired this lease
 * recently". Unknown owners (unit-test fixtures, foreign holders) always
 * refresh: when in doubt, extend. */
const leaseAcquiredAt = new Map<string, number>();
/** Minimum lease age before save() rewrites its expiry. Acquire grants 240s;
 * refreshing only past 60s keeps >=180s headroom while skipping the UPDATE
 * row on the clustered saves of a normal turn (pending+complete+steps+final).
 * D1 bills rows written, so this is the cheapest per-turn cut available. */
const LEASE_REFRESH_AFTER_MS = 60_000;
/** Bound for the throttle map: crashed turns never release, so sweep stale
 * entries once the map grows past this. */
const LEASE_THROTTLE_MAP_MAX = 2000;

/** (token(tenant),session) -> pending action names. The lease serializes
 * intent writers, so the holder's own writes (applied on successful save
 * below) keep this exact; foreign isolates scan on first use. Saves a full
 * intent-table scan + per-row decrypt on every dispatch after the first. */
const pendingIntentCache = new Map<string, Set<string>>();
/** (token(tenant),subject) -> wrapped content-key ciphertext. Ciphertext is
 * D1-equivalent (no plaintext widens isolate-wide); decryption stays
 * per-request. Saves one SELECT per Store instance per subject (several per
 * turn: registration, load, seal paths each build their own Store). */
const wrappedKeyCache = new Map<string, string>();
/** Test isolation for the module caches above (same precedent as the cleanup
 * throttle reset). */
export function __resetStoreCachesForTests(): void {
  pendingIntentCache.clear();
  wrappedKeyCache.clear();
  leaseAcquiredAt.clear();
  loadInvariantCache.clear();
}
export function sessionView(s:Session,bundle?:Bundle) {
  const sessionStatus=s.handoff?'HANDOFF_PAUSED' as const:s.working?.awaiting?'AWAITING_STUB' as const:s.ended?'ENDED' as const:'OPEN' as const;
  const last=s.trace.at(-1);
  const pending=s.working?.awaiting;
  const action=pending?.kind==='action'?bundle?.policy.actions[pending.action]:undefined;
  const pendingAction=pending&&action?{...pending,outputSchema:outputSchema(action)}:pending??null;
  return {integrationMetrics:s.integrationMetrics??[],integrations:integrationSettings({},s.integrations??legacyIntegrations),handoff:s.handoff??null,revision:s.version,sessionStatus,pendingAction,turnCount:s.traceCount??s.trace.length,mockWait:s.mockWait===true,allowExtraOutputKeys:s.allowExtraOutputKeys===true,summary:{sessionStatus,outcome:s.handoff?'HANDOFF_PAUSED':s.working?.awaiting?'AWAITING_STUB':last?.failure?'FAILED':last?.warnings?.length?'COMPLETED_WITH_WARNINGS':'COMPLETED',provider:s.reasoning?.provider,model:s.reasoning?.model}};
}
/** (token(tenant),session,version) -> verified load invariants. The closure
 * COUNT and the decision-chain scan are O(history) rows on every load;
 * session versions bump on every save and both row sets are append-only
 * per version, so a memoized entry for the current version is exact.
 * Repeat loads within a version (snapshot polls, turn retries, multi-read
 * turns) skip both scans. Bounded FIFO, isolate-local. */
const loadInvariantCache = new Map<string,{count:number;first:number|null;last:number|null;entries:number;head:string}>();
const LOAD_INVARIANT_CACHE_MAX = 2000;
function pruneLoadInvariantCache() {
  while(loadInvariantCache.size>LOAD_INVARIANT_CACHE_MAX)loadInvariantCache.delete(loadInvariantCache.keys().next().value!);
}
export class Store {
  private key: CryptoKey|null = null;
  private contentKeys=new Map<string,CryptoKey>();
  constructor(private db: D1Database, private secret: string,private history:'full'|'latest'='full') {
    assert(/^[0-9a-f]{64}$/i.test(secret ?? ''),'STATE_KEY_REQUIRED_32_BYTE_HEX');
  }
  token(value: string) { return createHmac('sha256',this.secret).update(value).digest('hex'); }
  private async cryptoKey() { return this.key ??= await crypto.subtle.importKey('raw',Buffer.from(this.secret,'hex'),'AES-GCM',false,['encrypt','decrypt']); }
  private async subjectKey(tenant:string,subject:string,create=false):Promise<CryptoKey> {
    const reference=tenant+':'+subject;if(this.contentKeys.has(reference))return this.contentKeys.get(reference)!;
    const cacheKey=this.token(tenant)+':'+subject;
    const cachedWrapped=wrappedKeyCache.get(cacheKey);
    let row=cachedWrapped?{wrapped:cachedWrapped}:await this.db.prepare('SELECT wrapped FROM content_keys WHERE tenant=? AND subject=?').bind(this.token(tenant),subject).first<any>();
    if(!row && create) {
      const wrapped=await this.encrypt(tenant,'key:'+subject,Buffer.from(randomBytes(32)).toString('base64'),await this.cryptoKey());
      await this.db.prepare('INSERT INTO content_keys(tenant,subject,wrapped) VALUES(?,?,?) ON CONFLICT(tenant,subject) DO NOTHING').bind(this.token(tenant),subject,wrapped).run();
      row=await this.db.prepare('SELECT wrapped FROM content_keys WHERE tenant=? AND subject=?').bind(this.token(tenant),subject).first<any>();
    }
    assert(row,'SUBJECT_CONTENT_KEY_ERASED');
    if(wrappedKeyCache.size>2000)wrappedKeyCache.clear();
    wrappedKeyCache.set(cacheKey,row.wrapped);
    const raw=await this.decrypt(tenant,'key:'+subject,row.wrapped,await this.cryptoKey());
    const key=await crypto.subtle.importKey('raw',Buffer.from(raw,'base64'),'AES-GCM',false,['encrypt','decrypt']);this.contentKeys.set(reference,key);return key;
  }
  private async encrypt(tenant:string,id:string,value:unknown,key:CryptoKey) {
    const iv = Buffer.from(randomBytes(12));
    // Gzip directly to Uint8Array before AES-GCM (eliminates intermediate base64 round-trip).
    const gz = await gzipBytes(value);
    const bytes = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:STORE_TEXT_ENCODER.encode(tenant+':'+id)},key,gz);
    return iv.toString('base64')+'.'+Buffer.from(bytes).toString('base64');
  }
  private async decrypt(tenant: string,id: string,value: string,key:CryptoKey) {
    const [iv,body]=value.split('.');
    let plain: ArrayBuffer;
    try { plain = await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64'),additionalData:STORE_TEXT_ENCODER.encode(tenant+':'+id)},key,Buffer.from(body,'base64')); }
    catch { throw new Error('STATE_INTEGRITY_FAILED'); }
    const bytes = new Uint8Array(plain);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      try { return await gunzipBytes(bytes); }
      catch { throw new Error('STATE_INTEGRITY_FAILED'); }
    }
    try { return JSON.parse(STORE_TEXT_DECODER.decode(plain)); }
    catch { throw new Error('STATE_INTEGRITY_FAILED'); }
  }
  async seal(tenant:string,id:string,value:unknown,subject?:string) {
    const session=id.split(':')[0];
    const reference=subject??(await this.db.prepare('SELECT subject FROM subject_sessions WHERE tenant=? AND session=?').bind(this.token(tenant),session).first<{subject:string}>())?.subject;
    if(!reference)return this.encrypt(tenant,id,value,await this.cryptoKey());
    return 'v2.'+reference+'.'+await this.encrypt(tenant,id,value,await this.subjectKey(tenant,reference));
  }
  async open(tenant:string,id:string,value:string) {
    if(!value.startsWith('v2.'))return this.decrypt(tenant,id,value,await this.cryptoKey());
    const [,subject,...body]=value.split('.');return this.decrypt(tenant,id,body.join('.'),await this.subjectKey(tenant,subject));
  }
  async auditRead(tenant:string,id:string,operation:'export'|'inspect'|'turns') {
    await this.db.prepare('INSERT INTO content_reads(id,tenant,session,operation,at) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),this.token(tenant),id,operation,Date.now()).run();
  }
  async eraseSubject(tenant:string,subject:string) {
    const tenantRef=this.token(tenant),subjectRef=this.token(subject);
    const scope='subject:'+subjectRef,scopeOwner=await this.acquire(tenant,scope),held:{id:string;owner:string}[]=[];
    try {
    const sessions=await this.db.prepare('SELECT session FROM subject_sessions WHERE tenant=? AND subject=?').bind(tenantRef,subjectRef).all<any>();
    const statements=[this.db.prepare('DELETE FROM content_keys WHERE tenant=? AND subject=?').bind(tenantRef,subjectRef)];
    for(const row of sessions.results){
      held.push({id:row.session,owner:await this.acquire(tenant,row.session)});
      for(const table of ['messages','intents','leases','session_turns','invocation_sessions','session_registrations'])statements.push(this.db.prepare('DELETE FROM '+table+' WHERE tenant=? AND session=?').bind(tenantRef,row.session));
      statements.push(this.db.prepare('DELETE FROM sessions WHERE tenant=? AND id=?').bind(tenantRef,row.session));
    }
    statements.push(this.db.prepare('DELETE FROM subject_sessions WHERE tenant=? AND subject=?').bind(tenantRef,subjectRef));
    await this.db.batch(statements);this.contentKeys.delete(tenant+':'+subjectRef);
    for(const row of sessions.results)pendingIntentCache.delete(tenantRef+':'+row.session);
    wrappedKeyCache.delete(tenantRef+':'+subjectRef);
    return {erasedSessions:sessions.results.length,decisionTraceRetained:true};
    } finally {for(const lease of held)await this.release(tenant,lease.id,lease.owner);await this.release(tenant,scope,scopeOwner);}
  }
  async load(tenant: string,id: string,history=this.history): Promise<Session> {
    const row = await this.db.prepare('SELECT payload, schema_version, version FROM sessions WHERE tenant=? AND id=?').bind(this.token(tenant),id).first<any>();
    assert(row,'SESSION_NOT_FOUND'); assert(row.schema_version===1,'UNSUPPORTED_STATE_VERSION');
    const session = await this.open(tenant,id,row.payload) as Session & {workingCompressed?:string};
    if(session.workingCompressed!==undefined){session.working=await gunzip(session.workingCompressed);delete session.workingCompressed;}
    assert(session.schemaVersion===1 && session.tenant===tenant && session.id===id && session.version===row.version,'STATE_VERSION_OR_TENANT_MISMATCH');
    const invKey=this.token(tenant)+':'+id+':'+row.version;
    const invHit=loadInvariantCache.get(invKey);
    if(session.traceCount!==undefined) {
      const records=await this.db.prepare('SELECT turn,payload FROM session_turns WHERE tenant=? AND session=? ORDER BY turn '+(history==='latest'?'DESC LIMIT 1':'ASC')).bind(this.token(tenant),id).all<any>();
      session.traceOffset=history==='latest'?Math.max(0,session.traceCount-1):0;
      if(history==='latest') {
        if(invHit && invHit.count>=0) {
          assert(invHit.count===session.traceCount && (!invHit.count || invHit.first===0 && invHit.last===invHit.count-1),'CONTENT_TRACE_CLOSURE_FAILED');
        } else {
          const closure=await this.db.prepare('SELECT COUNT(*) AS count,MIN(turn) AS first,MAX(turn) AS last FROM session_turns WHERE tenant=? AND session=?').bind(this.token(tenant),id).first<{count:number;first:number|null;last:number|null}>();
          assert(closure?.count===session.traceCount && (!closure.count || closure.first===0 && closure.last===closure.count-1),'CONTENT_TRACE_CLOSURE_FAILED');
          loadInvariantCache.set(invKey,{count:closure!.count,first:closure!.first,last:closure!.last,entries:invHit?.entries??-1,head:invHit?.head??''});
          pruneLoadInvariantCache();
        }
      }
      assert(records.results.length+session.traceOffset===session.traceCount,'CONTENT_TRACE_CLOSURE_FAILED');
      session.trace=await Promise.all(records.results.map(row=>this.open(tenant,id+':turn:'+row.turn,row.payload)));
      assert(session.trace.every((turn,index)=>turn.turnId===index+session.traceOffset!),'CONTENT_TRACE_SEQUENCE_FAILED');
    }
    if(invHit && invHit.entries>=0) {
      // Version-pinned verify hit: same decision rows as the cached check.
    } else {
      const verified=await this.verify(tenant,id);
      const entry=loadInvariantCache.get(invKey)??{count:-1,first:null,last:null,entries:-1,head:''};
      entry.entries=verified.entries;entry.head=verified.head;
      loadInvariantCache.set(invKey,entry);
      pruneLoadInvariantCache();
    }
    return session;
  }
  async version(tenant:string,id:string) {
    const row=await this.db.prepare('SELECT version FROM sessions WHERE tenant=? AND id=?').bind(this.token(tenant),id).first<{version:number}>();
    assert(row,'SESSION_NOT_FOUND');return row.version;
  }
  async turns(tenant:string,id:string,after=-1) {
    assert(Number.isInteger(after) && after>=-1,'TURN_CURSOR_INVALID');
    await this.auditRead(tenant,id,'turns');
    const s=await this.load(tenant,id,'latest');
    const rows=await this.db.prepare('SELECT turn,payload FROM session_turns WHERE tenant=? AND session=? AND turn>? AND turn<? ORDER BY turn').bind(this.token(tenant),id,after,s.traceCount??s.trace.length).all<{turn:number;payload:string}>();
    const turns=await Promise.all(rows.results.map(row=>this.open(tenant,id+':turn:'+row.turn,row.payload)));
    if(s.working?.awaiting)turns.push(s.working.turn);
    return {turns,revision:s.version,cursor:s.working?.awaiting?s.working.turn.turnId-1:(s.traceCount??s.trace.length)-1,sessionStatus:s.working?.awaiting?'AWAITING_STUB':s.ended?'ENDED':'OPEN',pendingAction:s.working?.awaiting??null};
  }
  async register(id:string,tenant:string,session:string,value:unknown) {
    const s=await this.load(tenant,session,'latest');
    const locator=await this.encrypt('session-registration',id,{tenant,session},await this.cryptoKey());
    const payload=await this.seal(tenant,session+':registration:'+id,value,s.subject);
    await this.db.prepare('INSERT INTO session_registrations(id,tenant,session,locator,payload,expires) VALUES(?,?,?,?,?,?)').bind(id,this.token(tenant),session,locator,payload,s.contentExpires).run();
  }
  async registration(id:string) {
    const row=await this.db.prepare('SELECT tenant,session,locator,payload FROM session_registrations WHERE id=? AND expires>?').bind(id,Date.now()).first<{tenant:string;session:string;locator:string;payload:string}>();
    assert(row,'SESSION_NOT_FOUND');
    const locator=await this.decrypt('session-registration',id,row.locator,await this.cryptoKey());
    assert(this.token(locator.tenant)===row.tenant && locator.session===row.session,'STATE_VERSION_OR_TENANT_MISMATCH');
    return {tenant:locator.tenant as string,session:row.session,value:await this.open(locator.tenant,row.session+':registration:'+id,row.payload)};
  }
  async unregister(id:string) {await this.db.prepare('DELETE FROM session_registrations WHERE id=?').bind(id).run();}
  async cleanup() {
    const now=Date.now();
    if(now>=lastCleanupAttemptMs && now-lastCleanupAttemptMs<CLEANUP_ATTEMPT_INTERVAL_MS)return;
    lastCleanupAttemptMs=now;
    const claimed=await this.db.prepare('INSERT INTO maintenance(key,next) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET next=excluded.next WHERE maintenance.next<=?').bind('retention',now+60000,now).run();
    if(!claimed.meta.changes)return;
    // Bounded batch cleanup: select up to 100 expired sessions & traces using
    // indexed expiry scans instead of full-scanning 10 tables every 60s.
    const CLEANUP_BATCH_LIMIT = 100;
    const [expiredSessionsRes, expiredTracesRes] = await Promise.all([
      this.db.prepare('SELECT tenant, id FROM sessions WHERE content_expires<? LIMIT ?').bind(now, CLEANUP_BATCH_LIMIT).all<{ tenant: string; id: string }>(),
      this.db.prepare('SELECT tenant, session FROM trace_retention WHERE expires<? LIMIT ?').bind(now, CLEANUP_BATCH_LIMIT).all<{ tenant: string; session: string }>(),
    ]);
    const expiredSessions = expiredSessionsRes.results ?? [];
    const expiredTraces = expiredTracesRes.results ?? [];
    const cleanupStmts: D1PreparedStatement[] = [
      this.db.prepare('DELETE FROM session_registrations WHERE rowid IN (SELECT rowid FROM session_registrations WHERE expires<? LIMIT ?)').bind(now, CLEANUP_BATCH_LIMIT),
    ];
    for (const s of expiredSessions) {
      cleanupStmts.push(
        this.db.prepare('DELETE FROM messages WHERE tenant=? AND session=?').bind(s.tenant, s.id),
        this.db.prepare('DELETE FROM intents WHERE tenant=? AND session=?').bind(s.tenant, s.id),
        this.db.prepare('DELETE FROM leases WHERE tenant=? AND session=?').bind(s.tenant, s.id),
        this.db.prepare('DELETE FROM session_turns WHERE tenant=? AND session=?').bind(s.tenant, s.id),
        this.db.prepare('DELETE FROM subject_sessions WHERE tenant=? AND session=?').bind(s.tenant, s.id),
        this.db.prepare('DELETE FROM sessions WHERE tenant=? AND id=?').bind(s.tenant, s.id),
      );
    }
    for (const tr of expiredTraces) {
      cleanupStmts.push(
        this.db.prepare('DELETE FROM content_reads WHERE tenant=? AND session=?').bind(tr.tenant, tr.session),
        this.db.prepare('DELETE FROM decisions WHERE tenant=? AND session=?').bind(tr.tenant, tr.session),
        this.db.prepare('DELETE FROM trace_retention WHERE tenant=? AND session=?').bind(tr.tenant, tr.session),
      );
    }
    if (expiredSessions.length > 0) {
      cleanupStmts.push(
        this.db.prepare('DELETE FROM content_keys WHERE NOT EXISTS(SELECT 1 FROM subject_sessions s WHERE s.tenant=content_keys.tenant AND s.subject=content_keys.subject)'),
      );
    }
    await this.db.batch(cleanupStmts);
  }
  async create(session: Session) {
    const scope='subject:'+session.subject,owner=await this.acquire(session.tenant,scope);
    try {
    await this.subjectKey(session.tenant,session.subject,true);
    await this.db.prepare('INSERT INTO subject_sessions(tenant,session,subject) VALUES(?,?,?)').bind(this.token(session.tenant),session.id,session.subject).run();
    const retention=new Date(session.created);retention.setUTCMonth(retention.getUTCMonth()+13);
    await this.db.batch([
      this.db.prepare('INSERT INTO sessions(tenant,id,version,schema_version,payload,created,updated,content_expires) VALUES(?,?,?,1,?,?,?,?)').bind(this.token(session.tenant),session.id,session.version,await this.seal(session.tenant,session.id,session,session.subject),session.created,session.updated,session.contentExpires),
      this.db.prepare('INSERT INTO trace_retention(tenant,session,expires) VALUES(?,?,?)').bind(this.token(session.tenant),session.id,retention.getTime())
    ]);
    } finally {await this.release(session.tenant,scope,owner);}
  }
  async acquire(tenant: string,id: string): Promise<string> {
    const owner=crypto.randomUUID(),now=Date.now();
    const result=await this.db.prepare('INSERT INTO leases(tenant,session,owner,expires) VALUES(?,?,?,?) ON CONFLICT(tenant,session) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE leases.expires<?')
      .bind(this.token(tenant),id,owner,now+240000,now).run();
    assert(result.meta.changes===1,'SESSION_BUSY');
    if(leaseAcquiredAt.size>=LEASE_THROTTLE_MAP_MAX)for(const [key,at] of leaseAcquiredAt)if(now-at>600000)leaseAcquiredAt.delete(key);
    leaseAcquiredAt.set(owner,now);
    return owner;
  }
  async release(tenant: string,id: string,owner: string) {
    leaseAcquiredAt.delete(owner);
    await this.db.prepare('DELETE FROM leases WHERE tenant=? AND session=? AND owner=?').bind(this.token(tenant),id,owner).run();
  }
  async save(session: Session, owner: string, extra?: {intent?:{key:string;payload:any}; message?:{id:string;result:any}; decision?:any}) {
    const previous=session.version,next=previous+1,updated=Date.now();
    const {traceOffset=0,...content}=session;
    const compact:any={...content,version:next,updated,trace:[],traceCount:traceOffset+session.trace.length};
    if(compact.working?.execution){compact.workingCompressed=await gzip(compact.working);compact.working=null;}
    // Legitimate two-tool turns with rich CRM rows (contact record fanned
    // out across model inputs, results and the execution journal) exceed
    // 256KB; 512KB fits real workloads while still tripping runaway
    // retry spirals (which also hit MODEL_BUDGET first).
    assert(new TextEncoder().encode(canonical(compact)).byteLength<=512*1024,'SESSION_SIZE_BUDGET');
    const payload=await this.seal(session.tenant,session.id,compact,session.subject);
    const tenant=this.token(session.tenant);
    const commands=[this.db.prepare('UPDATE sessions SET version=?,payload=?,updated=? WHERE tenant=? AND id=? AND version=? AND EXISTS(SELECT 1 FROM leases WHERE tenant=? AND session=? AND owner=? AND expires>?)')
      .bind(next,payload,updated,tenant,session.id,previous,tenant,session.id,owner,Date.now())];
    // Guard every dependent write by the same successful CAS and lease owner.
    const guard='SELECT 1 FROM sessions s JOIN leases l ON l.tenant=s.tenant AND l.session=s.id WHERE s.tenant=? AND s.id=? AND s.version=? AND l.owner=?';
    const params=[tenant,session.id,next,owner];
    // Completed content is encrypted separately from bounded live session state.
    // Insertions share the same CAS; turns are always completed on save and
    // first-write-wins on conflict.
    for(const turn of session.trace.slice(Math.max(0,(session.traceCount??0)-traceOffset)))commands.push(this.db.prepare(`INSERT INTO session_turns(tenant,session,turn,payload,completed) SELECT ?,?,?,?,? WHERE EXISTS(${guard}) ON CONFLICT(tenant,session,turn) DO NOTHING`)
      .bind(tenant,session.id,turn.turnId,await this.seal(session.tenant,session.id+':turn:'+turn.turnId,turn,session.subject),1,...params));
    if(extra?.intent) commands.push(this.db.prepare(`INSERT INTO intents(tenant,session,key,payload) SELECT ?,?,?,? WHERE EXISTS(${guard}) ON CONFLICT(tenant,session,key) DO UPDATE SET payload=excluded.payload`)
      .bind(tenant,session.id,extra.intent.key,await this.seal(session.tenant,session.id+':'+extra.intent.key,extra.intent.payload,session.subject),...params));
    if(extra?.message) {
      // Dedup stub, not a full turn copy: the same turn is already stored
      // once in session_turns. message() resolves the stub via session_turns.
      // Storing the full turn here doubled ~870MB of D1 payload (identical
      // LENGTH distributions in messages and session_turns). Old rows that
      // hold a full turn still resolve directly in message().
      const turn = extra.message.result;
      const stub = { dedup: 1 as const, turnId: turn?.turnId ?? null, messageHash: turn?.messageHash ?? null };
      commands.push(this.db.prepare(`INSERT INTO messages(tenant,session,key,payload) SELECT ?,?,?,? WHERE EXISTS(${guard})`)
        .bind(tenant,session.id,this.token(extra.message.id),await this.seal(session.tenant,session.id+':message:'+this.token(extra.message.id),stub,session.subject),...params));
    }
    if(extra?.decision) {
      const rows=await this.db.prepare('SELECT sequence,hash FROM decisions WHERE tenant=? AND session=? ORDER BY sequence DESC LIMIT 1').bind(tenant,session.id).first<any>();
      const sequence=(rows?.sequence ?? 0)+1,previousHash=rows?.hash ?? 'genesis';
      const decision={sequence,previousHash,...extra.decision};
      const digest=this.token(canonical(decision));
      commands.push(this.db.prepare(`INSERT INTO decisions(tenant,session,sequence,payload,hash) SELECT ?,?,?,?,? WHERE EXISTS(${guard})`)
        .bind(tenant,session.id,sequence,canonical(decision),digest,...params));
    }
    // Lease-refresh throttle: the acquire grant covers 240s, so a clustered
    // turn's saves (pending+complete+steps+final, seconds apart) skip the
    // expiry rewrite and save one D1 row each. Refresh only when the lease
    // is actually aging (>60s) or the owner is unknown (fixtures, foreign
    // holders): lock semantics unchanged, worst case is today's behavior.
    const acquiredAt=leaseAcquiredAt.get(owner);
    if(acquiredAt===undefined || Date.now()-acquiredAt>LEASE_REFRESH_AFTER_MS) {
      commands.push(this.db.prepare('UPDATE leases SET expires=? WHERE tenant=? AND session=? AND owner=?').bind(Date.now()+240000,tenant,session.id,owner));
      if(acquiredAt!==undefined)leaseAcquiredAt.set(owner,Date.now());
    }
    const result=await this.db.batch(commands);
    assert(result[0].meta.changes===1,'STATE_VERSION_CONFLICT');
    // Batch is atomic: success proves the intent row landed, so mirror it
    // into the pending cache (present entries only; misses re-scan). Failed
    // saves throw above and leave the cache untouched: no phantom pendings.
    if(extra?.intent) {
      const set=pendingIntentCache.get(tenant+':'+session.id);
      if(set) {
        const payload=extra.intent.payload as {status?:unknown;action?:unknown;invocation?:{action?:unknown}};
        const name=typeof payload.action==='string'?payload.action:typeof payload.invocation?.action==='string'?payload.invocation.action:undefined;
        if(name) { if(payload.status==='pending')set.add(name); else set.delete(name); }
      }
    }
    session.version=next;session.updated=updated;
    session.traceCount=compact.traceCount;
    // Propagate verified invariant forward to the new version so a post-save
    // store.load() in the same isolate does not re-scan the entire decisions chain.
    const prevInvKey = tenant + ':' + session.id + ':' + previous;
    const prevInv = loadInvariantCache.get(prevInvKey);
    if (prevInv) {
      const nextInvKey = tenant + ':' + session.id + ':' + next;
      const newCount = compact.traceCount;
      loadInvariantCache.set(nextInvKey, {
        count: newCount,
        first: newCount > 0 ? 0 : null,
        last: newCount > 0 ? newCount - 1 : null,
        entries: prevInv.entries >= 0 ? prevInv.entries + (extra?.decision ? 1 : 0) : -1,
        head: prevInv.head,
      });
      loadInvariantCache.delete(prevInvKey);
      pruneLoadInvariantCache();
    }
  }
  async message(tenant: string,id: string,message: string) {
    const key=this.token(message);
    const row=await this.db.prepare('SELECT payload FROM messages WHERE tenant=? AND session=? AND key=?').bind(this.token(tenant),id,key).first<any>();
    if(!row) return null;
    const opened = await this.open(tenant,id+':message:'+key,row.payload);
    // New rows are dedup stubs pointing at the canonical session_turns row;
    // old rows hold the full turn inline and return directly.
    if(opened && typeof opened==='object' && (opened as {dedup?: unknown}).dedup===1) {
      const turnId = (opened as {turnId?: unknown}).turnId;
      if(typeof turnId!=='number' || !Number.isInteger(turnId)) return null;
      const turnRow = await this.db.prepare('SELECT payload FROM session_turns WHERE tenant=? AND session=? AND turn=?').bind(this.token(tenant),id,turnId).first<any>();
      if(!turnRow) return null;
      return this.open(tenant,id+':turn:'+turnId,turnRow.payload);
    }
    return opened;
  }
  async intent(tenant: string,id: string,key: string) {
    const row=await this.db.prepare('SELECT payload FROM intents WHERE tenant=? AND session=? AND key=?').bind(this.token(tenant),id,key).first<any>();
    return row ? this.open(tenant,id+':'+key,row.payload) : null;
  }
  async pendingActions(tenant:string,id:string) {
    const cacheKey=this.token(tenant)+':'+id;
    const hit=pendingIntentCache.get(cacheKey);
    if(hit)return [...hit];
    const rows=await this.db.prepare('SELECT key,payload FROM intents WHERE tenant=? AND session=?').bind(this.token(tenant),id).all<any>();
    const actions=[];
    for(const row of rows.results) {
      const value=await this.open(tenant,id+':'+row.key,row.payload);
      if(value.status==='pending')actions.push(value.action);
    }
    if(pendingIntentCache.size>2000)pendingIntentCache.clear();
    pendingIntentCache.set(cacheKey,new Set(actions));
    return actions;
  }
  async verify(tenant: string,id: string) {
    const rows=await this.db.prepare('SELECT sequence,payload,hash FROM decisions WHERE tenant=? AND session=? ORDER BY sequence').bind(this.token(tenant),id).all<any>();
    let previous='genesis',sequence=0;
    for (const row of rows.results) {
      const value = JSON.parse(row.payload);
      // Saves store canonical JSON. Older equivalent encodings still verify through canonicalization.
      assert(row.sequence === ++sequence && value.previousHash === previous &&
        (this.token(row.payload) === row.hash || this.token(canonical(value)) === row.hash), 'TRACE_INTEGRITY_FAILED');
      previous = row.hash;
    }
    return {entries:sequence,head:previous};
  }
}
