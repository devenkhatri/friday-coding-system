// A tiny structured logger: ISO timestamp, level, message, and optional data on
// one line. info/debug go to stdout, warn/error to stderr, so a shell can split
// them the usual way. The level gates what gets written and is read once from
// FRIDAY_LOG_LEVEL at load time; setLevel lets tests change it afterwards.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function readLevel(): LogLevel {
  const raw = process.env.FRIDAY_LOG_LEVEL;
  return raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' ? raw : 'info';
}

let current: LogLevel = readLevel();

export function setLevel(level: LogLevel): void {
  current = level;
}

function serialize(data: unknown): string {
  const value = data instanceof Error ? { message: data.message, stack: data.stack } : data;
  return JSON.stringify(value);
}

function write(level: LogLevel, message: string, data?: unknown): void {
  if (ORDER[level] < ORDER[current]) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}${data === undefined ? '' : ' ' + serialize(data)}\n`;
  (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(line);
}

export const log = {
  debug: (message: string, data?: unknown): void => write('debug', message, data),
  info: (message: string, data?: unknown): void => write('info', message, data),
  warn: (message: string, data?: unknown): void => write('warn', message, data),
  error: (message: string, data?: unknown): void => write('error', message, data),
};
