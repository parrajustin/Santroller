// The app frame: a sidebar (the controllers, the pages, the version) beside the page, and the header bar of the
// controller that's open. main.ts owns the state; these only draw it.
import { nameBadge, nameDisplay, nameTagPill, sortEntries } from './controller-cards';
import { h } from './dom';

export type Page = 'controllers' | 'compatibility' | 'log';

export interface SidebarController {
  name: string;
  /** Second line: board / connection */
  detail: string;
  /** Firmware version chip, when known */
  version?: string;
  /** The controller that's open now */
  active: boolean;
  open?: () => void;
}

export interface SidebarOptions {
  controllers: SidebarController[];
  page: Page;
  busy: boolean;
  version: string;
  onPage: (page: Page) => void;
  onAdd: () => void;
}

const PAGES: [Page, string, string][] = [
  ['controllers', 'Controllers', '🎸'],
  ['compatibility', 'Compatibility', '🎮'],
  ['log', 'Debug log', '🧾'],
];

export function sidebar(opts: SidebarOptions): HTMLElement {
  const list = sortEntries(opts.controllers);
  const connected = list.filter((c) => c.active).length;
  return h(
    'div',
    { class: 'sidebar-body' },
    h('div', { class: 'sidebar-head' }, h('strong', null, 'Status'), h('span', { class: 'muted' }, connected ? `${connected} connected` : 'Not connected'),
      h('button', { class: 'small sidebar-add', title: 'Add a controller', disabled: opts.busy, onclick: opts.onAdd }, '+')),
    h(
      'div',
      { class: 'sidebar-controllers' },
      list.length
        ? list.map((c) =>
            h(
              'button',
              {
                class: c.active ? 'side-controller active' : 'side-controller',
                disabled: opts.busy || (!c.active && !c.open),
                title: c.active ? `${c.name} (open)` : `Open ${c.name}`,
                onclick: () => (c.active ? opts.onPage('controllers') : c.open?.()),
              },
              nameBadge(c.name, 'small'),
              h('span', { class: 'side-text' },
                h('span', { class: 'side-name' }, h('strong', null, nameDisplay(c.name).base), nameTagPill(c.name)),
                h('span', { class: 'muted' }, c.detail),
                c.version ? h('span', { class: 'version-chip' }, c.version) : null,
              ),
            ),
          )
        : h('p', { class: 'muted side-empty' }, 'Plug a controller in, then click + to choose it.'),
    ),
    h(
      'nav',
      { class: 'side-nav' },
      PAGES.map(([page, label, icon]) =>
        h('button', { class: opts.page === page ? 'side-link active' : 'side-link', onclick: () => opts.onPage(page) }, h('span', { class: 'side-icon', 'aria-hidden': 'true' }, icon), label),
      ),
    ),
    h('div', { class: 'side-foot muted' }, `Configurator v${opts.version}`),
  );
}

export interface HeaderOptions {
  name: string;
  subtitle: string;
  dirty: boolean;
  busy: boolean;
  onRestart: () => void;
  onDisconnect: () => void;
}

/** The open controller's bar: who it is, whether everything is saved, and restart / disconnect */
export function controllerHeader(opts: HeaderOptions): HTMLElement {
  return h(
    'header',
    { class: 'controller-bar' },
    nameBadge(opts.name),
    h('div', { class: 'controller-bar-text' },
      h('div', { class: 'controller-name' }, h('strong', { title: opts.name }, nameDisplay(opts.name).base), nameTagPill(opts.name)),
      h('span', { class: 'muted' }, opts.subtitle),
    ),
    h('div', { class: 'controller-bar-actions' },
      saveState(opts.dirty),
      h('button', { class: 'small', disabled: opts.busy, onclick: opts.onRestart }, 'Restart'),
      h('button', { class: 'small', disabled: opts.busy, onclick: opts.onDisconnect }, 'Disconnect'),
    ),
  );
}

/** "All changes saved" / "Unsaved changes", kept current by setSaveState */
function saveState(dirty: boolean): HTMLElement {
  const el = h('span', { id: 'save-state', class: 'save-state' });
  setSaveState(dirty, el);
  return el;
}

export function setSaveState(dirty: boolean, el = document.getElementById('save-state')) {
  if (!el) return;
  el.classList.toggle('dirty', dirty);
  el.textContent = dirty ? '● Unsaved changes' : '✓ All changes saved';
}
