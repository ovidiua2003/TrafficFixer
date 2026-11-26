/**
 * Share links: the town, the scoring setup and the list of edits, compressed
 * into the URL hash (#fix=...). Opening the link downloads the same streets,
 * replays the edits and lets the friend test the result. Nothing goes through
 * a server.
 */
import type { TownLife } from '../types/graph';
import type { GameLocation } from '../services/saveGame';
import type { EditOp } from './edits';
import type { Difficulty } from './rules';

export interface SharedFix {
  v: 1;
  loc: GameLocation;
  cars: number;
  seed: number;
  runs: number;
  ops: EditOp[];
  /** The sharer's best test score, to beat. */
  score?: number;
  /** Difficulty the fix was made in (prices and stars). Missing = normal. */
  diff?: Difficulty;
  /** Town life the fix was made with: parked cars, pedestrians. Missing = neither. */
  life?: TownLife;
}

export const SHARE_PREFIX = '#fix=';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(base64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export async function encodeShare(fix: SharedFix): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(fix));
  return toBase64Url(await pipe(json, new CompressionStream('deflate-raw')));
}

export async function decodeShare(text: string): Promise<SharedFix> {
  const json = await pipe(fromBase64Url(text), new DecompressionStream('deflate-raw'));
  const fix = JSON.parse(new TextDecoder().decode(json)) as SharedFix;
  if (fix.v !== 1 || !fix.loc || !Array.isArray(fix.ops)) throw new Error('This share link is not one this version understands.');
  const { lat, lon, sizeM } = fix.loc;
  if (![lat, lon, sizeM].every(Number.isFinite) || sizeM > 3000) throw new Error('This share link is damaged.');
  return fix;
}
