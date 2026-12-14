// Client-side LRC parser. The Python preprocessor already emits parsed `lines`
// in song.json, but this lets the app also accept a raw .lrc dropped in the
// browser, and is unit-testable in isolation.

import type { LyricLine, LyricWord } from "../types";

const TS_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

function parseTs(mm: string, ss: string, frac?: string): number {
  let s = parseInt(mm, 10) * 60 + parseInt(ss, 10);
  if (frac) s += parseInt(frac, 10) / Math.pow(10, frac.length);
  return s;
}

/** Split a line's duration across its words, weighted by character length. */
export function splitWords(text: string, start: number, end: number): LyricWord[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const weights = words.map((w) => Math.max(w.length, 1));
  const total = weights.reduce((a, b) => a + b, 0);
  const span = end - start;
  const out: LyricWord[] = [];
  let cursor = start;
  for (let i = 0; i < words.length; i++) {
    const wStart = cursor;
    const wEnd = wStart + span * (weights[i] / total);
    out.push({ w: words[i], t: round(wStart), end: round(wEnd) });
    cursor = wEnd;
  }
  return out;
}

/** Parse raw LRC text into time-sorted lyric lines with interpolated words. */
export function parseLrc(text: string, totalDuration: number): LyricLine[] {
  const raw: { t: number; text: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    TS_RE.lastIndex = 0;
    const tags = [...line.matchAll(TS_RE)];
    if (tags.length === 0) continue;
    const lyric = line.replace(TS_RE, "").trim();
    if (!lyric) continue;
    for (const m of tags) raw.push({ t: parseTs(m[1], m[2], m[3]), text: lyric });
  }
  raw.sort((a, b) => a.t - b.t);

  return raw.map((r, i) => {
    let end = i + 1 < raw.length ? raw[i + 1].t : totalDuration;
    if (end <= r.t) end = r.t + 0.01;
    return { t: round(r.t), end: round(end), text: r.text, words: splitWords(r.text, r.t, end) };
  });
}

/** Index of the active line at song-time `t`, or -1 if none. */
export function activeLineIndex(lines: LyricLine[], t: number): number {
  // Lines are sorted; linear scan is fine for typical song sizes.
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (t >= lines[i].t && t < lines[i].end) return i;
    if (lines[i].t <= t) idx = i;
  }
  return idx;
}

/** Index of the active word within a line at song-time `t`, or -1. */
export function activeWordIndex(line: LyricLine, t: number): number {
  for (let i = 0; i < line.words.length; i++) {
    if (t >= line.words[i].t && t < line.words[i].end) return i;
  }
  return -1;
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}
