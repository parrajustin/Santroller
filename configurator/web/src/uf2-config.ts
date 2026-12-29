// A firmware UF2 with a config added, so one drag onto the BOOTSEL drive installs the firmware and sets the
// controller up (the old tool's "Erase and Configure"). The config area is the last EEPROM_SIZE_BYTES of the
// flash the build is laid out for (include/config/FlashPROM.h, build-fw/santroller_layout.json), holding the
// data right before a 24 byte footer at its end (src/config/config_storage.cpp ConfigFooter):
//   dataSize, dataCrc, mainSize, auxSize, magic, currentProfile (uint32 little endian each)
// The blocks take the family of the UF2's first block, like build.py says the official tool does.
import { CONFIG_MAGIC } from './client';
import { crc32 } from './crc32';
import { concat } from './wire';

export interface FirmwareLayout {
  board: string;
  flashSize: number;
  configSize: number;
}

const XIP_BASE = 0x10000000;
const UF2_MAGIC0 = 0x0a324655;
const UF2_MAGIC1 = 0x9e5d5157;
const UF2_MAGIC_END = 0x0ab16f30;
const UF2_FLAG_FAMILY = 0x2000;
const FOOTER_SIZE = 24;
const PAYLOAD = 256;

/** The config area's contents for a config, exactly as the firmware stores it */
export function buildConfigArea(main: Uint8Array, aux: Uint8Array, configSize: number): Uint8Array {
  const data = concat([main, aux]);
  if (data.length > configSize - FOOTER_SIZE) throw new Error(`The config (${data.length} bytes) doesn't fit in ${configSize - FOOTER_SIZE}`);
  const area = new Uint8Array(configSize);
  area.set(data, configSize - FOOTER_SIZE - data.length);
  const footer = new DataView(area.buffer, configSize - FOOTER_SIZE, FOOTER_SIZE);
  footer.setUint32(0, data.length, true);
  footer.setUint32(4, crc32(data) >>> 0, true);
  footer.setUint32(8, main.length, true);
  footer.setUint32(12, aux.length, true);
  footer.setUint32(16, CONFIG_MAGIC, true);
  footer.setUint32(20, 0, true);
  return area;
}

interface Block {
  flags: number;
  address: number;
  payload: Uint8Array;
  family: number;
}

function readBlocks(uf2: Uint8Array): Block[] {
  if (uf2.length % 512) throw new Error('Not a UF2 file (size is not a multiple of 512)');
  const blocks: Block[] = [];
  for (let at = 0; at < uf2.length; at += 512) {
    const v = new DataView(uf2.buffer, uf2.byteOffset + at, 512);
    if (v.getUint32(0, true) !== UF2_MAGIC0 || v.getUint32(4, true) !== UF2_MAGIC1 || v.getUint32(508, true) !== UF2_MAGIC_END)
      throw new Error(`Not a UF2 file (bad magic in block ${at / 512})`);
    const size = v.getUint32(16, true);
    blocks.push({ flags: v.getUint32(8, true), address: v.getUint32(12, true), payload: uf2.slice(at + 32, at + 32 + size), family: v.getUint32(28, true) });
  }
  return blocks;
}

function writeBlocks(blocks: Block[]): Uint8Array {
  const out = new Uint8Array(blocks.length * 512);
  blocks.forEach((b, i) => {
    const v = new DataView(out.buffer, i * 512, 512);
    v.setUint32(0, UF2_MAGIC0, true);
    v.setUint32(4, UF2_MAGIC1, true);
    v.setUint32(8, b.flags, true);
    v.setUint32(12, b.address, true);
    v.setUint32(16, b.payload.length, true);
    v.setUint32(20, i, true);
    v.setUint32(24, blocks.length, true);
    v.setUint32(28, b.family, true);
    out.set(b.payload, i * 512 + 32);
    v.setUint32(508, UF2_MAGIC_END, true);
  });
  return out;
}

/** Firmware UF2 plus config. Any blocks the firmware already has in the config area are replaced. */
export function addConfigToUf2(firmware: Uint8Array, main: Uint8Array, aux: Uint8Array, layout: FirmwareLayout): Uint8Array {
  const blocks = readBlocks(firmware);
  if (!blocks.length) throw new Error('The firmware UF2 is empty');
  const start = XIP_BASE + layout.flashSize - layout.configSize;
  const end = XIP_BASE + layout.flashSize;
  const kept = blocks.filter((b) => b.address + b.payload.length <= start || b.address >= end);
  const area = buildConfigArea(main, aux, layout.configSize);
  const family = blocks[0].family;
  const flags = blocks[0].flags & UF2_FLAG_FAMILY;
  for (let off = 0; off < area.length; off += PAYLOAD) kept.push({ flags, address: start + off, payload: area.slice(off, off + PAYLOAD), family });
  return writeBlocks(kept);
}

/** Reads the config back out of a UF2 the way the firmware reads its flash, or undefined when it has none */
export function readConfigFromUf2(uf2: Uint8Array, layout: FirmwareLayout): { main: Uint8Array; aux: Uint8Array } | undefined {
  const start = XIP_BASE + layout.flashSize - layout.configSize;
  const area = new Uint8Array(layout.configSize);
  for (const b of readBlocks(uf2)) {
    if (b.address >= start && b.address < start + layout.configSize) area.set(b.payload, b.address - start);
  }
  const v = new DataView(area.buffer, layout.configSize - FOOTER_SIZE, FOOTER_SIZE);
  const [dataSize, dataCrc, mainSize, auxSize, magic] = [0, 4, 8, 12, 16].map((o) => v.getUint32(o, true));
  if (magic !== CONFIG_MAGIC || dataSize > layout.configSize - FOOTER_SIZE || mainSize + auxSize > dataSize) return undefined;
  const data = area.slice(layout.configSize - FOOTER_SIZE - dataSize, layout.configSize - FOOTER_SIZE);
  if ((crc32(data) >>> 0) !== dataCrc) return undefined;
  return { main: data.slice(0, mainSize), aux: data.slice(mainSize, mainSize + auxSize) };
}
