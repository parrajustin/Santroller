import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONFIG_MAGIC, SantrollerClient, encodeConfigInfo } from '../src/client';
import { crc32 } from '../src/crc32';
import { FakeSantroller } from '../src/fake-device';
import { applyNames, effectiveNames, readNames, validateName } from '../src/names';
import { AuxConfigBlock, Config, ConfigInfo } from '../src/proto';
import { parseMessage } from '../src/wire';

// Uploads encoded by the official config tool, checked by tests/host/config/configurator_fixture_test.cpp
const fixtures = fileURLToPath(new URL('../../../tests/host/config/fixtures/', import.meta.url));
function fixture(name: string) {
  const info = ConfigInfo.toObject(ConfigInfo.decodeDelimited(readFileSync(fixtures + name + '.info.bin'))) as {
    dataSize: number;
    dataCrc: number;
    mainSize: number;
    auxSize: number;
    magic: number;
  };
  const data = new Uint8Array(readFileSync(fixtures + name + '.data.bin'));
  return {
    info,
    infoBytes: new Uint8Array(readFileSync(fixtures + name + '.info.bin')),
    data,
    main: data.slice(0, info.mainSize),
    aux: data.slice(info.mainSize),
  };
}

describe('matches the firmware and the official tool', () => {
  it('computes the same CRC32 and ConfigInfo bytes', () => {
    for (const name of ['representative', 'empty', 'long_profile_name']) {
      const f = fixture(name);
      expect(crc32(f.data)).toBe(f.info.dataCrc);
      const ours = encodeConfigInfo(f.data.length, crc32(f.data), f.main.length, f.aux.length);
      expect(Buffer.from(ours)).toEqual(Buffer.from(f.infoBytes));
      expect((ConfigInfo.toObject(ConfigInfo.decodeDelimited(ours)) as { magic: number }).magic >>> 0).toBe(CONFIG_MAGIC);
    }
  });

  it('decodes and re-encodes the config with the repo protos', () => {
    const f = fixture('representative');
    const config = Config.decode(f.main);
    const obj = Config.toObject(config) as { profiles: { opts: { name: string } }[] };
    expect(obj.profiles.map((p) => p.opts.name)).toEqual(['Guitar', 'Pad']);
    // The fixture ends with the retired syncCalibrations field (2 bytes), which the schema drops
    expect(Buffer.from(Config.encode(config).finish())).toEqual(Buffer.from(f.main.subarray(0, f.main.length - 2)));
    expect(() => AuxConfigBlock.decode(f.aux)).not.toThrow();
  });
});

describe('renaming', () => {
  it('validates names the way the firmware can store them', () => {
    expect(validateName('Polybar Mini')).toBeNull();
    expect(validateName('x'.repeat(31))).toBeNull();
    expect(validateName('x'.repeat(32))).toMatch(/31/);
    expect(validateName('Pólybar')).toMatch(/ASCII/);
    expect(validateName('')).toBeTruthy();
    expect(validateName('', { allowEmpty: true })).toBeNull();
  });

  it('sets the USB and Bluetooth name and keeps every other byte', () => {
    const f = fixture('representative');
    const renamed = applyNames(f.main, { deviceName: 'Polybar Mini', manufacturerName: 'Three Pieces', matchProfiles: true });
    const names = readNames(renamed);
    expect(names.deviceName).toBe('Polybar Mini');
    expect(names.manufacturerName).toBe('Three Pieces');
    expect(names.profiles.map((p) => p.name)).toEqual(['Polybar Mini', 'Polybar Mini']);
    expect(names.profiles.map((p) => p.uid)).toEqual([0x1234, 7]);
    const eff = effectiveNames(names);
    expect(eff).toMatchObject({ usb: ['Polybar Mini'], bluetooth: ['Polybar Mini'], matches: true });

    // Unknown (retired) field kept, seller branding still the last GuiConfig entry before it
    expect(Buffer.from(renamed.subarray(renamed.length - 2))).toEqual(Buffer.from([5 << 3, 1]));
    const before = Config.toObject(Config.decode(f.main)) as Record<string, unknown>;
    const after = Config.toObject(Config.decode(renamed)) as Record<string, unknown> & {
      profiles: { opts: { name: string } }[];
    };
    const beforeProfiles = before.profiles as { opts: { name: string } }[];
    after.profiles.forEach((p, i) => (p.opts.name = beforeProfiles[i].opts.name));
    delete after.deviceName;
    delete after.manufacturerName;
    expect(after).toEqual(before);
  });

  it('can rename without touching profile names, and unset names', () => {
    const f = fixture('representative');
    const renamed = applyNames(f.main, { deviceName: 'Polybar', matchProfiles: false });
    const names = readNames(renamed);
    expect(names.profiles.map((p) => p.name)).toEqual(['Guitar', 'Pad']);
    expect(effectiveNames(names).matches).toBe(false);
    const cleared = readNames(applyNames(renamed, { deviceName: '', manufacturerName: '', matchProfiles: false }));
    expect(cleared.deviceName).toBe('');
    expect(effectiveNames(cleared).usb).toContain('Santroller');
    expect(effectiveNames(cleared).bluetooth).toContain('SantrollerBT');
  });

  it('keeps a leading BrandingSummary first and the branding last', () => {
    // BrandingSummary (14) first, then a profile, then the seller GuiConfig entry (4) last
    const summary = Config.encode(Config.create({ brandingSummary: { name: 'TP', size: 3, crc: 1 } })).finish();
    const profile = Config.encode(
      Config.create({ profiles: [{ opts: { uid: 1, faceButtonMappingMode: 0, name: 'Old', deviceToEmulate: 0 } }] }),
    ).finish();
    const seller = Config.encode(Config.create({ guiConfig: [{ deviceid: 0, seller: { logo: new Uint8Array([1, 2]), name: 'TP' } }] })).finish();
    const main = new Uint8Array([...summary, ...profile, ...seller]);
    const renamed = applyNames(main, { deviceName: 'New', matchProfiles: true });
    const fields = parseMessage(renamed).map((x) => x.field);
    expect(fields[0]).toBe(14);
    expect(fields[1]).toBe(8);
    expect(Buffer.from(renamed.subarray(renamed.length - seller.length))).toEqual(Buffer.from(seller));
  });
});

describe('protocol against a simulated controller', () => {
  it('reads, renames, uploads and saves', async () => {
    const f = fixture('representative');
    const device = new FakeSantroller(f.main, f.aux);
    const client = new SantrollerClient(device);
    await client.open();
    expect(await client.getVersion()).toEqual({ version: 'demo0000', build: 3600 });
    expect(await client.getType()).toBe('pico');

    const progress: number[] = [];
    const read = await client.readConfig((done) => progress.push(done));
    expect(Buffer.from(read.main)).toEqual(Buffer.from(f.main));
    expect(Buffer.from(read.aux)).toEqual(Buffer.from(f.aux));
    expect(progress.at(-1)).toBe(f.data.length);

    const main = applyNames(read.main, { deviceName: 'Polybar Max', matchProfiles: true });
    await client.writeConfig({ main, aux: read.aux });
    expect(device.saves).toBe(0);
    await client.save();
    expect(device.saves).toBe(1);

    const saved = await client.readConfig(undefined, true);
    expect(readNames(saved.main).deviceName).toBe('Polybar Max');
    expect(Buffer.from(saved.aux)).toEqual(Buffer.from(f.aux));
    await client.close();
    expect(device.log).toContain('command disconnect');
  });

  it('reports an upload the device rejected', async () => {
    const device = new FakeSantroller();
    const client = new SantrollerClient(device);
    await client.open();
    const bad = { main: new Uint8Array(20000), aux: new Uint8Array() };
    await expect(client.writeConfig(bad)).rejects.toThrow(/did not accept/);
    await client.close();
  });
});
