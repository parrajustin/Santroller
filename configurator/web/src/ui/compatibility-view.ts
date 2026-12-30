// The Compatibility page: for each kind of controller, every console it can be used on, how it connects there,
// and whether that's been tested. The data is src/compatibility.ts.
import { COMPATIBILITY, STATUS_LABELS, type CompatGroup, type CompatStatus } from '../compatibility';
import { h } from './dom';

const STATUS_ORDER: CompatStatus[] = ['works', 'issues', 'untested', 'unsupported'];

let filter: CompatStatus | 'all' = 'all';

function statusPill(status: CompatStatus) {
  return h('span', { class: `compat-status ${status}` }, STATUS_LABELS[status]);
}

function groupCard(group: CompatGroup): HTMLElement {
  const entries = group.entries.filter((e) => filter === 'all' || e.status === filter);
  const working = group.entries.filter((e) => e.status === 'works').length;
  const usable = group.entries.filter((e) => e.status !== 'unsupported').length;
  return h(
    'section',
    { class: 'card compat-group' },
    h('div', { class: 'card-head' },
      h('h2', null, group.title),
      h('span', { class: 'muted' }, `${working} of ${usable} working`),
    ),
    group.note ? h('p', { class: 'muted' }, group.note) : null,
    entries.length
      ? h(
          'div',
          { class: 'compat-grid' },
          entries.map((e) =>
            h(
              'div',
              { class: 'compat-item' },
              h('div', { class: 'compat-text' },
                h('strong', null, e.console),
                e.games ? h('span', null, e.games) : null,
                h('span', { class: 'muted' }, e.how),
                // Long notes (what an auth device needs) fold away so the tiles stay compact
                e.note && e.note.length > 70
                  ? h('details', { class: 'compat-note' }, h('summary', null, 'What it needs'), h('span', { class: 'muted' }, e.note))
                  : e.note ? h('span', { class: 'muted compat-note' }, e.note) : null,
              ),
              statusPill(e.status),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Nothing with this status.'),
  );
}

export function compatibilityView(): HTMLElement {
  const body = h('div', { class: 'stack' });
  const draw = () => {
    const all = COMPATIBILITY.flatMap((g) => g.entries);
    const count = (s: CompatStatus) => all.filter((e) => e.status === s).length;
    body.replaceChildren(
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Compatibility'),
        h('p', { class: 'muted' }, 'Which consoles and PCs each kind of controller works with, how it connects there, and what has been tested. Supported means the firmware has the mode for it; Works means someone has played on it.'),
        h(
          'div',
          { class: 'compat-filters', role: 'radiogroup', 'aria-label': 'Show' },
          (['all', ...STATUS_ORDER] as const).map((s) =>
            h('button', {
              class: filter === s ? 'compat-filter active' : 'compat-filter',
              role: 'radio',
              'aria-checked': String(filter === s),
              onclick: () => { filter = s; draw(); },
            }, s === 'all' ? `All (${all.length})` : `${STATUS_LABELS[s]} (${count(s)})`),
          ),
        ),
      ),
      ...COMPATIBILITY.map(groupCard),
    );
  };
  draw();
  return body;
}
