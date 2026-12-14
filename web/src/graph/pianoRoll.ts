// Scrolling piano-roll: a fixed playhead with the timeline sliding past it.
// x = time, y = MIDI note. Reference contour is a blue ribbon; the live mic
// trail is green and turns red where the singer deviates; deviation time-bands
// are shaded red. Drag horizontally to scrub.

import type { SongData, LiveSample } from "../types";
import { hzToMidi, midiToName } from "../pitch/pitchModel";
import type { Settings } from "../state";
import { buildSyllables, type Syllable } from "../lyrics/syllables";

const PLAYHEAD_FRAC = 0.4; // playhead sits 40% from the left
const TARGET_SPAN = 36; // default vertical window: 3 octaves
const EDGE_PAD = 6; // half-octave padding when a song spans wider than that
/** A reference note must last at least this long to be drawn/labelled. */
const MIN_NOTE_SEC = 0.08;
/** Reference frames below this voiced probability are treated as silence —
 * matches the scorer (deviation.ts) so the ribbon only shows confident pitch. */
const REF_VOICED_MIN = 0.5;

const COL = {
  grid: "#1c2233",
  gridC: "#2b3450",
  label: "#5b6480",
  ref: "#4cc2ff",
  refDim: "rgba(76,194,255,0.25)",
  good: "#46d39a",
  bad: "#ff5874",
  band: "rgba(255,88,116,0.13)",
  playhead: "#ffffff",
  noteBar: "rgba(76,194,255,0.22)", // quantized note lane behind the ribbon
  noteName: "#e6f3ff", // per-note name label
  lyric: "#e4e9f5", // upcoming syllables (bright: they ride on a dark pill)
  lyricStress: "#ffd479", // syllables to lean on (melodic stress)
  lyricOn: "#ffffff", // syllable currently under the playhead
  lyricOnText: "#0b0e16", // current syllable: dark text…
  lyricOnBg: "#ffffff", // …on a bright pill so it pops
  labelBg: "rgba(8,11,20,0.88)", // solid backing behind moving labels
  lyricShadow: "rgba(6,8,14,0.85)",
};

export class PianoRoll {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;

  private song: SongData | null = null;
  private syllables: Syllable[] = []; // lyric syllables placed in song-time
  private notes: NoteSeg[] = []; // discrete reference notes (quantized), time-sorted
  private minMidi = 48; // fixed vertical frame, computed once per song
  private maxMidi = 84;
  private octaveShift = 0; // whole-octave transpose of the reference (settings)

  /** Called with a target song-time when the user scrubs the canvas. */
  onSeek: ((t: number) => void) | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
    this.resize();
    window.addEventListener("resize", () => this.resize());
    this.attachScrub();
  }

  setSong(song: SongData) {
    this.song = song;
    this.syllables = buildSyllables(song);
    this.notes = buildNotes(song);
    // Fixed frame, sized once. Use a robust (duration-weighted 1st–99th
    // percentile) note range so spurious octave-jump detections don't inflate it,
    // then show ~3 octaves around it.
    let lo: number;
    let hi: number;
    if (this.notes.length) {
      const samples = this.notes.map((n) => ({ m: n.midi, w: n.t1 - n.t0 })).sort((a, b) => a.m - b.m);
      const total = samples.reduce((s, x) => s + x.w, 0) || 1;
      const at = (p: number) => {
        let acc = 0;
        for (const s of samples) {
          acc += s.w;
          if (acc >= p * total) return s.m;
        }
        return samples[samples.length - 1].m;
      };
      lo = at(0.01);
      hi = at(0.99);
    } else {
      lo = hi = NaN;
      for (const f0 of song.frames.f0) {
        if (f0 == null) continue;
        const m = hzToMidi(f0);
        if (isNaN(lo) || m < lo) lo = m;
        if (isNaN(hi) || m > hi) hi = m;
      }
    }
    if (isNaN(lo)) {
      lo = hzToMidi(song.fmin);
      hi = hzToMidi(song.fmax);
    }
    lo = Math.floor(lo);
    hi = Math.ceil(hi);

    if (hi - lo <= TARGET_SPAN) {
      // Centre a 3-octave window on the melody — roomy and stable to read.
      const mid = Math.round((lo + hi) / 2);
      this.minMidi = mid - TARGET_SPAN / 2;
      this.maxMidi = mid + TARGET_SPAN / 2;
    } else {
      // Wider-range song: show it all plus a half-octave of breathing room.
      this.minMidi = lo - EDGE_PAD;
      this.maxMidi = hi + EDGE_PAD;
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = rect.width;
    this.h = rect.height;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  private pxPerSec(zoom: number) {
    return this.w / zoom;
  }
  private timeToX(t: number, now: number, zoom: number) {
    return this.w * PLAYHEAD_FRAC + (t - now) * this.pxPerSec(zoom);
  }
  // The visible note range is fixed per song (computed once in setSong). It only
  // shifts with the octave-transpose setting so the ribbon and trail stay framed.
  private get loMidi() {
    return this.minMidi + 12 * this.octaveShift;
  }
  private get hiMidi() {
    return this.maxMidi + 12 * this.octaveShift;
  }
  private midiToY(midi: number) {
    const span = this.hiMidi - this.loMidi || 1;
    const y = ((this.hiMidi - midi) / span) * this.h;
    return Math.max(-20, Math.min(this.h + 20, y));
  }

  render(now: number, live: LiveSample[], settings: Settings) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.song) {
      this.drawEmpty();
      return;
    }
    this.octaveShift = settings.octaveShift;
    const zoom = settings.zoomSec;
    const leftT = now - zoom * PLAYHEAD_FRAC;
    const rightT = now + zoom * (1 - PLAYHEAD_FRAC);

    // Sample currently under the playhead (works in both live and replay).
    const headIdx = lowerBound(live, now) - 1;
    const head = headIdx >= 0 && headIdx < live.length ? live[headIdx] : null;

    this.drawGrid();
    this.drawDeviationBands(live, now, zoom, leftT, rightT);
    this.drawNoteBars(now, zoom, leftT, rightT);
    this.drawReference(now, zoom, leftT, rightT);
    this.drawNoteNames(now, zoom, leftT, rightT);
    this.drawLyrics(now, zoom, leftT, rightT);
    this.drawLive(live, now, zoom, leftT, rightT, head);
    this.drawPlayhead(head);
  }

  // Each discrete reference note is drawn as a quantized lane (a thick bar at its
  // exact semitone, spanning its duration) so the song's notes read clearly, then
  // labelled with its name so you know precisely what to sing.
  private drawNoteBars(now: number, zoom: number, leftT: number, rightT: number) {
    const ctx = this.ctx;
    const laneH = Math.max(4, this.h / (this.hiMidi - this.loMidi || 1) - 2);
    ctx.fillStyle = COL.noteBar;
    for (const seg of this.notes) {
      if (seg.t1 < leftT - 0.3) continue;
      if (seg.t0 > rightT + 0.3) break;
      const x0 = this.timeToX(seg.t0, now, zoom);
      const x1 = this.timeToX(seg.t1, now, zoom);
      const y = this.midiToY(seg.midi + 12 * this.octaveShift);
      roundRect(ctx, x0, y - laneH / 2, Math.max(3, x1 - x0), laneH, 3);
      ctx.fill();
    }
  }

  /** Snap a CSS-pixel coordinate to the device-pixel grid so moving text
   *  rasterizes identically every frame instead of shimmering. */
  private snap(v: number) {
    return Math.round(v * this.dpr) / this.dpr;
  }

  /**
   * Draw a label on a solid rounded "pill" so it stays legible over the moving
   * ribbon/notes. `x` is the label's left edge, `y` its vertical centre.
   * Returns the pill's [left, right] for overlap checks.
   */
  private pill(text: string, x: number, y: number, font: string, fg: string, bg: string,
               padX = 5, h = 18): [number, number] {
    const ctx = this.ctx;
    ctx.font = font;
    const tw = ctx.measureText(text).width;
    const left = this.snap(x);
    const top = this.snap(y - h / 2);
    ctx.fillStyle = bg;
    roundRect(ctx, left, top, tw + padX * 2, h, h / 2);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, left + padX, this.snap(y) + 0.5);
    return [left, left + tw + padX * 2];
  }

  // Note names sit on a pill at the *start* of each note, so they travel at
  // exactly the same speed as the notes (never sliding relative to them). A long
  // note whose start has scrolled past the left edge keeps its label pinned there
  // until the note ends. Labels that would collide with the previous one on the
  // same row are skipped rather than drawn on top of each other.
  private drawNoteNames(now: number, zoom: number, leftT: number, rightT: number) {
    const font = "700 13px ui-monospace, SFMono-Regular, monospace";
    const lastRight = new Map<number, number>(); // per-semitone row → right edge
    for (const seg of this.notes) {
      if (seg.t1 < leftT - 0.3) continue;
      if (seg.t0 > rightT + 0.3) break;
      const mid = seg.midi + 12 * this.octaveShift;
      const xStart = this.timeToX(seg.t0, now, zoom);
      const xEnd = this.timeToX(seg.t1, now, zoom);
      const x = Math.max(xStart, Math.min(4, xEnd - 40)); // sticky at left edge
      const y = this.midiToY(mid) - 15;
      if (x < (lastRight.get(mid) ?? -Infinity) + 4) continue;
      const [, r] = this.pill(midiToName(mid), x, y, font, COL.noteName, COL.labelBg, 5, 18);
      lastRight.set(mid, r);
    }
    this.ctx.textAlign = "left";
    this.ctx.textBaseline = "alphabetic";
  }

  /**
   * Mean reference MIDI over a syllable's [t0,t1] span (voiced frames only) so
   * its label sits on the note it's sung on. Widens the search slightly when the
   * span itself is unvoiced; null only if there's no nearby pitch at all.
   */
  private refMidiForSpan(t0: number, t1: number): number | null {
    const f = this.song!.frames;
    const fps = this.song!.fps;
    const base = f.t.length ? f.t[0] : 0;
    const a = Math.max(0, Math.floor((t0 - base) * fps));
    const b = Math.min(f.f0.length - 1, Math.ceil((t1 - base) * fps));
    let sum = 0;
    let n = 0;
    for (let k = a; k <= b; k++) {
      const hz = f.f0[k];
      if (hz != null && f.voiced[k] >= REF_VOICED_MIN) {
        sum += hzToMidi(hz);
        n++;
      }
    }
    if (n) return sum / n;
    const pad = Math.round(0.3 * fps);
    for (let k = a - pad; k <= b + pad; k++) {
      if (k < 0 || k >= f.f0.length) continue;
      const hz = f.f0[k];
      if (hz != null && f.voiced[k] >= REF_VOICED_MIN) return hzToMidi(hz);
    }
    return null;
  }

  // Lyric syllables ride just under the reference ribbon at their own time, so
  // you can read ahead and see which note each word lands on. Stressed
  // syllables (melodic emphasis) are larger and gold; the one under the
  // playhead goes white.
  private drawLyrics(now: number, zoom: number, leftT: number, rightT: number) {
    if (this.syllables.length === 0) return;
    const ctx = this.ctx;
    // Syllables start at their onset (left-aligned) so each one moves in lock
    // step with its note. If a syllable would overlap the previous one it is
    // dropped one row lower (two rows max) instead of drawing on top of it.
    const ROW_H = 21;
    const rowRight = [-Infinity, -Infinity, -Infinity];
    for (const s of this.syllables) {
      if (s.end < leftT - 0.4) continue;
      if (s.t > rightT + 0.4) break;
      const x = this.timeToX(s.t, now, zoom);
      if (x < -120 || x > this.w + 50) continue;

      const refMidi = this.refMidiForSpan(s.t, s.end);
      const baseY = refMidi != null ? this.midiToY(refMidi + 12 * this.octaveShift) + 20 : this.h - 30;
      const current = now >= s.t && now < s.end;
      const label = s.hyphenAfter ? `${s.text}-` : s.text;
      const font = s.stressed || current
        ? "700 16px -apple-system, BlinkMacSystemFont, sans-serif"
        : "600 15px -apple-system, BlinkMacSystemFont, sans-serif";

      let row = 0;
      while (row < rowRight.length - 1 && x < rowRight[row] + 3) row++;
      const y = Math.min(this.h - 12, baseY + row * ROW_H);
      const fg = current ? COL.lyricOnText : s.stressed ? COL.lyricStress : COL.lyric;
      const bg = current ? COL.lyricOnBg : COL.labelBg;
      const [, r] = this.pill(label, x, y, font, fg, bg, 6, 20);
      rowRight[row] = r;
    }
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }

  private drawEmpty() {
    const ctx = this.ctx;
    ctx.fillStyle = COL.label;
    ctx.font = "16px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Load an instrumental + song.json to begin", this.w / 2, this.h / 2);
    ctx.textAlign = "left";
  }

  private drawGrid() {
    const ctx = this.ctx;
    ctx.lineWidth = 1;
    ctx.font = "10px ui-monospace, monospace";
    ctx.textBaseline = "middle";
    for (let m = Math.ceil(this.loMidi); m <= Math.floor(this.hiMidi); m++) {
      const y = this.midiToY(m);
      const isC = ((m % 12) + 12) % 12 === 0;
      ctx.strokeStyle = isC ? COL.gridC : COL.grid;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.w, y);
      ctx.stroke();
      // Label every semitone so the full note ladder is always on the side.
      ctx.fillStyle = isC ? COL.noteName : COL.label;
      ctx.fillText(midiToName(m), 4, y);
    }
  }

  private drawDeviationBands(
    live: LiveSample[],
    now: number,
    zoom: number,
    leftT: number,
    rightT: number,
  ) {
    const ctx = this.ctx;
    ctx.fillStyle = COL.band;
    let bandStart: number | null = null;
    let prevT = 0;
    for (let i = lowerBound(live, leftT - 0.2); i < live.length; i++) {
      const s = live[i];
      if (s.t > rightT + 0.2) break;
      if (s.flagged && bandStart == null) bandStart = s.t;
      if (!s.flagged && bandStart != null) {
        this.fillBand(bandStart, s.t, now, zoom);
        bandStart = null;
      }
      prevT = s.t;
    }
    if (bandStart != null) this.fillBand(bandStart, prevT, now, zoom);
  }

  private fillBand(t0: number, t1: number, now: number, zoom: number) {
    const x0 = this.timeToX(t0, now, zoom);
    const x1 = this.timeToX(t1, now, zoom);
    this.ctx.fillRect(x0, 0, Math.max(2, x1 - x0), this.h);
  }

  private drawReference(now: number, zoom: number, leftT: number, rightT: number) {
    const f = this.song!.frames;
    const fps = this.song!.fps;
    const t0 = f.t.length ? f.t[0] : 0;
    const startIdx = Math.max(0, Math.floor((leftT - t0) * fps));
    const endIdx = Math.min(f.f0.length - 1, Math.ceil((rightT - t0) * fps));

    const ctx = this.ctx;
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = COL.ref;
    ctx.beginPath();
    let pen = false;
    for (let i = startIdx; i <= endIdx; i++) {
      const hz = f.f0[i];
      // Skip unvoiced / low-confidence frames so the ribbon doesn't wander
      // through breaths, consonants, and bleed (same gate the scorer uses).
      if (hz == null || f.voiced[i] < REF_VOICED_MIN) {
        pen = false;
        continue;
      }
      const x = this.timeToX(f.t[i], now, zoom);
      const y = this.midiToY(hzToMidi(hz) + 12 * this.octaveShift);
      if (!pen) {
        ctx.moveTo(x, y);
        pen = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  private drawLive(
    live: LiveSample[],
    now: number,
    zoom: number,
    leftT: number,
    rightT: number,
    head: LiveSample | null,
  ) {
    const ctx = this.ctx;
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    let prev: { x: number; y: number } | null = null;
    for (let i = lowerBound(live, leftT - 0.2); i < live.length; i++) {
      const s = live[i];
      if (s.t > rightT + 0.2) break;
      if (s.f0 == null) {
        prev = null;
        continue;
      }
      const x = this.timeToX(s.t, now, zoom);
      const y = this.midiToY(hzToMidi(s.f0));
      ctx.strokeStyle = s.flagged ? COL.bad : COL.good;
      if (prev) {
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(x, y);
        ctx.stroke();
      }
      prev = { x, y };
    }
    // Dot marking the pitch currently under the playhead.
    if (head && head.f0 != null) {
      ctx.fillStyle = head.flagged ? COL.bad : COL.good;
      ctx.beginPath();
      ctx.arc(this.w * PLAYHEAD_FRAC, this.midiToY(hzToMidi(head.f0)), 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawPlayhead(head: LiveSample | null) {
    const ctx = this.ctx;
    const x = this.w * PLAYHEAD_FRAC;
    ctx.strokeStyle = COL.playhead;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, this.h);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Cents read-out for the pitch under the playhead.
    if (head && head.cents != null) {
      const sign = head.cents > 0 ? "+" : "";
      ctx.fillStyle = head.flagged ? COL.bad : COL.good;
      ctx.font = "12px ui-monospace, monospace";
      ctx.textBaseline = "top";
      ctx.fillText(`${sign}${Math.round(head.cents)}¢`, x + 6, 6);
    }
  }

  private attachScrub() {
    let dragging = false;
    let lastX = 0;
    let baseTime = 0;
    let zoom = 6;
    const getTime = () => baseTime;

    this.canvas.addEventListener("pointerdown", (e) => {
      dragging = true;
      lastX = e.clientX;
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener("pointermove", (e) => {
      if (!dragging || !this.onSeek) return;
      const dx = e.clientX - lastX;
      lastX = e.clientX;
      // dragging right moves the timeline back in time
      baseTime = getTime() - dx / this.pxPerSec(zoom);
      this.onSeek(baseTime);
    });
    const end = () => {
      dragging = false;
    };
    this.canvas.addEventListener("pointerup", end);
    this.canvas.addEventListener("pointercancel", end);

    // Keep the local scrub baseline + zoom in sync with the app each frame.
    this.syncScrub = (t: number, z: number) => {
      if (!dragging) baseTime = t;
      zoom = z;
    };
  }

  /** Updated each render so scrubbing starts from the true current time. */
  syncScrub: (t: number, zoom: number) => void = () => {};
}

/** A discrete reference note: a run of voiced frames at one semitone. */
interface NoteSeg {
  t0: number;
  t1: number;
  midi: number; // rounded (untransposed) MIDI; octave shift applied at draw time
}

/** Segment the reference contour into discrete semitone-quantized notes. */
function buildNotes(song: SongData): NoteSeg[] {
  const f = song.frames;
  const segs: NoteSeg[] = [];
  let m0 = NaN;
  let ts = 0;
  let te = 0;
  const push = () => {
    if (!isNaN(m0) && te - ts >= MIN_NOTE_SEC) segs.push({ t0: ts, t1: te, midi: m0 });
  };
  for (let i = 0; i < f.f0.length; i++) {
    const hz = f.f0[i];
    const voiced = hz != null && f.voiced[i] >= REF_VOICED_MIN;
    const m = voiced ? Math.round(hzToMidi(hz)) : NaN;
    if (voiced && m === m0) {
      te = f.t[i]; // extend the current note
    } else {
      push();
      m0 = m;
      ts = te = f.t[i];
    }
  }
  push();
  return segs;
}

/** Trace a rounded rectangle path (no fill/stroke). */
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/** First index whose sample time is >= t (binary search; live is time-sorted). */
function lowerBound(live: LiveSample[], t: number): number {
  let lo = 0;
  let hi = live.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (live[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
