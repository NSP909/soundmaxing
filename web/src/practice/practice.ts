// Dedicated section-practice screen: a full-screen, three-stage flow built for
// drilling one passage at a time.
//
//   1. Base note — hear + match the section's starting pitch and hold it in tune
//      to unlock (skippable). Stops singers from practicing in the wrong octave.
//   2. Sing      — bounded playback of just the section with the live piano-roll
//      feedback, a lead-in count, and the active lyric line.
//   3. Score     — instant on-pitch % + the spots you drifted, with one-tap
//      "Sing again", "Replay my take", "Base note", and "Exit".
//
// It drives the shared Player / MicPitch / AppState while active; main.ts parks
// its own render loop so the two never fight over the mic or transport.

import type { AppState } from "../state";
import type { Player } from "../audio/player";
import type { MicPitch } from "../audio/micPitch";
import { PianoRoll } from "../graph/pianoRoll";
import { getAudioContext, resumeAudio } from "../audio/audioContext";
import { hzToMidi, midiToHz, midiToName, centsBetween } from "../pitch/pitchModel";
import type { SongData } from "../types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Seconds the base note must be held in tune before practice unlocks. */
const HOLD_SEC = 1.4;
/** Reference frames below this voiced probability are treated as silence. */
const REF_VOICED_MIN = 0.5;

/** A selected passage to practice (song-time seconds). */
export interface PracticeWindow {
  startT: number; // padded window start (playback begins here)
  endT: number; // padded window end (take auto-finishes here)
  lyricStartT: number; // song-time the first lyric word actually begins
  label: string; // human label for the banner
}

type Stage = "base" | "sing" | "score";

export class Practice {
  active = false;

  private roll: PianoRoll;
  private raf = 0;
  private stage: Stage = "base";
  private win: PracticeWindow | null = null;
  private prevNow = 0;

  // Base-note gate.
  private targetMidi = 60;
  private targetHz = midiToHz(60);
  private hold = 0;
  private unlocked = false;

  // Take recording + replay.
  private recStartT = 0;
  private recEndT = 0;
  private recording = false;
  private voiceReady = false;
  private singing = false;
  private replaying = false;

  // Practice speed (pitch-preserved). takeRate is the speed the current take was
  // recorded at, so its replay plays back at the same speed and stays aligned.
  private speed = 1;
  private takeRate = 1;

  // Stage containers.
  private baseEl = $("prBase");
  private singEl = $("prSing");
  private scoreEl = $("prScore");

  constructor(
    private state: AppState,
    private player: Player,
    private mic: MicPitch,
    private syncMicBtn: (on: boolean) => void,
    private onExit: () => void,
  ) {
    this.roll = new PianoRoll($<HTMLCanvasElement>("pRoll"));
    this.loop = this.loop.bind(this);
    this.wire();
  }

  // --- Entry / exit -------------------------------------------------------

  enter(win: PracticeWindow): void {
    if (!this.state.song) return;
    this.win = win;
    this.active = true;
    this.roll.setSong(this.state.song);

    $("prLabel").textContent = win.label;
    $("prWindow").textContent = `${fmt(win.startT)} → ${fmt(win.endT)}  ·  ${(win.endT - win.startT).toFixed(1)}s`;
    $("practice").hidden = false;

    this.goBase();
    this.prevNow = this.player.currentTime();
    this.raf = requestAnimationFrame(this.loop);
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.raf);
    this.replaying = false;
    this.singing = false;
    this.player.setVoice(false);
    this.player.pause();
    this.player.setRate(1); // restore normal speed for the main screen
    this.mic.discardRecording();
    this.recording = false;
    $("practice").hidden = true;
    this.onExit();
  }

  // --- Stage switching ----------------------------------------------------

  private showStage(stage: Stage): void {
    this.baseEl.hidden = stage !== "base";
    this.singEl.hidden = stage !== "sing";
    this.scoreEl.hidden = stage !== "score";
    if (stage === "sing") {
      // Canvas was display:none; force a reflow so resize() reads real metrics.
      void this.singEl.offsetHeight;
      this.roll.resize();
    }
  }

  // --- Stage 1: base note -------------------------------------------------

  /** (Re)compute the section's base note for the current octave setting. */
  private computeBaseNote(): void {
    const base = baseNoteAt(this.state.song!, this.win!.startT, this.state.settings.octaveShift);
    if (base != null) {
      this.targetMidi = base;
      this.targetHz = midiToHz(base);
    }
  }

  private goBase(): void {
    this.computeBaseNote();
    this.stage = "base";
    this.unlocked = false;
    this.hold = 0;
    this.showStage("base");
    $("prBaseNote").textContent = midiToName(this.targetMidi);
    $("prBaseMic").hidden = this.mic.enabled;
    $("prBaseHint").textContent = this.mic.enabled
      ? "Match the note and hold it steady to begin."
      : "Enable your mic, then match the note and hold it.";
    this.setHoldFill();
    this.playTone();
  }

  /** Play the target pitch as a short sine tone so the singer can hear it. */
  private playTone(): void {
    const ctx = getAudioContext();
    void resumeAudio();
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = this.targetHz;
    osc.connect(g);
    g.connect(ctx.destination);
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.2, t + 0.02);
    g.gain.setValueAtTime(0.2, t + 0.7);
    g.gain.linearRampToValueAtTime(0, t + 0.92);
    osc.start(t);
    osc.stop(t + 0.95);
  }

  private updateBase(hz: number | null, dt: number): void {
    if (this.unlocked) return; // frozen on "✓ locked in" until the take starts
    const tol = this.state.settings.tolCents;
    const needle = $("prNeedle");
    const centsEl = $("prBaseCents");

    const noteEl = $("prBaseNote");
    if (hz == null) {
      centsEl.textContent = this.mic.enabled ? "sing the note…" : "enable your mic to begin";
      centsEl.className = "pr-cents";
      needle.style.left = "50%";
      needle.classList.remove("in");
      noteEl.classList.remove("in");
      this.hold = Math.max(0, this.hold - dt);
      this.setHoldFill();
      return;
    }

    const cents = centsBetween(hz, this.targetHz);
    const detectedMidi = Math.round(hzToMidi(hz));
    const semis = detectedMidi - this.targetMidi; // +ve = sharp / too high
    const onNote = semis === 0;
    const inTune = onNote && Math.abs(cents) <= tol;
    const clamped = Math.max(-50, Math.min(50, cents));
    needle.style.left = `${50 + clamped}%`;
    needle.classList.toggle("in", inTune);
    noteEl.classList.toggle("in", inTune);

    if (onNote) {
      // Right note — just the fine cents offset.
      const sign = cents > 0 ? "+" : "";
      centsEl.textContent = inTune ? `${sign}${Math.round(cents)}¢ · in tune` : `${sign}${Math.round(cents)}¢`;
      centsEl.className = inTune ? "pr-cents in" : "pr-cents";
    } else {
      // Wrong note — name what they're actually on, and how far it is.
      const n = Math.abs(semis);
      const dir = semis > 0 ? "too high — come down ↓" : "too low — go up ↑";
      centsEl.textContent = `you're on ${midiToName(detectedMidi)} · ${n} semitone${n > 1 ? "s" : ""} ${dir}`;
      centsEl.className = "pr-cents off";
    }

    this.hold = inTune ? this.hold + dt : Math.max(0, this.hold - dt * 0.7);
    this.setHoldFill();
    if (this.hold >= HOLD_SEC && !this.unlocked) {
      this.unlocked = true;
      centsEl.textContent = "✓ locked in";
      $("prBaseHint").textContent = "Nice — here we go!";
      setTimeout(() => {
        if (this.active && this.stage === "base") this.startSing();
      }, 650);
    }
  }

  private setHoldFill(): void {
    const pct = Math.min(1, this.hold / HOLD_SEC) * 100;
    $("prHoldFill").style.width = `${pct}%`;
  }

  // --- Stage 2: sing ------------------------------------------------------

  private startSing(): void {
    this.stage = "sing";
    this.showStage("sing");
    this.reflectGuide();
    void this.beginTake();
  }

  /** Sync the guide-vocals toggle + volume slider to the player's state. */
  private reflectGuide(): void {
    const avail = this.player.guideAvailable;
    $("prGuide").hidden = !avail;
    $("prGuideVol").hidden = !avail;
    $("prGuideSync").hidden = !avail;
    $("prGuide").classList.toggle("on", this.player.guideEnabled);
  }

  private async beginTake(): Promise<void> {
    const win = this.win!;
    this.clearRecording();
    this.state.resetSession();
    this.takeRate = this.speed;
    this.player.setRate(this.speed);
    this.player.seek(win.startT);
    this.prevNow = win.startT;
    await this.player.play();
    this.singing = true;
    $("prPlay").textContent = "⏸ Pause";
    if (this.mic.enabled) {
      this.mic.startRecording();
      this.recStartT = this.player.currentTime();
      this.recording = true;
    }
  }

  private togglePlay(): void {
    if (this.replaying) {
      this.stopReplay();
      return;
    }
    const win = this.win!;
    if (this.player.playing) {
      this.player.pause();
      this.mic.pauseRecording();
      this.singing = false;
      $("prPlay").textContent = "▶ Resume";
      return;
    }
    const now = this.player.currentTime();
    if (now < win.startT || now >= win.endT - 0.05) {
      void this.beginTake(); // finished or out of range → fresh take
    } else {
      void this.player.play();
      if (this.recording) this.mic.resumeRecording();
      this.singing = true;
      $("prPlay").textContent = "⏸ Pause";
    }
  }

  private async finishTake(): Promise<void> {
    const win = this.win!;
    this.recEndT = Math.min(this.player.currentTime(), win.endT);
    this.player.pause();
    this.singing = false;
    if (this.recording) {
      this.recording = false;
      const blob = await this.mic.stopRecording();
      if (blob && blob.size > 0) {
        try {
          // The pitch trace is latency-compensated (shifted earlier) so it lines
          // up with the reference; the raw audio isn't. Pull the voice's start
          // reference earlier by the same latency so replay audio matches the
          // trace + reference on screen instead of lagging them.
          const latSec = this.state.settings.latencyMs / 1000;
          await this.player.loadVoiceBlob(blob, this.recStartT - latSec);
          this.voiceReady = true;
        } catch {
          /* keep going without replay if decode fails */
        }
      }
    }
    this.goScore();
  }

  private updateSingHud(now: number): void {
    const win = this.win!;
    const rel = Math.max(0, now - win.startT);
    $("prTime").textContent = `${fmt(rel)} / ${fmt(win.endT - win.startT)}`;
    const acc = this.state.accuracy();
    $("prLiveAcc").textContent = acc == null ? "" : `${Math.round(acc * 100)}% on pitch`;

    const lyric = $("prLyric");
    if (now < win.lyricStartT) {
      const s = Math.ceil(win.lyricStartT - now);
      lyric.textContent = s > 0 ? `Get ready… ${s}` : "";
      lyric.classList.add("dim");
    } else {
      const li = this.state.activeLine;
      lyric.textContent = li >= 0 ? this.state.song!.lines[li].text || "♪" : "";
      lyric.classList.remove("dim");
    }
  }

  // --- Stage 3: score -----------------------------------------------------

  private goScore(): void {
    this.stage = "score";
    this.showStage("score");
    const acc = this.state.accuracy();
    const pctEl = $("prScorePct");
    const subEl = $("prScoreSub");

    if (acc == null) {
      pctEl.textContent = "—";
      pctEl.className = "pr-score-pct";
      subEl.textContent = this.mic.enabled
        ? "No clear pitch was captured — sing a little louder, or bump Mic boost."
        : "Mic was off, so there's nothing to score. Enable it and try again.";
    } else {
      const pct = Math.round(acc * 100);
      pctEl.textContent = `${pct}%`;
      pctEl.className = `pr-score-pct ${pct >= 85 ? "good" : pct >= 60 ? "ok" : "bad"}`;
      subEl.textContent = `on pitch (within ${this.state.settings.tolCents}¢)`;
    }

    const flagged = this.state.flaggedWords();
    const body = $("prScoreBody");
    if (acc != null && flagged.length === 0) {
      body.innerHTML =
        acc >= 0.8
          ? `<p class="pr-clean">🎯 No sustained drift — clean take!</p>`
          : `<p class="pr-clean">No single word drifted long enough to flag — keep tightening your pitch.</p>`;
    } else if (flagged.length) {
      const rows = flagged
        .slice(0, 8)
        .map((f) => {
          const avg = f.count ? f.sumAbsCents / f.count : 0;
          return `<tr><td class="mono">${fmt(f.t)}</td><td>${escapeHtml(f.word)}</td>
            <td class="cents">±${avg.toFixed(0)}¢</td><td class="mono">${f.flaggedDur.toFixed(1)}s</td></tr>`;
        })
        .join("");
      body.innerHTML = `<table><thead><tr><th>Time</th><th>Word</th><th>Avg off</th><th>Held</th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    } else {
      body.innerHTML = "";
    }

    const replayBtn = $<HTMLButtonElement>("prReplay");
    replayBtn.hidden = !this.voiceReady;
    $("prVoiceVol").hidden = !this.voiceReady;
  }

  // --- Replay -------------------------------------------------------------

  private startReplay(): void {
    if (!this.voiceReady) return;
    this.replaying = true;
    this.showStage("sing");
    this.reflectGuide();
    $("prPlay").textContent = "⏹ Stop replay";
    this.player.setRate(this.takeRate); // match the speed the take was sung at
    this.player.setVoice(true);
    this.player.seek(this.recStartT);
    this.prevNow = this.recStartT;
    void this.player.play();
  }

  private stopReplay(): void {
    if (!this.replaying) return;
    this.replaying = false;
    this.player.setVoice(false);
    this.player.pause();
    this.player.setRate(this.speed); // back to the live practice speed
    this.goScore();
  }

  // --- Shared helpers -----------------------------------------------------

  private clearRecording(): void {
    this.mic.discardRecording();
    this.player.setVoice(false);
    this.player.clearVoice();
    this.recording = false;
    this.voiceReady = false;
  }

  private wire(): void {
    $("prTone").addEventListener("click", () => this.playTone());
    $("prSkip").addEventListener("click", () => {
      if (this.stage === "base") this.startSing();
    });
    $("prBaseMic").addEventListener("click", async () => {
      try {
        await this.mic.enable();
        this.syncMicBtn(true);
        $("prBaseMic").hidden = true;
        $("prBaseHint").textContent = "Match the note and hold it steady to begin.";
      } catch (e) {
        $("prBaseHint").textContent = `mic blocked: ${(e as Error).message}`;
      }
    });

    $("prPlay").addEventListener("click", () => this.togglePlay());
    $("prGuide").addEventListener("click", () => {
      const on = !this.player.guideEnabled;
      this.player.setGuide(on);
      $("prGuide").classList.toggle("on", on);
    });

    $("prSpeed").addEventListener("input", () => {
      this.speed = +$<HTMLInputElement>("prSpeed").value;
      $("prSpeedOut").textContent = this.speed.toFixed(2).replace(/0$/, "");
      // Apply live unless we're replaying a take (which owns its own rate).
      if (!this.replaying) this.player.setRate(this.speed);
    });

    $("prAgain").addEventListener("click", () => this.startSing());
    $("prReplay").addEventListener("click", () => this.startReplay());
    $("prRebase").addEventListener("click", () => this.goBase());
    $("prExit").addEventListener("click", () => this.exit());
    $("prExit2").addEventListener("click", () => this.exit());
  }

  // --- Per-frame loop -----------------------------------------------------

  private loop(): void {
    if (!this.active) return;
    const now = this.player.currentTime();
    const dt = now - this.prevNow;
    this.state.setActiveTime(now);

    if (this.replaying) {
      this.roll.syncScrub(now, this.state.settings.zoomSec);
      this.roll.render(now, this.state.live, this.state.settings);
      this.updateSingHud(now);
      if (this.player.playing && now >= this.recEndT - 0.02) this.stopReplay();
    } else if (this.stage === "base") {
      const r = this.mic.enabled ? this.mic.read() : { hz: null, clarity: 0 };
      this.updateBase(r.hz, dt > 0 ? dt : 0);
    } else if (this.stage === "sing") {
      if (this.singing && this.player.playing && this.mic.enabled) {
        const { hz, clarity } = this.mic.read();
        // latencyMs is a fixed wall-clock delay; song-time advances at `speed`,
        // so scale the offset by speed or it over-corrects when slowed down.
        const sampleT = now - (this.state.settings.latencyMs / 1000) * this.speed;
        this.state.pushLive(sampleT, hz, clarity, dt > 0 ? dt : 0);
      }
      this.roll.syncScrub(now, this.state.settings.zoomSec);
      this.roll.render(now, this.state.live, this.state.settings);
      this.updateSingHud(now);
      if (this.singing && this.player.playing && now >= this.win!.endT - 0.02) void this.finishTake();
    }

    this.prevNow = now;
    this.raf = requestAnimationFrame(this.loop);
  }
}

/** First voiced reference note at/after `fromT`, as a MIDI number (octave-shifted). */
function baseNoteAt(song: SongData, fromT: number, octaveShift: number): number | null {
  const f = song.frames;
  const t0 = f.t.length ? f.t[0] : 0;
  let i = Math.max(0, Math.floor((fromT - t0) * song.fps));
  for (; i < f.f0.length; i++) {
    const hz = f.f0[i];
    if (hz != null && f.voiced[i] >= REF_VOICED_MIN) {
      return Math.round(hzToMidi(hz * 2 ** octaveShift));
    }
  }
  return null;
}

function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}
