import type { TownLife } from '../types/graph';
import { DIFFICULTIES, DIFFICULTY_ORDER, type Difficulty } from '../game/rules';
import { currentPosition, reverseGeocode, searchPlaces, type Place } from '../services/geocoding';
import type { GameLocation, SaveSummary } from '../services/saveGame';
import { VEHICLE_COUNT_OPTIONS, type Settings } from '../services/settings';
import { createAreaPicker, type AreaPicker } from './areaPicker';
import { icons } from './icons';

export interface MenuCallbacks {
  onNewGame(location: GameLocation, difficulty: Difficulty, life: TownLife): void;
  onContinue(): void;
  onSettingsChange(settings: Settings): void;
  onResume(): void;
  onSaveAndQuit(): void;
  onDaily(): void;
  onShare(): void;
  onTutorial(): void;
}

/** What the start screen shows about today's challenge and achievements. */
export interface MenuInfo {
  daily(): { town: string; detail: string };
  achievements(): { label: string; hint: string; unlocked: boolean }[];
}

export interface Menu {
  showMain(save: SaveSummary | null): void;
  showPause(): void;
  showShare(link: string, copied: boolean): void;
  showLoading(message: string, fraction?: number): void;
  showError(message: string, retry?: () => void): void;
  hide(): void;
  readonly isOpen: boolean;
}

export const AREA_SIZES_M = [1000, 1500, 2000] as const;
const DEFAULT_AREA_M = 1500;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function timeAgo(timestamp: number): string {
  const minutes = Math.round((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function createMenu(root: HTMLElement, getSettings: () => Settings, info: MenuInfo, callbacks: MenuCallbacks): Menu {
  const layer = document.createElement('div');
  layer.className = 'menu-layer';
  layer.hidden = true;
  root.appendChild(layer);

  let picker: AreaPicker | null = null;
  let backFromSettings: () => void = () => undefined;
  let lastSave: SaveSummary | null = null;

  function open(html: string, variant: 'default' | 'wide' | 'title' = 'default'): HTMLElement {
    picker?.destroy();
    picker = null;
    layer.dataset.variant = variant;
    layer.innerHTML = `<div class="menu-card slab menu-card--${variant}" role="dialog" aria-modal="true">${html}</div>`;
    layer.hidden = false;
    root.classList.add('in-menu');
    const card = layer.firstElementChild as HTMLElement;
    card.querySelector<HTMLElement>('[autofocus], button')?.focus();
    return card;
  }

  function on(card: HTMLElement, selector: string, handler: () => void): void {
    card.querySelector(selector)?.addEventListener('click', handler);
  }

  // ------------------------------------------------------------ main

  function showMain(save: SaveSummary | null): void {
    lastSave = save;
    const daily = info.daily();
    const achievements = info.achievements();
    const unlocked = achievements.filter((a) => a.unlocked).length;
    const card = open(`
      <h1 class="menu-title">TrafficFixer</h1>
      <div class="lane-line lane-line--title" aria-hidden="true">${'<i class="lit"></i>'.repeat(7)}</div>
      <p class="menu-subtitle">Your town's real streets and real queues. Fix the traffic with what's already built.</p>
      <div class="buttons">
        ${
          save
            ? `<button type="button" class="button button--primary button--menu" data-action="continue">
                 <span>Continue</span><span class="button__detail">${escapeHtml(save.locationName)}, saved ${timeAgo(save.savedAt)}</span>
               </button>`
            : ''
        }
        <button type="button" class="button button--menu ${save ? '' : 'button--primary'}" data-action="new"><span>New game</span></button>
        <button type="button" class="button button--menu" data-action="daily">
          <span>Daily challenge</span><span class="button__detail">${escapeHtml(daily.town)}${daily.detail ? `, ${escapeHtml(daily.detail)}` : ''}</span>
        </button>
        <div class="button-row">
          <button type="button" class="button button--menu" data-action="achievements"><span>Achievements</span><span class="button__detail">${unlocked} of ${achievements.length}</span></button>
          <button type="button" class="button button--menu" data-action="settings"><span>Settings</span></button>
        </div>
        <button type="button" class="button button--menu button--quiet" data-action="exit"><span>Exit</span></button>
      </div>`, 'title');
    on(card, '[data-action="continue"]', () => callbacks.onContinue());
    on(card, '[data-action="new"]', () => showNewGame());
    on(card, '[data-action="settings"]', () => showSettings(() => showMain(lastSave)));
    on(card, '[data-action="daily"]', () => callbacks.onDaily());
    on(card, '[data-action="achievements"]', () => showAchievements());
    on(card, '[data-action="exit"]', () => showExit());
  }

  function showAchievements(): void {
    const list = info.achievements();
    const card = open(`
      <h2 class="menu-heading">Achievements</h2>
      <ul class="achievements">
        ${list
          .map(
            (a) =>
              `<li class="achievement${a.unlocked ? ' achievement--unlocked' : ''}"><span class="achievement__badge" aria-hidden="true">${icons.star}</span><span><b>${escapeHtml(a.label)}</b><br />${escapeHtml(a.hint)}</span><span class="visually-hidden">${a.unlocked ? 'Unlocked' : 'Locked'}</span></li>`,
          )
          .join('')}
      </ul>
      <div class="menu-actions"><button type="button" class="button button--primary" data-action="back">Back</button></div>`);
    on(card, '[data-action="back"]', () => showMain(lastSave));
  }

  function showShare(link: string, copied: boolean): void {
    const card = open(`
      <h2 class="menu-heading">Share your fix</h2>
      <p class="menu-text">${
        copied ? 'The link is copied. ' : ''
      }Anyone who opens it gets the same town with your changes, and can test them or try to beat your score.</p>
      <div class="share-link">
        <input type="text" readonly value="${escapeHtml(link)}" aria-label="Share link" />
        <button type="button" class="button" data-action="copy">Copy</button>
      </div>
      <div class="menu-actions"><button type="button" class="button button--primary" data-action="resume">Back to the game</button></div>`);
    const input = card.querySelector('input') as HTMLInputElement;
    input.addEventListener('focus', () => input.select());
    on(card, '[data-action="copy"]', () => {
      input.select();
      void navigator.clipboard?.writeText(link).then(
        () => ((card.querySelector('[data-action="copy"]') as HTMLButtonElement).textContent = 'Copied'),
        () => document.execCommand('copy'),
      );
    });
    on(card, '[data-action="resume"]', () => callbacks.onResume());
  }

  // ------------------------------------------------------------ new game

  function showNewGame(): void {
    let sizeM: number = DEFAULT_AREA_M;
    let difficulty: Difficulty = getSettings().difficulty;
    const life: TownLife = { ...getSettings().life };
    let chosen: Place | null = null;

    const card = open(
      `
      <h2 class="menu-heading">Where do you want to fix traffic?</h2>
      <div class="newgame">
        <div class="newgame__search">
          <form class="place-search" role="search">
            <span class="place-search__icon">${icons.search}</span>
            <input type="search" name="q" placeholder="Town, neighbourhood or street" autocomplete="off" autofocus aria-label="Place" />
            <button type="submit" class="button button--primary">Search</button>
          </form>
          <button type="button" class="link-button" data-action="locate">${icons.locate}<span>Use my location</span></button>
          <div class="place-message" aria-live="polite"></div>
          <ul class="place-results"></ul>
        </div>
        <div class="newgame__map">
          <div class="area-empty">Search for a place, then drag the map to frame the streets you want to fix.</div>
          <div class="area-section" hidden>
            <div class="area-header">
              <div><strong class="area-name"></strong><div class="area-hint">Drag the map to move the play area.</div></div>
              <div class="segmented" role="group" aria-label="Area size">
                ${AREA_SIZES_M.map((m) => `<button type="button" data-size="${m}">${m / 1000} km</button>`).join('')}
              </div>
            </div>
            <div class="area-picker"></div>
          </div>
        </div>
      </div>
      <div class="newgame__footer">
        <div class="difficulty">
          <div class="segmented" role="group" aria-label="Difficulty">
            ${DIFFICULTY_ORDER.map((d) => `<button type="button" data-difficulty="${d}" aria-pressed="${d === difficulty}">${DIFFICULTIES[d].label}</button>`).join('')}
          </div>
          <p class="difficulty__help" data-difficulty-help>${DIFFICULTIES[difficulty].help}</p>
        </div>
        <div class="difficulty town-life">
          <div class="segmented" role="group" aria-label="Town life">
            <button type="button" data-life="parking" aria-pressed="${Boolean(life.parking)}">Parked cars</button>
            <button type="button" data-life="pedestrians" aria-pressed="${Boolean(life.pedestrians)}">Pedestrians</button>
          </div>
          <p class="difficulty__help">Optional. Cars parked on side streets hold traffic up as they pull in and out. People cross the roads, at crossings if there is one nearby.</p>
        </div>
        <div class="menu-actions">
          <button type="button" class="button button--quiet" data-action="back">Back</button>
          <button type="button" class="button button--primary" data-action="start" disabled>Start game</button>
        </div>
      </div>`,
      'wide',
    );
    card.querySelectorAll<HTMLButtonElement>('[data-difficulty]').forEach((button) => {
      button.addEventListener('click', () => {
        difficulty = button.dataset.difficulty as Difficulty;
        card.querySelectorAll<HTMLButtonElement>('[data-difficulty]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
        (card.querySelector('[data-difficulty-help]') as HTMLElement).textContent = DIFFICULTIES[difficulty].help;
      });
    });

    card.querySelectorAll<HTMLButtonElement>('[data-life]').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.life as keyof TownLife;
        life[key] = !life[key];
        button.setAttribute('aria-pressed', String(life[key]));
      });
    });

    const form = card.querySelector('form') as HTMLFormElement;
    const input = form.querySelector('input') as HTMLInputElement;
    const message = card.querySelector('.place-message') as HTMLElement;
    const results = card.querySelector('.place-results') as HTMLUListElement;
    const area = card.querySelector('.area-section') as HTMLElement;
    const areaName = card.querySelector('.area-name') as HTMLElement;
    const startButton = card.querySelector('[data-action="start"]') as HTMLButtonElement;

    const markSize = (): void => {
      card.querySelectorAll<HTMLButtonElement>('[data-size]').forEach((button) => {
        button.setAttribute('aria-pressed', String(Number(button.dataset.size) === sizeM));
      });
    };
    markSize();

    const choose = (place: Place): void => {
      chosen = place;
      areaName.textContent = place.detail ? `${place.name}, ${place.detail}` : place.name;
      area.hidden = false;
      (card.querySelector('.area-empty') as HTMLElement).hidden = true;
      results.innerHTML = '';
      message.textContent = '';
      startButton.disabled = false;
      if (!picker) picker = createAreaPicker(card.querySelector('.area-picker') as HTMLElement, sizeM);
      picker.setCenter(place.lat, place.lon);
    };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const query = input.value.trim();
      if (query.length < 2) {
        message.textContent = 'Type at least two letters.';
        return;
      }
      message.textContent = 'Searching…';
      results.innerHTML = '';
      try {
        const places = await searchPlaces(query);
        message.textContent = places.length ? '' : `No places found for “${query}”.`;
        results.innerHTML = places
          .map(
            (place, i) =>
              `<li><button type="button" class="place-result" data-index="${i}">
                 <span class="place-result__name">${escapeHtml(place.name)}</span>
                 <span class="place-result__detail">${escapeHtml(place.detail)}</span>
               </button></li>`,
          )
          .join('');
        results.querySelectorAll<HTMLButtonElement>('button[data-index]').forEach((button) => {
          button.addEventListener('click', () => choose(places[Number(button.dataset.index)]));
        });
      } catch (error) {
        console.warn('Place search failed', error);
        message.textContent = 'The search could not reach the place finder. Check your internet connection and try again.';
      }
    });

    on(card, '[data-action="locate"]', async () => {
      message.textContent = 'Finding your location…';
      try {
        const { lat, lon } = await currentPosition();
        const name = (await reverseGeocode(lat, lon)) ?? 'My location';
        choose({ name, detail: '', lat, lon });
      } catch (error) {
        message.textContent = `${error instanceof Error ? error.message : 'Could not get your location.'} Search for your town by name instead.`;
      }
    });

    card.querySelectorAll<HTMLButtonElement>('[data-size]').forEach((button) => {
      button.addEventListener('click', () => {
        sizeM = Number(button.dataset.size);
        markSize();
        picker?.setSize(sizeM);
      });
    });

    on(card, '[data-action="back"]', () => showMain(lastSave));
    on(card, '[data-action="start"]', () => {
      if (!chosen || !picker) return;
      const selection = picker.selection();
      callbacks.onNewGame({ name: chosen.name, lat: selection.lat, lon: selection.lon, sizeM: selection.sizeM }, difficulty, { ...life });
    });
  }

  // ------------------------------------------------------------ settings

  function showSettings(back: () => void): void {
    backFromSettings = back;
    const settings = getSettings();
    const group = (name: string, label: string, options: { value: string; label: string }[], current: string): string => `
      <div class="settings-row">
        <div class="settings-label">${label}</div>
        <div class="segmented" role="group" aria-label="${label}">
          ${options
            .map(
              (o) =>
                `<button type="button" data-setting="${name}" data-value="${o.value}" aria-pressed="${o.value === current}">${o.label}</button>`,
            )
            .join('')}
        </div>
      </div>`;

    const card = open(`
      <h2 class="menu-heading">Settings</h2>
      ${group(
        'vehicleCount',
        'Cars',
        VEHICLE_COUNT_OPTIONS.map((n) => ({ value: String(n), label: String(n) })),
        String(settings.vehicleCount),
      )}
      ${group('graphics', 'Graphics', [{ value: 'low', label: 'Fast' }, { value: 'high', label: 'Sharp' }], settings.graphics)}
      ${group('sound', 'Sound', [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }], settings.sound ? 'on' : 'off')}
      <div class="menu-actions"><button type="button" class="button button--primary" data-action="done">Done</button></div>`);

    card.querySelectorAll<HTMLButtonElement>('[data-setting]').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.setting as keyof Settings;
        const raw = button.dataset.value as string;
        const next: Settings = { ...getSettings() };
        if (key === 'vehicleCount') next.vehicleCount = Number(raw);
        if (key === 'graphics') next.graphics = raw === 'low' ? 'low' : 'high';
        if (key === 'sound') next.sound = raw === 'on';
        callbacks.onSettingsChange(next);
        card.querySelectorAll<HTMLButtonElement>(`[data-setting="${key}"]`).forEach((other) => {
          other.setAttribute('aria-pressed', String(other === button));
        });
      });
    });
    on(card, '[data-action="done"]', () => backFromSettings());
  }

  // ------------------------------------------------------------ pause, loading, exit, error

  function showPause(): void {
    const card = open(`
      <h2 class="menu-heading">Paused</h2>
      <div class="buttons">
        <button type="button" class="button button--primary" data-action="resume">Resume</button>
        <button type="button" class="button" data-action="share">Share my fix</button>
        <button type="button" class="button" data-action="tutorial">How to play</button>
        <button type="button" class="button" data-action="settings">Settings</button>
        <button type="button" class="button" data-action="quit">Save and quit to menu</button>
      </div>`);
    on(card, '[data-action="resume"]', () => callbacks.onResume());
    on(card, '[data-action="share"]', () => callbacks.onShare());
    on(card, '[data-action="tutorial"]', () => callbacks.onTutorial());
    on(card, '[data-action="settings"]', () => showSettings(showPause));
    on(card, '[data-action="quit"]', () => callbacks.onSaveAndQuit());
  }

  function showLoading(text: string, fraction?: number): void {
    const existing = layer.querySelector('.loading-card');
    if (!existing) {
      open(`
        <div class="loading-card">
          <h2 class="menu-heading">Building your town</h2>
          <div class="loading-text" aria-live="polite"></div>
          <div class="loading-bar"><div class="loading-bar__fill"></div></div>
        </div>`);
    }
    (layer.querySelector('.loading-text') as HTMLElement).textContent = text;
    const fill = layer.querySelector('.loading-bar__fill') as HTMLElement;
    fill.style.width = fraction === undefined ? '15%' : `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
    fill.classList.toggle('loading-bar__fill--busy', fraction === undefined);
  }

  function showError(text: string, retry?: () => void): void {
    const card = open(`
      <h2 class="menu-heading">Couldn't load that place</h2>
      <p class="menu-text">${escapeHtml(text)}</p>
      <div class="menu-actions">
        <button type="button" class="button" data-action="menu">Back to menu</button>
        ${retry ? '<button type="button" class="button button--primary" data-action="retry">Try again</button>' : ''}
      </div>`);
    on(card, '[data-action="menu"]', () => showMain(lastSave));
    if (retry) on(card, '[data-action="retry"]', retry);
  }

  function showExit(): void {
    // Browsers only let a script close tabs it opened itself; try, then explain.
    window.close();
    const card = open(`
      <h2 class="menu-heading">Thanks for playing</h2>
      <p class="menu-text">Your game is saved. You can close this tab now.</p>
      <div class="menu-actions"><button type="button" class="button" data-action="menu">Back to menu</button></div>`);
    on(card, '[data-action="menu"]', () => showMain(lastSave));
  }

  return {
    showMain,
    showPause,
    showShare,
    showLoading,
    showError,
    hide() {
      picker?.destroy();
      picker = null;
      layer.hidden = true;
      layer.innerHTML = '';
      root.classList.remove('in-menu');
    },
    get isOpen() {
      return !layer.hidden;
    },
  };
}
