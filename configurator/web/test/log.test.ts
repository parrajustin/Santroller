import { afterEach, describe, expect, it, vi } from 'vitest';
import { SantrollerClient } from '../src/client';
import { FakeSantroller } from '../src/fake-device';
import { clearLog, formatEntry, getEntries, hex, logText, logger, setLevel } from '../src/log';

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
