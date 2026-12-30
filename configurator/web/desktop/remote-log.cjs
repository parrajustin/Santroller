'use strict';
// Sends the configurator's log to OpenObserve's JSON ingest API (POST <url>/api/<org>/<stream>/_json), for support.
// Used by the desktop launcher (desktop/launcher.cjs) and the Vite dev/preview server (vite.config.ts), which both
// receive the page's log on POST /__log. The page never sees the destination or its credentials: browsers can't
// post to the gateway directly anyway (Cloudflare Access refuses the CORS preflight).
//
// Configuration, from the environment or configurator/web/.env.local (gitignored; the environment wins):
//   O2_URL       the ingest base URL, eg https://o2-ingest.example.com
//   O2_ORG       organisation (default "default")
//   O2_STREAM    stream (default "configurator")
//   O2_HEADERS   extra request headers, "Name=value,Name=value" (eg Cloudflare Access service token headers)
//   O2_USER, O2_TOKEN   basic auth, for an OpenObserve instance without a gateway in front
// No O2_URL: nothing is sent.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const BATCH = 500;
const MAX_QUEUE = 20000;
const FLUSH_MS = 3000;
const TIMEOUT_MS = 10000;
const MAX_FAILURES = 8;

/** KEY=value lines; # comments; optional quotes */
function parseEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** "Name=value,Name=value" (the OTEL_EXPORTER_OTLP_HEADERS format) */
function parseHeaders(text) {
  const headers = {};
  for (const part of (text || '').split(',')) {
    const i = part.indexOf('=');
    if (i > 0) headers[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return headers;
}

/** The destination, or undefined when none is configured */
function loadConfig(webDir) {
  const file = webDir ? parseEnvFile(path.join(webDir, '.env.local')) : {};
  const get = (k) => process.env[k] || file[k];
  const url = get('O2_URL');
  if (!url) return undefined;
  const headers = parseHeaders(get('O2_HEADERS'));
  if (get('O2_USER') && get('O2_TOKEN')) headers.Authorization = `Basic ${Buffer.from(`${get('O2_USER')}:${get('O2_TOKEN')}`).toString('base64')}`;
  return { url: url.replace(/\/+$/, ''), org: get('O2_ORG') || 'default', stream: get('O2_STREAM') || 'configurator', headers };
}

function stringify(data) {
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces the user folder and user name, so logs don't carry who ran it */
function scrub(text) {
  let out = String(text);
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    // no user info
  }
  const home = os.homedir();
  for (const [needle, replacement] of [[home, '%USERPROFILE%'], [user, '<user>']]) {
    if (!needle || needle.length < 3) continue;
    // as written, with JSON-escaped backslashes, and with forward slashes; case-insensitive for Windows paths
    for (const v of new Set([needle, needle.replace(/\\/g, '\\\\'), needle.replace(/\\/g, '/')])) {
      out = out.replace(new RegExp(escapeRegExp(v), 'gi'), replacement);
    }
  }
  return out;
}

/**
 * The uploader. `say` prints a message about the upload itself (never queued for upload, or a broken destination
 * would feed itself). Starts enabled unless `enabled` is false; does nothing at all without a config.
 */
function createRemoteLog({ config, meta = {}, enabled = true, say = (m) => console.log(m) }) {
  const remote = {
    config,
    enabled: !!config && enabled,
    session: crypto.randomBytes(4).toString('hex').toUpperCase(),
    queue: [],
    dropped: 0,
    sent: 0,
    failures: 0,
    timer: undefined,
    inFlight: false,
    endpoint: config ? `${config.url}/api/${encodeURIComponent(config.org)}/${encodeURIComponent(config.stream)}/_json` : '',

    /** entry: { source, level, scope, message, data?, time? } */
    add(entry) {
      if (!this.enabled) return;
      const record = {
        _timestamp: (entry.time || Date.now()) * 1000,
        session: this.session,
        source: entry.source,
        level: entry.level,
        scope: entry.scope,
        message: scrub(entry.message),
        ...meta,
      };
      if (entry.data !== undefined) record.data = scrub(typeof entry.data === 'string' ? entry.data : stringify(entry.data));
      this.queue.push(record);
      if (this.queue.length > MAX_QUEUE) {
        this.dropped += this.queue.length - MAX_QUEUE;
        this.queue.splice(0, this.queue.length - MAX_QUEUE);
      }
      if (!this.timer) this.timer = setTimeout(() => void this.flush(), entry.level === 'error' ? 200 : FLUSH_MS);
    },

    async flush() {
      this.timer = undefined;
      if (!this.enabled || this.inFlight || !this.queue.length) return;
      this.inFlight = true;
      const batch = this.queue.splice(0, BATCH);
      if (this.dropped) {
        batch.push({ _timestamp: Date.now() * 1000, session: this.session, source: 'upload', level: 'warn', scope: 'upload', message: `${this.dropped} log entries were dropped (queue full)`, ...meta });
        this.dropped = 0;
      }
      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...config.headers },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
        if (!this.sent) say(`Log upload working (session ${this.session})`);
        this.sent += batch.length;
        this.failures = 0;
      } catch (err) {
        this.failures++;
        this.queue = batch.concat(this.queue);
        say(`Log upload failed (${this.failures}/${MAX_FAILURES}): ${err.message}`);
        if (this.failures >= MAX_FAILURES) {
          this.enabled = false;
          this.queue = [];
          say('Stopped sending the log; it is still kept locally.');
        }
      } finally {
        this.inFlight = false;
      }
      if (this.enabled && this.queue.length && !this.timer) {
        this.timer = setTimeout(() => void this.flush(), this.failures ? Math.min(60000, 2000 * 2 ** this.failures) : 50);
      }
    },

    /** Sends what is left before quitting, for at most `ms` */
    async drain(ms = 2000) {
      const until = Date.now() + ms;
      while (this.enabled && this.queue.length && Date.now() < until) {
        if (this.inFlight) await new Promise((r) => setTimeout(r, 50));
        else await this.flush();
      }
    },

    setEnabled(on) {
      if (!config) return;
      this.enabled = on;
      if (on) this.failures = 0;
      else {
        this.queue = [];
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    },

    status() {
      return config ? { available: true, enabled: this.enabled, session: this.session, sent: this.sent } : { available: false };
    },
  };
  return remote;
}

/**
 * The page's log endpoints for a Node http server (the launcher and Vite's dev/preview servers):
 *   POST /__log          { entries: LogEntry[] } from src/log.ts forwardLog
 *   POST /__remote-log   { enabled } from the app's Stop sending / Send again button
 * Returns true when it handled the request. `onEntry` also gets each page entry (the launcher prints and files them).
 */
function handleLogRequest(req, res, { remote, allowedOrigin, onEntry, onToggle }) {
  const url = (req.url || '').split('?')[0];
  if (req.method !== 'POST' || (url !== '/__log' && url !== '/__remote-log')) return false;
  // Only the configurator page itself: another site open in the browser could otherwise post to it
  const origin = req.headers.origin;
  const allowed = typeof allowedOrigin === 'function' ? allowedOrigin(origin) : !origin || origin === allowedOrigin;
  if (!allowed) {
    res.writeHead(403).end();
    return true;
  }
  const limit = url === '/__log' ? 1024 * 1024 : 1024;
  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > limit) {
      if (!res.writableEnded) res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url === '/__remote-log') {
      remote.setEnabled(!!body.enabled);
      if (onToggle) onToggle(remote.enabled);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(remote.status()));
      return;
    }
    for (const e of body.entries || []) {
      if (!e || typeof e.message !== 'string') continue;
      if (onEntry) onEntry(e);
      remote.add({ source: 'page', level: e.level, scope: String(e.scope), message: e.message, data: e.data, time: typeof e.time === 'number' ? e.time : undefined });
    }
    res.writeHead(204).end();
  });
  return true;
}

module.exports = { loadConfig, createRemoteLog, handleLogRequest, scrub, parseHeaders, parseEnvFile };
