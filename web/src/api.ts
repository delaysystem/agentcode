import type { CreateSessionInput, SessionPatch, SessionSnapshot, SessionUpdate, SourceSetup, TurnsPage } from '../contracts';
export const isTransportError = (message:string) => message.startsWith('BACKEND_UNREACHABLE') || message.startsWith('BACKEND_TRUNCATED');
export function friendlyError(message:string) {
  if(isTransportError(message))return 'The connection was interrupted. Please try again; your conversation is still here.';
  if(message.startsWith('SESSION_AWAITING_INPUT'))return 'Complete the pending action above before continuing.';
  if(message.startsWith('ACTION_MOCK_OUTPUT_SCHEMA_INVALID'))return 'That result does not match the required fields. Review it and try again.';
  if(message.startsWith('INVALID_JSON')||message.startsWith('REQUEST_BODY_INVALID'))return 'Please check the values and try again.';
  return "I couldn't complete that just now. Please try again or continue the conversation.";
}
export async function api<T>(path: string, init?: RequestInit):Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  } catch {
    throw new Error('BACKEND_UNREACHABLE:' + path);
  }
  const body = await response.json().catch(() => null);
  if(body==null && [502,503,504].includes(response.status))throw new Error('BACKEND_UNREACHABLE:'+path);
  if (!response.ok) throw new Error((body as any)?.error ?? ('HTTP_' + response.status));
  if (body == null) throw new Error('BACKEND_TRUNCATED:' + path);
  return body as T;
}
export const listSources = (): Promise<{ sources: string[] }> => api('/api/sources');
export const getSourceSetup = (source:string): Promise<SourceSetup> => api('/api/source-setup?source='+encodeURIComponent(source));
export const createSession = (input: CreateSessionInput): Promise<SessionUpdate> => api('/api/sessions', { method: 'POST', body: JSON.stringify(input) });
export const sendMessage = (id: string, message: {id:string;text:string;retryOf?:string}): Promise<SessionUpdate> => api('/api/sessions/' + id + '/messages', { method: 'POST', body: JSON.stringify(message) });
export const closeSession = (id: string): Promise<any> => api('/api/sessions/' + id, { method: 'DELETE' });
export const getSession = (id: string): Promise<SessionSnapshot> => api('/api/sessions/' + id);
export const getTurns = (id: string,after=-1): Promise<TurnsPage> => api('/api/sessions/' + id + '/turns?after='+after);
export const patchSession = (id: string, body: SessionPatch): Promise<SessionSnapshot> => api('/api/sessions/' + id, { method: 'PATCH', body: JSON.stringify(body) });
export const continueSession = (id:string,pendingId:string,output:unknown):Promise<SessionUpdate> => api('/api/sessions/'+id+'/continuations',{method:'POST',body:JSON.stringify({pendingId,output})});
