import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLogger,
  parseLogFormat,
  parseLogLevel,
  redactContext,
  sanitizeArgs,
  sanitizeUrl,
  serializeError,
} from '../src/index.js';

test('parseLogLevel and parseLogFormat fall back cleanly', () => {
  assert.equal(parseLogLevel('DEBUG'), 'debug');
  assert.equal(parseLogLevel('warn'), 'warn');
  assert.equal(parseLogLevel('silent'), 'silent');
  assert.equal(parseLogLevel('invalid', 'info'), 'info');
  assert.equal(parseLogLevel(undefined, 'error'), 'error');

  assert.equal(parseLogFormat('JSON'), 'json');
  assert.equal(parseLogFormat('pretty'), 'pretty');
  assert.equal(parseLogFormat('xml', 'json'), 'json');
});

test('createLogger defaults to json format and filters messages by level', () => {
  const lines: Array<{ line: string; level: string }> = [];
  const log = createLogger({
    service: 'engine',
    level: 'warn',
    sink: (line, level) => lines.push({ line, level }),
  });

  assert.equal(log.isLevelEnabled('debug'), false);
  assert.equal(log.isLevelEnabled('info'), false);
  assert.equal(log.isLevelEnabled('warn'), true);
  assert.equal(log.isLevelEnabled('error'), true);

  log.debug('hidden');
  log.info('hidden');
  log.warn('visible warn');
  log.error('visible error');

  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0].line).msg, 'visible warn');
  assert.equal(JSON.parse(lines[1].line).msg, 'visible error');

  const silentLines: string[] = [];
  const silentLog = createLogger({
    level: 'silent',
    sink: (line) => silentLines.push(line),
  });
  silentLog.error('should not appear');
  assert.equal(silentLines.length, 0);
});

test('createLogger outputs structured JSON and pretty formats with child context and color control', () => {
  const jsonLines: string[] = [];
  const baseJson = createLogger({
    service: 'engine',
    level: 'debug',
    format: 'json',
    sink: (line) => jsonLines.push(line),
  });
  const childJson = baseJson.child({ module: 'queue', jobId: 'job-123' });
  childJson.info('Job enqueued', { mode: 'video', reqId: 'req-1' });

  assert.equal(jsonLines.length, 1);
  const parsed = JSON.parse(jsonLines[0]) as Record<string, unknown>;
  assert.equal(typeof parsed.ts, 'string');
  assert.equal(parsed.level, 'info');
  assert.equal(parsed.service, 'engine');
  assert.equal(parsed.module, 'queue');
  assert.equal(parsed.msg, 'Job enqueued');
  assert.equal(parsed.jobId, 'job-123');
  assert.equal(parsed.mode, 'video');
  assert.equal(parsed.reqId, 'req-1');

  const prettyNoColor: string[] = [];
  const basePretty = createLogger({
    service: 'engine',
    level: 'debug',
    format: 'pretty',
    color: false,
    sink: (line) => prettyNoColor.push(line),
  });
  const childPretty = basePretty.child({ module: 'http', reqId: 'abc' });
  const err = new Error('boom');
  childPretty.error('Request failed', { err });

  assert.equal(prettyNoColor.length, 1);
  assert.equal(prettyNoColor[0].includes('\x1b['), false);
  assert.match(prettyNoColor[0], /ERROR \[engine:http\] Request failed/);
  assert.match(prettyNoColor[0], /reqId=abc/);
  assert.match(prettyNoColor[0], /Error: boom/);

  const prettyColor: string[] = [];
  const coloredLogger = createLogger({
    service: 'web',
    level: 'info',
    format: 'pretty',
    color: true,
    sink: (line) => prettyColor.push(line),
  });
  coloredLogger.info('Hello');
  assert.equal(prettyColor.length, 1);
  assert.equal(prettyColor[0].includes('\x1b['), true);
  assert.match(prettyColor[0], /INFO/);
});

test('redactContext masks sensitive keys and handles circular objects', () => {
  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;

  const redacted = redactContext({
    token: 'abc',
    authorization: 'Bearer secret',
    cookieHeader: 'sid=123',
    nested: {
      password: 'pw',
      clientSecret: 'xyz',
      safe: 'keep',
    },
    circular,
  });

  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.cookieHeader, '[REDACTED]');
  assert.deepEqual(redacted.nested, {
    password: '[REDACTED]',
    clientSecret: '[REDACTED]',
    safe: 'keep',
  });
  assert.equal((redacted.circular as Record<string, unknown>).self, '[Circular]');
});

test('sanitizeUrl and sanitizeArgs mask credentials and sensitive query params', () => {
  assert.equal(
    sanitizeUrl('http://user:pass@proxy.example.com:8080/path?token=my-secret&foo=bar'),
    'http://***:***@proxy.example.com:8080/path?token=%5BREDACTED%5D&foo=bar'
  );
  assert.equal(
    sanitizeUrl('https://api.example.com/file?token=secret123&sig=abcd&id=42'),
    'https://api.example.com/file?token=%5BREDACTED%5D&sig=%5BREDACTED%5D&id=42'
  );

  const sanitized = sanitizeArgs([
    '--proxy',
    'socks5://alice:s3cr3t@127.0.0.1:1080',
    'https://example.com/watch?v=1&token=xyz',
  ]);
  assert.deepEqual(sanitized, [
    '--proxy',
    'socks5://***:***@127.0.0.1:1080',
    'https://example.com/watch?v=1&token=%5BREDACTED%5D',
  ]);
});

test('serializeError extracts metadata and stderrTail', () => {
  const err = new Error('yt-dlp exited') as Error & { code?: number; stderr?: string };
  err.code = 1;
  err.stderr = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');

  const serialized = serializeError(err);
  assert.equal(serialized.name, 'Error');
  assert.equal(serialized.message, 'yt-dlp exited');
  assert.equal(serialized.code, 1);
  assert.equal(typeof serialized.stack, 'string');
  const tailLines = String(serialized.stderrTail).split('\n');
  assert.equal(tailLines.length, 10);
  assert.equal(tailLines[0], 'line 6');
  assert.equal(tailLines[9], 'line 15');
});
