// Frequency <-> MIDI <-> cents helpers and exact-pitch deviation.
// "Exact pitch" means octaves matter: cents are computed from absolute MIDI,
// with no octave folding.

const A4 = 440;
const A4_MIDI = 69;

export function hzToMidi(hz: number): number {
  return A4_MIDI + 12 * Math.log2(hz / A4);
}

export function midiToHz(midi: number): number {
  return A4 * Math.pow(2, (midi - A4_MIDI) / 12);
}

/** Signed cents between two frequencies (exact: octave errors count). */
export function centsBetween(hz: number, refHz: number): number {
  return 1200 * Math.log2(hz / refHz);
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function midiToName(midi: number): string {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}
