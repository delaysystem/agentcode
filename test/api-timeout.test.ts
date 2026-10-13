import { expect, test } from 'bun:test';
import { api } from '../web/src/api.ts';

test('api maps hung requests to BACKEND_UNREACHABLE via timeout', async () => {
  const hanging = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    await expect(api(`http://127.0.0.1:${hanging.port}/api/sources`, undefined, 150)).rejects.toThrow('BACKEND_UNREACHABLE:');
  } finally { hanging.stop(); }
});

test('api resolves fast responses', async () => {
  const fast = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  try {
    await expect(api(`http://127.0.0.1:${fast.port}/api/sources`, undefined, 5000)).resolves.toEqual({ ok: true });
  } finally { fast.stop(); }
});
