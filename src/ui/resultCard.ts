import type { TrafficMetrics } from '../types/graph';
import { icons } from './icons';

export interface ResultView {
  baseline: TrafficMetrics;
  test: TrafficMetrics;
  /** Null in the sandbox: no stars. */
  targets: [number, number, number] | null;
  starsBefore: number;
  starsAfter: number;
  /** Mood at the start is always 70. */
  mood: number | null;
  newGoals: string[];
  /** Null in the sandbox: everything is free. */
  budgetLeft: string | null;
}

export interface ResultCard {
  show(view: ResultView): void;
  hide(): void;
}

interface Row {
  label: string;
  start: string;
  now: string;
  /** Positive when the change is an improvement. */
  better: number;
}

const percent = (x: number): string => `${Math.round(x * 100)}%`;

/**
 * Before / after card shown when a test finishes: the start and the test side
 * by side, stars, and anything newly earned.
 */
export function createResultCard(root: HTMLElement, callbacks: { onShare(): void; onClose(): void }): ResultCard {
  root.insertAdjacentHTML(
    'beforeend',
    `<section class="result-card slab" hidden aria-live="polite" aria-label="Test result">
       <header class="result-card__head">
         <div class="result-card__scores">
           <span class="result-card__from" data-from></span>
           <span class="result-card__arrow" aria-hidden="true"></span>
           <span class="result-card__to" data-to></span>
         </div>
         <button type="button" class="icon-button" data-action="close" aria-label="Close">${icons.close}</button>
       </header>
       <p class="result-card__verdict" data-verdict></p>
       <div class="result-card__stars" data-stars></div>
       <table class="result-table">
         <thead><tr><th scope="col"></th><th scope="col">At start</th><th scope="col">Your test</th></tr></thead>
         <tbody data-rows></tbody>
       </table>
       <ul class="result-card__news" data-news></ul>
       <div class="result-card__actions">
         <button type="button" class="button" data-action="share">Share this fix</button>
         <button type="button" class="button button--primary" data-action="keep">Keep fixing</button>
       </div>
     </section>`,
  );
  const card = root.querySelector('.result-card') as HTMLElement;
  const q = <T extends HTMLElement>(s: string): T => card.querySelector(s) as T;
  q('[data-action="close"]').addEventListener('click', () => callbacks.onClose());
  q('[data-action="keep"]').addEventListener('click', () => callbacks.onClose());
  q('[data-action="share"]').addEventListener('click', () => callbacks.onShare());

  return {
    show(view) {
      const { baseline: b, test: t } = view;
      const delta = t.score - b.score;
      q('[data-from]').textContent = String(b.score);
      q('[data-to]').textContent = String(t.score);
      q('[data-to]').className = `result-card__to${delta > 0 ? ' up' : delta < 0 ? ' down' : ''}`;
      const earned = view.starsAfter > view.starsBefore;
      q('[data-verdict]').textContent =
        view.starsAfter === 3 && earned
          ? 'Three stars. This town is fixed.'
          : earned
            ? `Star ${view.starsAfter} earned.`
            : delta > 0
              ? `Traffic flows ${delta} point${delta === 1 ? '' : 's'} better than at the start.`
              : delta < 0
                ? 'Worse than at the start. Undo (Ctrl+Z) and try another fix.'
                : 'No change from the start yet.';
      q('[data-stars]').hidden = view.targets === null;
      q('[data-stars]').innerHTML = (view.targets ?? [])
        .map((target, i) => {
          const lit = i < view.starsAfter;
          const fresh = lit && i >= view.starsBefore;
          return `<span class="result-star${lit ? ' result-star--lit' : ''}${fresh ? ' result-star--new' : ''}" style="--delay:${(i - view.starsBefore) * 180}ms">${icons.star}<small>${target}</small></span>`;
        })
        .join('');
      const rows: Row[] = [
        { label: 'Traffic flow', start: String(b.score), now: String(t.score), better: t.score - b.score },
        { label: 'Late per trip', start: `${Math.round(b.avgDelayS)} s`, now: `${Math.round(t.avgDelayS)} s`, better: b.avgDelayS - t.avgDelayS },
        { label: 'Time stopped', start: percent(b.stoppedShare), now: percent(t.stoppedShare), better: b.stoppedShare - t.stoppedShare },
        { label: 'Drivers gave up', start: String(b.abandonedTrips), now: String(t.abandonedTrips), better: b.abandonedTrips - t.abandonedTrips },
      ];
      if (t.jaywalkShare !== undefined && b.jaywalkShare !== undefined) {
        const share = (x: number): string => `${Math.round(x * 100)}%`;
        rows.push({ label: 'Crossed away from a crossing', start: share(b.jaywalkShare), now: share(t.jaywalkShare), better: b.jaywalkShare - t.jaywalkShare });
        rows.push({ label: 'Pedestrians waited', start: `${Math.round(b.pedAvgWaitS ?? 0)} s`, now: `${Math.round(t.pedAvgWaitS ?? 0)} s`, better: (b.pedAvgWaitS ?? 0) - (t.pedAvgWaitS ?? 0) });
      }
      if (view.mood !== null) rows.push({ label: 'Residents', start: '70', now: String(view.mood), better: view.mood - 70 });
      q('[data-rows]').innerHTML = rows
        .map(
          (r) =>
            `<tr><th scope="row">${r.label}</th><td>${r.start}</td><td class="${Math.abs(r.better) < 1e-6 ? '' : r.better > 0 ? 'up' : 'down'}">${r.now}</td></tr>`,
        )
        .join('');
      const news = [...view.newGoals.map((g) => `Bonus goal: ${g}`), view.budgetLeft === null ? 'Sandbox: everything is free' : `Budget: ${view.budgetLeft} left`];
      q('[data-news]').innerHTML = news.map((n) => `<li>${n}</li>`).join('');
      card.classList.toggle('result-card--celebrate', earned);
      card.hidden = false;
      // Restart the entrance animation each time.
      card.style.animation = 'none';
      void card.offsetWidth;
      card.style.animation = '';
    },
    hide() {
      card.hidden = true;
    },
  };
}
