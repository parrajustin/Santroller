// Live controller drawings (original artwork, inline SVG). Each part is tied to a binding output by the enum
// name's suffix (GuitarHeroGuitar_Green / RockBandGuitar_Green -> "Green", Gamepad_DpadUp -> "DpadUp"), so one
// drawing serves every output enum of its family. Families: gamepad, 5-fret guitar, 6-fret (Live) guitar, Guitar
// Hero drums, Rock Band drums, DJ Hero turntable; anything else gets a generic drawing built from its bindings.

export type PartKind =
  /** lit while pressed */
  | 'button'
  /** fills from the left with the value (whammy, triggers) */
  | 'bar'
  /** a marker that moves either side of the middle (tilt, crossfader, platter speed) */
  | 'center'
  /** lit with the hit's strength (drum pads) */
  | 'pad';

export interface Part {
  key: string;
  label: string;
  kind: PartKind;
  el: SVGElement;
  /** pressed: any binding on it pressed; value: 0 - 65535 */
  set(pressed: boolean, value: number | undefined): void;
}

export interface Drawing {
  family: string;
  title: string;
  svg: SVGSVGElement;
  parts: Map<string, Part>;
  /** For sticks: the X key drives the stick's X, the Y key its Y */
  sticks: { x: string; y: string; click: string; set: (x: number, y: number) => void }[];
}

const NS = 'http://www.w3.org/2000/svg';

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: (SVGElement | string)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

const FRET_COLOURS: Record<string, string> = {
  Green: '#22c55e',
  Red: '#ef4444',
  Yellow: '#eab308',
  Blue: '#3b82f6',
  Orange: '#f97316',
};

function colourOf(key: string): string | undefined {
  const name = Object.keys(FRET_COLOURS).find((c) => key.includes(c));
  return name ? FRET_COLOURS[name] : undefined;
}

class Builder {
  svg: SVGSVGElement;
  parts = new Map<string, Part>();
  sticks: Drawing['sticks'] = [];

  constructor(width: number, height: number) {
    this.svg = s('svg', { viewBox: `0 0 ${width} ${height}`, class: 'controller-art', role: 'img' });
  }

  body(d: string) {
    this.svg.append(s('path', { d, class: 'art-body' }));
  }

  text(x: number, y: number, t: string, cls = 'art-caption') {
    this.svg.append(s('text', { x, y, class: cls, 'text-anchor': 'middle' }, t));
  }

  /** A button: a shape that lights up */
  button(key: string, label: string, shape: SVGElement, textAt?: [number, number], text?: string) {
    const colour = colourOf(key);
    const g = s('g', { class: 'art-part art-button', 'data-key': key, tabindex: 0 });
    shape.classList.add('art-shape');
    if (colour) shape.style.setProperty('--part-colour', colour);
    g.append(shape);
    if (textAt && text) g.append(s('text', { x: textAt[0], y: textAt[1], class: 'art-label', 'text-anchor': 'middle', 'dominant-baseline': 'central' }, text));
    g.append(s('title', {}, label));
    this.svg.append(g);
    this.parts.set(key, { key, label, kind: 'button', el: g, set: (pressed) => g.classList.toggle('on', pressed) });
  }

  rectButton(key: string, label: string, x: number, y: number, w: number, h: number, r = 6, text?: string) {
    this.button(key, label, s('rect', { x, y, width: w, height: h, rx: r }), [x + w / 2, y + h / 2], text);
  }

  circleButton(key: string, label: string, cx: number, cy: number, r: number, text?: string) {
    this.button(key, label, s('circle', { cx, cy, r }), [cx, cy], text);
  }

  /** A bar filled with the value; centred bars show a marker either side of the middle */
  bar(key: string, label: string, x: number, y: number, w: number, h: number, kind: 'bar' | 'center' = 'bar') {
    const g = s('g', { class: `art-part art-${kind}`, 'data-key': key, tabindex: 0 });
    const track = s('rect', { x, y, width: w, height: h, rx: h / 2, class: 'art-track' });
    const fill = s('rect', { x, y, width: kind === 'bar' ? 0 : 4, height: h, rx: h / 2, class: 'art-fill' });
    g.append(track, fill, s('title', {}, label));
    if (kind === 'center') g.append(s('line', { x1: x + w / 2, y1: y - 3, x2: x + w / 2, y2: y + h + 3, class: 'art-mid' }));
    this.svg.append(g);
    this.text(x + w / 2, y + h + 14, label);
    this.parts.set(key, {
      key,
      label,
      kind,
      el: g,
      set: (pressed, value) => {
        const v = Math.max(0, Math.min(1, (value ?? (kind === 'center' ? 32767 : 0)) / 65535));
        g.classList.toggle('on', pressed || (kind === 'bar' ? v > 0.02 : Math.abs(v - 0.5) > 0.02));
        if (kind === 'bar') fill.setAttribute('width', String(Math.max(0, w * v)));
        else fill.setAttribute('x', String(x + (w - 4) * v));
      },
    });
  }

  /** A drum pad or cymbal, lit with the hit's strength */
  pad(key: string, label: string, shape: SVGElement, textAt: [number, number], text: string) {
    const colour = colourOf(key);
    const g = s('g', { class: 'art-part art-pad', 'data-key': key, tabindex: 0 });
    shape.classList.add('art-shape');
    if (colour) shape.style.setProperty('--part-colour', colour);
    g.append(shape, s('text', { x: textAt[0], y: textAt[1], class: 'art-label', 'text-anchor': 'middle', 'dominant-baseline': 'central' }, text), s('title', {}, label));
    this.svg.append(g);
    this.parts.set(key, {
      key,
      label,
      kind: 'pad',
      el: g,
      set: (pressed, value) => {
        const strength = value === undefined ? (pressed ? 1 : 0) : value / 65535;
        g.classList.toggle('on', pressed || strength > 0.02);
        g.style.setProperty('--hit', String(Math.max(pressed ? 0.6 : 0, strength)));
      },
    });
  }

  /** An analog stick: a ring with a dot moved by two axes, lit by its click */
  stick(cx: number, cy: number, x: string, y: string, click: string, label: string) {
    const g = s('g', { class: 'art-part art-stick', 'data-key': click, tabindex: 0 });
    const dot = s('circle', { cx, cy, r: 15, class: 'art-shape art-stick-dot' });
    g.append(s('circle', { cx, cy, r: 38, class: 'art-track' }), dot, s('title', {}, label));
    this.svg.append(g);
    const move = (vx: number, vy: number) => {
      dot.setAttribute('cx', String(cx + ((vx - 32767) / 32767) * 24));
      // Stick Y is larger upwards
      dot.setAttribute('cy', String(cy - ((vy - 32767) / 32767) * 24));
      g.classList.toggle('moved', Math.abs(vx - 32767) > 2000 || Math.abs(vy - 32767) > 2000);
    };
    this.sticks.push({ x, y, click, set: move });
    this.parts.set(click, { key: click, label: `${label} click`, kind: 'button', el: g, set: (pressed) => g.classList.toggle('on', pressed) });
    // The axes have parts too, so their bindings count as drawn; the stick moves through sticks[]
    for (const [k, l] of [[x, `${label} X`], [y, `${label} Y`]]) this.parts.set(k, { key: k, label: l, kind: 'center', el: g, set: () => {} });
  }

  /** Start / select / guide / capture and the D-pad left and right, which most instruments have */
  systemButtons(x: number, y: number, withDpad = true) {
    this.circleButton('Back', 'Back / select / star power', x, y, 11, '−');
    this.circleButton('Guide', 'Guide / home', x + 34, y, 13, '◉');
    this.circleButton('Start', 'Start', x + 68, y, 11, '+');
    this.circleButton('Capture', 'Capture / share', x + 102, y, 9, '▫');
    if (withDpad) {
      this.rectButton('DpadLeft', 'D-pad left', x - 4, y + 22, 34, 20, 5, '◀');
      this.rectButton('DpadRight', 'D-pad right', x + 76, y + 22, 34, 20, 5, '▶');
    }
  }

  done(family: string, title: string): Drawing {
    return { family, title, svg: this.svg, parts: this.parts, sticks: this.sticks };
  }
}

function gamepad(legend: Record<string, string>): Drawing {
  const b = new Builder(640, 380);
  b.body('M150 70 C 230 52 410 52 490 70 C 580 90 625 200 600 300 C 585 360 520 365 480 315 L 430 255 L 210 255 L 160 315 C 120 365 55 360 40 300 C 15 200 60 90 150 70 Z');
  b.bar('LeftTrigger', 'Left trigger', 95, 12, 120, 14);
  b.bar('RightTrigger', 'Right trigger', 425, 12, 120, 14);
  b.rectButton('LeftShoulder', 'Left bumper', 95, 46, 120, 20, 8, legend.Gamepad_LeftShoulder ?? 'LB');
  b.rectButton('RightShoulder', 'Right bumper', 425, 46, 120, 20, 8, legend.Gamepad_RightShoulder ?? 'RB');
  b.rectButton('DpadUp', 'D-pad up', 150, 112, 30, 38, 5, '▲');
  b.rectButton('DpadDown', 'D-pad down', 150, 186, 30, 38, 5, '▼');
  b.rectButton('DpadLeft', 'D-pad left', 106, 152, 38, 30, 5, '◀');
  b.rectButton('DpadRight', 'D-pad right', 186, 152, 38, 30, 5, '▶');
  b.circleButton('Y', 'Y (top)', 480, 122, 18, legend.Gamepad_Y ?? 'Y');
  b.circleButton('A', 'A (bottom)', 480, 210, 18, legend.Gamepad_A ?? 'A');
  b.circleButton('X', 'X (left)', 436, 166, 18, legend.Gamepad_X ?? 'X');
  b.circleButton('B', 'B (right)', 524, 166, 18, legend.Gamepad_B ?? 'B');
  b.rectButton('Back', 'Back / select', 262, 140, 34, 16, 8, legend.Gamepad_Back ?? '');
  b.rectButton('Start', 'Start', 344, 140, 34, 16, 8, legend.Gamepad_Start ?? '');
  b.circleButton('Guide', 'Guide / home', 320, 110, 16, '◉');
  b.rectButton('Capture', 'Capture / share', 306, 172, 28, 12, 6);
  b.stick(250, 238, 'LeftStickX', 'LeftStickY', 'LeftThumbClick', 'Left stick');
  b.stick(390, 238, 'RightStickX', 'RightStickY', 'RightThumbClick', 'Right stick');
  b.rectButton('LeftPaddle1', 'Left paddle', 120, 300, 40, 14, 7);
  b.rectButton('RightPaddle1', 'Right paddle', 480, 300, 40, 14, 7);
  return b.done('gamepad', 'Gamepad');
}

function guitar(solo: 'Solo' | 'Tap'): Drawing {
  const b = new Builder(760, 340);
  // Headstock, neck and body
  b.body('M18 120 L 70 112 L 70 168 L 18 160 Z');
  b.body('M70 122 L 470 126 L 470 154 L 70 158 Z');
  b.body('M470 96 C 520 40 640 50 690 92 C 740 130 745 210 700 250 C 650 296 520 300 478 240 C 455 205 455 130 470 96 Z');
  b.text(270, 104, 'Frets');
  FRETS.forEach((f, i) => b.rectButton(f, `${f} fret`, 90 + i * 44, 118, 36, 44, 7));
  b.text(395, 104, solo === 'Solo' ? 'Solo frets' : 'Slider / tap');
  FRETS.forEach((f, i) => b.rectButton(`${solo}${f}`, `${solo === 'Solo' ? 'Solo' : 'Tap'} ${f.toLowerCase()}`, 330 + i * 26, 128, 22, 24, 5));
  // Strum bar: up is the top half
  b.text(560, 132, 'Strum');
  b.rectButton('DpadUp', 'Strum up', 520, 138, 80, 20, 6, '▲');
  b.rectButton('DpadDown', 'Strum down', 520, 160, 80, 20, 6, '▼');
  b.systemButtons(520, 222);
  b.bar('Whammy', 'Whammy', 615, 196, 110, 14);
  b.bar('Tilt', 'Tilt', 615, 92, 110, 14, 'center');
  b.bar('Pickup', 'Pickup selector', 615, 140, 110, 14);
  b.rectButton('Pedal', 'Pedal', 40, 260, 80, 34, 8, 'Pedal');
  return b.done('guitar5', 'Guitar');
}

const FRETS = ['Green', 'Red', 'Yellow', 'Blue', 'Orange'];

function liveGuitar(): Drawing {
  const b = new Builder(760, 340);
  b.body('M18 120 L 70 112 L 70 168 L 18 160 Z');
  b.body('M70 116 L 400 120 L 400 160 L 70 164 Z');
  b.body('M400 90 C 460 30 620 40 680 90 C 735 135 735 215 690 255 C 630 300 470 300 420 240 C 395 205 390 130 400 90 Z');
  b.text(200, 100, 'Black / white');
  [1, 2, 3].forEach((n, i) => {
    b.rectButton(`Black${n}`, `Black ${n}`, 100 + i * 56, 116, 46, 22, 6, `B${n}`);
    b.rectButton(`White${n}`, `White ${n}`, 100 + i * 56, 142, 46, 22, 6, `W${n}`);
  });
  b.rectButton('GHTV', 'GHTV button', 300, 128, 60, 24, 12, 'GHTV');
  b.text(500, 126, 'Strum');
  b.rectButton('StrumUp', 'Strum up', 460, 132, 80, 20, 6, '▲');
  b.rectButton('StrumDown', 'Strum down', 460, 154, 80, 20, 6, '▼');
  // Some profiles strum with the D-pad, as the 5-fret guitars do
  b.rectButton('DpadUp', 'D-pad up', 548, 132, 30, 20, 5, '▲');
  b.rectButton('DpadDown', 'D-pad down', 548, 154, 30, 20, 5, '▼');
  b.systemButtons(460, 218);
  b.bar('Whammy', 'Whammy', 610, 196, 110, 14);
  b.bar('Tilt', 'Tilt', 610, 100, 110, 14, 'center');
  return b.done('guitar6', 'Guitar Hero Live guitar');
}

function drums(rockBand: boolean): Drawing {
  const b = new Builder(680, 360);
  if (rockBand) {
    b.pad('YellowCymbal', 'Yellow cymbal', s('ellipse', { cx: 170, cy: 70, rx: 70, ry: 22 }), [170, 70], 'Cymbal');
    b.pad('BlueCymbal', 'Blue cymbal', s('ellipse', { cx: 340, cy: 52, rx: 70, ry: 22 }), [340, 52], 'Cymbal');
    b.pad('GreenCymbal', 'Green cymbal', s('ellipse', { cx: 510, cy: 70, rx: 70, ry: 22 }), [510, 70], 'Cymbal');
    b.pad('RedPad', 'Red pad', s('circle', { cx: 110, cy: 180, r: 52 }), [110, 180], 'Red');
    b.pad('YellowPad', 'Yellow pad', s('circle', { cx: 250, cy: 150, r: 52 }), [250, 150], 'Yellow');
    b.pad('BluePad', 'Blue pad', s('circle', { cx: 410, cy: 150, r: 52 }), [410, 150], 'Blue');
    b.pad('GreenPad', 'Green pad', s('circle', { cx: 560, cy: 180, r: 52 }), [560, 180], 'Green');
    b.rectButton('Kick1Pedal', 'Kick pedal 1', 230, 270, 90, 40, 8, 'Kick 1');
    b.rectButton('Kick2Pedal', 'Kick pedal 2', 350, 270, 90, 40, 8, 'Kick 2');
  } else {
    b.pad('YellowPad', 'Yellow cymbal', s('ellipse', { cx: 230, cy: 66, rx: 72, ry: 22 }), [230, 66], 'Yellow');
    b.pad('OrangePad', 'Orange cymbal', s('ellipse', { cx: 470, cy: 66, rx: 72, ry: 22 }), [470, 66], 'Orange');
    b.pad('RedPad', 'Red pad', s('circle', { cx: 130, cy: 175, r: 54 }), [130, 175], 'Red');
    b.pad('BluePad', 'Blue pad', s('circle', { cx: 340, cy: 160, r: 54 }), [340, 160], 'Blue');
    b.pad('GreenPad', 'Green pad', s('circle', { cx: 550, cy: 175, r: 54 }), [550, 175], 'Green');
    b.pad('KickPedal', 'Kick pedal', s('rect', { x: 290, y: 262, width: 100, height: 42, rx: 8 }), [340, 283], 'Kick');
  }
  b.systemButtons(40, 300, true);
  return b.done(rockBand ? 'drums-rb' : 'drums-gh', rockBand ? 'Rock Band drums' : 'Guitar Hero drums');
}

function turntable(): Drawing {
  const b = new Builder(720, 340);
  b.body('M30 60 L 690 60 L 690 290 L 30 290 Z');
  for (const [side, cx] of [['Left', 150], ['Right', 570]] as const) {
    b.svg.append(s('circle', { cx, cy: 160, r: 82, class: 'art-track' }));
    b.bar(`${side}Velocity`, `${side} platter`, cx - 70, 255, 140, 12, 'center');
    (['Green', 'Red', 'Blue'] as const).forEach((c, i) => b.circleButton(`${side}${c}`, `${side} ${c.toLowerCase()}`, cx - 40 + i * 40, 160, 15));
  }
  b.bar('Crossfader', 'Crossfader', 290, 230, 140, 14, 'center');
  b.bar('EffectsKnob', 'Effects knob', 290, 185, 140, 12);
  b.systemButtons(300, 100, true);
  return b.done('turntable', 'DJ Hero turntable');
}

/** Any other controller: a tile for each binding's output */
function generic(keys: { key: string; label: string; axis: boolean }[], title: string): Drawing {
  const cols = 6;
  const rows = Math.max(1, Math.ceil(keys.length / cols));
  const b = new Builder(cols * 110 + 20, rows * 66 + 20);
  keys.forEach((k, i) => {
    const x = 10 + (i % cols) * 110;
    const y = 10 + Math.floor(i / cols) * 66;
    if (k.axis) b.bar(k.key, k.label, x + 6, y + 14, 92, 14);
    else b.rectButton(k.key, k.label, x + 6, y + 6, 92, 40, 8, k.label.length > 12 ? k.label.slice(0, 11) + '…' : k.label);
  });
  return b.done('generic', title);
}

/** "GuitarHeroGuitar_Green" -> "Green" */
export function partKey(enumName: string): string {
  return enumName.includes('_') ? enumName.slice(enumName.indexOf('_') + 1) : enumName;
}

/** The drawing for a profile's controller type (SubType name) */
export function drawingFor(subtype: string, keys: { key: string; label: string; axis: boolean }[], legend: Record<string, string>): Drawing {
  switch (subtype) {
    case 'Gamepad':
    case 'FightStick':
    case 'FlightStick':
    case 'Wheel':
      return gamepad(legend);
    case 'GuitarHeroGuitar':
    case 'PowerGigGuitar':
    case 'RockRevolutionGuitar':
      return guitar(keys.some((k) => k.key.startsWith('Solo')) ? 'Solo' : 'Tap');
    case 'RockBandGuitar':
      return guitar('Solo');
    case 'LiveGuitar':
      return liveGuitar();
    case 'GuitarHeroDrums':
      return drums(false);
    case 'RockBandDrums':
      return drums(true);
    case 'DjHeroTurntable':
      return turntable();
    default:
      return generic(keys, subtype);
  }
}

export { generic as genericDrawing };
