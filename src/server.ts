import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { findProjectRoot } from '../scripts/ensure-binaries.js';
import { DownloadQueue } from './queue.js';
import type { DownloadJobInput, PublicJob } from './types.js';
import { formatFriendlyError, getBinaryStatus, inspectUrl, isValidHttpUrl } from './ytdlp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = findProjectRoot(__dirname);

export interface CreateAppOptions {
  queue?: DownloadQueue;
  engineToken?: string;
}

export function createApp({
  queue = new DownloadQueue({
    stateFile: path.join(ROOT_DIR, 'data', 'state.json'),
    defaultOutputDir: process.env.DEFAULT_OUTPUT_DIR || path.join(ROOT_DIR, 'downloads'),
  }),
  engineToken = (process.env.MEDIA_ENGINE_TOKEN || '').trim(),
}: CreateAppOptions = {}) {
  const app = new Hono();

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
      const serverSettings = queue.getServerSettings();
      const info = await inspectUrl(url, {
        bypassCache: Boolean(body?.bypassCache),
        proxyUrl: serverSettings.proxyUrl,
        cookiesPath: queue.getActiveCookiesPath() || '',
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
      console.error('[inspect error]', rawMessage);
      return c.json({ error: formatFriendlyError(rawMessage) }, 422);
    }
  });

  app.get('/api/queue', (c) => {
    const sessionId = c.req.query('sessionId') || '';
    return c.json(queue.getState({ sessionId }));
  });

  app.post('/api/downloads', async (c) => {
    try {
      const body = (await c.req.json()) as DownloadJobInput & { items?: DownloadJobInput[] };
      if (Array.isArray(body?.items)) {
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const jobs = queue.enqueueBatch(
          body.items.map((item) => ({ ...item, sessionId: item.sessionId || sessionId }))
        );
        return c.json({ jobs }, 201);
      }
      const job = queue.enqueue(body);
      return c.json({ job }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: formatFriendlyError(message) }, 400);
    }
  });

  app.post('/api/downloads/:id/cancel', (c) => {
    const job = queue.cancel(c.req.param('id'));
    if (!job) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ job });
  });

  app.post('/api/downloads/:id/retry', (c) => {
    const job = queue.retry(c.req.param('id'));
    if (!job) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ job });
  });

  app.delete('/api/downloads/:id', (c) => {
    const ok = queue.remove(c.req.param('id'));
    if (!ok) return c.json({ error: 'Không tìm thấy mục tải này.' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/downloads/:id/file', (c) => {
    const job = queue.getJob(c.req.param('id'));
    if (!job || !job.filepath) {
      return c.json({ error: 'File chưa sẵn sàng hoặc đã được tự động dọn.' }, 404);
    }
    if (!fs.existsSync(job.filepath)) {
      return c.json({ error: 'File đã hết hạn lưu trữ trên máy chủ.' }, 404);
    }

    const stat = fs.statSync(job.filepath);
    const basename = path.basename(job.filepath);
    const asciiFallback = basename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encodedName = encodeURIComponent(basename);
    queue.markDownloaded(job.id);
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

    return streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});

      await send('init', queue.getState({ sessionId }));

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

      queue.on('job:added', onAdded);
      queue.on('job:updated', onUpdated);
      queue.on('job:removed', onRemoved);

      const heartbeat = setInterval(() => {
        void stream.write(': ping\n\n').catch(() => {});
      }, 25000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          queue.off('job:added', onAdded);
          queue.off('job:updated', onUpdated);
          queue.off('job:removed', onRemoved);
          resolve();
        });
      });
    });
  });

  app.use(
    '/*',
    serveStatic({
      root: path.relative(process.cwd(), path.join(ROOT_DIR, 'public')) || './public',
    })
  );

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const app = createApp();
  const PORT = Number.parseInt(process.env.PORT || '3456', 10);
  serve({ fetch: app.fetch, port: PORT }, (info) => {
    console.log(`Media Engine (Hono) đang chạy tại http://localhost:${info.port}`);
  });
}
