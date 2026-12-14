// Central app state: loaded song, reference track, live samples, settings,
// and the running deviation/accuracy bookkeeping used by the graph + summary.

import type { SongData, LiveSample } from "./types";
import { ReferenceTrack, compare } from "./compare/deviation";
import { activeLineIndex, activeWordIndex } from "./lyrics/lrc";

export interface Settings {
  tolCents: number;
  latencyMs: number;
  zoomSec: number;
  /** Whole-octave transpose applied to the reference so it matches the singer's
   * range (e.g. -1 when singing the melody an octave below the original). */
  octaveShift: number;
}

/** Aggregated error stats for one lyric word, built up during a session. */
export interface FlaggedWord {
  lineIdx: number;
  wordIdx: number;
  word: string;
  t: number;
  flaggedDur: number; // seconds spent off-pitch on this word
  sumAbsCents: number;
  count: number;
}

/** A raw flag must persist this long before it counts (debounces transients). */
const SUSTAIN_SEC = 0.09;

export class AppState {
  song: SongData | null = null;
  ref: ReferenceTrack | null = null;

  settings: Settings = { tolCents: 50, latencyMs: 0, zoomSec: 6, octaveShift: 0 };

  /** Live mic samples in song-time order (full session, kept for replay). */
  live: LiveSample[] = [];

  /** Latest playback song-time, used for lyric lead-time/countdown. */
  now = 0;

  // Per-word error aggregation, keyed "lineIdx:wordIdx".
  readonly wordStats = new Map<string, FlaggedWord>();

  // Accuracy counters over comparable frames (reference + user both voiced).
  comparableFrames = 0;
  goodFrames = 0;

  // Current highlight, for lyrics rendering.
  activeLine = -1;
  activeWord = -1;
  wordFlagged = false;

  private flagRun = 0;

  loadSong(song: SongData) {
    this.song = song;
    this.ref = new ReferenceTrack(song.frames, song.fps);
    this.resetSession();
  }

  resetSession() {
    this.live = [];
    this.wordStats.clear();
    this.comparableFrames = 0;
    this.goodFrames = 0;
    this.flagRun = 0;
    this.activeLine = -1;
    this.activeWord = -1;
    this.wordFlagged = false;
  }

  /**
   * Record one live pitch reading.
   * @param sampleT song-time the reading belongs to (already latency-adjusted)
   * @param hz      detected Hz, or null
   * @param clarity pitch clarity 0..1
   * @param dt      seconds since the previous sample
   */
  pushLive(sampleT: number, hz: number | null, clarity: number, dt: number) {
    const refRaw = this.ref ? this.ref.f0At(sampleT) : null;
    // Transpose the reference into the singer's octave before comparing.
    const refHz = refRaw == null ? null : refRaw * 2 ** this.settings.octaveShift;
    const { cents, flagged: rawFlag } = compare(hz, refHz, this.settings.tolCents);

    const stepDt = Math.min(Math.max(dt, 0), 0.1);
    this.flagRun = rawFlag ? this.flagRun + stepDt : 0;
    const sustained = this.flagRun >= SUSTAIN_SEC;

    if (cents != null) {
      this.comparableFrames++;
      if (!rawFlag) this.goodFrames++;
    }

    const sample: LiveSample = { t: sampleT, f0: hz, clarity, cents, flagged: sustained };
    this.live.push(sample);

    this.wordFlagged = sustained;
    if (sustained && cents != null) this.attributeWord(cents, stepDt);
  }

  /**
   * Update the active lyric line/word from the playback clock. Called every
   * frame, independent of the mic, so lyrics scroll during plain playback.
   */
  setActiveTime(now: number) {
    this.now = now;
    if (!this.song) return;
    this.activeLine = activeLineIndex(this.song.lines, now);
    this.activeWord =
      this.activeLine >= 0 ? activeWordIndex(this.song.lines[this.activeLine], now) : -1;
  }

  /** Dedupe key so the lyrics DOM re-renders only when something visible changes. */
  highlightKey(): string {
    if (this.activeLine < 0 && this.song && this.song.lines.length) {
      const secs = Math.ceil(Math.max(0, this.song.lines[0].t - this.now));
      return `intro:${secs}`;
    }
    return `${this.activeLine}:${this.activeWord}:${this.wordFlagged}`;
  }

  private attributeWord(cents: number, dt: number) {
    if (!this.song || this.activeLine < 0 || this.activeWord < 0) return;
    const key = `${this.activeLine}:${this.activeWord}`;
    const word = this.song.lines[this.activeLine].words[this.activeWord];
    let stat = this.wordStats.get(key);
    if (!stat) {
      stat = {
        lineIdx: this.activeLine,
        wordIdx: this.activeWord,
        word: word.w,
        t: word.t,
        flaggedDur: 0,
        sumAbsCents: 0,
        count: 0,
      };
      this.wordStats.set(key, stat);
    }
    stat.flaggedDur += dt;
    stat.sumAbsCents += Math.abs(cents);
    stat.count++;
  }

  accuracy(): number | null {
    if (this.comparableFrames === 0) return null;
    return this.goodFrames / this.comparableFrames;
  }

  /** Flagged words sorted by time, for the session summary. */
  flaggedWords(): FlaggedWord[] {
    return [...this.wordStats.values()].sort((a, b) => a.t - b.t);
  }
}
