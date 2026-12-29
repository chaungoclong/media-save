export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type LogFormat = 'pretty' | 'json';
export type LogContext = Record<string, unknown>;

export interface LoggerOptions {
  service?: string;
  module?: string;
  level?: string | LogLevel;
  format?: string | LogFormat;
  color?: boolean;
  context?: LogContext;
  sink?: (line: string, level: LogLevel) => void;
}

export interface Logger {
  debug(msg: string, ctx?: LogContext): void;
  info(msg: string, ctx?: LogContext): void;
  warn(msg: string, ctx?: LogContext): void;
  error(msg: string, ctx?: LogContext): void;
  child(extraContext: LogContext & { module?: string }): Logger;
  isLevelEnabled(level: LogLevel): boolean;
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

const SENSITIVE_KEY_PATTERN = /token|password|secret|authorization|cookie/i;
const SENSITIVE_QUERY_PARAMS = new Set(['token', 'key', 'secret', 'password', 'auth', 'sig', 'signature']);
const MAX_REDACT_DEPTH = 4;
const MAX_STDERR_TAIL_LINES = 10;
const MAX_STDERR_TAIL_CHARS = 2000;

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

const LEVEL_COLOR: Record<Exclude<LogLevel, 'silent'>, string> = {
  debug: ANSI.cyan,
  info: ANSI.green,
  warn: ANSI.yellow,
  error: ANSI.red,
};

export function parseLogLevel(value?: string, fallback: LogLevel = 'info'): LogLevel {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error' ||
    normalized === 'silent'
  ) {
    return normalized;
  }
  return fallback;
}

export function parseLogFormat(value?: string, fallback: LogFormat = 'json'): LogFormat {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'pretty' || normalized === 'json') {
    return normalized;
  }
  return fallback;
}

export function sanitizeUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const hasCreds = Boolean(parsed.username || parsed.password);
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    let result = parsed.toString();
    if (hasCreds) {
      parsed.username = '';
      parsed.password = '';
      const stripped = parsed.toString();
      result = stripped.replace(/^(https?|socks5h?):\/\//i, '$1://***:***@');
    }
    return result;
  } catch {
    return trimmed
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]*@/gi, '$1***:***@')
      .replace(/([?&](?:token|key|secret|password|auth|sig|signature)=)[^&\s]*/gi, '$1[REDACTED]');
  }
}

export function sanitizeArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    out.push(/^https?:\/\//i.test(arg) || /^socks5h?:\/\//i.test(arg) ? sanitizeUrl(arg) : arg);
    if (arg === '--proxy' && i + 1 < args.length) {
      out.push(sanitizeUrl(args[i + 1]));
      i += 1;
    }
  }
  return out;
}

function extractStderrTail(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-MAX_STDERR_TAIL_LINES);
  let tail = lines.join('\n');
  if (tail.length > MAX_STDERR_TAIL_CHARS) {
    tail = tail.slice(-MAX_STDERR_TAIL_CHARS);
  }
  return tail || undefined;
}

export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const out: Record<string, unknown> = {
      name: err.name,
      message: err.message,
    };
    const maybeErr = err as Error & { code?: unknown; stderr?: unknown };
    if (maybeErr.code !== undefined) {
      out.code = maybeErr.code;
    }
    if (err.stack) {
      out.stack = err.stack;
    }
    const stderrTail = extractStderrTail(maybeErr.stderr);
    if (stderrTail) {
      out.stderrTail = stderrTail;
    }
    return out;
  }

  if (err && typeof err === 'object') {
    const maybe = err as { name?: unknown; message?: unknown; code?: unknown; stderr?: unknown };
    const out: Record<string, unknown> = {};
    if (maybe.name !== undefined) out.name = String(maybe.name);
    if (maybe.message !== undefined) out.message = String(maybe.message);
    if (maybe.code !== undefined) out.code = maybe.code;
    const stderrTail = extractStderrTail(maybe.stderr);
    if (stderrTail) out.stderrTail = stderrTail;
    if (Object.keys(out).length > 0) return out;
  }

  return { message: String(err) };
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) return serializeError(value);
  if (typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_REDACT_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }

  seen.add(value);
  if (Array.isArray(value)) {
    const arr = value.map((item) => redactValue(item, depth + 1, seen));
    seen.delete(value);
    return arr;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1, seen);
    }
  }
  seen.delete(value);
  return out;
}

export function redactContext(obj: Record<string, unknown>): Record<string, unknown> {
  return redactValue(obj, 0, new WeakSet<object>()) as Record<string, unknown>;
}

function formatPrettyValue(value: unknown): string {
  if (typeof value === 'string') {
    return /[\s="]/.test(value) ? JSON.stringify(value) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else if (level === 'debug') {
    console.debug(line);
  } else {
    console.info(line);
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const service = options.service || 'app';
  const moduleName = options.module;
  const level = parseLogLevel(options.level, 'info');
  const format = parseLogFormat(options.format, 'json');
  const color = Boolean(options.color);
  const baseContext: LogContext = options.context ? { ...options.context } : {};
  const sink = options.sink ?? defaultSink;

  const isLevelEnabled = (target: LogLevel): boolean => {
    return LEVEL_PRIORITY[target] >= LEVEL_PRIORITY[level];
  };

  const emit = (entryLevel: Exclude<LogLevel, 'silent'>, msg: string, ctx?: LogContext): void => {
    if (!isLevelEnabled(entryLevel)) return;

    const ts = new Date().toISOString();
    const mergedRaw: LogContext = ctx ? { ...baseContext, ...ctx } : { ...baseContext };
    const mergedModule =
      typeof mergedRaw.module === 'string' && mergedRaw.module ? mergedRaw.module : moduleName;
    delete mergedRaw.module;

    const redacted = redactContext(mergedRaw);

    if (format === 'json') {
      const payload: Record<string, unknown> = {
        ts,
        level: entryLevel,
        service,
      };
      if (mergedModule) payload.module = mergedModule;
      payload.msg = msg;
      for (const [k, v] of Object.entries(redacted)) {
        if (v !== undefined) payload[k] = v;
      }
      sink(JSON.stringify(payload), entryLevel);
      return;
    }

    const levelLabel = entryLevel.toUpperCase().padEnd(5);
    const scope = mergedModule ? `${service}:${mergedModule}` : service;
    const coloredTs = color ? `${ANSI.dim}${ts}${ANSI.reset}` : ts;
    const coloredLevel = color ? `${LEVEL_COLOR[entryLevel]}${levelLabel}${ANSI.reset}` : levelLabel;
    const coloredScope = color ? `${ANSI.dim}[${scope}]${ANSI.reset}` : `[${scope}]`;

    let stackText = '';
    const parts: string[] = [];
    for (const [k, v] of Object.entries(redacted)) {
      if (v === undefined) continue;
      if (
        k === 'err' &&
        v &&
        typeof v === 'object' &&
        typeof (v as Record<string, unknown>).stack === 'string'
      ) {
        const errCopy = { ...(v as Record<string, unknown>) };
        stackText = String(errCopy.stack);
        delete errCopy.stack;
        parts.push(`${k}=${formatPrettyValue(errCopy)}`);
      } else {
        parts.push(`${k}=${formatPrettyValue(v)}`);
      }
    }

    const fields = parts.length > 0 ? ` ${parts.join(' ')}` : '';
    let line = `${coloredTs} ${coloredLevel} ${coloredScope} ${msg}${fields}`;
    if (stackText) {
      const indented = stackText
        .split(/\r?\n/)
        .map((l) => `  ${l}`)
        .join('\n');
      line += `\n${indented}`;
    }
    sink(line, entryLevel);
  };

  return {
    debug: (msg, ctx) => emit('debug', msg, ctx),
    info: (msg, ctx) => emit('info', msg, ctx),
    warn: (msg, ctx) => emit('warn', msg, ctx),
    error: (msg, ctx) => emit('error', msg, ctx),
    child: (extraContext) => {
      const { module: childModule, ...rest } = extraContext;
      return createLogger({
        service,
        module: childModule ?? moduleName,
        level,
        format,
        color,
        context: { ...baseContext, ...rest },
        sink,
      });
    },
    isLevelEnabled,
  };
}
