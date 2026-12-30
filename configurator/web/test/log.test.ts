import { afterEach, describe, expect, it, vi } from 'vitest';
import { SantrollerClient } from '../src/client';
import { FakeSantroller } from '../src/fake-device';
import { clearLog, formatEntry, forwardLog, getEntries, hex, logText, logger, setLevel } from '../src/log';

afterEach(() => {
  setLevel('info');
  clearLog();
  vi.restoreAllMocks();
});

describe('logger', () => {
  it('keeps debug and up in the buffer, and prints from the chosen level', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    setLevel('info');
    const log = logger('test');
    log.debug('quiet');
    log.info('loud', { a: 1 });
    log.trace('dropped');
    expect(getEntries().map((e) => e.message)).toEqual(['quiet', 'loud']);
    expect(debug).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('[test] loud', { a: 1 });
  });

  it('keeps trace only while trace is on', () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    setLevel('trace');
    logger('test').trace('report');
    expect(getEntries().at(-1)?.level).toBe('trace');
  });

  it('formats entries and the exported log', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    logger('hid').error('broke', { bytes: new Uint8Array([1, 2, 255]) });
    const line = formatEntry(getEntries().at(-1)!);
    expect(line).toMatch(/ERROR \[hid\] broke/);
    expect(line).toContain('<3 bytes: 01 02 ff>');
    expect(logText({ controller: 'x' })).toMatch(/^# Configurator log\n[\s\S]*# controller: x/);
    expect(hex(new Uint8Array(70), 4)).toBe('00 00 00 00 … (70 bytes)');
  });
});

describe('protocol logging', () => {
  it('logs a whole config read with trace detail', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    setLevel('trace');
    const client = new SantrollerClient(new FakeSantroller(new Uint8Array([0x42, 0x03, 0x01, 0x02, 0x03])));
    await client.open();
    await client.getVersion();
    await client.readConfig();
    await client.close();
    const text = getEntries().map(formatEntry).join('\n');
    expect(text).toContain('Firmware version demo0000, build 3600');
    expect(text).toMatch(/GET ConfigInfo \(0x23\) -> 64 bytes/);
    expect(text).toMatch(/Read the config in \d+ ms, CRC ok/);
    expect(text).toContain('Command disconnect');
  });
});

describe('forwarding to the desktop app', () => {
  it('sends earlier and new entries, errors at once, bytes as text', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const posts: { entries: { level: string; message: string; data?: unknown }[] }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      posts.push(JSON.parse(init.body));
      return { ok: true, status: 204 } as Response;
    }));
    const log = logger('test');
    log.info('before');
    const stop = forwardLog('/__log');
    await vi.waitFor(() => expect(posts.length).toBe(1));
    log.error('broke', { bytes: new Uint8Array([1, 2]) });
    await vi.waitFor(() => expect(posts.length).toBe(2));
    stop();
    vi.unstubAllGlobals();
    expect(posts[0].entries.map((e) => e.message)).toEqual(['before']);
    expect(posts[1].entries[0]).toMatchObject({ level: 'error', message: 'broke', data: { bytes: '<2 bytes: 01 02>' } });
  });
});
