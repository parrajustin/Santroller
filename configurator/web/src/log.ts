// Debug logging for the configurator. Every message goes into an in-memory ring buffer (shown and downloadable
// from the Backup tab, so a customer can send it with a bug report) and, from the chosen level up, to the
// browser console.
//
// Levels, quietest last: trace (every HID report, with hex), debug (protocol steps), info, warn, error.
// Pick one with ?log=<level> in the URL (?debug is short for ?log=debug), or from the Debug log panel; it is
// remembered in localStorage. The buffer always keeps debug and up; trace only while trace is chosen.

export type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error';

export const LEVELS: Level[] = ['trace', 'debug', 'info', 'warn', 'error'];
const RANK: Record<Level, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 };
const MAX_ENTRIES = 5000;

export interface LogEntry {
  time: number;
  level: Level;
  scope: string;
  message: string;
  data?: unknown;
}

const entries: LogEntry[] = [];
const listeners = new Set<(entry: LogEntry) => void>();
const startedAt = Date.now();

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function initialLevel(): Level {
  try {
    const params = typeof location === 'undefined' ? undefined : new URLSearchParams(location.search);
    const fromUrl = params?.get('log') ?? (params?.has('debug') ? 'debug' : null);
    if (fromUrl && LEVELS.includes(fromUrl as Level)) {
      storage()?.setItem('logLevel', fromUrl);
      return fromUrl as Level;
    }
    const saved = storage()?.getItem('logLevel');
    if (saved && LEVELS.includes(saved as Level)) return saved as Level;
  } catch {
    // no location / storage (tests, private windows)
  }
  return 'info';
}

let consoleLevel: Level = initialLevel();

export function getLevel(): Level {
  return consoleLevel;
}

export function setLevel(level: Level) {
  consoleLevel = level;
  try {
    storage()?.setItem('logLevel', level);
  } catch {
    // not remembered, still applies now
  }
}

export function traceEnabled(): boolean {
  return consoleLevel === 'trace';
}

function record(level: Level, scope: string, message: string, data?: unknown) {
  // Trace is high volume (every report), so it is only kept while it's switched on
  if (level === 'trace' && consoleLevel !== 'trace') return;
  const entry: LogEntry = { time: Date.now(), level, scope, message, data };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  if (RANK[level] >= RANK[consoleLevel]) {
    const line = `[${scope}] ${message}`;
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : level === 'info' ? console.info : console.debug;
    if (data === undefined) fn(line);
    else fn(line, data);
  }
  for (const l of listeners) l(entry);
}

export interface Logger {
  trace(message: string, data?: unknown): void;
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  /** Logs how long fn took, and its failure if it throws */
  time<T>(message: string, fn: () => Promise<T>): Promise<T>;
}

export function logger(scope: string): Logger {
  return {
    trace: (m, d) => record('trace', scope, m, d),
    debug: (m, d) => record('debug', scope, m, d),
    info: (m, d) => record('info', scope, m, d),
    warn: (m, d) => record('warn', scope, m, d),
    error: (m, d) => record('error', scope, m, d),
    async time<T>(message: string, fn: () => Promise<T>): Promise<T> {
      const start = performance.now();
      record('debug', scope, `${message}…`);
      try {
        const result = await fn();
        record('debug', scope, `${message} done in ${Math.round(performance.now() - start)} ms`);
        return result;
      } catch (e) {
        record('error', scope, `${message} failed after ${Math.round(performance.now() - start)} ms: ${errorText(e)}`, errorData(e));
        throw e;
      }
    },
  };
}

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && 'name' in e) return String((e as { name: unknown }).name);
  return String(e);
}

export function errorData(e: unknown): unknown {
  if (e instanceof Error) return { name: e.name, message: e.message, stack: e.stack };
  return e;
}

/** "22 3f 00 …" for the first max bytes */
export function hex(bytes: Uint8Array | DataView | ArrayBuffer, max = 64): string {
  const b =
    bytes instanceof Uint8Array ? bytes : bytes instanceof DataView ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  const shown = Array.from(b.subarray(0, max), (x) => x.toString(16).padStart(2, '0')).join(' ');
  return b.length > max ? `${shown} … (${b.length} bytes)` : shown;
}

export function getEntries(): readonly LogEntry[] {
  return entries;
}

export function clearLog() {
  entries.length = 0;
}

export function onLog(listener: (entry: LogEntry) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function stringify(data: unknown): string {
  try {
    return JSON.stringify(data, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes: ${hex(v, 32)}>` : typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return String(data);
  }
}

export function formatEntry(e: LogEntry): string {
  const t = new Date(e.time).toISOString().slice(11, 23);
  const rel = ((e.time - startedAt) / 1000).toFixed(3).padStart(9);
  return `${t} +${rel}s ${e.level.toUpperCase().padEnd(5)} [${e.scope}] ${e.message}${e.data === undefined ? '' : ' ' + stringify(e.data)}`;
}

/** The whole log as text, with a header describing the browser and app for bug reports */
export function logText(header: Record<string, unknown> = {}): string {
  const head = {
    exported: new Date().toISOString(),
    userAgent: typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent,
    webhid: typeof navigator !== 'undefined' && 'hid' in navigator,
    webusb: typeof navigator !== 'undefined' && 'usb' in navigator,
    level: consoleLevel,
    ...header,
  };
  return [`# Configurator log`, ...Object.entries(head).map(([k, v]) => `# ${k}: ${typeof v === 'string' ? v : stringify(v)}`), '', ...entries.map(formatEntry)].join('\n');
}

/** Catches errors nothing else handled, so they end up in the log too */
export function captureGlobalErrors() {
  if (typeof window === 'undefined') return;
  const log = logger('window');
  window.addEventListener('error', (e) => log.error(`Uncaught: ${e.message}`, { source: e.filename, line: e.lineno, column: e.colno, stack: e.error?.stack }));
  window.addEventListener('unhandledrejection', (e) => log.error(`Unhandled rejection: ${errorText(e.reason)}`, errorData(e.reason)));
}

/**
 * Sends the log to a server as it's written (the desktop app's launcher, POST /__log), entries from before this
 * was called included: batched, with warnings and errors sent at once. Stops after repeated failures, eg when
 * the launcher was closed. Returns a function that stops it.
 */
export function forwardLog(endpoint: string): () => void {
  let queue: LogEntry[] = [...entries];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let stopped = false;
  const body = (batch: LogEntry[]) =>
    JSON.stringify({ entries: batch }, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes: ${hex(v, 32)}>` : typeof v === 'bigint' ? v.toString() : v));
  const flush = async () => {
    timer = undefined;
    if (stopped || !queue.length) return;
    const batch = queue.splice(0, 500);
    try {
      const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(batch), keepalive: batch.length < 50 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      failures = 0;
      if (queue.length) void flush();
    } catch (e) {
      // Not through the logger: that would queue more entries for the same broken endpoint
      if (++failures >= 5) {
        stopped = true;
        console.warn(`Stopped sending the log to ${endpoint}: ${errorText(e)}`);
      } else {
        queue = batch.concat(queue);
        timer = setTimeout(flush, 1000 * failures);
      }
    }
  };
  const stop = onLog((entry) => {
    if (stopped) return;
    queue.push(entry);
    if (entry.level === 'error' || entry.level === 'warn') {
      clearTimeout(timer);
      void flush();
    } else if (!timer) timer = setTimeout(flush, 300);
  });
  // Whatever is left when the window closes
  const onHide = () => {
    if (!stopped && queue.length && typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, new Blob([body(queue.splice(0))], { type: 'application/json' }));
    }
  };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onHide);
  void flush();
  return () => {
    stopped = true;
    stop();
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onHide);
  };
}
