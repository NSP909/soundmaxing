// Playback transport. The instrumental and guide stems play through HTMLAudio
// elements so playbackRate can slow the song down with pitch preserved
// (`preservesPitch`) — an AudioBufferSourceNode can't do that. They're routed
// through gain nodes via MediaElementAudioSourceNode so volume (incl. >100%)
// and muting still work. The recorded take stays a decoded AudioBuffer because
// seeking MediaRecorder blobs in an <audio> element is unreliable; it plays at
// 1× and, started together with the (rate-scaled) instrumental, stays aligned.

import { getAudioContext, resumeAudio } from "./audioContext";

/** Set preservesPitch across engines/older type defs (cast to dodge lib gaps). */
function setPreservesPitch(el: HTMLMediaElement): void {
  const m = el as unknown as { preservesPitch?: boolean; mozPreservesPitch?: boolean };
  m.preservesPitch = true;
  m.mozPreservesPitch = true;
}

export class Player {
  private ctx: AudioContext;
  private mainGain: GainNode;
  private guideGain: GainNode;
  private voiceGain: GainNode;

  private instr: HTMLAudioElement | null = null;
  private instrSrc: MediaElementAudioSourceNode | null = null;

  private guideEl: HTMLAudioElement | null = null;
  private guideSrc: MediaElementAudioSourceNode | null = null;
  private guideOn = false;
  private guideVol = 1.5;
  // Seconds the guide stem plays ahead of the instrumental. The vocal and
  // instrumental stems aren't always trimmed to the same t=0, so this lets the
  // guide be nudged into sync by ear. Positive = guide plays earlier.
  private guideOffset = 0;

  // Recorded-voice take (decoded). t=0 maps to `voiceStart` song-time.
  private voiceBuffer: AudioBuffer | null = null;
  private voiceSource: AudioBufferSourceNode | null = null;
  private voiceStart = 0;
  private voiceOn = false;
  private voiceVol = 3.0;

  private rate = 1; // playback speed of the song (1 = normal)
  private _playing = false;
  private objectUrls: string[] = []; // created from File loads; revoked on reload

  /** Fired when playback reaches the end of the track. */
  onEnded: (() => void) | null = null;

  constructor() {
    this.ctx = getAudioContext();
    this.mainGain = this.ctx.createGain();
    this.mainGain.connect(this.ctx.destination);
    // Guide + recorded voice can be boosted well past unity (quiet stems/mics),
    // so each goes through a limiter: loud boosts get louder without clipping.
    this.guideGain = this.ctx.createGain();
    this.guideGain.gain.value = 0;
    this.guideGain.connect(this.makeLimiter());
    this.voiceGain = this.ctx.createGain();
    this.voiceGain.gain.value = 0;
    this.voiceGain.connect(this.makeLimiter());
  }

  private makeLimiter(): DynamicsCompressorNode {
    const c = this.ctx.createDynamicsCompressor();
    c.threshold.value = -6;
    c.knee.value = 6;
    c.ratio.value = 20;
    c.attack.value = 0.003;
    c.release.value = 0.15;
    c.connect(this.ctx.destination);
    return c;
  }

  // --- Loading ------------------------------------------------------------

  async load(file: File): Promise<void> {
    const url = URL.createObjectURL(file);
    this.objectUrls.push(url);
    return this.loadInstrumental(url);
  }
  async loadUrl(url: string): Promise<void> {
    return this.loadInstrumental(url);
  }

  private loadInstrumental(url: string): Promise<void> {
    this.stop();
    this.instrSrc?.disconnect();
    this.instr = null;
    const el = new Audio();
    setPreservesPitch(el);
    el.preload = "auto";
    el.playbackRate = this.rate;
    el.src = url;
    el.addEventListener("ended", () => {
      if (this._playing) {
        this._playing = false;
        this.onEnded?.();
      }
    });
    const src = this.ctx.createMediaElementSource(el);
    src.connect(this.mainGain);
    this.instr = el;
    this.instrSrc = src;
    return whenReady(el);
  }

  async loadGuideUrl(url: string): Promise<void> {
    this.clearGuide();
    const el = new Audio();
    setPreservesPitch(el);
    el.preload = "auto";
    el.playbackRate = this.rate;
    el.src = url;
    const src = this.ctx.createMediaElementSource(el);
    src.connect(this.guideGain);
    this.guideEl = el;
    this.guideSrc = src;
    await whenReady(el);
    if (this._playing && this.instr) {
      el.currentTime = this.guideTime();
      void el.play().catch(() => {});
    }
  }

  /** Where the guide stem should be, given the instrumental's time + offset. */
  private guideTime(): number {
    if (!this.instr) return 0;
    return Math.max(0, this.instr.currentTime + this.guideOffset);
  }

  // --- Transport ----------------------------------------------------------

  get loaded(): boolean {
    return this.instr != null && isFinite(this.instr.duration);
  }
  get playing(): boolean {
    return this._playing;
  }
  get duration(): number {
    return this.instr && isFinite(this.instr.duration) ? this.instr.duration : 0;
  }
  /**
   * Smoothed playback clock. `HTMLMediaElement.currentTime` only advances every
   * ~20–250 ms (browser-dependent), so drawing straight from it makes the
   * scrolling graph and lyrics stutter in steps. While playing, we advance
   * at a constant rate from `performance.now()` and phase-lock to the media
   * clock very gently. Paused → the raw media time.
   *
   * Each media update gives an offset sample `m - perfSeconds*rate`. Readings
   * are stale by a variable amount, which only ever makes the offset *smaller*,
   * so the max over a short window is the best estimate of true position. The
   * displayed offset slews toward it at ≤0.4 ms/frame (≈2.5% speed change, not
   * visible) with a 12 ms dead-band, so the scroll speed stays rock steady.
   * Big disagreements (seek, stall, tab wake-up) snap instantly.
   */
  private clkOffset = NaN; // displayed: time = perfSec*rate + clkOffset
  private clkLastMedia = -1;
  private clkSamples: { p: number; off: number }[] = [];
  private clkRate = 1;
  currentTime(): number {
    const el = this.instr;
    if (!el) return 0;
    const m = el.currentTime;
    const rate = el.playbackRate || 1;
    if (!this._playing || el.paused || el.seeking || rate !== this.clkRate) {
      this.clkOffset = NaN;
      this.clkLastMedia = -1;
      this.clkSamples.length = 0;
      this.clkRate = rate;
      return m;
    }
    const p = performance.now();
    const ps = (p / 1000) * rate;
    if (m !== this.clkLastMedia) {
      this.clkLastMedia = m;
      this.clkSamples.push({ p, off: m - ps });
    }
    while (this.clkSamples.length > 1 && p - this.clkSamples[0].p > 1000) this.clkSamples.shift();
    let best = -Infinity;
    for (const s of this.clkSamples) if (s.off > best) best = s.off;

    if (isNaN(this.clkOffset) || Math.abs(best - this.clkOffset) > 0.25) {
      this.clkOffset = best; // first frame, seek, or stall: snap
      // drop stale pre-jump samples so the window reflects the new position
      this.clkSamples = this.clkSamples.filter((s) => Math.abs(s.off - best) <= 0.25);
    } else {
      const err = best - this.clkOffset;
      const DEAD = 0.012;
      const STEP = 0.0004;
      if (err > DEAD) this.clkOffset += Math.min(STEP, err - DEAD);
      else if (err < -DEAD) this.clkOffset -= Math.min(STEP, -err - DEAD);
    }
    return ps + this.clkOffset;
  }

  /** Set the playback speed (instrumental + guide). Pitch is preserved. */
  setRate(rate: number): void {
    this.rate = rate;
    if (this.instr) this.instr.playbackRate = rate;
    if (this.guideEl) this.guideEl.playbackRate = rate;
    // The recorded voice stays at 1× — it was captured in real time, so it
    // aligns with the rate-scaled instrumental when they start together.
  }

  async play(): Promise<void> {
    if (!this.instr || this._playing) return;
    await resumeAudio();
    if (this.instr.currentTime >= this.instr.duration) this.instr.currentTime = 0;
    this.instr.playbackRate = this.rate;
    try {
      await this.instr.play();
    } catch {
      return; // blocked (autoplay) — leave state stopped
    }
    this._playing = true;
    this.startGuide();
    this.startVoice();
  }

  pause(): void {
    if (!this._playing) return;
    this.instr?.pause();
    this.guideEl?.pause();
    this.stopVoiceSource();
    this._playing = false;
  }

  /** Jump to song-time `t`, preserving play/pause state. */
  seek(t: number): void {
    if (!this.instr) return;
    const clamped = Math.max(0, Math.min(t, this.duration || t));
    this.instr.currentTime = clamped;
    this.clkOffset = NaN; // re-anchor the smoothed clock at the new spot
    this.clkSamples.length = 0;
    this.clkLastMedia = -1;
    if (this.guideEl) this.guideEl.currentTime = this.guideTime();
    this.stopVoiceSource();
    if (this._playing) this.startVoice();
  }

  // --- Guide track --------------------------------------------------------

  get guideAvailable(): boolean {
    return this.guideEl != null;
  }
  get guideEnabled(): boolean {
    return this.guideOn;
  }
  setGuide(on: boolean): void {
    this.guideOn = on;
    this.guideGain.gain.value = on ? this.guideVol : 0;
    // Element stays playing in sync (gain controls audibility); start it if a
    // take is already running and it isn't playing yet.
    if (on && this._playing && this.guideEl && this.guideEl.paused) this.startGuide();
  }
  setGuideVolume(v: number): void {
    this.guideVol = v;
    if (this.guideOn) this.guideGain.gain.value = v;
  }
  clearGuide(): void {
    this.guideOn = false;
    this.guideGain.gain.value = 0;
    this.guideEl?.pause();
    this.guideSrc?.disconnect();
    this.guideEl = null;
    this.guideSrc = null;
  }

  private startGuide(): void {
    if (!this.guideEl || !this.instr) return;
    this.guideEl.currentTime = this.guideTime();
    this.guideEl.playbackRate = this.rate;
    void this.guideEl.play().catch(() => {});
  }

  /** Guide-vs-instrumental sync nudge, in seconds (positive = guide earlier). */
  get guideOffsetSec(): number {
    return this.guideOffset;
  }
  setGuideOffset(sec: number): void {
    this.guideOffset = sec;
    // Re-sync immediately so the change is audible without a seek.
    if (this.guideEl && this.instr) this.guideEl.currentTime = this.guideTime();
  }

  // --- Recorded-voice replay ---------------------------------------------

  async loadVoiceBlob(blob: Blob, startSongTime: number): Promise<void> {
    this.voiceBuffer = await this.ctx.decodeAudioData(await blob.arrayBuffer());
    this.voiceStart = startSongTime;
  }
  clearVoice(): void {
    this.voiceBuffer = null;
    this.stopVoiceSource();
  }
  get voiceAvailable(): boolean {
    return this.voiceBuffer != null;
  }
  setVoice(on: boolean): void {
    this.voiceOn = on;
    this.voiceGain.gain.value = on ? this.voiceVol : 0;
    if (on && this._playing && !this.voiceSource) this.startVoice();
  }
  setVoiceVolume(v: number): void {
    this.voiceVol = v;
    if (this.voiceOn) this.voiceGain.gain.value = v;
  }

  private startVoice(): void {
    if (!this.voiceBuffer || !this.instr) return;
    const offset = this.instr.currentTime - this.voiceStart;
    if (offset < 0 || offset >= this.voiceBuffer.duration) return;
    const v = this.ctx.createBufferSource();
    v.buffer = this.voiceBuffer;
    v.connect(this.voiceGain);
    v.start(0, offset);
    this.voiceSource = v;
  }
  private stopVoiceSource(): void {
    if (this.voiceSource) {
      const v = this.voiceSource;
      this.voiceSource = null;
      try {
        v.stop();
      } catch {
        /* already stopped */
      }
    }
  }

  /** Instrumental playback volume (1 = unity, up to 1.5 for boost). */
  setVolume(v: number): void {
    this.mainGain.gain.value = v;
  }

  private stop(): void {
    this.instr?.pause();
    this.guideEl?.pause();
    this.stopVoiceSource();
    this._playing = false;
    for (const u of this.objectUrls.splice(0)) URL.revokeObjectURL(u);
  }
}

/** Resolve once a media element knows its duration (or reject on error). */
function whenReady(el: HTMLAudioElement): Promise<void> {
  if (isFinite(el.duration) && el.duration > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    el.addEventListener("loadedmetadata", () => resolve(), { once: true });
    el.addEventListener("error", () => reject(new Error("audio load failed")), { once: true });
  });
}
