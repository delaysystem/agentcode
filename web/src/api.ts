import type { CreateSessionInput, SessionPatch, SessionSnapshot, SessionUpdate, SourceSetup, TurnsPage } from '../contracts';
import type { SfAgentSummary } from '../../cli/sf-auth';
export const isTransportError = (message:string) => message.startsWith('BACKEND_UNREACHABLE') || message.startsWith('BACKEND_TRUNCATED');
export function friendlyError(message:string) {
  if(message.startsWith('COMPILATION_REJECTED')||message.startsWith('SOURCE_PARSE_REJECTED')) {
    const codes=[...new Set([...message.matchAll(/"code":"([A-Z0-9_]+)"/g)].map(m=>m[1]))];
    const missing=[...new Set([...message.matchAll(/(?:PROMPT_TEMPLATE|PLUGIN_REFERENCE|FUNCTION_REFERENCE|ACTION_SCHEMA)_NOT_FOUND[^:"]*:([A-Za-z0-9_./-]+)/g)].map(m=>m[1]))];
    const what=codes.length?codes.join(', '):'the agent source';
    const detail=missing.length?' Missing from the snapshot: '+missing.join(', ')+'.':'';
    return 'This agent failed to compile ('+what+').'+detail+' Re-extract the saved agent so its dependencies are included, then try again.';
  }
  if(message==='ACTIVATION_OUTPUTS_REQUIRE_NEW_LIVE_SESSION')return 'Start a new session for live execution after supplying preview action results.';
  if(message==='HANDOFF_PAUSED')return 'Resume the agent before sending another message.';
  if(message==='SESSION_REVISION_STALE')return 'The session changed. Refresh it before saving settings.';
  if(message==='HANDOFF_RULES_REQUIRED')return 'Add human handoff routing rules before enabling Laya.';
  // Needle disabled: if(message==='NEEDLE_LIVE_POLICY_REQUIRED')return 'Real execution requires a live action policy. Start this source in live mode.';
  if(/^(TRUST_|LAYA_|NEEDLE_).*(UNAVAILABLE|TIMEOUT|BINDING_REQUIRED)$/.test(message))return 'An enabled integration is unavailable. Check that its Worker is running.';
  if(isTransportError(message))return 'The browser could not reach the worker.';
  if(message.startsWith('SESSION_AWAITING_INPUT')||message.startsWith('SESSION_AWAITING_STUB'))return 'Complete the pending action above before continuing.';
  if(message.startsWith('ACTION_MOCK_OUTPUT_SCHEMA_INVALID'))return 'That result does not match the required fields. Review the required fields.';
  if(message.startsWith('INVALID_JSON')||message.startsWith('REQUEST_BODY_INVALID'))return 'The submitted values are invalid.';
  if(message==='SF_AGENT_NOT_FOUND')return 'No saved agent by that name for this org and team.';
  if(message==='SF_ORG_NOT_CONNECTED')return 'This org is not connected in this environment. Connect it via the panel first.';
  if(message==='SF_AUTH_SELECTOR_INVALID'||message==='SF_AGENT_REQUIRED')return 'Enter a valid Salesforce org id and pick a saved agent.';
  if(message==='SF_AUTH_NOT_CONFIGURED'||message==='SF_AUTH_MISCONFIGURED')return 'Salesforce auth is not configured on this worker.';
  if(message==='SF_AGENT_TOO_LARGE')return 'That saved agent exceeds the size limit.';
  if(message==='SF_AUTH_TIMEOUT'||message==='SF_AUTH_UPSTREAM_FAILED'||message==='SF_SNAPSHOT_UPSTREAM_FAILED')return 'Salesforce auth did not answer. Check that its Worker is running.';
  return "The worker couldn't complete this request.";
}
const stagingKey = () => (typeof location === 'undefined' ? '' : new URLSearchParams(location.search).get('stagingKey') ?? '');
export async function api<T>(path: string, init?: RequestInit, timeoutMs = 240000):Promise<T> {
  let response: Response;
  const extra = stagingKey();
  try {
    response = await fetch(path, { ...init, signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json', ...(extra ? { 'x-web-staging-key': extra } : {}), ...(init?.headers ?? {}) } });
  } catch {
    throw new Error('BACKEND_UNREACHABLE:' + path);
  }
  const body = await response.json().catch(() => null);
  if(body==null && [502,503,504].includes(response.status))throw new Error('BACKEND_UNREACHABLE:'+path);
  if (!response.ok) {
    const error = new Error((body as any)?.error ?? ('HTTP_' + response.status)) as Error & { details?: unknown };
    if (body && typeof body === 'object') {
      const { error: _, ...details } = body as Record<string, unknown>;
      if (Object.keys(details).length) error.details = details;
    }
    throw error;
  }
  if (body == null) throw new Error('BACKEND_TRUNCATED:' + path);
  return body as T;
}
export const listSources = (): Promise<{ sources: string[] }> => api('/api/sources');
export const getSourceSetup = (source:string,actionMode='auto'): Promise<SourceSetup> => api('/api/source-setup?source='+encodeURIComponent(source)+'&actionMode='+encodeURIComponent(actionMode));
export const listSfAgents = (org:string,team:string): Promise<{ agents: SfAgentSummary[] }> =>
  api('/api/sf-agents?org='+encodeURIComponent(org)+'&team='+encodeURIComponent(team));
export const listSfOrgTeams = (org:string): Promise<{ org: string; teams: string[] }> =>
  api('/api/sf-org-teams?org='+encodeURIComponent(org));
export const getSfSourceSetup = (org:string,agent:string,team:string,actionMode='auto'): Promise<SourceSetup> =>
  api('/api/source-setup?sfOrg='+encodeURIComponent(org)+'&sfAgent='+encodeURIComponent(agent)+'&team='+encodeURIComponent(team)+'&actionMode='+encodeURIComponent(actionMode));
export const createSession = (input: CreateSessionInput): Promise<SessionUpdate> => api('/api/sessions', { method: 'POST', body: JSON.stringify(input) });
export const sendMessage = (id: string, message: {id:string;text:string}): Promise<SessionUpdate> => api('/api/sessions/' + id + '/messages', { method: 'POST', body: JSON.stringify(message) });
export const closeSession = (id: string): Promise<any> => api('/api/sessions/' + id, { method: 'DELETE' });
export const getSession = (id: string): Promise<SessionSnapshot> => api('/api/sessions/' + id);
export const getTurns = (id: string,after=-1): Promise<TurnsPage> => api('/api/sessions/' + id + '/turns?after='+after);
export const patchSession = (id: string, body: SessionPatch): Promise<SessionSnapshot> => api('/api/sessions/' + id, { method: 'PATCH', body: JSON.stringify(body) });
export const continueSession = (id:string,pendingId:string,output:unknown):Promise<SessionUpdate> => api('/api/sessions/'+id+'/continuations',{method:'POST',body:JSON.stringify({pendingId,output})});
