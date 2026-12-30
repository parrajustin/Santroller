// The Live view tab: a drawing of the controller that lights up as you use it (from the firmware's live events),
// a debug panel with every binding's raw and calibrated value, details of the part you pick, an event log, and
// what the PC itself receives (the browser's Gamepad API).
import type { ConfigObject } from '../config-codec';
import { inputLabel, legendLabels, outputLabel, type Legend } from '../labels';
import { logger } from '../log';
import { SubType, root } from '../proto';
import { drawingFor, genericDrawing, partKey, type Drawing } from './controller-art';
import { card, h } from './dom';

const log = logger('live');
const Output = root.lookupType('proto.Output');

export interface LiveState {
  pressed?: boolean;
  raw?: number;
  value?: number;
}

export interface LiveViewOptions {
  profile: ConfigObject;
  live: Map<number, LiveState>;
  /** Registers a listener for new live values (cleared when the view is rebuilt) */
  onLive: (listener: () => void) => void;
  legend: Legend;
}

interface Binding {
  index: number;
  mapping: ConfigObject;
  key: string;
  axis: boolean;
  label: string;
  source: string;
}

/** What a mapping drives, as a drawing part key: the output enum's suffix, or the field and value */
function bindingKey(output: ConfigObject | undefined): { key: string; axis: boolean } {
  const field = Object.keys(output ?? {}).find((k) => output![k] !== undefined && output![k] !== null);
  if (!field) return { key: 'nothing', axis: false };
  const f = Output.fields[field];
  f.resolve();
  const value = output![field];
  const axis = /Axis$/.test(field) || field === 'midiPitchBend' || field === 'midiControl';
  if (f.resolvedType && 'valuesById' in f.resolvedType) {
    const name = (f.resolvedType as { valuesById: Record<number, string> }).valuesById[value];
    return { key: partKey(name ?? `${field}${value}`), axis };
  }
  return { key: `${field}:${typeof value === 'object' ? JSON.stringify(value) : value}`, axis };
}

function percent(v: number | undefined) {
  return v === undefined ? '—' : `${Math.round((v / 65535) * 100)}%`;
}

function time() {
  return new Date().toISOString().slice(11, 23);
}

/** The PC side: what the browser's Gamepad API reports, for modes the PC sees as a gamepad */
const STANDARD_BUTTONS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'LS', 'RS', 'Up', 'Down', 'Left', 'Right', 'Guide'];

function pcPanel(): HTMLElement {
  const body = h('div', { class: 'pc-gamepads' });
  const note = h(
    'p',
    { class: 'muted' },
    'What the computer receives from the controller, through the browser. It only shows modes the PC sees as a gamepad (XInput or HID), and browsers only list a gamepad after one of its buttons is pressed.',
  );
  // Timers, not requestAnimationFrame: browsers pause that for windows that are hidden behind others, and this is
  // often watched next to a game
  let last: string | undefined;
  let started = false;
  const timer = setInterval(() => draw(), 50);
  const draw = () => {
    if (!body.isConnected) {
      if (started) clearInterval(timer);
      return;
    }
    started = true;
    const pads = (typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : []).filter((p): p is Gamepad => !!p);
    const summary = pads.map((p) => `${p.index}:${p.buttons.map((b) => (b.pressed ? 1 : 0)).join('')}:${p.axes.map((a) => a.toFixed(2)).join(',')}`).join('|');
    if (summary !== last) {
      last = summary;
      body.replaceChildren(
        pads.length
          ? h('div', { class: 'stack' }, pads.map((p) => {
              const pressed = p.buttons.map((b, i) => (b.pressed || b.value > 0.05 ? { i, v: b.value } : null)).filter((x): x is { i: number; v: number } => !!x);
              return h(
                'div',
                { class: 'pc-pad' },
                h('strong', null, p.id),
                h('div', { class: 'muted' }, `Slot ${p.index}, ${p.mapping === 'standard' ? 'standard layout' : 'non-standard layout'}, ${p.buttons.length} buttons, ${p.axes.length} axes`),
                h('div', { class: 'pc-buttons' },
                  p.buttons.map((b, i) =>
                    h('span', { class: b.pressed || b.value > 0.05 ? 'pc-button on' : 'pc-button', title: `button ${i}: ${b.value.toFixed(2)}` }, p.mapping === 'standard' ? STANDARD_BUTTONS[i] ?? String(i) : String(i)),
                  ),
                ),
                h('div', { class: 'pc-axes' },
                  p.axes.map((a, i) =>
                    h('span', { class: 'pc-axis', title: `axis ${i}: ${a.toFixed(3)}` }, h('span', { class: 'pc-axis-fill', style: `left:${((a + 1) / 2) * 100}%` }), h('small', null, `${i}: ${a.toFixed(2)}`)),
                  ),
                ),
                h('div', { class: 'muted' }, pressed.length ? `Pressed: ${pressed.map((x) => (p.mapping === 'standard' ? STANDARD_BUTTONS[x.i] ?? x.i : x.i)).join(', ')}` : 'Nothing pressed'),
              );
            }))
          : h('p', { class: 'muted' }, typeof navigator.getGamepads === 'function' ? 'No gamepad seen by the browser yet. Press a button on the controller.' : 'This browser has no Gamepad API.'),
      );
    }
  };
  return card('What the PC receives', note, body);
}

export function liveView(opts: LiveViewOptions): HTMLElement {
  const { profile, live, legend } = opts;
  const subtype = SubType.valuesById[profile.opts.deviceToEmulate] ?? 'Unknown';
  const bindings: Binding[] = (profile.mappings ?? []).map((m: ConfigObject, index: number) => {
    const { key, axis } = bindingKey(m.mapping);
    return { index, mapping: m, key, axis: axis || m.pressed !== undefined, label: outputLabel(m.mapping, profile.opts.deviceToEmulate, legend), source: inputLabel(m.input) };
  });
  const keys = [...new Map(bindings.map((b) => [b.key, { key: b.key, label: b.label, axis: b.axis }])).values()];
  const drawing: Drawing = drawingFor(subtype, keys, legendLabels(legend));
  const extras = keys.filter((k) => !drawing.parts.has(k.key));
  const extraDrawing = extras.length ? genericDrawing(extras, 'Other bindings') : undefined;
  const parts = new Map([...drawing.parts, ...(extraDrawing?.parts ?? [])]);
  const byKey = new Map<string, Binding[]>();
  for (const b of bindings) byKey.set(b.key, [...(byKey.get(b.key) ?? []), b]);
  log.debug(`Live view of "${profile.opts.name}" (${subtype}): ${bindings.length} bindings, drawing ${drawing.family}`, {
    drawn: keys.filter((k) => drawing.parts.has(k.key)).map((k) => k.key),
    extra: extras.map((k) => k.key),
  });

  // Parts the profile has no binding for are dimmed, so it's clear what isn't set up
  for (const [key, part] of drawing.parts) if (!byKey.has(key)) part.el.classList.add('unbound');

  let selected: string | undefined;
  const details = h('div', { class: 'live-details' });
  const rows = new Map<number, HTMLElement>();
  const logEl = h('pre', { class: 'log-view live-log' });
  const logLines: string[] = [];
  const previous = new Map<number, { pressed: boolean; bucket: number; at: number }>();

  const addLog = (line: string) => {
    logLines.push(`${time()} ${line}`);
    if (logLines.length > 200) logLines.shift();
  };

  const showDetails = () => {
    if (!selected) {
      details.replaceChildren(h('p', { class: 'muted' }, 'Click a part of the controller, or a binding in the list, to see its details here.'));
      return;
    }
    const list = byKey.get(selected) ?? [];
    const part = parts.get(selected);
    details.replaceChildren(
      h('h3', null, part?.label ?? selected),
      list.length
        ? h('div', { class: 'stack' }, list.map((b) => {
            const v = live.get(b.index);
            const m = b.mapping;
            const facts: [string, string][] = [
              ['Output', b.label],
              ['Input', b.source],
              ['State', v?.pressed ? 'pressed' : 'released'],
              ['Raw value', v?.raw === undefined ? '—' : `${v.raw} (${percent(v.raw)})`],
              ['Calibrated', v?.value === undefined ? '—' : `${v.value} (${percent(v.value)})`],
            ];
            if (b.axis) facts.push(['Calibration', `min ${m.min ?? '—'}, max ${m.max ?? '—'}, center ${m.center ?? '—'}, deadzone ${m.deadzone ?? 0}${m.pressed !== undefined ? `, pressed ${m.pressed} / released ${m.released ?? m.center ?? '—'}` : ''}`]);
            else facts.push(['Debounce', m.debounce100us !== undefined ? `${m.debounce100us / 10} ms` : m.debounce !== undefined ? `${m.debounce} ms` : 'default']);
            const led = (profile.leds ?? []).find((l: ConfigObject) => JSON.stringify(l.mapping?.inputMapping?.input) === JSON.stringify(m.input));
            if (led?.device?.rgb) facts.push(['LED', `LED ${(led.device.rgb.activeLed ?? []).map((x: number) => x + 1).join(', ')}`]);
            facts.push(['Binding', `#${b.index + 1} in "${profile.opts.name}"`]);
            return h('dl', { class: 'facts' }, facts.flatMap(([k, val]) => [h('dt', null, k), h('dd', null, val)]), h('dt', null, 'Config'), h('dd', null, h('code', { class: 'small-code' }, JSON.stringify({ mapping: m.mapping, input: m.input }))));
          }))
        : h('p', { class: 'muted' }, 'No binding drives this part in this profile.'),
    );
  };

  const select = (key: string | undefined) => {
    if (selected) parts.get(selected)?.el.classList.remove('selected');
    for (const r of rows.values()) r.classList.remove('selected');
    selected = key;
    if (key) {
      parts.get(key)?.el.classList.add('selected');
      for (const b of byKey.get(key) ?? []) rows.get(b.index)?.classList.add('selected');
    }
    showDetails();
  };

  for (const svg of [drawing.svg, extraDrawing?.svg]) {
    svg?.addEventListener('click', (e) => {
      const el = (e.target as Element).closest('[data-key]');
      if (el) select(el.getAttribute('data-key') ?? undefined);
    });
  }

  const table = h(
    'table',
    { class: 'live-table' },
    h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Output'), h('th', null, 'Input'), h('th', null, 'Raw'), h('th', null, 'Value'))),
    h('tbody', null, bindings.map((b) => {
      const row = h('tr', { onclick: () => select(b.key) }, h('td', null, h('span', { class: b.axis ? 'live bar' : 'live' })), h('td', null, b.label), h('td', { class: 'muted' }, b.source), h('td', { class: 'num' }, '—'), h('td', { class: 'num' }, '—'));
      rows.set(b.index, row);
      return row;
    })),
  );

  let pending = false;
  const update = () => {
    pending = false;
    // Parts: pressed if any binding on them is, the value of the one furthest from rest
    for (const [key, part] of parts) {
      const list = byKey.get(key) ?? [];
      let pressed = false;
      let value: number | undefined;
      for (const b of list) {
        const v = live.get(b.index);
        if (!v) continue;
        pressed ||= !!v.pressed;
        const rest = part.kind === 'center' ? 32767 : 0;
        if (v.value !== undefined && (value === undefined || Math.abs(v.value - rest) > Math.abs(value - rest))) value = v.value;
      }
      part.set(pressed, value);
    }
    for (const st of drawing.sticks) {
      const val = (k: string) => (byKey.get(k) ?? []).map((b) => live.get(b.index)?.value).find((v) => v !== undefined) ?? 32767;
      st.set(val(st.x), val(st.y));
    }
    // Binding rows and the event log
    const now = performance.now();
    for (const b of bindings) {
      const v = live.get(b.index);
      const row = rows.get(b.index)!;
      const dot = row.querySelector('.live') as HTMLElement;
      dot.classList.toggle('on', !!v?.pressed);
      if (b.axis) dot.style.setProperty('--fill', percent(v?.value).replace('—', '0%'));
      row.children[3].textContent = v?.raw === undefined ? '—' : String(v.raw);
      row.children[4].textContent = b.axis ? percent(v?.value) : v?.pressed ? 'pressed' : v ? 'released' : '—';
      if (!v) continue;
      const prev = previous.get(b.index);
      const bucket = Math.round(((v.value ?? 0) / 65535) * 10);
      if (!b.axis && prev?.pressed !== !!v.pressed) {
        addLog(`${b.label} ${v.pressed ? 'pressed' : 'released'}  (${b.source})`);
      } else if (b.axis && prev && bucket !== prev.bucket && now - prev.at > 150) {
        addLog(`${b.label} ${percent(v.value)}  raw ${v.raw ?? '—'}  (${b.source})`);
      }
      if (!prev || prev.pressed !== !!v.pressed || bucket !== prev.bucket) previous.set(b.index, { pressed: !!v.pressed, bucket, at: now });
    }
    logEl.textContent = logLines.slice(-60).join('\n');
    logEl.scrollTop = logEl.scrollHeight;
    if (selected) showDetails();
  };
  opts.onLive(() => {
    if (pending) return;
    pending = true;
    setTimeout(update, 16);
  });
  showDetails();
  setTimeout(update, 0);

  return h(
    'div',
    { class: 'live-layout' },
    h(
      'div',
      { class: 'stack' },
      card(
        drawing.title,
        h('p', { class: 'muted' }, 'Press buttons and move the controls: the parts light up as the controller sees them. Faded parts have no binding in this profile. Click a part for its details.'),
        h('div', { class: 'art-wrap' }, drawing.svg),
        extraDrawing ? h('div', null, h('h3', null, 'Other bindings'), h('div', { class: 'art-wrap' }, extraDrawing.svg)) : null,
      ),
      card('Bindings', h('div', { class: 'table-wrap' }, table)),
    ),
    h(
      'div',
      { class: 'stack' },
      card('Details', details),
      card('Events', h('p', { class: 'muted' }, 'Presses, releases and axis movements as they happen.'), logEl, h('button', { class: 'small', onclick: () => { logLines.length = 0; logEl.textContent = ''; } }, 'Clear')),
      pcPanel(),
    ),
  );
}
