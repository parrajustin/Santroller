import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseConfigFile } from '../src/backup';
import { checkOtaImage, uf2Info } from '../src/flash';
import { addConfigToUf2, buildConfigArea, readConfigFromUf2 } from '../src/uf2-config';

const firmwareDir = fileURLToPath(new URL('../public/firmware/', import.meta.url));
const presetDir = fileURLToPath(new URL('../branding/three-pieces/presets/', import.meta.url));
const preset = parseConfigFile(readFileSync(presetDir + 'polybar-mini-kb2040.json', 'utf8'));
const layout = { board: 'pico_w_compat', flashSize: 2 * 1024 * 1024, configSize: 32 * 1024 };

describe('config in a UF2', () => {
  it('lays the config area out like ConfigStorage', () => {
    const area = buildConfigArea(new Uint8Array([1, 2, 3]), new Uint8Array([4]), 1024);
    expect([...area.subarray(1024 - 24 - 4, 1024 - 24)]).toEqual([1, 2, 3, 4]);
    const footer = new DataView(area.buffer, 1024 - 24);
    expect(footer.getUint32(0, true)).toBe(4);
    expect(footer.getUint32(8, true)).toBe(3);
    expect(footer.getUint32(12, true)).toBe(1);
    expect(footer.getUint32(16, true)).toBe(0xd2f1e365);
  });

  it('adds a preset to a firmware image and reads it back', () => {
    // A tiny stand-in firmware: two blocks at the start of flash
    const fw = addConfigToUf2(
      addConfigToUf2(syntheticUf2(), new Uint8Array(), new Uint8Array(), layout),
      preset.main,
      preset.aux,
      layout,
    );
    const back = readConfigFromUf2(fw, layout);
    expect(back && Buffer.from(back.main)).toEqual(Buffer.from(preset.main));
    // Adding twice replaces the config blocks instead of stacking them
    expect(uf2Info(fw).blocks).toBe(2 + layout.configSize / 256);
  });
});

const haveFirmware = existsSync(firmwareDir + 'manifest.json');
describe.skipIf(!haveFirmware)('the built firmware (npm run firmware)', () => {
  const manifest = haveFirmware ? JSON.parse(readFileSync(firmwareDir + 'manifest.json', 'utf8')) : { boards: {} };
  const board = manifest.boards.pico_w_compat;

  it('has a valid OTA image', async () => {
    const image = new Uint8Array(readFileSync(firmwareDir + board.ota));
    expect(await checkOtaImage(image)).toEqual({ ok: true });
  });

  it('takes a preset in its UF2, keeping the same RP2040 family', () => {
    const uf2 = new Uint8Array(readFileSync(firmwareDir + board.uf2));
    const combined = addConfigToUf2(uf2, preset.main, preset.aux, board);
    const info = uf2Info(combined);
    expect(info.familyIds).toEqual(uf2Info(uf2).familyIds);
    expect(Buffer.from(readConfigFromUf2(combined, board)!.main)).toEqual(Buffer.from(preset.main));
  });
});

function syntheticUf2(): Uint8Array {
  const out = new Uint8Array(1024);
  for (let i = 0; i < 2; i++) {
    const v = new DataView(out.buffer, i * 512, 512);
    v.setUint32(0, 0x0a324655, true);
    v.setUint32(4, 0x9e5d5157, true);
    v.setUint32(8, 0x2000, true);
    v.setUint32(12, 0x10000000 + i * 256, true);
    v.setUint32(16, 256, true);
    v.setUint32(20, i, true);
    v.setUint32(24, 2, true);
    v.setUint32(28, 0xe48bff56, true);
    v.setUint32(508, 0x0ab16f30, true);
  }
  return out;
}
