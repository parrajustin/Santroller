import { describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRemoteLog, credentialsRejected, handleLogRequest, parseHeaders, scrub } = require('../desktop/remote-log.cjs');

interface Received {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>[];
}

/** A stand-in for the OpenObserve ingest endpoint */
type Answer = { status: number; headers?: Record<string, string>; body?: string };

/** `answer` is a status, or a function of the request number (0-based) giving the whole response */
async function fakeIngest(answer: number | ((n: number) => Answer) = 200): Promise<{ server: Server; url: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      const a = typeof answer === 'number' ? { status: answer } : answer(received.length - 1);
      res.writeHead(a.status, a.headers ?? { 'Content-Type': 'application/json' }).end(a.body ?? '{"code":200}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

describe('remote log', () => {
  it('parses OTEL-style header lists', () => {
    expect(parseHeaders('CF-Access-Client-Id=abc.access,CF-Access-Client-Secret=s=1')).toEqual({ 'CF-Access-Client-Id': 'abc.access', 'CF-Access-Client-Secret': 's=1' });
    expect(parseHeaders(undefined)).toEqual({});
  });

  it('replaces the user folder and user name', () => {
    const home = os.homedir();
    const out = scrub(`log at ${home}/x and ${JSON.stringify(home + '\\y')}`);
    expect(out).not.toContain(home);
    expect(out).toContain('%USERPROFILE%');
  });

  it('sends batches with the configured headers, tagged with the session', async () => {
    const ingest = await fakeIngest();
    try {
      const remote = createRemoteLog({ config: { url: ingest.url, org: 'default', stream: 'configurator', headers: { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' } }, meta: { version: '9.9.9' }, say: () => undefined });
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'hello', data: { a: 1 } });
      remote.add({ source: 'server', level: 'info', scope: 'launcher', message: 'second' });
      await remote.drain(3000);
      expect(ingest.received).toHaveLength(1);
      const [req] = ingest.received;
      expect(req.url).toBe('/api/default/configurator/_json');
      expect(req.headers['cf-access-client-id']).toBe('id');
      expect(req.headers['cf-access-client-secret']).toBe('secret');
      expect(req.body.map((r) => r.message)).toEqual(['hello', 'second']);
      expect(req.body[0]).toMatchObject({ session: remote.session, level: 'info', scope: 'app', source: 'page', data: '{"a":1}', version: '9.9.9' });
      expect(remote.status()).toMatchObject({ available: true, enabled: true, sent: 2 });
    } finally {
      ingest.server.close();
    }
  });

  it('keeps entries after a failure and sends nothing when turned off', async () => {
    const ingest = await fakeIngest(500);
    try {
      const remote = createRemoteLog({ config: { url: ingest.url, org: 'o', stream: 's', headers: {} }, say: () => undefined });
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'kept' });
      await remote.flush();
      expect(remote.queue).toHaveLength(1);
      expect(remote.failures).toBe(1);
      remote.setEnabled(false);
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'not sent' });
      expect(remote.queue).toHaveLength(0);
      expect(remote.status()).toMatchObject({ enabled: false });
    } finally {
      ingest.server.close();
    }
  });

  it('does nothing without a destination', () => {
    const remote = createRemoteLog({ config: undefined, say: () => undefined });
    remote.add({ source: 'page', level: 'info', scope: 'app', message: 'x' });
    expect(remote.queue).toHaveLength(0);
    expect(remote.status()).toEqual({ available: false });
  });

  it('takes the page log on /__log and refuses other origins', async () => {
    const ingest = await fakeIngest();
    const remote = createRemoteLog({ config: { url: ingest.url, org: 'o', stream: 's', headers: {} }, say: () => undefined });
    const seen: string[] = [];
    const server = createServer((req, res) => {
      if (!handleLogRequest(req, res, { remote, allowedOrigin: 'http://127.0.0.1:1', onEntry: (e: { message: string }) => seen.push(e.message) })) res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ok = await fetch(`${base}/__log`, { method: 'POST', body: JSON.stringify({ entries: [{ time: 1, level: 'warn', scope: 'hid', message: 'from page' }] }) });
      expect(ok.status).toBe(204);
      const foreign = await fetch(`${base}/__log`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{"entries":[]}' });
      expect(foreign.status).toBe(403);
      const off = await fetch(`${base}/__remote-log`, { method: 'POST', body: '{"enabled":false}' });
      expect(await off.json()).toMatchObject({ enabled: false });
      expect(seen).toEqual(['from page']);
      expect(remote.queue).toHaveLength(0);
    } finally {
      server.close();
      ingest.server.close();
    }
  });

  const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-log-')), 'support log.jsonl');
  const lines = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

  it('writes to the fallback file when the server refuses the startup check', async () => {
    const ingest = await fakeIngest(403);
    const file = tempFile();
    try {
      const remote = createRemoteLog({ config: { url: ingest.url, org: 'o', stream: 's', headers: {} }, say: () => undefined, fallbackFile: file });
      remote.add({ source: 'server', level: 'info', scope: 'launcher', message: 'before the check' });
      expect(await remote.probe()).toBe(false);
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'after the check' });
      await remote.drain(1000);
      expect(ingest.received).toHaveLength(1); // only the check itself
      expect(remote.status()).toMatchObject({ enabled: true, mode: 'file' });
      const written = lines(file);
      expect(written.map((r) => r.message)).toEqual([expect.stringContaining('HTTP 403'), 'before the check', 'after the check']);
      expect(written[1]).toMatchObject({ session: remote.session, scope: 'launcher' });
    } finally {
      ingest.server.close();
    }
  });

  it('writes to the fallback file when the server cannot be reached', async () => {
    const ingest = await fakeIngest();
    const url = ingest.url;
    await new Promise((r) => ingest.server.close(r));
    const file = tempFile();
    const remote = createRemoteLog({ config: { url, org: 'o', stream: 's', headers: {} }, say: () => undefined, fallbackFile: file });
    expect(await remote.probe()).toBe(false);
    remote.add({ source: 'page', level: 'info', scope: 'app', message: 'kept locally' });
    await remote.drain(1000);
    expect(lines(file).map((r) => r.message)).toContain('kept locally');
  });

  it('uploads normally when the startup check passes', async () => {
    const ingest = await fakeIngest();
    const file = tempFile();
    try {
      const remote = createRemoteLog({ config: { url: ingest.url, org: 'o', stream: 's', headers: {} }, say: () => undefined, fallbackFile: file });
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'queued during the check' });
      expect(await remote.probe()).toBe(true);
      await remote.drain(3000);
      expect(ingest.received.flatMap((r) => r.body.map((b) => b.message))).toEqual(['Log upload check 1', 'queued during the check']);
      expect(fs.existsSync(file)).toBe(false);
      expect(remote.status()).toMatchObject({ mode: 'remote' });
    } finally {
      ingest.server.close();
    }
  });

  const waitFor = async (cond: () => boolean, ms = 3000) => {
    const until = Date.now() + ms;
    while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  };
  const config = (url: string) => ({ url, org: 'o', stream: 's', headers: { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' } });
  const accessBlock: Answer = { status: 403, headers: { 'Content-Type': 'text/html', Server: 'cloudflare' }, body: '<html>Forbidden. Cloudflare Access</html>' };

  it('retries a failed check with growing waits, 5 times at most', async () => {
    const ingest = await fakeIngest(502);
    try {
      const said: string[] = [];
      const remote = createRemoteLog({ config: config(ingest.url), say: (m: string) => said.push(m), fallbackFile: tempFile(), retryDelayMs: 5 });
      expect(await remote.probe()).toBe(false);
      await waitFor(() => said.some((m) => m.startsWith('Stopped checking')));
      await new Promise((r) => setTimeout(r, 200));
      expect(ingest.received.map((r) => r.body[0].message)).toEqual([1, 2, 3, 4, 5].map((n) => `Log upload check ${n}`));
      expect(said.filter((m) => m.startsWith('Checking the support server again')).map((m) => /in (\d+)s/.exec(m)?.[1])).toHaveLength(4);
      expect(remote.status()).toMatchObject({ mode: 'file' });
    } finally {
      ingest.server.close();
    }
  });

  it('switches back to uploading when a retry gets through', async () => {
    const ingest = await fakeIngest((n) => (n < 2 ? { status: 503 } : { status: 200 }));
    const file = tempFile();
    try {
      const remote = createRemoteLog({ config: config(ingest.url), say: () => undefined, fallbackFile: file, retryDelayMs: 5 });
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'early' });
      await remote.probe();
      await waitFor(() => remote.mode === 'remote' && remote.checks === 3);
      remote.add({ source: 'page', level: 'info', scope: 'app', message: 'late' });
      await remote.drain(3000);
      expect(lines(file).map((r) => r.message)).toContain('early');
      expect(ingest.received.flatMap((r) => r.body.map((b) => b.message))).toContain('late');
    } finally {
      ingest.server.close();
    }
  });

  it('stops at once when Cloudflare Access refuses the service token, and remembers it for this version', async () => {
    const ingest = await fakeIngest(() => accessBlock);
    const file = tempFile();
    const stateFile = path.join(path.dirname(file), 'log upload.json');
    try {
      const remote = createRemoteLog({ config: config(ingest.url), meta: { version: '1.0.0' }, say: () => undefined, fallbackFile: file, stateFile, retryDelayMs: 5 });
      expect(await remote.probe()).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(ingest.received).toHaveLength(1);
      expect(remote.status()).toMatchObject({ mode: 'file', revoked: true });
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(saved).toMatchObject({ version: '1.0.0', status: 'HTTP 403', response: { status: 403, body: expect.stringContaining('Cloudflare Access') } });
      expect(JSON.stringify(saved)).not.toContain('secret');

      // The next run of the same version doesn't contact the server
      const again = createRemoteLog({ config: config(ingest.url), meta: { version: '1.0.0' }, say: () => undefined, fallbackFile: file, stateFile });
      expect(await again.probe()).toBe(false);
      again.add({ source: 'page', level: 'info', scope: 'app', message: 'second run' });
      await again.drain(500);
      expect(ingest.received).toHaveLength(1);
      expect(lines(file).map((r) => r.message)).toContain('second run');

      // An update (new version) checks again
      const updated = createRemoteLog({ config: config(ingest.url), meta: { version: '1.0.1' }, say: () => undefined, fallbackFile: file, stateFile });
      await updated.probe();
      expect(ingest.received).toHaveLength(2);
    } finally {
      ingest.server.close();
    }
  });

  it('counts a redirect to the Access login page as refused credentials, and a JSON 403 or 5xx as not', async () => {
    const ingest = await fakeIngest(() => ({ status: 302, headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x?redirect_url=%2F' } }));
    try {
      const remote = createRemoteLog({ config: config(ingest.url), say: () => undefined, fallbackFile: tempFile(), retryDelayMs: 5 });
      await remote.probe();
      expect(remote.revoked).toMatchObject({ status: 'HTTP 302 -> https://team.cloudflareaccess.com/cdn-cgi/access/login/x' });
      expect(ingest.received).toHaveLength(1);
    } finally {
      ingest.server.close();
    }
    const h = (o: Record<string, string>) => new Headers(o);
    expect(credentialsRejected(403, h({ 'content-type': 'application/json' }), '{"code":403,"message":"no access to stream"}')).toBe(false);
    expect(credentialsRejected(500, h({}), '')).toBe(false);
    expect(credentialsRejected(401, h({}), '')).toBe(true);
  });

  it('stops uploading when the credentials are refused mid-run', async () => {
    const ingest = await fakeIngest((n) => (n === 0 ? { status: 200 } : accessBlock));
    const file = tempFile();
    try {
      const remote = createRemoteLog({ config: config(ingest.url), say: () => undefined, fallbackFile: file, stateFile: path.join(path.dirname(file), 's.json') });
      await remote.probe();
      remote.add({ source: 'page', level: 'error', scope: 'app', message: 'refused batch' });
      await remote.drain(2000);
      expect(remote.status()).toMatchObject({ mode: 'file', revoked: true });
      expect(lines(file).map((r) => r.message)).toContain('refused batch');
    } finally {
      ingest.server.close();
    }
  });
});
