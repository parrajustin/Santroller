import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseConfigFile } from '../src/backup';
import { applyNames, effectiveNames, readNames } from '../src/names';

const presetDir = fileURLToPath(new URL('../branding/three-pieces/presets/', import.meta.url));

describe('naming a controller while setting it up as a product', () => {
  // What setupCard does with the Name field: the same name for USB and Bluetooth, whichever profile runs
  for (const file of readdirSync(presetDir).filter((f) => f.endsWith('.json'))) {
    it(`gives ${file} one name for USB and Bluetooth`, () => {
      const preset = parseConfigFile(readFileSync(presetDir + file, 'utf8'));
      const names = effectiveNames(readNames(applyNames(preset.main, { deviceName: 'Polybar Blue', matchProfiles: true })));
      expect(names.usb).toEqual(['Polybar Blue']);
      expect(names.bluetooth).toEqual(['Polybar Blue']);
      expect(names.matches).toBe(true);
    });
  }
});
