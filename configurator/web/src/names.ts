// Renaming the controller: the name a PC, console or phone shows over USB and over Bluetooth.
//
// How the firmware picks the names (src/emulation/usb/usb_descriptors.cpp, ProfileManager::
// single_usb_profile_name, BTGamepadDevice::update_name):
//   USB product string: the active profile's name when the port carries a single controller, otherwise
//                       Config.deviceName, otherwise "Santroller"
//   Bluetooth name:     the first active profile's name, otherwise Config.deviceName, otherwise "SantrollerBT"
//   USB manufacturer:   Config.manufacturerName, otherwise "sanjay900"
// So a profile with a name of its own overrides the device name on both. To show one name everywhere, the
// tool sets Config.deviceName and gives every profile that same name.
import { Config, fieldId, root } from './proto';
import { concat, lengthDelimited, parseMessage, stringField, type WireField } from './wire';

const Profile = root.lookupType('proto.Profile');
const ProfileOpts = root.lookupType('proto.ProfileOpts');

const F_PROFILES = fieldId(Config, 'profiles');
const F_DEVICE_NAME = fieldId(Config, 'deviceName');
const F_MANUFACTURER = fieldId(Config, 'manufacturerName');
const F_BRANDING_SUMMARY = fieldId(Config, 'brandingSummary');
const F_OPTS = fieldId(Profile, 'opts');
const F_OPTS_UID = fieldId(ProfileOpts, 'uid');
const F_OPTS_NAME = fieldId(ProfileOpts, 'name');

/** nanopb max_size:32 in config.options, NUL included */
export const MAX_NAME_BYTES = 31;
export const DEFAULT_USB_NAME = 'Santroller';
export const DEFAULT_BT_NAME = 'SantrollerBT';
export const DEFAULT_MANUFACTURER = 'sanjay900';

/** Returns an error message, or null when the name can be stored. USB strings are sent a byte per character. */
export function validateName(name: string, { allowEmpty = false } = {}): string | null {
  if (!name) return allowEmpty ? null : 'Enter a name';
  if (!/^[\x20-\x7e]*$/.test(name)) return 'Use plain letters, numbers and punctuation (ASCII only)';
  if (name.length > MAX_NAME_BYTES) return `At most ${MAX_NAME_BYTES} characters`;
  if (name !== name.trim()) return 'Remove spaces at the start or end';
  return null;
}

/** Colours for telling identical controllers apart, with a swatch for the picker */
export const NAME_COLORS: { name: string; swatch: string }[] = [
  { name: 'Red', swatch: '#e53935' },
  { name: 'Orange', swatch: '#fb8c00' },
  { name: 'Yellow', swatch: '#fdd835' },
  { name: 'Green', swatch: '#43a047' },
  { name: 'Blue', swatch: '#1e88e5' },
  { name: 'Purple', swatch: '#8e24aa' },
  { name: 'Pink', swatch: '#ec407a' },
  { name: 'White', swatch: '#f5f5f5' },
  { name: 'Black', swatch: '#212121' },
  { name: 'Silver', swatch: '#b0bec5' },
  { name: 'Gold', swatch: '#c9a227' },
];

export interface NameTag {
  /** the name without the tag */
  base: string;
  color?: string;
  number?: number;
}

/**
 * Splits a trailing " - <Colour>", " - <Colour> <n>" or " - <n>" tag off a name ("Polybar Micro - USK - Red 2").
 * Only known colours and numbers count, so product names that contain " - " themselves stay whole.
 */
export function splitNameTag(name: string): NameTag {
  const m = / - (?:([A-Za-z]+)(?: (\d{1,2}))?|(\d{1,2}))$/.exec(name);
  if (!m) return { base: name };
  const color = m[1] ? NAME_COLORS.find((c) => c.name.toLowerCase() === m[1].toLowerCase())?.name : undefined;
  if (m[1] && !color) return { base: name };
  const number = m[2] ?? m[3];
  return { base: name.slice(0, m.index), color, number: number ? Number(number) : undefined };
}

/** The name with this colour / number tag (or none), shortening the base so it fits in MAX_NAME_BYTES */
export function withNameTag(name: string, tag: { color?: string; number?: number }): string {
  const { base } = splitNameTag(name);
  const label = [tag.color, tag.number].filter((x) => x !== undefined && x !== '').join(' ');
  if (!label) return base;
  const suffix = ` - ${label}`;
  return `${base.slice(0, Math.max(0, MAX_NAME_BYTES - suffix.length)).trimEnd()}${suffix}`;
}

export interface ProfileName {
  uid: number;
  name: string;
}

export interface DeviceNames {
  deviceName: string;
  manufacturerName: string;
  profiles: ProfileName[];
}

const decoder = new TextDecoder();

function lastString(fields: WireField[], id: number): string | undefined {
  const matches = fields.filter((f) => f.field === id && f.wireType === 2);
  return matches.length ? decoder.decode(matches[matches.length - 1].payload) : undefined;
}

function varintField(fields: WireField[], id: number): number {
  const f = fields.find((x) => x.field === id && x.wireType === 0);
  if (!f) return 0;
  let value = 0;
  let shift = 0;
  for (let i = 1; i < f.raw.length; i++) {
    value += (f.raw[i] & 0x7f) * 2 ** shift;
    shift += 7;
    if (f.raw[i] < 0x80) break;
  }
  return value;
}

export function readNames(main: Uint8Array): DeviceNames {
  const fields = parseMessage(main);
  const profiles: ProfileName[] = [];
  for (const f of fields) {
    if (f.field !== F_PROFILES || f.wireType !== 2) continue;
    const opts = parseMessage(f.payload).find((p) => p.field === F_OPTS && p.wireType === 2);
    const optFields = opts ? parseMessage(opts.payload) : [];
    profiles.push({ uid: varintField(optFields, F_OPTS_UID), name: lastString(optFields, F_OPTS_NAME) ?? '' });
  }
  return {
    deviceName: lastString(fields, F_DEVICE_NAME) ?? '',
    manufacturerName: lastString(fields, F_MANUFACTURER) ?? '',
    profiles,
  };
}

/** What the controller will call itself, worst case over all its profiles. */
export function effectiveNames(names: DeviceNames) {
  const fallbackUsb = names.deviceName || DEFAULT_USB_NAME;
  const fallbackBt = names.deviceName || DEFAULT_BT_NAME;
  const usb = new Set<string>();
  const bluetooth = new Set<string>();
  if (!names.profiles.length) {
    usb.add(fallbackUsb);
    bluetooth.add(fallbackBt);
  }
  for (const p of names.profiles) {
    usb.add(p.name || fallbackUsb);
    bluetooth.add(p.name || fallbackBt);
  }
  // Several controllers on one port, or the tool's config-only Bluetooth mode, use the device name
  usb.add(fallbackUsb);
  bluetooth.add(fallbackBt);
  return {
    usb: [...usb],
    bluetooth: [...bluetooth],
    manufacturer: names.manufacturerName || DEFAULT_MANUFACTURER,
    matches: usb.size === 1 && bluetooth.size === 1 && [...usb][0] === [...bluetooth][0],
  };
}

export interface RenameOptions {
  /** USB product and Bluetooth name. Empty unsets it (the firmware's defaults). */
  deviceName: string;
  /** USB manufacturer string. Empty unsets it. Undefined leaves it as it is. */
  manufacturerName?: string;
  /** Give every profile the device name too, so USB and Bluetooth show it whichever profile runs */
  matchProfiles: boolean;
}

function renameProfile(profile: Uint8Array, name: string): Uint8Array {
  const parts = parseMessage(profile).map((f) => {
    if (f.field !== F_OPTS || f.wireType !== 2) return f.raw;
    const opts = parseMessage(f.payload);
    let replaced = false;
    const optParts: Uint8Array[] = [];
    for (const o of opts) {
      if (o.field === F_OPTS_NAME) {
        // name is required, so it stays (once, where it was), just with the new text
        if (!replaced) optParts.push(stringField(F_OPTS_NAME, name));
        replaced = true;
      } else {
        optParts.push(o.raw);
      }
    }
    if (!replaced) optParts.push(stringField(F_OPTS_NAME, name));
    return lengthDelimited(F_OPTS, concat(optParts));
  });
  return concat(parts);
}

/**
 * Returns the main config with the new names. Every other byte is kept, in order; the new name fields go
 * after a leading BrandingSummary, so seller branding stays the last bytes of the config.
 */
export function applyNames(main: Uint8Array, options: RenameOptions): Uint8Array {
  const fields = parseMessage(main);
  const current = readNames(main);
  const manufacturer = options.manufacturerName ?? current.manufacturerName;
  const nameFields: Uint8Array[] = [];
  if (options.deviceName) nameFields.push(stringField(F_DEVICE_NAME, options.deviceName));
  if (manufacturer) nameFields.push(stringField(F_MANUFACTURER, manufacturer));

  const out: Uint8Array[] = [];
  let inserted = false;
  for (const f of fields) {
    if (!inserted && f.field !== F_BRANDING_SUMMARY) {
      out.push(...nameFields);
      inserted = true;
    }
    if (f.field === F_DEVICE_NAME || f.field === F_MANUFACTURER) continue;
    if (options.matchProfiles && options.deviceName && f.field === F_PROFILES && f.wireType === 2) {
      out.push(lengthDelimited(F_PROFILES, renameProfile(f.payload, options.deviceName)));
      continue;
    }
    out.push(f.raw);
  }
  if (!inserted) out.push(...nameFields);
  return concat(out);
}
