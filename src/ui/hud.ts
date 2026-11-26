import { icons } from './icons';

export type StatusKind = 'loading' | 'info' | 'error';

export interface StatItem {
  label: string;
  value: string;
}

export interface Hud {
  /** A short message (toast) above the tool dock. */
  setStatus(message: string, kind?: StatusKind): void;
  clearStatus(): void;
  setStats(items: StatItem[]): void;
  setSource(name: string, detail?: string): void;
  setJamLegend(visible: boolean): void;
}

export interface HudCallbacks {
  onMenu(): void;
}

/**
 * In-game chrome that isn't a tool: the place chip with the menu button,
 * network stats, the jam-map legend, toasts and the map attribution.
 */
export function createHud(root: HTMLElement, callbacks: HudCallbacks): Hud {
  root.insertAdjacentHTML(
    'beforeend',
    `<div class="hud">
       <div class="place-chip slab">
         <button type="button" class="icon-button" data-action="menu" aria-label="Menu (Esc)" title="Menu (Esc)">${icons.menu}</button>
         <div class="place-chip__text">
           <div class="place-chip__name"></div>
           <div class="place-chip__detail"></div>
         </div>
       </div>
       <dl class="net-stats slab" aria-label="Road network"></dl>
       <div class="jam-legend slab" hidden aria-label="Jam map colours">
         <span><i class="swatch swatch--slow"></i>Slow traffic</span>
         <span><i class="swatch swatch--jam"></i>Stopped</span>
       </div>
       <div class="toast" data-kind="info" role="status" aria-live="polite" hidden></div>
       <div class="attribution"><a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>, data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors</div>
     </div>`,
  );

  const q = <T extends HTMLElement>(selector: string): T => {
    const element = root.querySelector<T>(selector);
    if (!element) throw new Error(`HUD element ${selector} missing`);
    return element;
  };
  const toast = q<HTMLDivElement>('.toast');
  const stats = q<HTMLDListElement>('.net-stats');
  const name = q<HTMLDivElement>('.place-chip__name');
  const detail = q<HTMLDivElement>('.place-chip__detail');
  const legend = q<HTMLDivElement>('.jam-legend');
  q<HTMLButtonElement>('[data-action="menu"]').addEventListener('click', () => callbacks.onMenu());

  return {
    setStatus(message, kind = 'info') {
      toast.textContent = message;
      toast.dataset.kind = kind;
      toast.hidden = false;
      // Restart the entrance so repeated messages are noticed.
      toast.classList.remove('toast--in');
      void toast.offsetWidth;
      toast.classList.add('toast--in');
    },
    clearStatus() {
      toast.hidden = true;
    },
    setStats(items) {
      stats.innerHTML = items
        .map((item) => `<div class="net-stats__item"><dt>${item.label}</dt><dd>${item.value}</dd></div>`)
        .join('');
    },
    setSource(placeName, sourceDetail = '') {
      name.textContent = placeName;
      detail.textContent = sourceDetail;
      detail.hidden = sourceDetail.length === 0;
    },
    setJamLegend(visible) {
      legend.hidden = !visible;
    },
  };
}
