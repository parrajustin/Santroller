// A form for any message in the firmware's schema, read from the .proto files at runtime: every field the
// firmware has can be edited, with the .proto comments as help. Values are edited in place on the plain object
// (protobufjs toObject shape: enums as numbers, bytes as Uint8Array, unset optional fields absent).
import protobuf from 'protobufjs';
import type { ConfigObject } from '../config-codec';
import { humanizeEnum, humanizeField } from '../labels';
import { h, region } from './dom';

export interface FormOptions {
  /** Called after any value changes */
  onChange: () => void;
  /** Fields to leave out at this level */
  hide?: string[];
  /** Nesting depth, for collapsing deep messages */
  depth?: number;
}

const NUMBER_TYPES = new Set(['int32', 'uint32', 'sint32', 'fixed32', 'sfixed32', 'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64', 'double', 'float']);

function help(f: protobuf.Field | protobuf.OneOf) {
  return f.comment ? h('span', { class: 'help' }, f.comment.replace(/\s*\n\s*/g, ' ')) : null;
}

/** A new value for a field: what a fresh required message needs */
export function defaultFor(field: protobuf.Field): unknown {
  field.resolve();
  const t = field.resolvedType;
  if (t instanceof protobuf.Type) return createDefault(t);
  if (t instanceof protobuf.Enum) return Object.values(t.values)[0];
  if (field.type === 'bool') return false;
  if (field.type === 'string') return '';
  if (field.type === 'bytes') return new Uint8Array();
  return 0;
}

export function createDefault(type: protobuf.Type): ConfigObject {
  const obj: ConfigObject = {};
  for (const f of type.fieldsArray) {
    if (f.required) obj[f.name] = defaultFor(f);
    else if (f.repeated) obj[f.name] = [];
  }
  return obj;
}

function scalarControl(field: protobuf.Field, get: () => unknown, set: (v: unknown) => void, unset: (() => void) | null, onChange: () => void): HTMLElement {
  field.resolve();
  const t = field.resolvedType;
  const optional = !!unset;
  if (t instanceof protobuf.Enum) {
    const select = h(
      'select',
      { onchange: () => { if (select.value === '') unset?.(); else set(Number(select.value)); onChange(); } },
      optional ? h('option', { value: '' }, '(default)') : null,
      Object.entries(t.values).map(([name, value]) => h('option', { value: String(value), selected: get() === value }, humanizeEnum(name))),
    );
    if (get() === undefined) select.value = '';
    return select;
  }
  if (field.type === 'bool') {
    if (!optional) {
      return h('input', { type: 'checkbox', checked: !!get(), onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); onChange(); } });
    }
    const v = get();
    const select = h(
      'select',
      { onchange: () => { if (select.value === '') unset?.(); else set(select.value === 'yes'); onChange(); } },
      h('option', { value: '', selected: v === undefined }, '(default)'),
      h('option', { value: 'yes', selected: v === true }, 'Yes'),
      h('option', { value: 'no', selected: v === false }, 'No'),
    );
    return select;
  }
  if (field.type === 'bytes') {
    const v = get() as Uint8Array | undefined;
    const input = h('input', {
      type: 'file',
      onchange: async () => {
        const file = input.files?.[0];
        if (!file) return;
        set(new Uint8Array(await file.arrayBuffer()));
        onChange();
        sizeEl.textContent = `${(get() as Uint8Array).length} bytes`;
      },
    });
    const sizeEl = h('span', { class: 'muted' }, v ? `${v.length} bytes` : 'empty');
    return h('span', { class: 'inline' }, sizeEl, input);
  }
  if (NUMBER_TYPES.has(field.type)) {
    const v = get();
    return h('input', {
      type: 'number',
      value: v === undefined ? '' : String(v),
      step: field.type === 'float' || field.type === 'double' ? 'any' : '1',
      placeholder: optional ? 'default' : '',
      oninput: (e: Event) => {
        const raw = (e.target as HTMLInputElement).value;
        if (raw === '' && optional) unset?.();
        else if (raw !== '' && !Number.isNaN(Number(raw))) set(Number(raw));
        onChange();
      },
    });
  }
  const v = get();
  return h('input', {
    type: 'text',
    value: v === undefined ? '' : String(v),
    placeholder: optional ? 'default' : '',
    oninput: (e: Event) => {
      const raw = (e.target as HTMLInputElement).value;
      if (raw === '' && optional) unset?.();
      else set(raw);
      onChange();
    },
  });
}

function fieldRow(label: string, control: Node, f: protobuf.Field | protobuf.OneOf, extra?: Node | null) {
  return h('div', { class: 'form-row' }, h('div', { class: 'form-label' }, label, extra), h('div', { class: 'form-control' }, control, help(f)));
}

function messageField(field: protobuf.Field, obj: ConfigObject, opts: FormOptions, refreshParent: () => void): Node {
  const type = field.resolvedType as protobuf.Type;
  const depth = (opts.depth ?? 0) + 1;
  const label = humanizeField(field.name);
  if (field.repeated) {
    const list: ConfigObject[] = (obj[field.name] ??= []);
    const items = list.map((item, i) =>
      h(
        'details',
        { class: 'form-item', open: depth < 2 || list.length <= 3 },
        h(
          'summary',
          null,
          `${label} ${i + 1}`,
          h('span', { class: 'item-actions' },
            h('button', { type: 'button', title: 'Move up', disabled: i === 0, onclick: (e: Event) => { e.preventDefault(); [list[i - 1], list[i]] = [list[i], list[i - 1]]; opts.onChange(); refreshParent(); } }, '↑'),
            h('button', { type: 'button', title: 'Remove', onclick: (e: Event) => { e.preventDefault(); list.splice(i, 1); opts.onChange(); refreshParent(); } }, '✕'),
          ),
        ),
        messageForm(type, item, { ...opts, depth, hide: [] }),
      ),
    );
    return h('div', { class: 'form-repeated' }, h('div', { class: 'form-label' }, label, help(field)), items, h('button', { type: 'button', class: 'small', onclick: () => { list.push(createDefault(type)); opts.onChange(); refreshParent(); } }, `Add ${label.toLowerCase()}`));
  }
  const present = obj[field.name] !== undefined && obj[field.name] !== null;
  if (!present) {
    if (field.required) obj[field.name] = createDefault(type);
    else return fieldRow(label, h('button', { type: 'button', class: 'small', onclick: () => { obj[field.name] = createDefault(type); opts.onChange(); refreshParent(); } }, 'Set'), field);
  }
  return h(
    'details',
    { class: 'form-message', open: depth < 3 },
    h('summary', null, label, !field.required ? h('button', { type: 'button', class: 'small link', onclick: (e: Event) => { e.preventDefault(); delete obj[field.name]; opts.onChange(); refreshParent(); } }, 'Remove') : null),
    help(field),
    messageForm(type, obj[field.name], { ...opts, depth, hide: [] }),
  );
}

function repeatedScalar(field: protobuf.Field, obj: ConfigObject, opts: FormOptions, refreshParent: () => void): Node {
  const list: unknown[] = (obj[field.name] ??= []);
  const rows = list.map((_, i) =>
    h('span', { class: 'inline' },
      scalarControl(field, () => list[i], (v) => (list[i] = v), null, opts.onChange),
      h('button', { type: 'button', class: 'small', onclick: () => { list.splice(i, 1); opts.onChange(); refreshParent(); } }, '✕'),
    ),
  );
  return fieldRow(humanizeField(field.name), h('div', { class: 'stack' }, rows, h('button', { type: 'button', class: 'small', onclick: () => { list.push(defaultFor(field)); opts.onChange(); refreshParent(); } }, 'Add')), field);
}

function oneofControl(oneof: protobuf.OneOf, obj: ConfigObject, opts: FormOptions, refreshParent: () => void): Node {
  const current = oneof.fieldsArray.find((f) => obj[f.name] !== undefined && obj[f.name] !== null);
  const select = h(
    'select',
    {
      onchange: () => {
        for (const f of oneof.fieldsArray) delete obj[f.name];
        const chosen = oneof.fieldsArray.find((f) => f.name === select.value);
        if (chosen) obj[chosen.name] = defaultFor(chosen);
        opts.onChange();
        refreshParent();
      },
    },
    h('option', { value: '' }, '(none)'),
    oneof.fieldsArray.map((f) => h('option', { value: f.name, selected: f === current }, humanizeField(f.name))),
  );
  let editor: Node | null = null;
  if (current) {
    current.resolve();
    if (current.resolvedType instanceof protobuf.Type) {
      editor = messageForm(current.resolvedType, obj[current.name], { ...opts, depth: (opts.depth ?? 0) + 1, hide: [] });
    } else {
      editor = scalarControl(current, () => obj[current.name], (v) => (obj[current.name] = v), null, opts.onChange);
    }
  }
  return h('div', { class: 'form-oneof' }, fieldRow(humanizeField(oneof.name), select, oneof), editor ? h('div', { class: 'form-nested' }, editor) : null);
}

/** An editor for obj, a value of type. Structural changes (add, remove, switch) rebuild it in place. */
export function messageForm(type: protobuf.Type, obj: ConfigObject, opts: FormOptions): HTMLElement {
  const r = region((refresh) => {
    const parts: Node[] = [];
    const hidden = new Set(opts.hide ?? []);
    const done = new Set<string>();
    for (const f of type.fieldsArray) {
      if (hidden.has(f.name) || done.has(f.name)) continue;
      if (f.partOf) {
        const oneof = f.partOf;
        oneof.fieldsArray.forEach((x) => done.add(x.name));
        if (!oneof.fieldsArray.every((x) => hidden.has(x.name))) parts.push(oneofControl(oneof, obj, opts, refresh));
        continue;
      }
      done.add(f.name);
      f.resolve();
      if (f.resolvedType instanceof protobuf.Type) parts.push(messageField(f, obj, opts, refresh));
      else if (f.repeated) parts.push(repeatedScalar(f, obj, opts, refresh));
      else {
        const label = humanizeField(f.name) + (f.required ? '' : '');
        parts.push(fieldRow(label, scalarControl(f, () => obj[f.name], (v) => (obj[f.name] = v), f.required ? null : () => delete obj[f.name], opts.onChange), f));
      }
    }
    return h('div', { class: 'form' }, parts);
  });
  return r.el;
}
