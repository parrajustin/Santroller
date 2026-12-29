import { describe, expect, it } from 'vitest';
import { SantrollerClient, type ConfigInfoData } from '../src/client';
import { FakeSantroller } from '../src/fake-device';
import {
  OTA_BLOCK_SIZE,
  addOtaTrailer,
  checkOta,
  checkOtaImage,
  otaUpdate,
  uf2Info,
  UF2_MAGIC_END,
  UF2_MAGIC_START0,
  UF2_MAGIC_START1,
} from '../src/flash';
import { ReportId, root } from '../src/proto';

const FirmwareUpdate = root.lookupType('proto.FirmwareUpdate');

/** A pseudo-random app binary, a whole number of 256 byte pages like the linker script makes it */
function app(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const baseInfo: ConfigInfoData = { dataSize: 0, dataCrc: 0, mainSize: 0, auxSize: 0, magic: 0, firmwareVerification: true };

describe('OTA image trailer', () => {
  it('accepts an image with a SHA-256 trailer, like sha256_append.py makes', async () => {
    const image = await addOtaTrailer(app(4096 + 512));
    expect(image.length).toBe(4096 + 512 + 256);
    expect(image.subarray(-256, -32).every((b) => b === 0)).toBe(true);
    expect(await checkOtaImage(image)).toEqual({ ok: true });
  });

  it('rejects raw, corrupt, unaligned and UF2 files with a clear reason', async () => {
    const raw = await checkOtaImage(app(8192));
    expect(raw.ok).toBe(false);
    expect(!raw.ok && raw.reason).toMatch(/no SHA-256 trailer/);

    const corrupt = await addOtaTrailer(app(8192));
    corrupt[100] ^= 1;
    const bad = await checkOtaImage(corrupt);
    expect(!bad.ok && bad.reason).toMatch(/doesn't match/);

    const unaligned = await checkOtaImage(app(1000));
    expect(!unaligned.ok && unaligned.reason).toMatch(/256 byte pages/);

    const uf2 = await checkOtaImage(makeUf2(2, 0xe48bff56));
    expect(!uf2.ok && uf2.reason).toMatch(/UF2/);
  });
});

describe('checkOta', () => {
  it('allows verified firmware and refuses what needs a UF2', () => {
    expect(checkOta(baseInfo)).toEqual({ ok: true });
    const reason = (info: Partial<ConfigInfoData>) => {
      const r = checkOta({ ...baseInfo, ...info });
      return r.ok ? '' : r.reason;
    };
    expect(reason({ firmwareVerification: undefined })).toMatch(/SHA-256/);
    expect(reason({ needsUf2Update: true, bootloaderOutdated: true })).toMatch(/bootloader/);
    expect(reason({ flashTooSmallForOta: true })).toMatch(/flash chip/);
    expect(reason({ needsUf2Update: true })).toMatch(/UF2/);
    expect(reason({ needsUf2Update: true, slowBootStage: true })).toMatch(/boot stage/);
  });
});

function makeUf2(blocks: number, family: number, payload = 256, start = 0x10000000): Uint8Array {
  const out = new Uint8Array(blocks * 512);
  const v = new DataView(out.buffer);
  for (let i = 0; i < blocks; i++) {
    const at = i * 512;
    v.setUint32(at, UF2_MAGIC_START0, true);
    v.setUint32(at + 4, UF2_MAGIC_START1, true);
    v.setUint32(at + 8, 0x2000, true);
    v.setUint32(at + 12, start + i * payload, true);
    v.setUint32(at + 16, payload, true);
    v.setUint32(at + 20, i, true);
    v.setUint32(at + 24, blocks, true);
    v.setUint32(at + 28, family, true);
    v.setUint32(at + 508, UF2_MAGIC_END, true);
  }
  return out;
}

describe('uf2Info', () => {
  it('reads blocks, families and size', () => {
    expect(uf2Info(makeUf2(3, 0xe48bff56))).toEqual({ blocks: 3, familyIds: [0xe48bff56], sizeBytes: 768 });
    // RP2350 images can start with a separate 'absolute' block
    const rp2350 = new Uint8Array([...makeUf2(1, 0xe48bff57), ...makeUf2(2, 0xe48bff59)]);
    expect(uf2Info(rp2350)).toEqual({ blocks: 3, familyIds: [0xe48bff57, 0xe48bff59], sizeBytes: 768 });
  });

  it('rejects malformed files', () => {
    expect(() => uf2Info(new Uint8Array(100))).toThrow(/512 byte blocks/);
    const badMagic = makeUf2(2, 0xe48bff56);
    badMagic[512 + 508] = 0;
    expect(() => uf2Info(badMagic)).toThrow(/block 1 has bad magic/);
    expect(() => uf2Info(makeUf2(3, 0xe48bff56).subarray(0, 1024))).toThrow(/Incomplete UF2 file: 2 of 3/);
    const bigPayload = makeUf2(1, 0xe48bff56);
    new DataView(bigPayload.buffer).setUint32(16, 477, true);
    expect(() => uf2Info(bigPayload)).toThrow(/477 byte payload/);
  });
});

/** Records every report the tool sends, as the device saw it */
function record(fake: FakeSantroller) {
  const sent: { id: number; kind: 'feature' | 'output'; data: Uint8Array }[] = [];
  const feature = fake.sendFeatureReport.bind(fake);
  const output = fake.sendReport.bind(fake);
  fake.sendFeatureReport = (id, data) => {
    sent.push({ id, kind: 'feature', data: new Uint8Array(data as Uint8Array) });
    return feature(id, data);
  };
  fake.sendReport = (id, data) => {
    sent.push({ id, kind: 'output', data: new Uint8Array(data as Uint8Array) });
    return output(id, data);
  };
  return sent;
}

async function connected(setup?: (fake: FakeSantroller) => void) {
  const fake = new FakeSantroller();
  setup?.(fake);
  await fake.open();
  return { fake, client: new SantrollerClient(fake) };
}

describe('otaUpdate against the firmware handshake', () => {
  // Not a multiple of the block size, and the last block not a multiple of 63, to catch framing mistakes
  const appSize = 3 * OTA_BLOCK_SIZE + 1280;

  it('uploads in 63 byte reports split at 4096 byte blocks, and the device installs it', async () => {
    const image = await addOtaTrailer(app(appSize));
    const { fake, client } = await connected();
    const sent = record(fake);
    const progress: [number, number][] = [];
    await otaUpdate(client, image, (done, total) => progress.push([done, total]));

    expect(Buffer.from(fake.installedFirmware!)).toEqual(Buffer.from(image));
    expect(fake.opened).toBe(false);
    expect(progress[0]).toEqual([0, image.length]);
    expect(progress.at(-1)).toEqual([image.length, image.length]);

    // Every report is 63 bytes, a FirmwareUpdate at the start of each block, then that block's data
    expect(sent.every((r) => r.kind === 'feature' && r.data.length === 63)).toBe(true);
    const starts = sent
      .filter((r) => r.id === ReportId.ReportIdUpdateFirmware)
      .map((r) => FirmwareUpdate.toObject(FirmwareUpdate.decodeDelimited(r.data)) as Record<string, number>);
    expect(starts.map((s) => s.offset)).toEqual([0, 4096, 8192, 12288]);
    expect(starts.every((s) => s.firmwareSize === image.length && s.chunkOffset === 0 && s.chunkSize === 63)).toBe(true);
    const data = sent.filter((r) => r.id === ReportId.ReportIdUploadFirmware);
    expect(data.length).toBe(3 * Math.ceil(4096 / 63) + Math.ceil((image.length % 4096) / 63));
    expect(fake.log).toContain('fw update installed, rebooting');
  });

  it('also succeeds when the last report is acknowledged before the reboot', async () => {
    const image = await addOtaTrailer(app(appSize, 2));
    const { fake, client } = await connected((f) => (f.ackBeforeReboot = true));
    await otaUpdate(client, image);
    expect(Buffer.from(fake.installedFirmware!)).toEqual(Buffer.from(image));
  });

  it('reports a rejected image when the device stays up after the last report', async () => {
    const image = await addOtaTrailer(app(appSize, 3));
    const { fake, client } = await connected();
    // Corrupt one data byte on the way, so the device's SHA-256 check fails
    const feature = fake.sendFeatureReport.bind(fake);
    let n = 0;
    fake.sendFeatureReport = (id, data) => {
      const bytes = new Uint8Array(data as Uint8Array);
      if (id === ReportId.ReportIdUploadFirmware && n++ === 5) bytes[3] ^= 0xff;
      return feature(id, bytes);
    };
    await expect(otaUpdate(client, image)).rejects.toThrow(/rejected the firmware image/);
    expect(fake.installedFirmware).toBeUndefined();
    expect(fake.opened).toBe(true);
    expect(fake.log).toContain('sha fail');
  });

  it('refuses before sending anything when the controller needs a UF2', async () => {
    const image = await addOtaTrailer(app(appSize));
    const { fake, client } = await connected((f) => (f.infoOverrides = { bootloaderOutdated: true, needsUf2Update: true }));
    const sent = record(fake);
    await expect(otaUpdate(client, image)).rejects.toThrow(/bootloader/);
    expect(sent).toEqual([]);
  });

  it('refuses a raw image without a trailer', async () => {
    const { fake, client } = await connected();
    const sent = record(fake);
    await expect(otaUpdate(client, app(appSize))).rejects.toThrow(/trailer/);
    expect(sent).toEqual([]);
  });

  it('streams output reports over bluetooth and resends a block that lost a report', async () => {
    const image = await addOtaTrailer(app(appSize, 4));
    const { fake, client } = await connected((f) => {
      f.infoOverrides = { streamedFirmwareUpload: true };
      f.dropOutputReport = (n) => n === 70; // in the second block
    });
    const sent = record(fake);
    await otaUpdate(client, image, undefined, { settleMs: 10 });

    expect(Buffer.from(fake.installedFirmware!)).toEqual(Buffer.from(image));
    expect(fake.log).toContain('output report 70 lost');
    const offsets = sent
      .filter((r) => r.id === ReportId.ReportIdUpdateFirmware)
      .map((r) => (FirmwareUpdate.toObject(FirmwareUpdate.decodeDelimited(r.data)) as { offset: number }).offset);
    // the check after block 1 is refused, so block 1 goes again
    expect(offsets).toEqual([0, 4096, 8192, 4096, 8192, 12288]);
    expect(sent.filter((r) => r.id === ReportId.ReportIdUploadFirmware).every((r) => r.kind === 'output' && r.data.length === 63)).toBe(true);
  });
});
