// Human readable names for outputs, inputs and enum values.
import { root, SubType } from './proto';
import type { ConfigObject } from './config-codec';

export type Legend = 'xbox' | 'playstation' | 'switch';

/** "deviceToEmulate" -> "Device to emulate" */
const PREFIXES: Record<string, string> = {
  ghl: 'Guitar Hero Live ',
  gh: 'Guitar Hero ',
  rb: 'Rock Band ',
  djh: 'DJ Hero ',
  djMax: 'DJMax ',
  gha: 'Guitar Hero Arcade ',
  gf: 'GuitarFreaks ',
  bm: 'beatmania ',
  dm: 'DrumMania ',
  kbm: 'KeyboardMania ',
  popn: "pop'n music ",
  diva: 'Project Diva ',
  pro: 'Pro ',
};

export function humanizeField(name: string): string {
  const prefix = Object.keys(PREFIXES).find((p) => name.startsWith(p) && /[A-Z]/.test(name.charAt(p.length)));
  if (prefix) {
    const rest = humanizeField(name.slice(prefix.length));
    return PREFIXES[prefix] + rest.charAt(0).toLowerCase() + rest.slice(1);
  }
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase().replace(/\busb\b/g, 'USB').replace(/\bled/g, 'LED').replace(/\bgpio\b/g, 'GPIO').replace(/\bps(\d)/g, 'PS$1').replace(/\bi2c\b/g, 'I2C').replace(/\bspi\b/g, 'SPI').replace(/\buart\b/g, 'UART').replace(/\bmidi\b/g, 'MIDI').replace(/\bbt\b/g, 'Bluetooth');
}

/** "GuitarHeroGuitar_Green" -> "Green", "Gamepad_DpadUp" -> "D-pad up" */
export function humanizeEnum(name: string): string {
  const tail = name.includes('_') ? name.slice(name.indexOf('_') + 1) : name;
  return humanizeField(tail.replace(/^Dpad/, 'D-pad ')).replace('D-pad  ', 'D-pad ');
}

const LEGENDS: Record<Legend, Record<string, string>> = {
  xbox: { Gamepad_A: 'A', Gamepad_B: 'B', Gamepad_X: 'X', Gamepad_Y: 'Y', Gamepad_Back: 'Back', Gamepad_Start: 'Start', Gamepad_Guide: 'Guide', Gamepad_LeftShoulder: 'LB', Gamepad_RightShoulder: 'RB' },
  playstation: { Gamepad_A: 'Cross', Gamepad_B: 'Circle', Gamepad_X: 'Square', Gamepad_Y: 'Triangle', Gamepad_Back: 'Select', Gamepad_Start: 'Start', Gamepad_Guide: 'PS', Gamepad_LeftShoulder: 'L1', Gamepad_RightShoulder: 'R1' },
  switch: { Gamepad_A: 'B', Gamepad_B: 'A', Gamepad_X: 'Y', Gamepad_Y: 'X', Gamepad_Back: 'Minus', Gamepad_Start: 'Plus', Gamepad_Guide: 'Home', Gamepad_LeftShoulder: 'L', Gamepad_RightShoulder: 'R' },
};

/** Button names on Xbox / PlayStation / Switch controllers, by GamepadButtonType name */
export function legendLabels(legend: Legend): Record<string, string> {
  return LEGENDS[legend];
}

const GUITAR_SUBTYPES = new Set(['GuitarHeroGuitar', 'RockBandGuitar', 'LiveGuitar']);

function enumName(typeName: string, value: number): string {
  const e = root.lookupEnum(typeName);
  return e.valuesById[value] ?? String(value);
}

const Output = root.lookupType('proto.Output');

/** What a mapping outputs, eg "Green fret", "Strum up", "Whammy" */
export function outputLabel(output: ConfigObject | undefined, subtype: number, legend: Legend = 'xbox'): string {
  if (!output) return 'Nothing';
  const key = Object.keys(output).find((k) => output[k] !== undefined && output[k] !== null);
  if (!key) return 'Nothing';
  const field = Output.fields[key];
  const value = output[key];
  if (!field?.resolvedType || !('valuesById' in field.resolvedType)) return `${humanizeField(key)} ${value}`;
  const name = enumName(field.resolvedType.fullName.slice(1), value);
  const guitar = GUITAR_SUBTYPES.has(SubType.valuesById[subtype]);
  if (key === 'gamepadButton') {
    if (guitar && name === 'Gamepad_DpadUp') return 'Strum up';
    if (guitar && name === 'Gamepad_DpadDown') return 'Strum down';
    if (guitar && name === 'Gamepad_Back') return 'Star power (select)';
    return LEGENDS[legend][name] ?? humanizeEnum(name);
  }
  if (/Button$/.test(key) && /_(Green|Red|Yellow|Blue|Orange)$/.test(name)) return `${humanizeEnum(name)} fret`;
  return humanizeEnum(name);
}

/** Where a mapping reads from, eg "GPIO 10", "GPIO 28 (analog) below 16384", "GPIO 22 + GPIO 17" */
export function inputLabel(input: ConfigObject | undefined): string {
  if (!input) return 'Nothing';
  const key = Object.keys(input).find((k) => !k.startsWith('digital') && input[k] !== undefined && input[k] !== null);
  if (!key) return 'Nothing';
  const v = input[key];
  let text: string;
  switch (key) {
    case 'gpio':
      text = `GPIO ${v.pin}${v.analog ? ' (analog)' : ''}`;
      break;
    case 'shortcut':
      text = (v.inputs ?? []).map((i: ConfigObject) => inputLabel(i)).join(' + ') || 'Combo';
      break;
    case 'accelerometer':
      text = `Accelerometer ${humanizeEnum(enumName('proto.AccelerometerInputType', v.type)).replace('Accelerometer', '').trim()}`;
      break;
    case 'usbButton':
    case 'usbAxis':
      text = `USB controller ${v.deviceid}: ${outputLabel(v.button ?? v.axis, 0)}`;
      break;
    case 'fixed':
      text = `Always ${v.value}`;
      break;
    default:
      text = `${humanizeField(key)}${v && typeof v === 'object' && 'deviceid' in v ? ` ${v.deviceid}` : ''}`;
  }
  if (input.digitalTrigger) {
    const trig = enumName('proto.AnalogToDigitalTriggerType', input.digitalTrigger);
    const value = input.digitalTriggerValue ?? 32767;
    text += trig === 'JoyHigh' ? ` above ${value}` : trig === 'JoyLow' ? ` below ${value}` : trig === 'Exact' ? ` at ${value}` : ` ${value}-${input.digitalMaxTriggerValue ?? 65535}`;
  }
  return text;
}

export function subtypeLabel(subtype: number): string {
  return humanizeField(SubType.valuesById[subtype] ?? 'Unknown');
}
