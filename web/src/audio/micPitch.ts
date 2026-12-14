// Live pitch detection from the microphone using pitchy's McLeod Pitch Method.
// Pulls a time-domain window from an AnalyserNode each time read() is called
// (the caller drives it from requestAnimationFrame).

import { PitchDetector } from "pitchy";
import { getAudioContext, resumeAudio } from "./audioContext";

/** Below this clarity, the reading is treated as "no pitch". */
const CLARITY_MIN = 0.8;
/** Plausible sung range; readings outside are rejected as noise/harmonics. */
const HZ_MIN = 70;
const HZ_MAX = 1200;

export interface Reading {
  hz: number | null;
  clarity: number;
}

/** A fuller per-frame readout for the voice analyzer. */
export interface AnalysisFrame {
  hz: number | null; // pitch in range, else null (clarity NOT gated — breathy frames pass)
  clarity: number; // periodicity 0..1 (proxy for HNR)
  rms: number; // time-domain level
  db: Float32Array; // frequency-domain magnitudes in dB (reused buffer — copy if retaining)
  binHz: number; // Hz per spectrum bin
}

export class MicPitch {
  private analyser: AnalyserNode | null = null;
  private detector: PitchDetector<Float32Array> | null = null;
  private buf: Float32Array<ArrayBuffer> | null = null;
  private freqBuf: Float32Array<ArrayBuffer> | null = null;
  private stream: MediaStream | null = null;
  private sink: GainNode | null = null;
  private boost: GainNode | null = null;
  private boostVal = 1;
  private recStream: MediaStream | null = null;
  enabled = false;

  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  get recording(): boolean {
    return this.recorder != null && this.recorder.state === "recording";
  }

  async enable(): Promise<void> {
    if (this.enabled) return;
    const ctx = getAudioContext();
    await resumeAudio(); // analyser stays silent while the context is suspended
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const src = ctx.createMediaStreamSource(this.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;

    // Boost the mic signal before analysis (helps quiet mics register).
    const boost = ctx.createGain();
    boost.gain.value = this.boostVal;
    src.connect(boost);
    boost.connect(analyser);
    this.boost = boost;

    // Record the *boosted* signal (not the raw mic) so Mic boost also makes your
    // take louder on replay/save. A limiter keeps high boost from clipping.
    const recLimiter = ctx.createDynamicsCompressor();
    recLimiter.threshold.value = -3;
    recLimiter.knee.value = 3;
    recLimiter.ratio.value = 20;
    recLimiter.attack.value = 0.002;
    recLimiter.release.value = 0.1;
    const recDest = ctx.createMediaStreamDestination();
    boost.connect(recLimiter);
    recLimiter.connect(recDest);
    this.recStream = recDest.stream;

    // Route the analyser to the destination through a MUTED gain. Without a path
    // to the destination the graph isn't pulled and the analyser never updates;
    // the zero gain keeps it silent (no monitoring/feedback).
    const sink = ctx.createGain();
    sink.gain.value = 0;
    analyser.connect(sink);
    sink.connect(ctx.destination);

    this.analyser = analyser;
    this.sink = sink;
    this.detector = PitchDetector.forFloat32Array(analyser.fftSize);
    this.buf = new Float32Array(this.detector.inputLength);
    this.freqBuf = new Float32Array(analyser.frequencyBinCount);
    this.enabled = true;
  }

  /**
   * Richer single-frame readout for the voice analyzer: pitch, periodicity,
   * level, and the dB magnitude spectrum. Unlike read(), pitch is gated only on
   * the plausible Hz range (not clarity) so breathy frames still report — that's
   * what makes a low HNR measurable rather than dropped.
   */
  analysisFrame(): AnalysisFrame {
    if (!this.analyser || !this.detector || !this.buf || !this.freqBuf) {
      return { hz: null, clarity: 0, rms: 0, db: new Float32Array(0), binHz: 0 };
    }
    this.analyser.getFloatTimeDomainData(this.buf);
    let sumSq = 0;
    for (const v of this.buf) sumSq += v * v;
    const rms = Math.sqrt(sumSq / this.buf.length);

    const sr = getAudioContext().sampleRate;
    const [hz, clarity] = this.detector.findPitch(this.buf, sr);
    this.analyser.getFloatFrequencyData(this.freqBuf);
    const inRange = hz >= HZ_MIN && hz <= HZ_MAX;
    return { hz: inRange ? hz : null, clarity, rms, db: this.freqBuf, binHz: sr / this.analyser.fftSize };
  }

  /** Amplify the mic signal feeding pitch detection (1 = unity). */
  setBoost(v: number): void {
    this.boostVal = v;
    if (this.boost) this.boost.gain.value = v;
  }

  /** Latest pitch reading, or { hz: null } when there's no clear pitch. */
  read(): Reading {
    if (!this.analyser || !this.detector || !this.buf) return { hz: null, clarity: 0 };
    this.analyser.getFloatTimeDomainData(this.buf);
    const sr = getAudioContext().sampleRate;
    const [hz, clarity] = this.detector.findPitch(this.buf, sr);
    if (clarity < CLARITY_MIN || hz < HZ_MIN || hz > HZ_MAX) {
      return { hz: null, clarity };
    }
    return { hz, clarity };
  }

  /** Begin capturing the mic to a recording (for later replay). */
  startRecording(): void {
    if (!this.stream || this.recorder) return;
    this.chunks = [];
    this.recorder = new MediaRecorder(this.recStream ?? this.stream);
    this.recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data);
    };
    this.recorder.start();
  }

  /** Pause/resume capture in lockstep with playback so song-time stays linear. */
  pauseRecording(): void {
    if (this.recorder?.state === "recording") this.recorder.pause();
  }
  resumeRecording(): void {
    if (this.recorder?.state === "paused") this.recorder.resume();
  }

  /** Stop recording and resolve the captured audio as a Blob (or null). */
  stopRecording(): Promise<Blob | null> {
    const rec = this.recorder;
    if (!rec || rec.state === "inactive") {
      this.recorder = null;
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      rec.onstop = () => {
        const blob = this.chunks.length ? new Blob(this.chunks, { type: rec.mimeType }) : null;
        this.recorder = null;
        resolve(blob);
      };
      rec.stop();
    });
  }

  /** Throw away any in-progress recording without producing a Blob. */
  discardRecording(): void {
    if (this.recorder) {
      try {
        this.recorder.ondataavailable = null;
        this.recorder.stop();
      } catch {
        /* already stopped */
      }
      this.recorder = null;
    }
    this.chunks = [];
  }

  disable(): void {
    this.discardRecording();
    this.recorder = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.sink?.disconnect();
    this.sink = null;
    this.boost?.disconnect();
    this.boost = null;
    this.recStream = null;
    this.analyser = null;
    this.detector = null;
    this.buf = null;
    this.freqBuf = null;
    this.enabled = false;
  }
}
