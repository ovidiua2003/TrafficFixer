/**
 * Small inline SVG icon set (24 x 24 grid, 1.75 stroke, currentColor).
 * Inline so the game needs no icon font or extra requests.
 */

const svg = (body: string): string =>
  `<svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export const icons = {
  /** Open hand: move the camera. */
  move: svg(
    '<path d="M8 11V5.5a1.5 1.5 0 0 1 3 0V10"/><path d="M11 9.5v-5a1.5 1.5 0 0 1 3 0V10"/><path d="M14 9.5V6a1.5 1.5 0 0 1 3 0v6.5"/><path d="M8 11.5 6.6 10a1.6 1.6 0 0 0-2.4 2.1l3.3 4.6A6 6 0 0 0 12.4 19H13a5 5 0 0 0 5-5v-1.5"/>',
  ),
  /** Road with a dashed centre line, seen in perspective. */
  road: svg('<path d="M7 21 10 3"/><path d="M17 21 14 3"/><path d="M12 19v-2.5"/><path d="M12 13v-2"/><path d="M12 7.5V6"/>'),
  /** Pointer selecting a segment. */
  edit: svg('<path d="m5 4 5.5 15 2.2-6.3L19 10.5 5 4Z"/><path d="m13 13 5 5"/>'),
  undo: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  menu: svg('<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/>'),
  pause: svg('<path d="M9 5v14"/><path d="M15 5v14"/>'),
  play: svg('<path d="M7 4.5v15l12-7.5-12-7.5Z"/>'),
  close: svg('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>'),
  /** Chevrons for folding a panel up and opening it again. */
  collapse: svg('<path d="m6 15 6-6 6 6"/>'),
  expand: svg('<path d="m6 9 6 6 6-6"/>'),
  /** Three-lamp traffic light, used for the jam map toggle. */
  signal: svg('<rect x="8" y="2.5" width="8" height="19" rx="3"/><circle cx="12" cy="7" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="17" r="1.6"/>'),
  /** Chequered flag: run a test. */
  flag: svg('<path d="M5 21V4"/><path d="M5 4h12l-2 4 2 4H5"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>'),
  locate: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2v3"/><path d="M12 19v3"/><path d="M2 12h3"/><path d="M19 12h3"/><circle cx="12" cy="12" r="7"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V4.5h6V7"/><path d="M6.5 7l1 13h9l1-13"/>'),
  oneWayForward: svg('<path d="M4 12h15"/><path d="m14 7 5 5-5 5"/>'),
  oneWayBackward: svg('<path d="M20 12H5"/><path d="m10 7-5 5 5 5"/>'),
  twoWay: svg('<path d="M4 8.5h15"/><path d="m16 5.5 3 3-3 3"/><path d="M20 15.5H5"/><path d="m8 12.5-3 3 3 3"/>'),
  /** Priority road sign: a diamond. */
  priority: svg('<path d="M12 2.5 21.5 12 12 21.5 2.5 12Z"/><path d="M12 7 17 12 12 17 7 12Z"/>'),
  /** Stop sign: an octagon. */
  stop: svg('<path d="M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3Z"/><path d="M8 12h8"/>'),
  star: svg('<path d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-2.9-5.4 2.9 1.1-6-4.5-4.2 6.1-.8Z"/>'),
  /** Roundabout: a ring with three entry arrows. */
  roundabout: svg('<circle cx="12" cy="12" r="4.5"/><path d="M12 2.5v5"/><path d="M21.5 12h-5"/><path d="M12 21.5v-5"/><path d="M2.5 12h5"/><path d="m14.6 6.8 1.9-.4-.4-1.9"/>'),
  /** Two lanes: a road with a dashed centre line. */
  lanes: svg('<path d="M5 21 7 3"/><path d="M19 21 17 3"/><path d="M12 19v-2.5"/><path d="M12 13v-2"/><path d="M12 7.5V6"/>'),
  junction: svg('<path d="M12 3v18"/><path d="M3 12h18"/><circle cx="12" cy="12" r="3.5"/>'),
} as const;

export type IconName = keyof typeof icons;
