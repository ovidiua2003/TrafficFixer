/**
 * First-game tutorial: a short run of coach tips pointing at the part of the
 * screen they talk about. Most steps wait for the player to actually do the
 * thing; the game reports what happened with notify().
 */

export type TutorialEvent = 'tool-edit' | 'junction-selected' | 'edit' | 'test-done';

interface Step {
  /** Element the tip points at; none = top centre of the map. */
  target?: string;
  title: string;
  text: string;
  /** Wait for this; without it the tip has a Next button. */
  waitFor?: TutorialEvent;
}

const STEPS: Step[] = [
  {
    target: '.score-panel',
    title: 'How well traffic flows',
    text: 'This number is the flow right now: 100 would mean every trip is as quick as on empty roads. Your job is to raise it by changing the streets the town already has.',
  },
  {
    target: '.jam-legend',
    title: 'Find the jams',
    text: 'Orange roads are slow and red ones are stopped. Watch for a minute: the worst jams usually build up at a few junctions.',
  },
  {
    title: 'Click a jammed junction',
    text: 'Click where roads meet and traffic is red. You can also click a road to make it one-way, change its speed limit or add a lane.',
    waitFor: 'junction-selected',
  },
  {
    target: '.junction-panel',
    title: 'Choose who goes first',
    text: 'Try a roundabout or traffic lights, or signs on one of the roads. Every change costs money from your budget; Undo (Ctrl+Z) gives it back.',
    waitFor: 'edit',
  },
  {
    target: '[data-action="test"]',
    title: 'Test your change',
    text: 'The game replays the same trips on your changed roads and compares the result with the start. It takes a few seconds.',
    waitFor: 'test-done',
  },
  {
    target: '.stars',
    title: 'Earn stars',
    text: 'Beat the scores under the stars to earn them. Your first star unlocks Build road. New roads are expensive, and knocking buildings down even more.',
  },
];

const DONE_KEY = 'trafficfixer.tutorialDone';

export function tutorialDone(): boolean {
  try {
    return localStorage.getItem(DONE_KEY) === '1';
  } catch {
    return false;
  }
}

function markDone(): void {
  try {
    localStorage.setItem(DONE_KEY, '1');
  } catch {
    // Not remembered: the tutorial may show again next time.
  }
}

export interface Tutorial {
  start(): void;
  notify(event: TutorialEvent): void;
  stop(): void;
  readonly active: boolean;
}

export function createTutorial(root: HTMLElement): Tutorial {
  const tip = document.createElement('aside');
  tip.className = 'coach slab';
  tip.hidden = true;
  tip.setAttribute('role', 'dialog');
  tip.setAttribute('aria-live', 'polite');
  root.appendChild(tip);
  let index = -1;
  let timer: number | undefined;

  const place = (): void => {
    const step = STEPS[index];
    if (!step) return;
    const target = step.target ? document.querySelector<HTMLElement>(step.target) : null;
    const visible = target && target.offsetParent !== null;
    const box = root.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    let left: number;
    let top: number;
    let arrow: 'up' | 'down' | 'none' = 'none';
    if (visible) {
      const r = target.getBoundingClientRect();
      left = r.left + r.width / 2 - width / 2;
      // Below the target when there is room, otherwise above it.
      if (r.bottom + 14 + height < box.bottom - 8) {
        top = r.bottom + 14;
        arrow = 'up';
      } else {
        top = r.top - 14 - height;
        arrow = 'down';
      }
      tip.style.setProperty('--arrow-x', `${Math.min(width - 24, Math.max(24, r.left + r.width / 2 - Math.max(8, Math.min(left, box.width - width - 8))))}px`);
    } else {
      // No target: low on the screen, above the tool dock, leaving the map clear to click.
      left = box.width / 2 - width / 2;
      top = box.height - height - 150;
    }
    tip.style.left = `${Math.max(8, Math.min(left, box.width - width - 8))}px`;
    tip.style.top = `${Math.max(8, top)}px`;
    tip.dataset.arrow = arrow;
  };

  const show = (i: number): void => {
    index = i;
    const step = STEPS[i];
    if (!step) {
      stop(true);
      return;
    }
    tip.innerHTML = `
      <div class="coach__count">${i + 1} of ${STEPS.length}</div>
      <h2 class="coach__title">${step.title}</h2>
      <p class="coach__text">${step.text}</p>
      <div class="coach__actions">
        <button type="button" class="button button--quiet" data-coach="skip">Skip tutorial</button>
        ${step.waitFor ? '' : `<button type="button" class="button button--primary" data-coach="next">${i === STEPS.length - 1 ? 'Done' : 'Next'}</button>`}
      </div>`;
    tip.hidden = false;
    tip.querySelector('[data-coach="skip"]')?.addEventListener('click', () => stop(true));
    tip.querySelector('[data-coach="next"]')?.addEventListener('click', () => show(index + 1));
    place();
  };

  const stop = (finished: boolean): void => {
    if (finished) markDone();
    index = -1;
    tip.hidden = true;
    window.clearInterval(timer);
    timer = undefined;
  };

  return {
    get active() {
      return index >= 0;
    },
    start() {
      show(0);
      // Panels open and close as the player works: keep the tip next to its target.
      window.clearInterval(timer);
      timer = window.setInterval(place, 250);
    },
    notify(event) {
      if (index < 0) return;
      // Doing a later step early skips ahead to the step after it.
      const at = STEPS.findIndex((s, i) => i >= index && s.waitFor === event);
      if (at >= 0) show(at + 1);
    },
    stop() {
      stop(false);
    },
  };
}
