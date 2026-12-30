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
const PROBE_TIMEOUT_MS = 8000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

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
 *
 * With `fallbackFile` (the desktop launcher): `probe()` checks at startup that the server takes a record, and when it
 * refuses (an HTTP error, or no connection at all), or uploads later fail MAX_FAILURES times, the records go to that
 * file instead, one JSON record per line, the same records that would have been sent, so the user can send the file
 * to support. Until the probe has answered, records wait in the queue.
 */
function createRemoteLog({ config, meta = {}, enabled = true, say = (m) => console.log(m), fallbackFile }) {
  const remote = {
    config,
    enabled: !!config && enabled,
    /** 'remote' while uploading; 'file' once the records go to fallbackFile */
    mode: 'remote',
    fallbackFile,
    fileStream: undefined,
    fileBytes: 0,
    probing: false,
    /** Settles when the latest probe has answered (resolved at once when none ran) */
    probeDone: Promise.resolve(true),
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
      if (this.mode === 'file') {
        this.writeFile([record]);
        return;
      }
      this.queue.push(record);
      if (this.queue.length > MAX_QUEUE) {
        this.dropped += this.queue.length - MAX_QUEUE;
        this.queue.splice(0, this.queue.length - MAX_QUEUE);
      }
      if (!this.timer && !this.probing) this.timer = setTimeout(() => void this.flush(), entry.level === 'error' ? 200 : FLUSH_MS);
    },

    /**
     * Startup check: posts one record and waits for the answer. Refused or unreachable, with a fallbackFile: switches
     * to writing the file. Returns true when uploading works.
     */
    probe() {
      this.probeDone = this.runProbe();
      return this.probeDone;
    },

    async runProbe() {
      if (!this.enabled) return false;
      this.probing = true;
      clearTimeout(this.timer);
      this.timer = undefined;
      const check = { _timestamp: Date.now() * 1000, session: this.session, source: 'upload', level: 'info', scope: 'upload', message: 'Log upload check', ...meta };
      let ok = false;
      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...config.headers },
          body: JSON.stringify([check]),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
        ok = true;
        say(`Log upload check passed (session ${this.session})`);
      } catch (err) {
        // fetch's own message is just "fetch failed"; the cause says why (ECONNREFUSED, ENOTFOUND, a TLS error, ...)
        const cause = err && err.cause;
        const detail = cause && (cause.code || (cause.errors && cause.errors[0] && cause.errors[0].code) || cause.message);
        const reason = detail ? `${err.message} (${detail})` : err.message;
        say(`Log upload check failed: ${reason}`);
        if (this.fallbackFile) this.useFile(`the support server refused the log at startup: ${reason}`);
      } finally {
        this.probing = false;
      }
      if (this.mode === 'remote' && this.enabled && this.queue.length) void this.flush();
      return ok;
    },

    /** Writes the queue, and from now on every record, to fallbackFile */
    useFile(reason) {
      if (this.mode === 'file') return;
      clearTimeout(this.timer);
      this.timer = undefined;
      try {
        if (fs.existsSync(this.fallbackFile) && fs.statSync(this.fallbackFile).size > MAX_FILE_BYTES / 5) fs.renameSync(this.fallbackFile, this.fallbackFile + '.old');
        fs.appendFileSync(this.fallbackFile, '');
        this.fileStream = fs.createWriteStream(this.fallbackFile, { flags: 'a' });
        this.fileStream.on('error', (e) => {
          say(`Could not write ${this.fallbackFile}: ${e.message}`);
          this.fileStream = undefined;
        });
      } catch (e) {
        say(`Could not open ${this.fallbackFile} (${e.message}); the log is only in the normal log file`);
        this.enabled = false;
        this.queue = [];
        return;
      }
      this.mode = 'file';
      this.failures = 0;
      say(`Saving the support log to ${this.fallbackFile} instead (${reason}). Send that file to support, with session code ${this.session}.`);
      const note = { _timestamp: Date.now() * 1000, session: this.session, source: 'upload', level: 'warn', scope: 'upload', message: `Saved to file instead of uploading: ${scrub(reason)}`, ...meta };
      const queued = this.queue;
      this.queue = [];
      this.writeFile([note, ...queued]);
    },

    writeFile(records) {
      if (!this.fileStream) return;
      if (this.fileBytes >= MAX_FILE_BYTES) return;
      let text = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
      this.fileBytes += Buffer.byteLength(text);
      if (this.fileBytes >= MAX_FILE_BYTES) {
        text += JSON.stringify({ _timestamp: Date.now() * 1000, session: this.session, source: 'upload', level: 'warn', scope: 'upload', message: 'Support log file is full; later entries are only in the normal log file', ...meta }) + '\n';
        say(`${this.fallbackFile} reached ${MAX_FILE_BYTES / 1024 / 1024} MB; not writing more to it`);
      }
      this.fileStream.write(text);
    },

    async flush() {
      this.timer = undefined;
      if (!this.enabled || this.mode !== 'remote' || this.probing || this.inFlight || !this.queue.length) return;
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
        if (this.failures >= MAX_FAILURES && this.fallbackFile) {
          this.useFile(`uploads failed ${MAX_FAILURES} times in a row: ${err.message}`);
        } else if (this.failures >= MAX_FAILURES) {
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
      while (this.enabled && this.mode === 'remote' && (this.queue.length || this.probing || this.inFlight) && Date.now() < until) {
        if (this.probing) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        if (this.inFlight) await new Promise((r) => setTimeout(r, 50));
        else await this.flush();
      }
      if (this.fileStream) await new Promise((r) => this.fileStream.end(r));
    },

    setEnabled(on) {
      if (!config) return;
      this.enabled = on;
      if (on) this.failures = 0;
      // Turned back on while saving to the file: try the server again (the file keeps what it has)
      if (on && this.mode === 'file') {
        this.mode = 'remote';
        if (this.fileStream) this.fileStream.end();
        this.fileStream = undefined;
        this.fileBytes = 0;
        return this.probe();
      }
      if (!on) {
        this.queue = [];
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    },

    status() {
      if (!config) return { available: false };
      const s = { available: true, enabled: this.enabled, session: this.session, sent: this.sent, mode: this.mode };
      if (this.mode === 'file') s.savedTo = scrub(this.fallbackFile);
      return s;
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
      // Turning it back on after a refusal checks the server again; answer once that check has
      void Promise.resolve(remote.setEnabled(!!body.enabled)).then(() => {
        if (onToggle) onToggle(remote.enabled);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(remote.status()));
      });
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
