import type { TrafficMetrics } from '../types/graph';
import { icons } from './icons';

export const SPEEDS = [0, 1, 4, 16] as const;

export interface ScorePanelCallbacks {
  onSpeed(speed: number): void;
  onTest(): void;
  onToggleJamMap(visible: boolean): void;
}

export interface GoalView {
  label: string;
  hint: string;
  done: boolean;
}

export interface ProgressView {
  /** Sandbox games: no stars, goals or budget to show. */
  sandbox: boolean;
  /** Scores for one, two and three stars; null until the start is measured. */
  targets: [number, number, number] | null;
  stars: number;
  goals: GoalView[];
  /** Resident mood from the latest test (70 at the start), or null before any test. */
  mood: number | null;
  budgetLeft: string;
  /** 0-1 of the budget still available. */
  budgetShare: number;
}

export interface ScorePanel {
  setProgress(view: ProgressView): void;
  setClock(simSeconds: number): void;
  setSpeed(speed: number): void;
  setLive(metrics: TrafficMetrics | null): void;
  /** Starting score, or progress (0-1) while it is being measured. */
  setBaseline(baseline: TrafficMetrics | null, measuring?: number): void;
  /** Latest test result, or progress (0-1) while a test runs. */
  setTest(result: TrafficMetrics | null, baseline: TrafficMetrics | null, testing?: number): void;
  setJamMap(visible: boolean): void;
  /** Fold the panel down to the clock, speed and Test button, or open it again (H). */
  toggleCollapsed(): void;
}

/** Where the player put the panel and whether it is folded (a per-browser convenience). */
const LAYOUT_KEY = 'trafficfixer.scorePanel';
interface PanelLayout {
  x?: number;
  y?: number;
  collapsed?: boolean;
}

function readLayout(): PanelLayout {
  try {
    return JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as PanelLayout;
  } catch {
    return {};
  }
}

function writeLayout(layout: PanelLayout): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // Storage blocked: the layout lasts for this visit only.
  }
}

const CLOCK_START_S = 7 * 3600; // the day starts at 07:00
/** The gauge is a lane line: one dash per 5 points. */
const DASHES = 20;

function formatClock(simSeconds: number): string {
  const t = Math.floor(CLOCK_START_S + simSeconds) % 86_400;
  return `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}`;
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

export function createScorePanel(root: HTMLElement, callbacks: ScorePanelCallbacks): ScorePanel {
  root.insertAdjacentHTML(
    'beforeend',
    `<section class="score-panel slab" aria-label="Traffic flow">
       <div class="score-panel__top" title="Drag to move this panel. Double-click to put it back.">
         <div class="score-clock" aria-label="Time of day">07:00</div>
         <span class="score-mini" aria-hidden="true"><span data-live-mini>–</span><small>flow</small></span>
         <div class="speed-switch" role="group" aria-label="Simulation speed">
           ${SPEEDS.map(
             (s) =>
               `<button type="button" data-speed="${s}" title="${s === 0 ? 'Pause (Space)' : `${s}× speed`}" aria-label="${s === 0 ? 'Pause' : `${s} times speed`}">${s === 0 ? icons.pause : `${s}×`}</button>`,
           ).join('')}
         </div>
         <button type="button" class="icon-button score-panel__fold" data-action="fold" aria-expanded="true" aria-label="Fold the panel (H)" title="Fold the panel (H)">${icons.collapse}</button>
       </div>
       <div class="score-panel__flow" title="Traffic flow over the last 5 minutes. 100 would mean every trip is as fast as on empty roads; drivers who give up in jams pull it down.">
         <div class="flow-number"><span data-live>–</span></div>
         <div class="flow-gauge">
           <div class="lane-line" aria-hidden="true">
             ${Array.from({ length: DASHES }, () => '<i></i>').join('')}
             <b class="lane-line__mark lane-line__mark--start" hidden></b>
             <b class="lane-line__mark lane-line__mark--test" hidden></b>
           </div>
           <div class="flow-caption">Flow now, out of 100</div>
         </div>
       </div>
       <div class="score-panel__compare">
         <div class="compare" title="Measured once when this game started, with the same cars and trips that tests use.">
           <span class="compare__label">At start</span><span class="compare__value" data-baseline>–</span>
         </div>
         <div class="compare" title="Your roads, measured the same way as the starting score.">
           <span class="compare__label" data-test-label>Your test</span><span class="compare__value" data-test>–</span>
         </div>
       </div>
       <div class="score-panel__progress">
         <div class="stars" data-stars role="img" aria-label="No stars yet">
           ${[0, 1, 2].map((i) => `<span class="star" data-star="${i}">${icons.star}<small>–</small></span>`).join('')}
         </div>
         <div class="budget" title="Money left for changes. Undo gives it back.">
           <span class="budget__label">Budget</span>
           <span class="budget__value" data-budget>–</span>
           <span class="budget__bar" aria-hidden="true"><i data-budget-bar></i></span>
         </div>
       </div>
       <details class="goals">
         <summary><span>Bonus goals</span><span class="goals__count" data-goal-count>0 of 4</span><span class="goals__mood" data-mood hidden></span></summary>
         <ul class="goals__list" data-goal-list></ul>
       </details>
       <div class="score-panel__actions">
         <button type="button" class="button button--primary score-test" data-action="test">${icons.flag}<span>Test my changes</span></button>
         <button type="button" class="icon-button icon-button--toggle" data-action="jam" aria-pressed="true" aria-label="Jam map (J)" title="Jam map (J)">${icons.signal}</button>
       </div>
       <p class="score-detail" aria-live="polite"></p>
     </section>`,
  );
  const panel = root.querySelector('.score-panel') as HTMLElement;
  const q = <T extends HTMLElement>(selector: string): T => panel.querySelector(selector) as T;
  const clock = q<HTMLDivElement>('.score-clock');
  const live = q<HTMLSpanElement>('[data-live]');
  const liveMini = q<HTMLSpanElement>('[data-live-mini]');
  const foldButton = q<HTMLButtonElement>('[data-action="fold"]');

  // ---- moving and folding
  let layout = readLayout();
  const setCollapsed = (collapsed: boolean): void => {
    panel.classList.toggle('score-panel--collapsed', collapsed);
    foldButton.innerHTML = collapsed ? icons.expand : icons.collapse;
    foldButton.setAttribute('aria-expanded', String(!collapsed));
    foldButton.setAttribute('aria-label', collapsed ? 'Open the panel (H)' : 'Fold the panel (H)');
    foldButton.title = collapsed ? 'Open the panel (H)' : 'Fold the panel (H)';
    layout = { ...layout, collapsed };
    writeLayout(layout);
    keepOnScreen();
  };
  /** Put the panel at (x, y) px, kept fully inside the window; undefined puts it back at the top centre. */
  const place = (x?: number, y?: number): void => {
    if (x === undefined || y === undefined) {
      panel.style.left = '';
      panel.style.top = '';
      panel.classList.remove('score-panel--moved');
      return;
    }
    const maxX = Math.max(0, window.innerWidth - panel.offsetWidth);
    const maxY = Math.max(0, window.innerHeight - panel.offsetHeight);
    panel.classList.add('score-panel--moved');
    panel.style.left = `${Math.round(Math.min(maxX, Math.max(0, x)))}px`;
    panel.style.top = `${Math.round(Math.min(maxY, Math.max(0, y)))}px`;
  };
  const keepOnScreen = (): void => {
    if (layout.x !== undefined) place(layout.x, layout.y);
  };
  foldButton.addEventListener('click', () => setCollapsed(!panel.classList.contains('score-panel--collapsed')));

  const handle = q<HTMLElement>('.score-panel__top');
  let drag: { dx: number; dy: number; id: number } | null = null;
  handle.addEventListener('pointerdown', (event) => {
    if ((event.target as HTMLElement).closest('button') || event.button !== 0) return;
    const rect = panel.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, id: event.pointerId };
    handle.setPointerCapture(event.pointerId);
    panel.classList.add('score-panel--dragging');
    event.preventDefault();
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    place(event.clientX - drag.dx, event.clientY - drag.dy);
  });
  const endDrag = (event: PointerEvent): void => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    panel.classList.remove('score-panel--dragging');
    if (panel.classList.contains('score-panel--moved')) {
      layout = { ...layout, x: panel.offsetLeft, y: panel.offsetTop };
      writeLayout(layout);
    }
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('dblclick', (event) => {
    if ((event.target as HTMLElement).closest('button')) return;
    layout = { collapsed: layout.collapsed };
    writeLayout(layout);
    place();
  });
  window.addEventListener('resize', keepOnScreen);
  if (layout.collapsed) setCollapsed(true);
  requestAnimationFrame(keepOnScreen);
  const dashes = Array.from(panel.querySelectorAll<HTMLElement>('.lane-line i'));
  const startMark = q<HTMLElement>('.lane-line__mark--start');
  const testMark = q<HTMLElement>('.lane-line__mark--test');
  const baselineEl = q<HTMLSpanElement>('[data-baseline]');
  const testEl = q<HTMLSpanElement>('[data-test]');
  const testLabel = q<HTMLSpanElement>('[data-test-label]');
  const testButton = q<HTMLButtonElement>('[data-action="test"]');
  const testButtonText = testButton.querySelector('span') as HTMLSpanElement;
  const jamButton = q<HTMLButtonElement>('[data-action="jam"]');
  const detail = q<HTMLParagraphElement>('.score-detail');
  const starsEl = q<HTMLElement>('[data-stars]');
  const starEls = Array.from(panel.querySelectorAll<HTMLElement>('[data-star]'));
  const budgetEl = q<HTMLElement>('[data-budget]');
  const budgetBar = q<HTMLElement>('[data-budget-bar]');
  const goalCount = q<HTMLElement>('[data-goal-count]');
  const goalList = q<HTMLUListElement>('[data-goal-list]');
  const moodEl = q<HTMLElement>('[data-mood]');
  let shownStars = 0;
  let baselineReady = false;
  let testing = false;

  panel.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((button) => {
    button.addEventListener('click', () => callbacks.onSpeed(Number(button.dataset.speed)));
  });
  testButton.addEventListener('click', () => callbacks.onTest());
  jamButton.addEventListener('click', () => callbacks.onToggleJamMap(jamButton.getAttribute('aria-pressed') !== 'true'));

  const refreshTestButton = (): void => {
    testButton.disabled = !baselineReady || testing;
  };
  const placeMark = (mark: HTMLElement, score: number | null): void => {
    mark.hidden = score === null;
    if (score !== null) mark.style.left = `${Math.min(100, Math.max(0, score))}%`;
  };

  return {
    setProgress(view) {
      starsEl.hidden = view.sandbox;
      (panel.querySelector('.goals') as HTMLElement).hidden = view.sandbox;
      budgetBar.parentElement!.hidden = view.sandbox;
      (panel.querySelector('.budget__label') as HTMLElement).textContent = view.sandbox ? 'Sandbox' : 'Budget';
      starEls.forEach((el, i) => {
        const lit = i < view.stars;
        el.classList.toggle('star--lit', lit);
        // A star just earned gets a short pop.
        el.classList.toggle('star--new', lit && i >= shownStars);
        (el.querySelector('small') as HTMLElement).textContent = view.targets ? String(view.targets[i]) : '–';
      });
      shownStars = view.stars;
      starsEl.setAttribute(
        'aria-label',
        view.targets
          ? `${view.stars} of 3 stars. Stars at ${view.targets.join(', ')}.`
          : 'Stars are set once the starting traffic is measured.',
      );
      starsEl.title = view.targets
        ? `Reach a test score of ${view.targets[0]}, ${view.targets[1]} and ${view.targets[2]} for one, two and three stars.`
        : 'Measuring the starting traffic…';
      budgetEl.textContent = view.budgetLeft;
      budgetBar.style.width = `${Math.max(0, Math.min(1, view.budgetShare)) * 100}%`;
      budgetBar.classList.toggle('low', view.budgetShare < 0.15);
      const done = view.goals.filter((g) => g.done).length;
      goalCount.textContent = `${done} of ${view.goals.length}`;
      goalList.innerHTML = view.goals
        .map((g) => `<li class="goal${g.done ? ' goal--done' : ''}"><span class="goal__check" aria-hidden="true"></span><span><b>${g.label}</b><br />${g.hint}</span></li>`)
        .join('');
      moodEl.hidden = view.mood === null;
      if (view.mood !== null) {
        moodEl.textContent = `Residents ${view.mood}`;
        moodEl.className = `goals__mood${view.mood > 72 ? ' goals__mood--up' : view.mood < 68 ? ' goals__mood--down' : ''}`;
        moodEl.title = 'How residents feel after your last test (70 at the start). They like quiet side streets and short trips.';
      }
    },
    setClock(simSeconds) {
      clock.textContent = formatClock(simSeconds);
    },
    toggleCollapsed() {
      setCollapsed(!panel.classList.contains('score-panel--collapsed'));
    },
    setSpeed(speed) {
      panel.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((button) => {
        button.setAttribute('aria-pressed', String(Number(button.dataset.speed) === speed));
      });
      panel.classList.toggle('score-panel--paused', speed === 0);
    },
    setLive(metrics) {
      const has = metrics !== null && metrics.completedTrips > 0;
      live.textContent = has ? String(metrics.score) : '–';
      liveMini.textContent = live.textContent;
      const lit = has ? Math.round((metrics.score / 100) * DASHES) : 0;
      dashes.forEach((dash, i) => dash.classList.toggle('lit', i < lit));
      if (has) {
        const gaveUp = metrics.abandonedTrips
          ? ` ${metrics.abandonedTrips} driver${metrics.abandonedTrips > 1 ? 's' : ''} gave up in jams.`
          : '';
        detail.textContent =
          `${metrics.completedTrips} trips in the last 5 minutes, ${Math.round(metrics.avgDelayS)} s late on average, ` +
          `stopped ${percent(metrics.stoppedShare)} of the time.${gaveUp}`;
      } else {
        detail.textContent = 'Cars are setting off…';
      }
    },
    setBaseline(baseline, measuring) {
      baselineReady = baseline !== null;
      baselineEl.textContent = baseline ? String(baseline.score) : measuring !== undefined ? percent(measuring) : '–';
      baselineEl.classList.toggle('compare__value--busy', measuring !== undefined);
      placeMark(startMark, baseline ? baseline.score : null);
      refreshTestButton();
    },
    setTest(result, baseline, progress) {
      testing = progress !== undefined;
      testEl.className = 'compare__value';
      if (testing) {
        testEl.textContent = percent(progress as number);
        testEl.classList.add('compare__value--busy');
        testLabel.textContent = 'Testing';
        placeMark(testMark, null);
      } else if (result) {
        const delta = baseline ? result.score - baseline.score : 0;
        testEl.textContent = String(result.score);
        testEl.classList.toggle('compare__value--up', delta > 0);
        testEl.classList.toggle('compare__value--down', delta < 0);
        testLabel.textContent = baseline ? `Your test, ${delta === 0 ? 'same' : `${delta > 0 ? '+' : ''}${delta}`}` : 'Your test';
        placeMark(testMark, result.score);
      } else {
        testEl.textContent = '–';
        testLabel.textContent = 'Your test';
        placeMark(testMark, null);
      }
      testButtonText.textContent = testing ? 'Testing…' : 'Test my changes';
      refreshTestButton();
    },
    setJamMap(visible) {
      jamButton.setAttribute('aria-pressed', String(visible));
    },
  };
}
