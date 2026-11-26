/**
 * Traffic sign artwork (Vienna Convention / European style), as SVG strings.
 * Used in the junction panel and, rasterised, as signposts on the map.
 */
import type { SignCode, StreetSignCode } from '../game/signs';

const RED = '#c8202f';
const BLUE = '#1f5fbf';
const INK = '#1d1f23';

const frame = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">${body}</svg>`;

/** White disc with a red ring: the base of every prohibition sign. */
const prohibition = (inner: string, slash = true): string =>
  frame(
    `<circle cx="32" cy="32" r="29" fill="#fff" stroke="${RED}" stroke-width="7"/>${inner}` +
      (slash ? `<path d="M13 13 51 51" stroke="${RED}" stroke-width="6" stroke-linecap="round"/>` : ''),
  );

/** Blue disc: the base of every "must go this way" sign. */
const mandatory = (inner: string): string => frame(`<circle cx="32" cy="32" r="30" fill="${BLUE}"/><circle cx="32" cy="32" r="27.5" fill="none" stroke="#fff" stroke-width="2"/>${inner}`);

const whiteArrow = (d: string): string =>
  `<path d="${d}" fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>`;

const arrow = (d: string): string =>
  `<path d="${d}" fill="none" stroke="${INK}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`;

export const SIGN_SVG: Record<SignCode, string> = {
  gw: frame(
    `<path d="M5 9h54L32 57Z" fill="#fff" stroke="${RED}" stroke-width="6" stroke-linejoin="round"/>`,
  ),
  st: frame(
    `<path d="M20.5 3h23L61 20.5v23L43.5 61h-23L3 43.5v-23Z" fill="${RED}" stroke="#fff" stroke-width="3"/>` +
      `<text x="32" y="39.5" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="17" fill="#fff">STOP</text>`,
  ),
  nl: prohibition(arrow('M40 48V30a6 6 0 0 0-6-6H20') + arrow('M26 17l-7 7 7 7')),
  nr: prohibition(arrow('M24 48V30a6 6 0 0 1 6-6h14') + arrow('M38 17l7 7-7 7')),
  ns: prohibition(arrow('M32 50V16') + arrow('M24 24l8-8 8 8')),
  nu: prohibition(arrow('M40 50V28a8 8 0 0 0-16 0v16') + arrow('M18 38l6 7 6-7')),
  ne: frame(`<circle cx="32" cy="32" r="30" fill="${RED}"/><rect x="12" y="27" width="40" height="10" rx="2" fill="#fff"/>`),
  // Blue discs with white arrows: the way traffic must go.
  os: mandatory(whiteArrow('M32 52V14') + whiteArrow('M22 24l10-10 10 10')),
  or: mandatory(whiteArrow('M12 32h38') + whiteArrow('M40 22l10 10-10 10')),
  ra: mandatory(whiteArrow('M24 52V34a8 8 0 0 1 8-8h18') + whiteArrow('M41 17l9 9-9 9')),
  sr: mandatory(whiteArrow('M26 52V14') + whiteArrow('M17 23l9-9 9 9') + whiteArrow('M26 40a8 8 0 0 1 8-8h16') + whiteArrow('M42 24l8 8-8 8')),
};

/** Signs for a road section: parking rules and the pedestrian crossing sign. */
export const STREET_SIGN_SVG: Record<StreetSignCode, string> = {
  np: frame(`<circle cx="32" cy="32" r="28" fill="${BLUE}" stroke="${RED}" stroke-width="7"/><path d="M13 13 51 51" stroke="${RED}" stroke-width="7"/>`),
  nx: frame(
    `<circle cx="32" cy="32" r="28" fill="${BLUE}" stroke="${RED}" stroke-width="7"/><path d="M13 13 51 51M51 13 13 51" stroke="${RED}" stroke-width="7"/>`,
  ),
  pc: frame(
    `<rect x="3" y="3" width="58" height="58" rx="6" fill="${BLUE}"/><path d="M32 9 56 53H8Z" fill="#fff"/>` +
      `<circle cx="34" cy="23" r="3.6" fill="${INK}"/>` +
      `<path d="M33 28 29 38l5 4-1 8M29 38l-4 8M31 31l7 4M31 31l-6 3" fill="none" stroke="${INK}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="M14 51h36" stroke="${INK}" stroke-width="2" stroke-dasharray="4 3"/>`,
  ),
};

/** The sign as an image texture source (for map signposts). */
export function signImage(code: SignCode | StreetSignCode): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    const svg = code in SIGN_SVG ? SIGN_SVG[code as SignCode] : STREET_SIGN_SVG[code as StreetSignCode];
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace('width="64" height="64"', 'width="128" height="128"'))}`;
  });
}
