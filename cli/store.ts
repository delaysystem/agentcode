import { createHmac, randomBytes } from 'node:crypto';
import { assert, canonical, hash } from './common.ts';

export interface Session {
  schemaVersion: 1; id: string; tenant: string; subject: string; channel: string; bundleHash: string;
  version: number; created: number; updated: number; contentExpires: number;
  variables: Record<string,any>; provenance: Record<string,any>; activeSubagent: string; activeTopic: string;
  turn: number; pending: any; confirmed: boolean; degraded: boolean; pendingIntents: string[]; pendingIdentity?:any; pendingOperations?:Record<string,any[]>;
  history: any[]; trace: any[]; genesis: Record<string,any>; transferTimes: number[];
  working: any|null; promptContext?:Record<string,any>;
  goal?:{objective:string;status:string;tasks:any[]};
  reasoning?: {provider:string;model:string};
  traceCount?:number; ended?:boolean;
}
export class Store {
  private key: CryptoKey|null = null;
  private contentKeys=new Map<string,CryptoKey>();
  constructor(private db: D1Database, private secret: string) {
    assert(/^[0-9a-f]{64}$/i.test(secret ?? ''),'STATE_KEY_REQUIRED_32_BYTE_HEX');
  }
  token(value: string) { return createHmac('sha256',this.secret).update(value).digest('hex'); }
  private async cryptoKey() { return this.key ??= await crypto.subtle.importKey('raw',Buffer.from(this.secret,'hex'),'AES-GCM',false,['encrypt','decrypt']); }
  private async subjectKey(tenant:string,subject:string,create=false):Promise<CryptoKey> {
    const reference=tenant+':'+subject;if(this.contentKeys.has(reference))return this.contentKeys.get(reference)!;
    let row=await this.db.prepare('SELECT wrapped FROM content_keys WHERE tenant=? AND subject=?').bind(this.token(tenant),subject).first<any>();
    if(!row && create) {
      const wrapped=await this.encrypt(tenant,'key:'+subject,Buffer.from(randomBytes(32)).toString('base64'),await this.cryptoKey());
      await this.db.prepare('INSERT INTO content_keys(tenant,subject,wrapped) VALUES(?,?,?) ON CONFLICT(tenant,subject) DO NOTHING').bind(this.token(tenant),subject,wrapped).run();
      row=await this.db.prepare('SELECT wrapped FROM content_keys WHERE tenant=? AND subject=?').bind(this.token(tenant),subject).first<any>();
    }
    assert(row,'SUBJECT_CONTENT_KEY_ERASED');
    const raw=await this.decrypt(tenant,'key:'+subject,row.wrapped,await this.cryptoKey());
    const key=await crypto.subtle.importKey('raw',Buffer.from(raw,'base64'),'AES-GCM',false,['encrypt','decrypt']);this.contentKeys.set(reference,key);return key;
  }
  private async encrypt(tenant:string,id:string,value:unknown,key:CryptoKey) {
    const iv = Buffer.from(randomBytes(12));
    const bytes = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(tenant+':'+id)},key,new TextEncoder().encode(canonical(value)));
    return iv.toString('base64')+'.'+Buffer.from(bytes).toString('base64');
  }
  private async decrypt(tenant: string,id: string,value: string,key:CryptoKey) {
    const [iv,body]=value.split('.');
    try { return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(iv,'base64'),additionalData:new TextEncoder().encode(tenant+':'+id)},key,Buffer.from(body,'base64')))); }
    catch { throw new Error('STATE_INTEGRITY_FAILED'); }
  }
  async seal(tenant:string,id:string,value:unknown) {
    const session=id.split(':')[0];
    const row=await this.db.prepare('SELECT subject FROM subject_sessions WHERE tenant=? AND session=?').bind(this.token(tenant),session).first<any>();
    if(!row)return this.encrypt(tenant,id,value,await this.cryptoKey());
    return 'v2.'+row.subject+'.'+await this.encrypt(tenant,id,value,await this.subjectKey(tenant,row.subject));
  }
  async open(tenant:string,id:string,value:string) {
    if(!value.startsWith('v2.'))return this.decrypt(tenant,id,value,await this.cryptoKey());
    const [,subject,...body]=value.split('.');return this.decrypt(tenant,id,body.join('.'),await this.subjectKey(tenant,subject));
  }
  async auditRead(tenant:string,id:string,operation:'export'|'inspect') {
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
      for(const table of ['messages','intents','leases','session_turns','invocation_sessions'])statements.push(this.db.prepare('DELETE FROM '+table+' WHERE tenant=? AND session=?').bind(tenantRef,row.session));
      statements.push(this.db.prepare('DELETE FROM sessions WHERE tenant=? AND id=?').bind(tenantRef,row.session));
    }
    statements.push(this.db.prepare('DELETE FROM subject_sessions WHERE tenant=? AND subject=?').bind(tenantRef,subjectRef));
    await this.db.batch(statements);this.contentKeys.delete(tenant+':'+subjectRef);
    return {erasedSessions:sessions.results.length,decisionTraceRetained:true};
    } finally {for(const lease of held)await this.release(tenant,lease.id,lease.owner);await this.release(tenant,scope,scopeOwner);}
  }
  async load(tenant: string,id: string): Promise<Session> {
    const row = await this.db.prepare('SELECT payload, schema_version, version FROM sessions WHERE tenant=? AND id=?').bind(this.token(tenant),id).first<any>();
    assert(row,'SESSION_NOT_FOUND'); assert(row.schema_version===1,'UNSUPPORTED_STATE_VERSION');
    const session = await this.open(tenant,id,row.payload) as Session;
    assert(session.schemaVersion===1 && session.tenant===tenant && session.id===id && session.version===row.version,'STATE_VERSION_OR_TENANT_MISMATCH');
    if(session.traceCount!==undefined) {
      const records=await this.db.prepare('SELECT turn,payload FROM session_turns WHERE tenant=? AND session=? ORDER BY turn').bind(this.token(tenant),id).all<any>();
      assert(records.results.length===session.traceCount,'CONTENT_TRACE_CLOSURE_FAILED');
      session.trace=await Promise.all(records.results.map(row=>this.open(tenant,id+':turn:'+row.turn,row.payload)));
      assert(session.trace.every((turn,index)=>turn.turnId===index),'CONTENT_TRACE_SEQUENCE_FAILED');
    }
    await this.verify(tenant,id);
    return session;
  }
  async cleanup() {
    const now=Date.now();
    // Content-bearing state, dedup responses and intent arguments share the
    // content TTL; the content-free decision chain has its own 13-month TTL.
    await this.db.batch([
      this.db.prepare('DELETE FROM messages WHERE EXISTS(SELECT 1 FROM sessions s WHERE s.tenant=messages.tenant AND s.id=messages.session AND s.content_expires<?)').bind(now),
      this.db.prepare('DELETE FROM intents WHERE EXISTS(SELECT 1 FROM sessions s WHERE s.tenant=intents.tenant AND s.id=intents.session AND s.content_expires<?)').bind(now),
      this.db.prepare('DELETE FROM leases WHERE EXISTS(SELECT 1 FROM sessions s WHERE s.tenant=leases.tenant AND s.id=leases.session AND s.content_expires<?)').bind(now),
      this.db.prepare('DELETE FROM session_turns WHERE EXISTS(SELECT 1 FROM sessions s WHERE s.tenant=session_turns.tenant AND s.id=session_turns.session AND s.content_expires<?)').bind(now),
      this.db.prepare('DELETE FROM sessions WHERE content_expires<?').bind(now),
      this.db.prepare('DELETE FROM content_keys WHERE NOT EXISTS(SELECT 1 FROM subject_sessions s JOIN sessions r ON r.tenant=s.tenant AND r.id=s.session WHERE s.tenant=content_keys.tenant AND s.subject=content_keys.subject)'),
      this.db.prepare('DELETE FROM subject_sessions WHERE NOT EXISTS(SELECT 1 FROM sessions s WHERE s.tenant=subject_sessions.tenant AND s.id=subject_sessions.session)'),
      this.db.prepare('DELETE FROM content_reads WHERE EXISTS(SELECT 1 FROM trace_retention r WHERE r.tenant=content_reads.tenant AND r.session=content_reads.session AND r.expires<?)').bind(now),
      this.db.prepare('DELETE FROM decisions WHERE EXISTS(SELECT 1 FROM trace_retention r WHERE r.tenant=decisions.tenant AND r.session=decisions.session AND r.expires<?)').bind(now)
    ]);
  }
  async create(session: Session) {
    const scope='subject:'+session.subject,owner=await this.acquire(session.tenant,scope);
    try {
    await this.subjectKey(session.tenant,session.subject,true);
    await this.db.prepare('INSERT INTO subject_sessions(tenant,session,subject) VALUES(?,?,?)').bind(this.token(session.tenant),session.id,session.subject).run();
    const retention=new Date(session.created);retention.setUTCMonth(retention.getUTCMonth()+13);
    await this.db.batch([
      this.db.prepare('INSERT INTO sessions(tenant,id,version,schema_version,payload,created,updated,content_expires) VALUES(?,?,?,1,?,?,?,?)').bind(this.token(session.tenant),session.id,session.version,await this.seal(session.tenant,session.id,session),session.created,session.updated,session.contentExpires),
      this.db.prepare('INSERT INTO trace_retention(tenant,session,expires) VALUES(?,?,?)').bind(this.token(session.tenant),session.id,retention.getTime())
    ]);
    } finally {await this.release(session.tenant,scope,owner);}
  }
  async acquire(tenant: string,id: string): Promise<string> {
    const owner=crypto.randomUUID(),now=Date.now();
    const result=await this.db.prepare('INSERT INTO leases(tenant,session,owner,expires) VALUES(?,?,?,?) ON CONFLICT(tenant,session) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE leases.expires<?')
      .bind(this.token(tenant),id,owner,now+240000,now).run();
    assert(result.meta.changes===1,'SESSION_BUSY'); return owner;
  }
  async release(tenant: string,id: string,owner: string) {
    await this.db.prepare('DELETE FROM leases WHERE tenant=? AND session=? AND owner=?').bind(this.token(tenant),id,owner).run();
  }
  async save(session: Session, owner: string, extra?: {intent?:{key:string;payload:any}; message?:{id:string;result:any}; decision?:any}) {
    const previous=session.version,next=previous+1,updated=Date.now();
    const compact={...session,version:next,updated,trace:[],traceCount:session.trace.length};
    assert(new TextEncoder().encode(canonical(compact)).byteLength<=256*1024,'SESSION_SIZE_BUDGET');
    const payload=await this.seal(session.tenant,session.id,compact);
    const tenant=this.token(session.tenant);
    const commands=[this.db.prepare('UPDATE sessions SET version=?,payload=?,updated=? WHERE tenant=? AND id=? AND version=? AND EXISTS(SELECT 1 FROM leases WHERE tenant=? AND session=? AND owner=? AND expires>?)')
      .bind(next,payload,updated,tenant,session.id,previous,tenant,session.id,owner,Date.now())];
    // Guard every dependent write by the same successful CAS and lease owner.
    const guard='SELECT 1 FROM sessions s JOIN leases l ON l.tenant=s.tenant AND l.session=s.id WHERE s.tenant=? AND s.id=? AND s.version=? AND l.owner=?';
    const params=[tenant,session.id,next,owner];
    // Completed content is encrypted separately from bounded live session state.
    // Insertions share the same CAS; existing turns cannot be overwritten.
    for(const turn of session.trace.slice(session.traceCount??0))commands.push(this.db.prepare(`INSERT INTO session_turns(tenant,session,turn,payload) SELECT ?,?,?,? WHERE EXISTS(${guard}) ON CONFLICT(tenant,session,turn) DO NOTHING`)
      .bind(tenant,session.id,turn.turnId,await this.seal(session.tenant,session.id+':turn:'+turn.turnId,turn),...params));
    if(extra?.intent) commands.push(this.db.prepare(`INSERT INTO intents(tenant,session,key,payload) SELECT ?,?,?,? WHERE EXISTS(${guard}) ON CONFLICT(tenant,session,key) DO UPDATE SET payload=excluded.payload`)
      .bind(tenant,session.id,extra.intent.key,await this.seal(session.tenant,session.id+':'+extra.intent.key,extra.intent.payload),...params));
    if(extra?.message) commands.push(this.db.prepare(`INSERT INTO messages(tenant,session,key,payload) SELECT ?,?,?,? WHERE EXISTS(${guard})`)
      .bind(tenant,session.id,this.token(extra.message.id),await this.seal(session.tenant,session.id+':message:'+this.token(extra.message.id),extra.message.result),...params));
    if(extra?.decision) {
      const rows=await this.db.prepare('SELECT sequence,hash FROM decisions WHERE tenant=? AND session=? ORDER BY sequence DESC LIMIT 1').bind(tenant,session.id).first<any>();
      const sequence=(rows?.sequence ?? 0)+1,previousHash=rows?.hash ?? 'genesis';
      const decision={sequence,previousHash,...extra.decision};
      const digest=this.token(canonical(decision));
      commands.push(this.db.prepare(`INSERT INTO decisions(tenant,session,sequence,payload,hash) SELECT ?,?,?,?,? WHERE EXISTS(${guard})`)
        .bind(tenant,session.id,sequence,canonical(decision),digest,...params));
    }
    commands.push(this.db.prepare('UPDATE leases SET expires=? WHERE tenant=? AND session=? AND owner=?').bind(Date.now()+240000,tenant,session.id,owner));
    const result=await this.db.batch(commands);
    assert(result[0].meta.changes===1,'STATE_VERSION_CONFLICT');
    session.version=next;session.updated=updated;
    session.traceCount=session.trace.length;
  }
  async message(tenant: string,id: string,message: string) {
    const key=this.token(message);
    const row=await this.db.prepare('SELECT payload FROM messages WHERE tenant=? AND session=? AND key=?').bind(this.token(tenant),id,key).first<any>();
    return row ? this.open(tenant,id+':message:'+key,row.payload) : null;
  }
  async intent(tenant: string,id: string,key: string) {
    const row=await this.db.prepare('SELECT payload FROM intents WHERE tenant=? AND session=? AND key=?').bind(this.token(tenant),id,key).first<any>();
    return row ? this.open(tenant,id+':'+key,row.payload) : null;
  }
  async pendingActions(tenant:string,id:string) {
    const rows=await this.db.prepare('SELECT key,payload FROM intents WHERE tenant=? AND session=?').bind(this.token(tenant),id).all<any>();
    const actions=[];
    for(const row of rows.results) {
      const value=await this.open(tenant,id+':'+row.key,row.payload);
      if(value.status==='pending')actions.push(value.action);
    }
    return actions;
  }
  async verify(tenant: string,id: string) {
    const rows=await this.db.prepare('SELECT sequence,payload,hash FROM decisions WHERE tenant=? AND session=? ORDER BY sequence').bind(this.token(tenant),id).all<any>();
    let previous='genesis',sequence=0;
    for(const row of rows.results) { const value=JSON.parse(row.payload); assert(row.sequence===++sequence && value.previousHash===previous && this.token(canonical(value))===row.hash,'TRACE_INTEGRITY_FAILED'); previous=row.hash; }
    return {entries:sequence,head:previous};
  }
}
