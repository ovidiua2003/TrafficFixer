/**
 * In-game confirmation, used where an action is expensive or hard to undo
 * (knocking buildings down). Replaces window.confirm, which pauses the page and
 * looks like a browser error. Enter confirms, Esc cancels.
 */
export interface ConfirmOptions {
  title: string;
  body: string;
  /** Rows of label and amount, e.g. the cost breakdown. */
  lines?: [string, string][];
  confirm: string;
  cancel?: string;
}

export interface ConfirmDialog {
  ask(options: ConfirmOptions): Promise<boolean>;
  readonly isOpen: boolean;
}

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export function createConfirm(root: HTMLElement): ConfirmDialog {
  const layer = document.createElement('div');
  layer.className = 'confirm-layer';
  layer.hidden = true;
  root.appendChild(layer);
  let settle: ((ok: boolean) => void) | null = null;

  const close = (ok: boolean): void => {
    layer.hidden = true;
    layer.innerHTML = '';
    const done = settle;
    settle = null;
    done?.(ok);
  };

  window.addEventListener(
    'keydown',
    (event) => {
      if (!settle) return;
      if (event.key === 'Escape' || event.key === 'Enter') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close(event.key === 'Enter');
      }
    },
    { capture: true },
  );
  layer.addEventListener('click', (event) => {
    if (event.target === layer) close(false);
  });

  return {
    get isOpen() {
      return settle !== null;
    },
    ask(options) {
      if (settle) close(false);
      layer.innerHTML = `
        <div class="confirm-card slab" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
          <h2 class="confirm-card__title" id="confirm-title">${escape(options.title)}</h2>
          <p class="confirm-card__body">${escape(options.body)}</p>
          ${
            options.lines?.length
              ? `<dl class="confirm-card__lines">${options.lines.map(([k, v]) => `<dt>${escape(k)}</dt><dd>${escape(v)}</dd>`).join('')}</dl>`
              : ''
          }
          <div class="confirm-card__actions">
            <button type="button" class="button button--quiet" data-answer="no">${escape(options.cancel ?? 'Cancel')}</button>
            <button type="button" class="button button--primary" data-answer="yes">${escape(options.confirm)}</button>
          </div>
        </div>`;
      layer.hidden = false;
      layer.querySelectorAll<HTMLButtonElement>('[data-answer]').forEach((button) => {
        button.addEventListener('click', () => close(button.dataset.answer === 'yes'));
      });
      (layer.querySelector('[data-answer="yes"]') as HTMLButtonElement).focus();
      return new Promise<boolean>((resolve) => {
        settle = resolve;
      });
    },
  };
}
