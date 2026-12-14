// Voice Analyzer — a guided assessment of the raw vocal *instrument* (timbre),
// deliberately separated from pitch accuracy (which is trainable). It walks the
// singer through one relaxed, sustained mid-range note, then reports acoustic
// correlates of a "good voice" drawn from the voice-science literature:
//
//   • Ring (Singer's formant)  — Singing Power Ratio: peak energy in 2–4 kHz vs
//        0–2 kHz. The 2.5–3.5 kHz cluster that lets a voice carry / "squillo".
//   • Clarity (HNR)            — harmonics-to-noise; clear vs breathy/hoarse.
//        Derived from the pitch detector's periodicity. ~15–20+ dB = healthy.
//   • Richness                 — fullness of the harmonic stack (how many
//        harmonics ride above the noise floor) + spectral tilt.
//   • Control (trainable)      — pitch steadiness (cents) + amplitude steadiness.
//        Reported apart from the instrument score, on purpose.
//
// Thresholds are anchored to published norms (jitter <0.5–1%, shimmer <3–5%,
// HNR 15–20+ dB, CPP/SPR ring studies) but the verdict is framed honestly: this
// measures the instrument's acoustics, not musicality, and your own ear after a
// day + honest blind listeners remain the real test.

import type { MicPitch } from "../audio/micPitch";
import { hzToMidi, midiToName } from "../pitch/pitchModel";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const NEED_FRAMES = 130; // ~2.2s of steady phonation at 60fps
const CLARITY_MIN = 0.5; // accept breathy frames so low HNR is measurable
const RMS_MIN = 0.012; // ignore near-silence
const NOTE_WINDOW_CENTS = 160; // frames must stay near the locked starting note

type Stage = "intro" | "capture" | "done";

interface Metric {
  key: string;
  label: string;
  value: string; // measured value, shown raw for transparency
  detail: string; // plain-language meaning
  score: number; // 0..100 for the bar
  band: "strong" | "ok" | "weak";
}

export class VoiceAnalyzer {
  open = false;
  private stage: Stage = "intro";
  private raf = 0;

  // Accumulators for the current capture.
  private f0s: number[] = [];
  private clar: number[] = [];
  private rmss: number[] = [];
  private specPow: Float64Array | null = null; // running sum of linear power per bin
  private binHz = 0;
  private lockMidi = NaN; // note locked from the first steady frames

  constructor(
    private mic: MicPitch,
    private syncMicBtn: (on: boolean) => void,
  ) {
    this.loop = this.loop.bind(this);
    $("vaStart").addEventListener("click", () => this.startCapture());
    $("vaAgain").addEventListener("click", () => this.goIntro());
    $("vaMic").addEventListener("click", () => this.enableMic());
    $("vaClose").addEventListener("click", () => this.close());
    $("closeAnalyzer").addEventListener("click", () => this.close());
  }

  openPanel(): void {
    this.open = true;
    $("analyzer").hidden = false;
    this.goIntro();
    this.raf = requestAnimationFrame(this.loop);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    cancelAnimationFrame(this.raf);
    $("analyzer").hidden = true;
  }

  private async enableMic(): Promise<void> {
    try {
      await this.mic.enable();
      this.syncMicBtn(true);
      $("vaMic").hidden = true;
      $<HTMLButtonElement>("vaStart").disabled = false;
      $("vaIntroHint").textContent = "Mic on. When you're ready, start the test.";
    } catch (e) {
      $("vaIntroHint").textContent = `mic blocked: ${(e as Error).message}`;
    }
  }

  // --- Stages -------------------------------------------------------------

  private goIntro(): void {
    this.stage = "intro";
    $("vaIntro").hidden = false;
    $("vaCapture").hidden = true;
    $("vaDone").hidden = true;
    $("vaMic").hidden = this.mic.enabled;
    $<HTMLButtonElement>("vaStart").disabled = !this.mic.enabled;
    $("vaIntroHint").textContent = this.mic.enabled
      ? "Sing a comfortable, relaxed “ah” — medium volume, no pushing."
      : "Enable your mic to begin.";
  }

  private startCapture(): void {
    this.stage = "capture";
    this.f0s = [];
    this.clar = [];
    this.rmss = [];
    this.specPow = null;
    this.lockMidi = NaN;
    $("vaIntro").hidden = true;
    $("vaCapture").hidden = false;
    $("vaDone").hidden = true;
    this.setProgress(0);
  }

  private capture(): void {
    const fr = this.mic.analysisFrame();
    const hintEl = $("vaCaptureHint");

    if (fr.hz == null || fr.clarity < CLARITY_MIN) {
      hintEl.textContent = "Hold a steady “ah”…";
      return;
    }
    if (fr.rms < RMS_MIN) {
      hintEl.textContent = "A touch louder — relaxed, but give it some tone.";
      return;
    }

    const midi = hzToMidi(fr.hz);
    if (isNaN(this.lockMidi)) {
      // Lock onto the note once we have a few consistent frames.
      this.lockMidi = midi;
    } else if (Math.abs((midi - this.lockMidi) * 100) > NOTE_WINDOW_CENTS) {
      hintEl.textContent = "Stay on one steady note — don't slide.";
      return;
    }

    // Qualifying frame — accumulate.
    this.f0s.push(fr.hz);
    this.clar.push(fr.clarity);
    this.rmss.push(fr.rms);
    if (fr.db.length) {
      if (!this.specPow) {
        this.specPow = new Float64Array(fr.db.length);
        this.binHz = fr.binHz;
      }
      for (let i = 0; i < fr.db.length; i++) this.specPow[i] += 10 ** (fr.db[i] / 10);
    }

    hintEl.textContent = "Nice — keep holding…";
    this.setProgress(this.f0s.length / NEED_FRAMES);
    if (this.f0s.length >= NEED_FRAMES) this.finish();
  }

  private setProgress(frac: number): void {
    $("vaProgressFill").style.width = `${Math.min(1, frac) * 100}%`;
  }

  private finish(): void {
    const report = analyzeVoice(this.f0s, this.clar, this.rmss, this.specPow, this.binHz);
    this.renderReport(report);
    this.stage = "done";
    $("vaCapture").hidden = true;
    $("vaDone").hidden = false;
  }

  private renderReport(r: VoiceReport): void {
    $("vaNote").textContent = r.note;
    $("vaScore").textContent = String(r.instrument);
    $("vaScore").className = `va-score ${bandOf(r.instrument)}`;
    $("vaVerdict").textContent = r.verdict;
    $("vaBlurb").textContent = r.blurb;

    const rows = r.metrics
      .map(
        (m) => `
        <div class="va-metric">
          <div class="va-metric-head">
            <span class="va-metric-label">${m.label}</span>
            <span class="va-metric-val mono">${m.value}</span>
          </div>
          <div class="va-bar"><div class="va-bar-fill ${m.band}" style="width:${m.score}%"></div></div>
          <div class="va-metric-detail">${m.detail}</div>
        </div>`,
      )
      .join("");
    $("vaMetrics").innerHTML = rows;
  }

  private loop(): void {
    if (!this.open) return;
    if (this.stage === "capture") this.capture();
    this.raf = requestAnimationFrame(this.loop);
  }
}

// --- Pure analysis -------------------------------------------------------

export interface VoiceReport {
  note: string;
  metrics: Metric[];
  instrument: number; // composite timbre score 0..100
  verdict: string;
  blurb: string;
}

/** Compute the voice report from captured frames + summed power spectrum. */
export function analyzeVoice(
  f0s: number[],
  clar: number[],
  rmss: number[],
  specPow: Float64Array | null,
  binHz: number,
): VoiceReport {
  const f0med = median(f0s);
  const note = f0s.length ? midiToName(hzToMidi(f0med)) : "—";

  // Pitch steadiness in cents, and micro-perturbation (jitter proxy).
  const cents = f0s.map((f) => 1200 * Math.log2(f / f0med));
  const centsStd = stddev(cents);
  const shimmer = (meanAbsDelta(rmss) / Math.max(1e-9, mean(rmss))) * 100;

  // Clarity → HNR estimate (dB) from mean periodicity.
  const c = clamp(mean(clar), 0.001, 0.999);
  const hnr = 10 * Math.log10(c / (1 - c));

  // Average power spectrum → dB.
  const n = Math.max(1, f0s.length);
  const avgDb = specPow ? Array.from(specPow, (p) => 10 * Math.log10(p / n + 1e-12)) : [];

  // Ring: Singing Power Ratio (2–4 kHz peak minus 0.2–2 kHz peak).
  const spr = avgDb.length ? maxBandDb(avgDb, binHz, 2000, 4000) - maxBandDb(avgDb, binHz, 200, 2000) : -50;

  // Richness: harmonics above the noise floor, plus spectral tilt.
  const { count: harmCount, tilt } = harmonics(avgDb, binHz, f0med);
  const centroid = avgDb.length ? spectralCentroid(avgDb, binHz) : 0;

  // --- Sub-scores (anchored to published norms) ---
  const clarityScore = lin(hnr, 8, 22);
  const ringScore = lin(spr, -38, -12);
  const richScore = 0.7 * lin(harmCount, 4, 14) + 0.3 * lin(tilt, -16, -5);
  const steadyScore = 0.6 * linInv(centsStd, 12, 45) + 0.4 * linInv(shimmer, 2, 9);

  const instrument = Math.round(0.3 * clarityScore + 0.38 * ringScore + 0.32 * richScore);

  const metrics: Metric[] = [
    metric("ring", "Ring (projection)", `SPR ${spr.toFixed(0)} dB`, ringScore, ringDetail(ringScore)),
    metric("clarity", "Clarity", `HNR ${hnr.toFixed(0)} dB`, clarityScore, clarityDetail(clarityScore)),
    metric("rich", "Richness", `${harmCount} harmonics`, richScore, richDetail(richScore)),
    metric(
      "control",
      "Control (trainable)",
      `±${centsStd.toFixed(0)}¢ · ${shimmer.toFixed(1)}%`,
      steadyScore,
      `Pitch & volume steadiness. ${
        steadyScore >= 70 ? "Rock-steady tone." : steadyScore >= 45 ? "A little wobble — settles with training." : "Wobbly hold — very trainable, not the instrument's fault."
      }`,
    ),
    metric(
      "bright",
      "Brightness",
      `${centroid.toFixed(0)} Hz`,
      lin(centroid, 800, 2600),
      "Where the tone's energy centres — higher is brighter/edgier, lower is darker/warmer. Neither is better, just colour.",
    ),
  ];

  return { note, metrics, instrument, ...verdict(instrument) };
}

function verdict(score: number): { verdict: string; blurb: string } {
  const blurb =
    "This rates the acoustics of your instrument (ring, clarity, richness) — not pitch, musicality, or style, which you train. " +
    "Trust it less than your own ear after sleeping on a dry recording, and a blind listen from honest people.";
  if (score >= 75) return { verdict: "Naturally resonant — a strong raw instrument.", blurb };
  if (score >= 60) return { verdict: "Solid, workable instrument with real presence.", blurb };
  if (score >= 45) return { verdict: "Decent core — it'll open up with resonance & support work.", blurb };
  return { verdict: "Currently thin or breathy — but that's the trainable part, not a verdict.", blurb };
}

// --- Metric helpers ------------------------------------------------------

function metric(key: string, label: string, value: string, score: number, detail: string): Metric {
  return { key, label, value, score: Math.round(clamp(score, 0, 100)), band: bandOf(score), detail };
}
function bandOf(score: number): "strong" | "ok" | "weak" {
  return score >= 70 ? "strong" : score >= 45 ? "ok" : "weak";
}
function ringDetail(s: number): string {
  return s >= 70
    ? "Strong singer's-formant ring — your voice carries on its own."
    : s >= 45
      ? "Some ring in the 2.5–3.5 kHz band; resonance work will boost it."
      : "Little ring yet — the carrying 'squillo' band is quiet. Very developable.";
}
function clarityDetail(s: number): string {
  return s >= 70
    ? "Clear, well-closed tone — low breath noise."
    : s >= 45
      ? "Slightly breathy; a bit of air escaping through the tone."
      : "Breathy/noisy tone — air leaking past the cords. Trainable with cord closure.";
}
function richDetail(s: number): string {
  return s >= 70
    ? "Full harmonic stack — a complex, 'thick' tone."
    : s >= 45
      ? "Moderately rich — a fair set of overtones."
      : "Sparse overtones — a thinner tone. Resonance tuning adds harmonics.";
}

// --- Spectrum math -------------------------------------------------------

function maxBandDb(db: number[], binHz: number, lo: number, hi: number): number {
  let max = -Infinity;
  const a = Math.max(1, Math.floor(lo / binHz));
  const b = Math.min(db.length - 1, Math.ceil(hi / binHz));
  for (let i = a; i <= b; i++) if (db[i] > max) max = db[i];
  return isFinite(max) ? max : -100;
}

/** Count harmonics of f0 that ride above the noise floor, and the spectral tilt. */
function harmonics(db: number[], binHz: number, f0: number): { count: number; tilt: number } {
  if (!db.length || f0 <= 0) return { count: 0, tilt: -12 };
  const floor = percentile(db, 0.5) + 8; // ~median + headroom
  const levels: { f: number; lvl: number }[] = [];
  for (let nH = 1; nH * f0 < 5000; nH++) {
    const freq = nH * f0;
    const bin = Math.round(freq / binHz);
    if (bin < 1 || bin >= db.length - 1) break;
    const lvl = Math.max(db[bin - 1], db[bin], db[bin + 1]);
    levels.push({ f: freq, lvl });
  }
  const count = levels.filter((h) => h.lvl > floor).length;
  // Tilt: dB per kHz from a least-squares fit over the harmonic peaks.
  const tilt = levels.length >= 3 ? slope(levels.map((h) => h.f / 1000), levels.map((h) => h.lvl)) : -12;
  return { count, tilt: clamp(tilt, -30, 0) };
}

function spectralCentroid(db: number[], binHz: number): number {
  let num = 0;
  let den = 0;
  const top = Math.min(db.length - 1, Math.floor(8000 / binHz));
  for (let i = 1; i <= top; i++) {
    const mag = 10 ** (db[i] / 20);
    num += i * binHz * mag;
    den += mag;
  }
  return den > 0 ? num / den : 0;
}

// --- Small numeric utilities --------------------------------------------

function mean(a: number[]): number {
  return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
}
function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}
function stddev(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)));
}
function meanAbsDelta(a: number[]): number {
  if (a.length < 2) return 0;
  let s = 0;
  for (let i = 1; i < a.length; i++) s += Math.abs(a[i] - a[i - 1]);
  return s / (a.length - 1);
}
function percentile(a: number[], p: number): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}
function slope(xs: number[], ys: number[]): number {
  const n = xs.length;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}
/** Map value in [lo,hi] → [0,100] (higher value = higher score). */
function lin(v: number, lo: number, hi: number): number {
  return clamp(((v - lo) / (hi - lo)) * 100, 0, 100);
}
/** Map value in [lo,hi] → [100,0] (lower value = higher score). */
function linInv(v: number, lo: number, hi: number): number {
  return clamp(100 - ((v - lo) / (hi - lo)) * 100, 0, 100);
}
