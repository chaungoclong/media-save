import { Hono } from 'hono';
import { createLogger, sanitizeUrl, serializeError, type Logger } from '@mediasave/logger';

const INSPECT_KV_TTL_SECONDS = 600;

export interface KVStoreBinding {
  get(key: string, type?: 'text'): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  MEDIA_ENGINE_URL?: string;
  MEDIA_ENGINE_TOKEN?: string;
  LOG_LEVEL?: string;
  LOG_FORMAT?: string;
  INSPECT_CACHE?: KVStoreBinding;
  ASSETS?: AssetsBinding;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  props: unknown;
}

function normalizeEngineBase(env: WorkerEnv | undefined): string {
  const raw = typeof env?.MEDIA_ENGINE_URL === 'string' ? env.MEDIA_ENGINE_URL.trim() : '';
  return raw ? raw.replace(/\/+$/, '') : '';
}

function buildUpstreamHeaders(reqHeaders: Headers, env: WorkerEnv | undefined, reqId: string): Headers {
  const headers = new Headers();
  const contentType = reqHeaders.get('content-type');
  const accept = reqHeaders.get('accept');
  const range = reqHeaders.get('range');

  if (contentType) headers.set('Content-Type', contentType);
  if (accept) headers.set('Accept', accept);
  if (range) headers.set('Range', range);
  headers.set('X-Request-Id', reqId);

  const token = typeof env?.MEDIA_ENGINE_TOKEN === 'string' ? env.MEDIA_ENGINE_TOKEN.trim() : '';
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function createWorkerApp({ fetcher = fetch }: { fetcher?: typeof fetch } = {}) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: { reqId: string; logger: Logger } }>();

  app.use('/api/*', async (c, next) => {
    const reqId =
      c.req.header('X-Request-Id')?.trim() ||
      c.req.header('cf-ray')?.trim() ||
      crypto.randomUUID().slice(0, 12);
    const reqLog = createLogger({
      service: 'web',
      level: c.env?.LOG_LEVEL,
      format: c.env?.LOG_FORMAT,
      context: { reqId },
    });
    c.set('reqId', reqId);
    c.set('logger', reqLog);
    const startedAt = Date.now();

    await next();

    c.header('X-Request-Id', reqId);
    const durationMs = Date.now() - startedAt;
    const status = c.res.status;
    const fields = {
      method: c.req.method,
      path: c.req.path,
      status,
      durationMs,
      cache: c.res.headers.get('X-Cache') || undefined,
    };

    if (status >= 500) {
      reqLog.error('Gateway request failed', fields);
    } else if (status >= 400) {
      reqLog.warn('Gateway request returned client error', fields);
    } else {
      reqLog.info('Gateway request completed', fields);
    }
  });

  app.onError((err, c) => {
    const reqId = c.get('reqId') || 'unknown';
    const reqLog =
      c.get('logger') ||
      createLogger({
        service: 'web',
        level: c.env?.LOG_LEVEL,
        format: c.env?.LOG_FORMAT,
        context: { reqId },
      });
    reqLog.error('Unhandled gateway error', {
      method: c.req.method,
      path: c.req.path,
      err: serializeError(err),
    });
    return c.json({ error: 'Lỗi gateway nội bộ.', requestId: reqId }, 500);
  });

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
    const reqId = c.get('reqId');
    const reqLog = c.get('logger');
    const engineBase = normalizeEngineBase(c.env);
    if (!engineBase) {
      reqLog.warn('MEDIA_ENGINE_URL is not configured');
      return c.json(
        {
          error:
            'Chưa cấu hình MEDIA_ENGINE_URL trên Cloudflare Worker. Hãy trỏ tới Docker Media Engine của bạn.',
        },
        503
      );
    }

    let body: { url?: unknown; bypassCache?: unknown };
    try {
      body = await c.req.json();
    } catch {
      reqLog.warn('Invalid JSON body on /api/inspect');
      return c.json({ error: 'Dữ liệu JSON không hợp lệ.' }, 400);
    }

    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    const bypassCache = Boolean(body?.bypassCache);
    const kv = c.env?.INSPECT_CACHE;
    const cacheKey = `inspect:${url}`;

    if (kv && url && !bypassCache) {
      try {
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
      } catch (err) {
        reqLog.warn('KV cache get failed', { url: sanitizeUrl(url), err: serializeError(err) });
      }
    }

    const targetUrl = `${engineBase}/api/inspect`;
    const fetchStartedAt = Date.now();
    let upstreamRes: Response;
    try {
      upstreamRes = await fetcher(targetUrl, {
        method: 'POST',
        headers: buildUpstreamHeaders(c.req.raw.headers, c.env, reqId),
        body: JSON.stringify(body),
      });
    } catch (err) {
      reqLog.error('Upstream fetch failed', {
        targetPath: '/api/inspect',
        durationMs: Date.now() - fetchStartedAt,
        err: serializeError(err),
      });
      return c.json({ error: 'Không thể kết nối tới Media Engine.', requestId: reqId }, 502);
    }

    const text = await upstreamRes.text();
    if (kv && url && upstreamRes.ok) {
      const cacheWrite = kv
        .put(cacheKey, text, { expirationTtl: INSPECT_KV_TTL_SECONDS })
        .catch((err: unknown) => {
          reqLog.warn('KV cache put failed', { url: sanitizeUrl(url), err: serializeError(err) });
        });
      let ctx: WorkerExecutionContext | null = null;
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
    const reqId = c.get('reqId');
    const reqLog = c.get('logger');
    const engineBase = normalizeEngineBase(c.env);
    if (!engineBase) {
      reqLog.warn('MEDIA_ENGINE_URL is not configured');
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
    const init: RequestInit = {
      method,
      headers: buildUpstreamHeaders(c.req.raw.headers, c.env, reqId),
    };

    if (method !== 'GET' && method !== 'HEAD') {
      init.body = c.req.raw.body;
    }

    const fetchStartedAt = Date.now();
    let upstreamRes: Response;
    try {
      upstreamRes = await fetcher(targetUrl, init);
    } catch (err) {
      reqLog.error('Upstream fetch failed', {
        targetPath: incomingUrl.pathname,
        durationMs: Date.now() - fetchStartedAt,
        err: serializeError(err),
      });
      return c.json({ error: 'Không thể kết nối tới Media Engine.', requestId: reqId }, 502);
    }

    const responseHeaders = new Headers(upstreamRes.headers);
    responseHeaders.set('X-Gateway', 'cloudflare-worker');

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
  fetch: (request: Request, env: WorkerEnv, ctx: WorkerExecutionContext) =>
    workerApp.fetch(request, env, ctx),
};
