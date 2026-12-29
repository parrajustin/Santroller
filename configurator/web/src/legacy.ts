// Converts products from the old (v10.5.x, PlatformIO firmware) configurator into configs for this firmware.
//
// The input is branding/<name>/legacy/products.json: each product's old SerializedConfiguration, decoded with
// the old configurator's own deserializer (see configurator/three-pieces/README.md). Old semantics, from the
// old configurator (v10.5.17) source:
//   - Debounce is stored in 0.1 ms units (OutputButton.DebounceDisplay = Debounce / 10): debounce100us as is
//   - AnalogToDigital on a direct input (0 - 65535): JoyHigh is raw > 32767 + T, JoyLow raw < 32767 - T,
//     Trigger raw > T, TriggerInverted raw < T (AnalogToDigital.CalculateThreshold)
//   - DigitalToAnalog: pressed gives On (signed for sticks / tilt, unsigned for triggers / whammy)
//   - LED indexes are 1-based; colours are ARGB; brightness 0 - 31
//   - Accelerometer axes are signed (-32768 - 32767)
// New semantics are this repo's firmware (config.cpp, base_mapping.cpp, gpio.cpp, led_devices.cpp, ...):
//   - GPIO analog reads 0 - 65520; pull-up inputs are active low by themselves
//   - Stick-style axes (tilt) rest at 32767; trigger-style (whammy) at 0; a digital input on an axis outputs
//     pressed / released (0 - 65535)
//   - Input.digitalTrigger compares the raw 0 - 65535 value, the same comparisons as the old tool
//   - Accelerometer raw is value + 32767
//   - RGB LED: released shows start, pressed shows end; activeLed is 0-based; W is brightness 0 - 255
//   - Profiles: first matching assignment list wins; localInputs makes a profile earlier in the config
//     take the local inputs from later ones, which is how a button held at plug-in picks a mode
import type { ConfigObject } from './config-codec';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Legacy = Record<string, any>;

export interface LegacyProduct {
  section: string;
  product: string;
  board: string;
  settings: Legacy;
  bindings: Legacy[];
}

export interface ConvertedProduct {
  section: string;
  product: string;
  board: string;
  name: string;
  config: ConfigObject;
  notes: string[];
}

// Root device ids. Kept clear of the USB slot ids (1...) that USB host inputs use.
const ID_ACCEL = 10;
const ID_LEDS = 11;
const ID_USB_HOST = 12;
const ID_BT = 13;
const USB_SLOT = 1;

const UPROFILE_GUITAR = 1;
const UPROFILE_FESTIVAL = 2;

const FRETS = ['Green', 'Red', 'Yellow', 'Blue', 'Orange'];

type Flavour = 'gh' | 'rb';

function clamp16(v: number) {
  return Math.max(0, Math.min(65535, Math.round(v)));
}

function i2cBlock(sda: number) {
  // RP2040 / RP2350: I2C0 on GPIO 0,1,4,5,8,9,..., I2C1 on 2,3,6,7,...
  return Math.floor(sda / 2) % 2;
}

function spiBlock(pin: number) {
  // SPI0 on GPIO 0-7 and 16-23, SPI1 on 8-15 and 24-29
  return Math.floor(pin / 8) % 2;
}

function pinMode(mode: string | undefined) {
  return mode === 'PullDown' ? 'PullDown' : mode === 'Floating' ? 'Floating' : mode === 'BusKeep' ? 'BusKeep' : 'PullUp';
}

/** The input for an old input, and any mapping fields it needs (thresholds go on the input) */
function convertInput(input: Legacy, notes: string[]): Legacy | undefined {
  switch (input.kind) {
    case 'DirectInput':
      if (input.PinMode === 'Analog') return { gpio: { pin: input.Pin, pinMode: 'Floating', analog: true } };
      return { gpio: { pin: input.Pin, pinMode: pinMode(input.PinMode), analog: false } };
    case 'AnalogToDigital': {
      const child = convertInput(input.Child, notes);
      if (!child) return undefined;
      const t = input.Threshold as number;
      switch (input.Type) {
        case 'JoyHigh':
          return { ...child, digitalTrigger: 'JoyHigh', digitalTriggerValue: clamp16(32767 + t) };
        case 'JoyLow':
          return { ...child, digitalTrigger: 'JoyLow', digitalTriggerValue: clamp16(32767 - t) };
        case 'Trigger':
          return { ...child, digitalTrigger: 'JoyHigh', digitalTriggerValue: clamp16(t) };
        case 'TriggerInverted':
          return { ...child, digitalTrigger: 'JoyLow', digitalTriggerValue: clamp16(t) };
        default:
          notes.push(`Analog to digital type ${input.Type} not converted`);
          return undefined;
      }
    }
    case 'DigitalToAnalog':
      // The pressed / released values go on the mapping (axisFromDigital)
      return convertInput(input.Child, notes);
    case 'AccelInput': {
      const type = { AccelX: 'AccelerometerX', AccelY: 'AccelerometerY', AccelZ: 'AccelerometerZ' }[input.Type as string];
      if (!type) {
        notes.push(`Accelerometer input ${input.Type} not converted`);
        return undefined;
      }
      return { accelerometer: { deviceid: ID_ACCEL, type } };
    }
    case 'MacroInput': {
      const a = convertInput(input.Child1, notes);
      const b = convertInput(input.Child2, notes);
      return a && b ? { shortcut: { inputs: [a, b] } } : undefined;
    }
    default:
      notes.push(`Input ${input.kind} not converted`);
      return undefined;
  }
}

function buttonOutput(kind: string, type: string, flavour: Flavour): Legacy | undefined {
  if (kind === 'GuitarButton') {
    if (FRETS.includes(type)) return flavour === 'gh' ? { ghButton: `GuitarHeroGuitar_${type}` } : { rbButton: `RockBandGuitar_${type}` };
    if (type === 'StrumUp') return { gamepadButton: 'Gamepad_DpadUp' };
    if (type === 'StrumDown') return { gamepadButton: 'Gamepad_DpadDown' };
  }
  if (kind === 'ControllerButton') {
    const map: Record<string, string> = {
      Start: 'Gamepad_Start',
      Back: 'Gamepad_Back',
      Guide: 'Gamepad_Guide',
      Capture: 'Gamepad_Capture',
      DpadUp: 'Gamepad_DpadUp',
      DpadDown: 'Gamepad_DpadDown',
      DpadLeft: 'Gamepad_DpadLeft',
      DpadRight: 'Gamepad_DpadRight',
      A: 'Gamepad_A',
      B: 'Gamepad_B',
      X: 'Gamepad_X',
      Y: 'Gamepad_Y',
    };
    if (map[type]) return { gamepadButton: map[type] };
  }
  return undefined;
}

function axisOutput(type: string, flavour: Flavour): Legacy | undefined {
  if (type === 'Whammy' || type === 'Tilt') return flavour === 'gh' ? { ghAxis: `GuitarHeroGuitar_${type}` } : { rbAxis: `RockBandGuitar_${type}` };
  return undefined;
}

/** Old ARGB colour to an RGB LED's colour fields with the given prefix (start / end) */
function colour(argb: number, brightness: number, prefix: 'start' | 'end') {
  return {
    [`${prefix}R`]: (argb >>> 16) & 0xff,
    [`${prefix}G`]: (argb >>> 8) & 0xff,
    [`${prefix}B`]: argb & 0xff,
    [`${prefix}W`]: Math.min(255, brightness * 8),
  };
}

function convertMapping(b: Legacy, flavour: Flavour, notes: string[]): Legacy | undefined {
  const input = convertInput(b.Input, notes);
  if (!input) return undefined;
  if (b.kind === 'GuitarButton' || b.kind === 'ControllerButton') {
    const output = buttonOutput(b.kind, b.Type, flavour);
    if (!output) {
      notes.push(`${b.kind} ${b.Type} not converted`);
      return undefined;
    }
    const m: Legacy = { mapping: output, input };
    if (b.Debounce) m.debounce100us = b.Debounce;
    if (b.Input.Inverted) m.inverted = true;
    return m;
  }
  if (b.kind === 'GuitarAxis') {
    const output = axisOutput(b.Type, flavour);
    if (!output) {
      notes.push(`Axis ${b.Type} not converted`);
      return undefined;
    }
    const stick = b.Type === 'Tilt';
    const rest = stick ? 32767 : 0;
    if (b.Input.kind === 'DigitalToAnalog') {
      const on = b.Input.On as number;
      return { mapping: output, input, pressed: clamp16(stick ? on + 32767 : on), released: rest, center: rest, min: 0, max: 65535 };
    }
    let min = 0;
    let max = 65535;
    if (b.Input.kind === 'AccelInput') {
      min = clamp16((b.Min ?? -32768) + 32767);
      max = clamp16((b.Max ?? 32767) + 32767);
    } else if (b.Min !== b.Max) {
      min = clamp16(b.Min);
      max = clamp16(b.Max);
    }
    if (b.Invert) [min, max] = [max, min];
    return { mapping: output, input, min, max, center: rest, deadzone: b.Deadzone || 0 };
  }
  notes.push(`${b.kind} not converted`);
  return undefined;
}

function convertLed(b: Legacy, input: Legacy, settings: Legacy): Legacy | undefined {
  const indexes = (b.LedIndex ?? []) as number[];
  if (settings.LedType === 'None' || !indexes.length) return undefined;
  const offBlack = (b.LedOff >>> 0 & 0xffffff) === 0;
  const onBlack = (b.LedOn >>> 0 & 0xffffff) === 0;
  if (offBlack && onBlack) return undefined;
  return {
    device: {
      rgb: {
        deviceId: ID_LEDS,
        activeLed: indexes.map((i) => i - 1),
        hasStart: true,
        ...colour(b.LedOff >>> 0, settings.LedBrightnessOff, 'start'),
        ...colour(b.LedOn >>> 0, settings.LedBrightnessOn, 'end'),
      },
    },
    mapping: { inputMapping: { input } },
  };
}

/** USB host passthrough (old CombinedUsbHostOutput): each output read from the controller in the USB slot */
function passthroughMappings(outputs: Legacy[], notes: string[]): Legacy[] {
  const mappings: Legacy[] = [];
  for (const o of outputs) {
    if (o.Enabled === false) continue;
    const type = o.Input?.Type as string;
    if (o.kind === 'GuitarAxis' && o.Type === 'Slider') {
      // This firmware reports a Guitar Hero touch slider as the tap frets
      for (const fret of FRETS) {
        const tap = { ghButton: `GuitarHeroGuitar_Tap${fret}` };
        mappings.push({ mapping: tap, input: { usbButton: { deviceid: USB_SLOT, button: tap } } });
      }
      continue;
    }
    if (o.kind === 'GuitarAxis') {
      for (const flavour of ['gh', 'rb'] as Flavour[]) {
        const out = axisOutput(o.Type, 'gh');
        const source = axisOutput(type, flavour);
        if (!out || !source) {
          if (flavour === 'gh') notes.push(`USB host passthrough of ${o.Type} not converted`);
          continue;
        }
        const stick = o.Type === 'Tilt';
        mappings.push({ mapping: out, input: { usbAxis: { deviceid: USB_SLOT, axis: source } }, min: 0, max: 65535, center: stick ? 32767 : 0 });
      }
      continue;
    }
    const out = buttonOutput(o.kind, o.Type, 'gh');
    if (!out) {
      notes.push(`USB host passthrough of ${o.Type} not converted`);
      continue;
    }
    const flavours: Flavour[] = o.kind === 'GuitarButton' && FRETS.includes(o.Type) ? ['gh', 'rb'] : ['gh'];
    for (const flavour of flavours) {
      const source = o.kind === 'GuitarButton' && FRETS.includes(type) ? buttonOutput('GuitarButton', type, flavour) : buttonOutput('ControllerButton', type, 'gh');
      if (source) mappings.push({ mapping: out, input: { usbButton: { deviceid: USB_SLOT, button: source } } });
    }
  }
  return mappings;
}

export function convertProduct(p: LegacyProduct): ConvertedProduct {
  const notes: string[] = [];
  const s = p.settings;
  // The old firmware's USB product string was the full product name (BrandedConfiguration.ExtraConfig)
  const name = p.product;
  const bindings = p.bindings.filter((b) => b.Enabled !== false);
  const devices: Legacy[] = [];

  if (s.HasAccel) {
    devices.push({ deviceid: ID_ACCEL, accelerometer: { i2c: { block: i2cBlock(s.AccelSda), sda: s.AccelSda, scl: s.AccelScl, clock: 400000 } } });
  }
  if (s.LedType && s.LedType !== 'None') {
    const type = String(s.LedType).replace(/^Apa102/, 'Apa102');
    if (!type.startsWith('Apa102')) notes.push(`LED type ${s.LedType} not converted`);
    else
      devices.push({
        deviceid: ID_LEDS,
        apa102: { spi: { block: spiBlock(s.LedMosi), mosi: s.LedMosi, miso: -1, sck: s.LedSck, clock: 12000000 }, type, count: s.LedCount },
      });
  }
  const usbHost = bindings.find((b) => b.kind === 'CombinedUsbHostOutput');
  if (usbHost && s.UsbHostDp >= 0) {
    devices.push({ deviceid: ID_USB_HOST, usbHost: { firstPin: s.UsbHostDp, enable5v: false, dmFirst: false, mappingMode: 'PerInput' } });
  }
  if (s.IsBluetoothTx) devices.push({ deviceid: ID_BT, bt: {} });

  const buildProfile = (flavour: Flavour) => {
    const mappings: Legacy[] = [];
    const leds: Legacy[] = [];
    for (const b of bindings) {
      if (b.kind === 'EmulationMode' || b.kind === 'CombinedUsbHostOutput') continue;
      const m = convertMapping(b, flavour, flavour === 'gh' ? notes : []);
      if (!m) continue;
      mappings.push(m);
      const led = convertLed(b, m.input, s);
      if (led) leds.push(led);
    }
    if (usbHost && s.UsbHostDp >= 0) mappings.push(...passthroughMappings(usbHost.Outputs ?? [], flavour === 'gh' ? notes : []));
    return { mappings, leds };
  };

  const usb = { consoleType: { xinputOnWindows: !!s.XInputOnWindows } };
  const local = { localInputs: {} };
  const guitarLists: Legacy[] = [];
  if (usbHost && s.UsbHostDp >= 0) {
    // A guitar plugged into the USB host port is passed through; without one, the local inputs still work
    for (const subtype of ['GuitarHeroGuitar', 'RockBandGuitar'])
      guitarLists.push({ assignments: [usb, { usbType: subtype, slotId: USB_SLOT }, local] });
  }
  guitarLists.push({ assignments: [usb, local] });
  if (s.IsBluetoothTx) guitarLists.push({ assignments: [{ bluetooth: 'BTStandard' }, local] });

  const common = {
    faceButtonMappingMode: 'LegendBased',
    name,
    xinputOnWindows: !!s.XInputOnWindows,
    deviceSlotIdVersion: 1,
    ps3OnRpcs3: s.Ps3OnRpcs3 !== false,
    setUp: true,
  };
  const guitar = buildProfile('gh');
  const profiles: Legacy[] = [];

  const festival = bindings.find((b) => b.kind === 'EmulationMode' && String(b.Type).startsWith('Fnf'));
  if (festival) {
    const trigger = convertInput(festival.Input, notes);
    if (trigger) {
      // Held at plug-in: a Rock Band guitar, which Fortnite Festival supports natively. It comes first, so
      // when it matches it takes the local inputs from the Guitar Hero profile
      const rb = buildProfile('rb');
      profiles.push({
        opts: { uid: UPROFILE_FESTIVAL, deviceToEmulate: 'RockBandGuitar', ...common },
        assignments: [{ assignments: [usb, { input: { input: trigger } }, local] }],
        ...rb,
      });
    }
  }
  for (const b of bindings) {
    if (b.kind === 'EmulationMode' && !String(b.Type).startsWith('Fnf')) notes.push(`Emulation mode button ${b.Type} not converted`);
  }
  profiles.push({ opts: { uid: UPROFILE_GUITAR, deviceToEmulate: 'GuitarHeroGuitar', ...common }, assignments: guitarLists, ...guitar });

  return {
    section: p.section,
    product: p.product,
    board: p.board,
    name,
    config: { devices, profiles, deviceName: name, manufacturerName: 'Three Pieces Controllers' },
    notes: [...new Set(notes)],
  };
}
