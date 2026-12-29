import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerApp, type WorkerEnv } from '../src/index.js';

test('Cloudflare Worker gateway reports info, 503 when unconfigured, KV cache HIT/MISS, and forwards Bearer token', async () => {
  const seenCalls: Array<{ url: string; init?: RequestInit }> = [];
  const kvStore = new Map<string, string>();
  const mockKV = {
    get: async (k: string) => kvStore.get(k) || null,
    put: async (k: string, v: string) => {
      kvStore.set(k, v);
    },
  };

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seenCalls.push({ url: String(input), init });
    return new Response(JSON.stringify({ title: 'Mock Video', url: 'https://youtu.be/abc' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const app = createWorkerApp({ fetcher: mockFetch });

  const infoRes = await app.request('/api/gateway-info', {}, {});
  assert.equal(infoRes.status, 200);
  assert.equal(((await infoRes.json()) as { engineConfigured: boolean }).engineConfigured, false);

  const unconfiguredRes = await app.request('/api/queue', {}, {});
  assert.equal(unconfiguredRes.status, 503);

  const env: WorkerEnv = {
    MEDIA_ENGINE_URL: 'https://engine.example.com/',
    MEDIA_ENGINE_TOKEN: 'super-secret',
    INSPECT_CACHE: mockKV,
  };

  const res1 = await app.request(
    '/api/inspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-trace-1' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    },
    env
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('X-Cache'), 'MISS');
  assert.equal(res1.headers.get('X-Request-Id'), 'req-trace-1');
  assert.equal(new Headers(seenCalls[0].init?.headers).get('Authorization'), 'Bearer super-secret');
  assert.equal(new Headers(seenCalls[0].init?.headers).get('X-Request-Id'), 'req-trace-1');

  const res2 = await app.request(
    '/api/inspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    },
    env
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('X-Cache'), 'HIT');
  assert.ok(res2.headers.get('X-Request-Id'));
  assert.equal(seenCalls.length, 1);

  const qRes = await app.request('/api/queue', {}, env);
  assert.equal(qRes.status, 200);
  assert.equal(new Headers(seenCalls[1].init?.headers).get('Authorization'), 'Bearer super-secret');
  assert.ok(new Headers(seenCalls[1].init?.headers).get('X-Request-Id'));
  assert.equal(qRes.headers.get('X-Request-Id'), new Headers(seenCalls[1].init?.headers).get('X-Request-Id'));
});

test('Cloudflare Worker gateway returns 502 with requestId when upstream fetch fails', async () => {
  const failingFetch = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as typeof fetch;

  const app = createWorkerApp({ fetcher: failingFetch });
  const env: WorkerEnv = {
    MEDIA_ENGINE_URL: 'https://engine.example.com',
    LOG_LEVEL: 'silent',
  };

  const inspectRes = await app.request(
    '/api/inspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-fail-inspect' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    },
    env
  );
  assert.equal(inspectRes.status, 502);
  assert.equal(inspectRes.headers.get('X-Request-Id'), 'req-fail-inspect');
  const inspectBody = (await inspectRes.json()) as { error: string; requestId: string };
  assert.equal(inspectBody.requestId, 'req-fail-inspect');
  assert.ok(inspectBody.error);

  const queueRes = await app.request('/api/queue', { headers: { 'X-Request-Id': 'req-fail-queue' } }, env);
  assert.equal(queueRes.status, 502);
  assert.equal(queueRes.headers.get('X-Request-Id'), 'req-fail-queue');
  const queueBody = (await queueRes.json()) as { error: string; requestId: string };
  assert.equal(queueBody.requestId, 'req-fail-queue');
  assert.ok(queueBody.error);
});
