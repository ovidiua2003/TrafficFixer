/**
 * Small synthesised sound effects (WebAudio, no files). Quiet by design:
 * confirmation, not decoration. The audio context starts on the first
 * sound after a user gesture, as browsers require.
 */

let context: AudioContext | null = null;
let enabled = true;
/** Browsers only allow audio after the player has clicked or pressed a key. */
let interacted = false;

export function noteUserGesture(): void {
  interacted = true;
}

export function setSoundEnabled(on: boolean): void {
  enabled = on;
  if (!on) void context?.suspend();
}

function audio(): AudioContext | null {
  if (!enabled || !interacted || typeof AudioContext === 'undefined') return null;
  context ??= new AudioContext();
  if (context.state === 'suspended') void context.resume();
  return context;
}

interface Note {
  freq: number;
  at?: number;
  length?: number;
  type?: OscillatorType;
  volume?: number;
  /** Slide to this frequency over the note. */
  to?: number;
}

function play(notes: Note[]): void {
  const ctx = audio();
  if (!ctx) return;
  const now = ctx.currentTime + 0.01;
  for (const note of notes) {
    const start = now + (note.at ?? 0);
    const length = note.length ?? 0.12;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = note.type ?? 'sine';
    osc.frequency.setValueAtTime(note.freq, start);
    if (note.to) osc.frequency.exponentialRampToValueAtTime(note.to, start + length);
    const volume = note.volume ?? 0.06;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + length + 0.02);
  }
}

export const sounds = {
  /** Tool switch, chip press. */
  click: () => play([{ freq: 1800, length: 0.04, type: 'triangle', volume: 0.03 }]),
  /** Sign, lights, one-way: a soft double tap. */
  place: () => play([{ freq: 660, length: 0.07, type: 'triangle' }, { freq: 990, at: 0.06, length: 0.09, type: 'triangle' }]),
  /** New road: a low thud with a little grit. */
  build: () => play([{ freq: 140, to: 70, length: 0.25, volume: 0.12 }, { freq: 420, at: 0.02, length: 0.08, type: 'square', volume: 0.015 }]),
  /** Not enough money, or something didn't fit. */
  error: () => play([{ freq: 220, length: 0.12, type: 'sawtooth', volume: 0.025 }, { freq: 185, at: 0.11, length: 0.16, type: 'sawtooth', volume: 0.025 }]),
  undo: () => play([{ freq: 880, to: 520, length: 0.1, type: 'triangle', volume: 0.04 }]),
  testStart: () => play([{ freq: 392, length: 0.1, type: 'triangle' }, { freq: 523, at: 0.09, length: 0.14, type: 'triangle' }]),
  better: () => play([523, 659, 784].map((freq, i) => ({ freq, at: i * 0.08, length: 0.22, type: 'triangle' as const }))),
  worse: () => play([{ freq: 392, length: 0.16, type: 'triangle' }, { freq: 330, at: 0.13, length: 0.24, type: 'triangle' }]),
  star: () =>
    play([1047, 1319, 1568, 2093].map((freq, i) => ({ freq, at: 0.25 + i * 0.07, length: 0.4, type: 'sine' as const, volume: 0.05 }))),
  achievement: () => play([{ freq: 784, length: 0.18, type: 'triangle' }, { freq: 1175, at: 0.12, length: 0.35, type: 'triangle' }]),
};
