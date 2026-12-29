// Encoding edited configs. protobufjs writes fields in field-number order, but a config with seller
// branding must have its BrandingSummary first and the seller's GuiConfig entry last (config.proto
// BrandingSummary), with the summary holding that entry's size and CRC. So those are laid out by hand.
import { crc32 } from './crc32';
import { Config, fieldId, root } from './proto';
import { concat, lengthDelimited, parseMessage } from './wire';

const F_GUI = fieldId(Config, 'guiConfig');
const F_SUMMARY = fieldId(Config, 'brandingSummary');
const GuiConfig = root.lookupType('proto.GuiConfig');
const BrandingSummary = root.lookupType('proto.BrandingSummary');

/** Configs are edited as plain objects (protobufjs toObject shape, enums as numbers) */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ConfigObject = Record<string, any>;

export function decodeConfig(main: Uint8Array): ConfigObject {
  return Config.toObject(Config.decode(main), { arrays: true }) as ConfigObject;
}

/** Encodes a config object, keeping the seller branding layout the firmware and tool expect. */
export function encodeConfig(config: ConfigObject): Uint8Array {
  const { brandingSummary: _summary, ...rest } = config;
  // fromObject takes enum names or numbers; verify then checks the result, required fields included
  const message = Config.fromObject(rest);
  const err = Config.verify(message);
  if (err) throw new Error(`Config is not valid: ${err}`);
  const gui = (rest.guiConfig ?? []) as ConfigObject[];
  const sellerIndex = gui.findIndex((g) => g.seller);
  if (sellerIndex < 0) return Config.encode(message).finish();
  const seller = gui[sellerIndex];
  const others = gui.filter((_, i) => i !== sellerIndex);
  const body = Config.encode(Config.fromObject({ ...rest, guiConfig: others })).finish();
  const sellerEntry = lengthDelimited(F_GUI, GuiConfig.encode(GuiConfig.fromObject(seller)).finish());
  const summary = BrandingSummary.encode(
    BrandingSummary.fromObject({ name: seller.seller.name ?? '', size: sellerEntry.length, crc: crc32(sellerEntry) >>> 0 }),
  ).finish();
  return concat([lengthDelimited(F_SUMMARY, summary), body, sellerEntry]);
}

/** Top-level fields this schema doesn't know, which re-encoding an edited config would drop. */
export function unknownTopLevelFields(main: Uint8Array): number[] {
  const known = new Set(Object.values(Config.fields).map((f) => f.id));
  return [...new Set(parseMessage(main).map((f) => f.field).filter((id) => !known.has(id)))];
}
