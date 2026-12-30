// Controller cards: the home page's list of plugged-in controllers, and the quick test strip on a connected
// controller's card (every binding as a chip that lights up as you press it, without opening the Live view).
import type { ConfigObject } from '../config-codec';
import { outputLabel, type Legend } from '../labels';
import { h } from './dom';
import type { LiveState } from './live-view';

/** A controller the page can open: a WebHID device, or the demo's simulated one */
export interface ControllerEntry {
  id: string;
  name: string;
  detail: string;
  open: () => void;
}

export interface ControllerListOptions {
  entries: ControllerEntry[];
  busy: boolean;
  onAdd: () => void;
}

const vidPid = (vendorId: number, productId: number) => `${vendorId.toString(16).padStart(4, '0')}:${productId.toString(16).padStart(4, '0')}`;

/** Card details for a WebHID device */
export function describeHid(d: HIDDevice): { name: string; detail: string } {
  return { name: d.productName || 'Controller', detail: `USB ${vidPid(d.vendorId, d.productId)}` };
}

/** The first letter or two of a name, for the card's badge */
function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}

export function controllerList(opts: ControllerListOptions): HTMLElement {
  const { entries, busy } = opts;
  const body = entries.length
    ? h(
        'div',
        { class: 'controller-grid' },
        entries.map((e) =>
          h(
            'div',
            { class: 'controller-card' },
            h('span', { class: 'controller-badge', 'aria-hidden': 'true' }, initials(e.name)),
            h('div', { class: 'controller-text' }, h('strong', null, e.name), h('span', { class: 'muted' }, e.detail)),
            h('span', { class: 'controller-state' }, h('span', { class: 'dot' }), 'Plugged in'),
            h('button', { class: 'primary small', disabled: busy, onclick: e.open }, 'Open'),
          ),
        ),
      )
    : h(
        'button',
        { class: 'controller-empty', disabled: busy, onclick: opts.onAdd },
        h('strong', null, 'No controllers yet'),
        h('span', { class: 'muted' }, 'Plug one in over USB, then click here to choose it'),
      );
  return h(
    'section',
    { class: 'card controllers' },
    h('div', { class: 'card-head' }, h('h2', null, 'Controllers'), h('button', { class: 'small', title: 'Add a controller', disabled: busy, onclick: opts.onAdd }, '+ Add')),
    body,
  );
}

export interface QuickTestOptions {
  profile: ConfigObject;
  live: Map<number, LiveState>;
  legend: Legend;
  /** Registers a listener for new live values (cleared when the view is rebuilt) */
  onLive: (listener: () => void) => void;
}

function isAxis(m: ConfigObject) {
  return Object.keys(m.mapping ?? {}).some((k) => /Axis$/.test(k)) && m.pressed === undefined;
}

/**
 * Every binding of a profile as a chip: buttons light up while pressed, axes fill with their value. Bindings
 * with the same label (two inputs on one button) share a chip. Each chip remembers it was seen working, so a
 * quick run over every button shows which ones never responded.
 */
export function quickTest(opts: QuickTestOptions): HTMLElement {
  const { profile, live, legend } = opts;
  const chips = new Map<string, { el: HTMLElement; indexes: number[]; axis: boolean; seen: boolean }>();
  (profile.mappings ?? []).forEach((m: ConfigObject, index: number) => {
    const label = outputLabel(m.mapping, profile.opts.deviceToEmulate, legend);
    const axis = isAxis(m);
    const chip = chips.get(label);
    if (chip) chip.indexes.push(index);
    else chips.set(label, { el: h('span', { class: axis ? 'qt-chip axis' : 'qt-chip', title: label }, label), indexes: [index], axis, seen: false });
  });
  const counter = h('span', { class: 'muted qt-count' });
  const total = chips.size;
  const update = () => {
    for (const chip of chips.values()) {
      let pressed = false;
      let value: number | undefined;
      for (const i of chip.indexes) {
        const v = live.get(i);
        if (!v) continue;
        pressed ||= !!v.pressed;
        if (v.value !== undefined && (value === undefined || v.value > value)) value = v.value;
      }
      // An axis counts as working once it has moved a quarter of the way
      if (pressed || (chip.axis && value !== undefined && value > 16384)) chip.seen = true;
      chip.el.classList.toggle('on', pressed);
      chip.el.classList.toggle('seen', chip.seen);
      if (chip.axis) chip.el.style.setProperty('--fill', `${Math.round(((value ?? 0) / 65535) * 100)}%`);
    }
    const seen = [...chips.values()].filter((c) => c.seen).length;
    counter.textContent = `${seen} of ${total} checked`;
  };
  let pending = false;
  opts.onLive(() => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      update();
    }, 16);
  });
  update();
  const reset = () => {
    for (const chip of chips.values()) chip.seen = false;
    update();
  };
  return h(
    'div',
    { class: 'quick-test' },
    h('div', { class: 'qt-head' }, h('strong', null, 'Quick test'), counter, h('button', { class: 'small', onclick: reset }, 'Start over')),
    total
      ? h('p', { class: 'muted' }, 'Press every button and move every control once: each one lights up while you use it and stays marked once it has worked.')
      : null,
    total ? h('div', { class: 'qt-chips' }, [...chips.values()].map((c) => c.el)) : h('p', { class: 'muted' }, 'This profile has no bindings to test.'),
  );
}
