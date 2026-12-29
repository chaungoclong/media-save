import {
  createLogger as createBaseLogger,
  parseLogFormat,
  parseLogLevel,
  redactContext,
  sanitizeArgs,
  sanitizeUrl,
  serializeError,
  type LogContext,
  type LogFormat,
  type LogLevel,
  type Logger,
  type LoggerOptions,
} from '@mediasave/logger';

export {
  parseLogFormat,
  parseLogLevel,
  redactContext,
  sanitizeArgs,
  sanitizeUrl,
  serializeError,
  type LogContext,
  type LogFormat,
  type LogLevel,
  type Logger,
  type LoggerOptions,
};

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function defaultFormat(): LogFormat {
  const fallback: LogFormat = process.env.NODE_ENV === 'production' ? 'json' : 'pretty';
  return parseLogFormat(process.env.LOG_FORMAT, fallback);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return createBaseLogger({
    service: options.service || 'engine',
    module: options.module,
    level: options.level ?? parseLogLevel(process.env.LOG_LEVEL, 'info'),
    format: options.format ?? defaultFormat(),
    color:
      options.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR && options.sink === undefined),
    context: options.context,
    sink: options.sink ?? defaultSink,
  });
}

export const logger = createLogger({ service: 'engine' });
