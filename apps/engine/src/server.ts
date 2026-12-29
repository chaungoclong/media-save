import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { streamSSE } from 'hono/streaming';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { findProjectRoot } from '../scripts/ensure-binaries.js';
import {
  logger as rootLogger,
  parseLogFormat,
  parseLogLevel,
  sanitizeUrl,
  serializeError,
  type Logger,
} from './logger.js';
import { DownloadQueue } from './queue.js';
import type { DownloadJobInput, PublicJob } from './types.js';
import { formatFriendlyError, getBinaryStatus, inspectUrl, isValidHttpUrl } from './ytdlp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = findProjectRoot(__dirname);

export interface CreateAppOptions {
  queue?: DownloadQueue;
  engineToken?: string;
  logger?: Logger;
}

export function createApp({
  queue,
  engineToken = (process.env.MEDIA_ENGINE_TOKEN || '').trim(),
  logger = rootLogger,
}: CreateAppOptions = {}) {
  const effectiveQueue =
    queue ??
    new DownloadQueue({
      stateFile: path.join(ROOT_DIR, 'data', 'state.json'),
      defaultOutputDir: process.env.DEFAULT_OUTPUT_DIR || path.join(ROOT_DIR, 'downloads'),
      logger,
    });
  const httpLogger = logger.child({ module: 'http' });
  const app = new Hono<{ Variables: { reqId: string; logger: Logger } }>();

  app.use('*', async (c, next) => {
    const reqId = c.req.header('X-Request-Id')?.trim() || crypto.randomUUID().slice(0, 12);
    const reqLog = httpLogger.child({ reqId });
    c.set('reqId', reqId);
    c.set('logger', reqLog);
    const startedAt = Date.now();

    await next();

    c.header('X-Request-Id', reqId);
    const durationMs = Date.now() - startedAt;
    const status = c.res.status;
    const sessionId = c.req.query('sessionId') || undefined;
    const fields = {
      method: c.req.method,
      path: c.req.path,
      status,
      durationMs,
      sessionId,
    };

    if (c.req.method === 'GET' && c.req.path === '/api/health' && status === 200) {
      reqLog.debug('Request completed', fields);
    } else if (status >= 500) {
      reqLog.error('Request failed', fields);
    } else if (status >= 400) {
      reqLog.warn('Request returned client error', fields);
    } else {
      reqLog.info('Request completed', fields);
    }
  });

  app.onError((err, c) => {
    const reqId = c.get('reqId') || 'unknown';
    const reqLog = c.get('logger') || httpLogger;
    reqLog.error('Unhandled server error', {
      reqId,
      method: c.req.method,
      path: c.req.path,
      err: serializeError(err),
    });
    return c.json({ error: 'Lỗi máy chủ nội bộ.', requestId: reqId }, 500);
  });

  app.use('/api/*', async (c, next) => {
    if (!engineToken) return next();
    if (c.req.path === '/api/health') return next();

    const authHeader = c.req.header('Authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryToken =
      c.req.path === '/api/events' || c.req.path.endsWith('/file') ? (c.req.query('token') || '').trim() : '';

    if (bearer === engineToken || queryToken === engineToken) {
      return next();
    }
    c.get('logger').warn('Unauthorized API request', {
      path: c.req.path,
      hasAuthHeader: Boolean(authHeader),
      hasQueryToken: Boolean(queryToken),
    });
    return c.json({ error: 'Không có quyền truy cập.' }, 401);
  });

  app.get('/api/health', async (c) => {
    try {
      const binaries = await getBinaryStatus();
      return c.json({
        ok: Boolean(binaries.ytDlp.available && binaries.ffmpeg.available),
        mode: 'media-engine',
        binaries,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      c.get('logger').error('Health check failed', { err: serializeError(err) });
      return c.json({ ok: false, error: message }, 500);
    }
  });

  app.post('/api/inspect', async (c) => {
    let body: { url?: unknown; bypassCache?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Yêu cầu không hợp lệ.' }, 400);
    }

    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!isValidHttpUrl(url)) {
      return c.json({ error: 'Vui lòng dán đường dẫn hợp lệ bắt đầu bằng http:// hoặc https://' }, 400);
    }

    try {
      const serverSettings = effectiveQueue.getServerSettings();
      const info = await inspectUrl(url, {
        bypassCache: Boolean(body?.bypassCache),
        proxyUrl: serverSettings.proxyUrl,
        cookiesPath: effectiveQueue.getActiveCookiesPath() || '',
      });

      return c.json(info);
    } catch (err) {
      const execErr = err as { stderr?: string; message?: string };
      const rawMessage = execErr.stderr
        ? String(execErr.stderr)
            .split(/\r?\n/)
            .filter((l) => l.includes('ERROR:'))
            .pop() || execErr.message
        : execErr.message;
      const friendlyError = formatFriendlyError(rawMessage);
      c.get('logger').error('Inspect request failed', {
        url: sanitizeUrl(url),
        rawError: rawMessage,
        friendlyError,
      });
      return c.json({ error: friendlyError }, 422);
    }
  });

  app.get('/api/queue', (c) => {
    const sessionId = c.req.query('sessionId') || '';
    return c.json(effectiveQueue.getState({ sessionId }));
  });

  app.post('/api/downloads', async (c) => {
    try {
      const body = (await c.req.json()) as DownloadJobInput & { items?: DownloadJobInput[] };
      if (Array.isArray(body?.items)) {
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const jobs = effectiveQueue.enqueueBatch(
          body.items.map((item) => ({ ...item, sessionId: item.sessionId || sessionId }))
        );
        return c.json({ jobs }, 201);
      }
      const job = effectiveQueue.enqueue(body);
      return c.json({ job }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      c.get('logger').warn('Enqueue download failed', { err: serializeError(err) });
      return c.json({ error: formatFriendlyError(message) }, 400);
    }
  });

  app.post('/api/downloads/:id/cancel', (c) => {
    const job = effectiveQueue.cancel(c.req.param('id'));
    if (!job) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ job });
  });

  app.post('/api/downloads/:id/retry', (c) => {
    const job = effectiveQueue.retry(c.req.param('id'));
    if (!job) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ job });
  });

  app.delete('/api/downloads/:id', (c) => {
    const ok = effectiveQueue.remove(c.req.param('id'));
    if (!ok) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/downloads/:id/file', (c) => {
    const jobId = c.req.param('id');
    const job = effectiveQueue.getJob(jobId);
    if (!job || !job.filepath) {
      c.get('logger').warn('Requested download file unavailable', { jobId, reason: 'job_or_path_missing' });
      return c.json({ error: 'File chưa sẵn sàng hoặc đã được tự động dọn.' }, 404);
    }
    if (!fs.existsSync(job.filepath)) {
      c.get('logger').warn('Requested download file unavailable', { jobId, reason: 'file_expired' });
      return c.json({ error: 'File đã hết hạn lưu trữ trên máy chủ.' }, 404);
    }

    const stat = fs.statSync(job.filepath);
    const basename = path.basename(job.filepath);
    const asciiFallback = basename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encodedName = encodeURIComponent(basename);
    effectiveQueue.markDownloaded(job.id);
    c.get('logger').info('Streaming download file', {
      jobId: job.id,
      filename: basename,
      sizeBytes: stat.size,
    });
    const webStream = Readable.toWeb(fs.createReadStream(job.filepath)) as unknown as BodyInit;

    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      },
    });
  });

  app.get('/api/events', (c) => {
    const sessionId = (c.req.query('sessionId') || '').trim();
    const reqId = c.get('reqId');
    const reqLog = c.get('logger');
    const connectedAt = Date.now();

    return streamSSE(c, async (stream) => {
      reqLog.info('SSE client connected', { sessionId: sessionId || undefined, reqId });
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});

      await send('init', effectiveQueue.getState({ sessionId }));

      const matchesSession = (payload: { sessionId?: string }) =>
        Boolean(sessionId) && payload?.sessionId === sessionId;

      const onAdded = (job: PublicJob) => {
        if (matchesSession(job)) void send('job:added', job);
      };
      const onUpdated = (job: PublicJob) => {
        if (matchesSession(job)) void send('job:updated', job);
      };
      const onRemoved = (info: { id: string; sessionId?: string }) => {
        if (matchesSession(info)) void send('job:removed', { id: info.id });
      };

      effectiveQueue.on('job:added', onAdded);
      effectiveQueue.on('job:updated', onUpdated);
      effectiveQueue.on('job:removed', onRemoved);

      const heartbeat = setInterval(() => {
        void stream.write(': ping\n\n').catch(() => {});
      }, 25000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          effectiveQueue.off('job:added', onAdded);
          effectiveQueue.off('job:updated', onUpdated);
          effectiveQueue.off('job:removed', onRemoved);
          reqLog.info('SSE client disconnected', {
            sessionId: sessionId || undefined,
            reqId,
            durationMs: Date.now() - connectedAt,
          });
          resolve();
        });
      });
    });
  });

  app.get('/', (c) => c.json({ ok: true, service: 'mediasave-engine', health: '/api/health' }));

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const queue = new DownloadQueue({
    stateFile: path.join(ROOT_DIR, 'data', 'state.json'),
    defaultOutputDir: process.env.DEFAULT_OUTPUT_DIR || path.join(ROOT_DIR, 'downloads'),
    logger: rootLogger,
  });
  const engineToken = (process.env.MEDIA_ENGINE_TOKEN || '').trim();
  const app = createApp({ queue, engineToken, logger: rootLogger });
  const PORT = Number.parseInt(process.env.PORT || '3456', 10);
  const startupLog = rootLogger.child({ module: 'server' });

  process.on('unhandledRejection', (reason) => {
    startupLog.error('Unhandled promise rejection', { err: serializeError(reason) });
  });
  process.on('uncaughtException', (err) => {
    startupLog.error('Uncaught exception, exiting', { err: serializeError(err) });
    process.exit(1);
  });

  const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
    const settings = queue.getServerSettings();
    const defaultFormat = process.env.NODE_ENV === 'production' ? 'json' : 'pretty';
    startupLog.info('Media Engine started', {
      port: info.port,
      nodeEnv: process.env.NODE_ENV || 'development',
      logLevel: parseLogLevel(process.env.LOG_LEVEL, 'info'),
      logFormat: parseLogFormat(process.env.LOG_FORMAT, defaultFormat),
      authEnabled: Boolean(engineToken),
      maxConcurrent: settings.maxConcurrent,
      proxyConfigured: Boolean(settings.proxyUrl),
      proxyUrl: settings.proxyUrl ? sanitizeUrl(settings.proxyUrl) : undefined,
      cookiesEnabled: settings.cookiesEnabled,
      outputDir: settings.outputDir,
      fileTtlMinutes: settings.fileTtlMinutes,
      maxStorageMb: settings.maxStorageMb,
    });

    void getBinaryStatus()
      .then((binaries) => {
        startupLog.info('Binary status check completed', {
          ytDlpAvailable: binaries.ytDlp.available,
          ytDlpVersion: binaries.ytDlp.version,
          ffmpegAvailable: binaries.ffmpeg.available,
          ffmpegVersion: binaries.ffmpeg.version,
        });
      })
      .catch((err) => {
        startupLog.warn('Binary status check failed', { err: serializeError(err) });
      });
  });

  const handleShutdown = (signal: string) => {
    startupLog.info('Received shutdown signal', { signal });
    queue.stopCleanupTimer();
    server.close(() => {
      startupLog.info('HTTP server closed');
      process.exit(0);
    });
    const forceTimer = setTimeout(() => {
      startupLog.warn('Forced exit after shutdown timeout');
      process.exit(1);
    }, 5000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
  };

  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
}
