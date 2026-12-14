// Breaks lyric words into syllables and marks which ones to lean on, with the
// stress taken from the *melody*: a syllable is stressed when it lands on a
// long and/or high note in the reference contour, peaking above its neighbours
// across the line. That matches how a sung line is actually phrased, rather
// than dictionary stress that may fight the tune.

import type { SongData } from "../types";
import { hzToMidi } from "../pitch/pitchModel";

const REF_VOICED_MIN = 0.5;
const VOWELS = "aeiouy";

/** One syllable placed in song-time, ready to draw on the roll. */
export interface Syllable {
  text: string; // syllable text (no hyphen)
  hyphenAfter: boolean; // joins to the next syllable of the same word
  t: number;
  end: number;
  mid: number; // midpoint time — the anchor x for drawing
  stressed: boolean; // melody-derived emphasis
}

/** Build the per-syllable layout for a song, flattened and sorted by time. */
export function buildSyllables(song: SongData): Syllable[] {
  const f = song.frames;
  const fps = song.fps;
  const t0 = f.t.length ? f.t[0] : 0;
  const out: Syllable[] = [];

  for (const line of song.lines) {
    const lineSyls: Syllable[] = [];
    for (const word of line.words) {
      const parts = splitSyllables(word.w);
      const weights = parts.map((p) => Math.max(letterCount(p), 1));
      const total = weights.reduce((a, b) => a + b, 0);
      const span = word.end - word.t;
      let cursor = word.t;
      parts.forEach((p, i) => {
        const start = cursor;
        const end = i === parts.length - 1 ? word.end : start + span * (weights[i] / total);
        cursor = end;
        lineSyls.push({
          text: p,
          hyphenAfter: i < parts.length - 1,
          t: start,
          end,
          mid: (start + end) / 2,
          stressed: false,
        });
      });
    }
    markStress(lineSyls, f.f0, f.voiced, fps, t0);
    out.push(...lineSyls);
  }

  out.sort((a, b) => a.t - b.t);
  return out;
}

/** Mark the melodic stress peaks within one line's syllables (mutates them). */
function markStress(
  syls: Syllable[],
  f0: (number | null)[],
  voiced: number[],
  fps: number,
  t0: number,
): void {
  if (syls.length === 0) return;

  const dur: number[] = [];
  const pitch: number[] = [];
  for (const s of syls) {
    const a = Math.max(0, Math.floor((s.t - t0) * fps));
    const b = Math.min(f0.length - 1, Math.ceil((s.end - t0) * fps));
    let n = 0;
    let sum = 0;
    for (let k = a; k <= b; k++) {
      const hz = f0[k];
      if (hz != null && voiced[k] >= REF_VOICED_MIN) {
        n++;
        sum += hzToMidi(hz);
      }
    }
    dur.push(n / fps);
    pitch.push(n ? sum / n : NaN);
  }

  const maxDur = Math.max(1e-6, ...dur);
  const voicedPitch = pitch.filter((x) => !isNaN(x));
  const minP = voicedPitch.length ? Math.min(...voicedPitch) : 0;
  const maxP = voicedPitch.length ? Math.max(...voicedPitch) : 1;
  const rangeP = Math.max(1e-6, maxP - minP);

  // Prominence blends note length (60%) and pitch height (40%), normalised
  // within the line so each line is judged on its own contour.
  const prom = syls.map((_, i) => {
    if (dur[i] <= 0) return 0;
    const durN = dur[i] / maxDur;
    const pitN = isNaN(pitch[i]) ? 0 : (pitch[i] - minP) / rangeP;
    return 0.6 * durN + 0.4 * pitN;
  });

  const sorted = [...prom].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  for (let i = 0; i < prom.length; i++) {
    const prev = i > 0 ? prom[i - 1] : -Infinity;
    const next = i < prom.length - 1 ? prom[i + 1] : -Infinity;
    syls[i].stressed = prom[i] > 0 && prom[i] >= median && prom[i] > prev && prom[i] >= next;
  }
}

/**
 * Split a word into syllable chunks whose concatenation is the original word
 * (punctuation preserved). A pragmatic vowel-group heuristic — right far more
 * often than not for the purpose of showing where the beats fall.
 */
export function splitSyllables(raw: string): string[] {
  const m = raw.match(/^([^a-zA-Z]*)([a-zA-Z'’]*)([^a-zA-Z]*)$/);
  if (!m) return [raw];
  const [, pre, core, post] = m;
  if (letterCount(core) <= 3) return [raw];

  const w = core.toLowerCase();
  const splits = computeSplits(w);
  if (splits.length === 0) return [raw];

  const bounds = [0, ...splits, core.length];
  const chunks: string[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const chunk = core.slice(bounds[i], bounds[i + 1]);
    if (chunk) chunks.push(chunk);
  }
  if (chunks.length <= 1) return [raw];

  chunks[0] = pre + chunks[0];
  chunks[chunks.length - 1] = chunks[chunks.length - 1] + post;
  return chunks;
}

/** Indices (into the lowercased core) where a new syllable starts. */
function computeSplits(w: string): number[] {
  const n = w.length;
  const isV = (i: number) => VOWELS.includes(w[i]) && !(w[i] === "y" && i === 0);

  // Group consecutive vowels into nuclei.
  const groups: [number, number][] = [];
  let i = 0;
  while (i < n) {
    if (isV(i)) {
      let j = i;
      while (j < n && isV(j)) j++;
      groups.push([i, j]);
      i = j;
    } else {
      i++;
    }
  }

  // Drop a silent trailing "e" (e.g. "there") — but keep a consonant+"le"
  // ending, which forms its own syllable ("ta-ble", "lit-tle").
  if (groups.length >= 2) {
    const last = groups[groups.length - 1];
    if (last[1] === n && last[0] === n - 1 && w[n - 1] === "e") {
      const prev = w[n - 2];
      if (prev && !VOWELS.includes(prev) && prev !== "l") groups.pop();
    }
  }
  if (groups.length <= 1) return [];

  const splits: number[] = [];
  for (let g = 0; g < groups.length - 1; g++) {
    const aEnd = groups[g][1] - 1; // last vowel of this nucleus
    const bStart = groups[g + 1][0]; // first vowel of the next
    const gap = bStart - aEnd - 1; // consonants between them
    let split: number;
    if (gap <= 0) split = bStart; // adjacent vowels → split between
    else if (gap === 1) split = aEnd + 1; // V-CV
    else split = aEnd + 2; // VC-C…V (leave one consonant on the left)
    splits.push(split);
  }
  return splits.filter((s, idx, arr) => s > 0 && s < n && (idx === 0 || s > arr[idx - 1]));
}

function letterCount(s: string): number {
  return (s.match(/[a-zA-Z]/g) || []).length;
}
