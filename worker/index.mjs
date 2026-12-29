import { Hono } from 'hono';

const INSPECT_KV_TTL_SECONDS = 600;

function normalizeEngineBase(env) {
  const raw = typeof env?.MEDIA_ENGINE_URL === 'string' ? env.MEDIA_ENGINE_URL.trim() : '';
  return raw ? raw.replace(/\/+$/, '') : '';
}

function buildUpstreamHeaders(reqHeaders, env) {
  const headers = new Headers();
  const contentType = reqHeaders.get('content-type');
  const accept = reqHeaders.get('accept');
  const range = reqHeaders.get('range');

  if (contentType) headers.set('Content-Type', contentType);
  if (accept) headers.set('Accept', accept);
  if (range) headers.set('Range', range);

  const token = typeof env?.MEDIA_ENGINE_TOKEN === 'string' ? env.MEDIA_ENGINE_TOKEN.trim() : '';
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function createWorkerApp({ fetcher = fetch } = {}) {
  const app = new Hono();

  app.get('/api/gateway-info', (c) => {
    const engineBase = normalizeEngineBase(c.env);
    return c.json({
      ok: true,
      mode: 'cloudflare-worker',
      engineConfigured: Boolean(engineBase),
      kvCacheEnabled: Boolean(c.env?.INSPECT_CACHE),
    });
  });

  app.post('/api/inspect', async (c) => {
    const engineBase = normalizeEngineBase(c.env);
    if (!engineBase) {
      return c.json(
        {
          error:
            'Chưa cấu hình MEDIA_ENGINE_URL trên Cloudflare Worker. Hãy trỏ tới Docker Media Engine của bạn.',
        },
        503
      );
    }

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Dữ liệu JSON không hợp lệ.' }, 400);
    }

    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    const bypassCache = Boolean(body?.bypassCache);
    const kv = c.env?.INSPECT_CACHE;
    const cacheKey = `inspect:${url}`;

    if (kv && url && !bypassCache) {
      const cached = await kv.get(cacheKey, 'text');
      if (cached) {
        return new Response(cached, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Cache': 'HIT',
          },
        });
      }
    }

    const targetUrl = `${engineBase}/api/inspect`;
    const upstreamRes = await fetcher(targetUrl, {
      method: 'POST',
      headers: buildUpstreamHeaders(c.req.raw.headers, c.env),
      body: JSON.stringify(body),
    });

    const text = await upstreamRes.text();
    if (kv && url && upstreamRes.ok) {
      const cacheWrite = kv.put(cacheKey, text, { expirationTtl: INSPECT_KV_TTL_SECONDS });
      let ctx = null;
      try {
        ctx = c.executionCtx;
      } catch {
        ctx = null;
      }
      if (ctx?.waitUntil) {
        ctx.waitUntil(cacheWrite);
      } else {
        await cacheWrite;
      }
    }

    return new Response(text, {
      status: upstreamRes.status,
      headers: {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'X-Cache': 'MISS',
      },
    });
  });

  app.all('/api/*', async (c) => {
    const engineBase = normalizeEngineBase(c.env);
    if (!engineBase) {
      return c.json(
        {
          error:
            'Chưa cấu hình MEDIA_ENGINE_URL trên Cloudflare Worker. Hãy trỏ tới Docker Media Engine của bạn.',
        },
        503
      );
    }

    const incomingUrl = new URL(c.req.url);
    const targetUrl = `${engineBase}${incomingUrl.pathname}${incomingUrl.search}`;
    const method = c.req.method;
    const init = {
      method,
      headers: buildUpstreamHeaders(c.req.raw.headers, c.env),
    };

    if (method !== 'GET' && method !== 'HEAD') {
      init.body = c.req.raw.body;
    }

    const upstreamRes = await fetcher(targetUrl, init);
    const responseHeaders = new Headers(upstreamRes.headers);
    responseHeaders.set('X-Gateway', 'cloudflare-worker');

    // Stream response directly (supports SSE /api/events and binary /api/downloads/:id/file)
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: responseHeaders,
    });
  });

  app.get('*', async (c) => {
    if (c.env?.ASSETS?.fetch) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text('Static assets binding (ASSETS) not configured.', 500);
  });

  return app;
}

const workerApp = createWorkerApp();

export default {
  fetch: (request, env, ctx) => workerApp.fetch(request, env, ctx),
};
