// Backups and presets: a controller's config as a JSON file.
import type { DeviceConfig } from './client';
import { readNames } from './names';
import { Config } from './proto';

export const BACKUP_FORMAT = 'santroller-config';

export interface ConfigFile {
  format: typeof BACKUP_FORMAT;
  version: 1;
  /** Shown in the preset list; becomes the controller's name when written as a preset */
  name: string;
  createdAt?: string;
  firmware?: { version: string; build: number; board: string };
  /** Config bytes (base64), exactly as the controller stores them */
  main: string;
  /** AuxConfigBlock bytes (base64): pairings and cycle/toggle states */
  aux: string;
  /** Presets: the product family ("Device type") and the product ("Device variant") */
  section?: string;
  product?: string;
  board?: string;
  order?: number;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export function makeConfigFile(config: DeviceConfig, firmware?: ConfigFile['firmware']): ConfigFile {
  const names = readNames(config.main);
  return {
    format: BACKUP_FORMAT,
    version: 1,
    name: names.deviceName || names.profiles[0]?.name || 'Santroller',
    createdAt: new Date().toISOString(),
    firmware,
    main: toBase64(config.main),
    aux: toBase64(config.aux),
  };
}

export type LoadedConfigFile = Omit<ConfigFile, 'main' | 'aux'> & DeviceConfig;

/** Parses and checks a backup or preset file; throws with a readable message */
export function parseConfigFile(text: string): LoadedConfigFile {
  let file: ConfigFile;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error('Not a configurator backup (not JSON)');
  }
  if (file?.format !== BACKUP_FORMAT || file.version !== 1) throw new Error('Not a configurator backup file');
  const main = fromBase64(file.main);
  const aux = fromBase64(file.aux ?? '');
  try {
    Config.decode(main);
  } catch (e) {
    throw new Error(`The backup's config doesn't decode with this firmware's schema: ${(e as Error).message}`);
  }
  return { ...file, main, aux };
}

const presetFiles = import.meta.glob<string>('../branding/*/presets/*.json', {
  eager: true,
  import: 'default',
  query: '?raw',
});

export function loadPresets(brandingName: string = import.meta.env.VITE_BRANDING || 'three-pieces') {
  const prefix = `../branding/${brandingName}/presets/`;
  return Object.entries(presetFiles)
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, text]) => {
      try {
        return parseConfigFile(text);
      } catch (e) {
        console.warn(`Skipping preset ${path}: ${(e as Error).message}`);
        return undefined;
      }
    })
    .filter((p): p is LoadedConfigFile => !!p)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
}
