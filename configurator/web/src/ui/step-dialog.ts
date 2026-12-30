import { h } from './dom';
import { logger } from '../log';

const log = logger('ui');

export interface StepChoice<T> {
  label: string;
  value: T;
  primary?: boolean;
}

/**
 * An in-page dialog that resolves with the button the user clicked (undefined if closed with Escape).
 *
 * Browsers only open the USB device and folder pickers during a click ("user activation", about 5 seconds).
 * window.confirm()/alert() don't give one back, and a firmware download before the picker can use it up,
 * so a picker must be called right after one of these buttons resolves, before any other await.
 */
export function askStep<T>(title: string, text: string | Node, choices: StepChoice<T>[]): Promise<T | undefined> {
  log.debug(`Step: ${title}`, { choices: choices.map((c) => c.label) });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined, label: string) => {
      if (settled) return;
      settled = true;
      log.debug(`Step "${title}": ${label}`);
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const dialog = h(
      'dialog',
      { class: 'step-dialog' },
      h('h3', null, title),
      typeof text === 'string' ? h('p', null, text) : text,
      h(
        'div',
        { class: 'actions' },
        choices.map((c) => h('button', { class: c.primary ? 'primary' : '', onclick: () => finish(c.value, c.label) }, c.label)),
      ),
    );
    dialog.addEventListener('cancel', () => finish(undefined, 'closed'));
    document.body.append(dialog);
    dialog.showModal();
  });
}
