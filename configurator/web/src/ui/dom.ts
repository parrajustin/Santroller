// A small element builder, so views can be built without innerHTML (no escaping mistakes, inputs keep focus)
type Child = Node | string | number | false | null | undefined | Child[];
type Attrs = Record<string, unknown> & { class?: string; style?: string };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === 'class') {
      el.className = String(value);
    } else if (key in el && key !== 'list' && key !== 'style') {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === undefined || c === null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** A region that rebuilds itself: build gets refresh(), which runs build again in place */
export function region(build: (refresh: () => void) => Node): { el: HTMLElement; refresh: () => void } {
  const el = h('div', { class: 'region' });
  const refresh = () => el.replaceChildren(build(refresh));
  refresh();
  return { el, refresh };
}

export function card(title: string, ...children: Child[]) {
  return h('section', { class: 'card' }, h('h2', null, title), ...children);
}

export function field(label: string, control: Node, help?: string) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, help ? h('span', { class: 'help' }, help) : null);
}
