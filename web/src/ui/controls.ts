// DOM wiring: file loaders, transport, settings sliders, synced lyrics, and the
// end-of-session summary. The render* methods are called from the main loop.

import type { AppState } from "../state";
import { hzToMidi, midiToHz, midiToName, centsBetween } from "../pitch/pitchModel";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export class UI {
  readonly songSelect = $<HTMLSelectElement>("songSelect");
  readonly instrumentalInput = $<HTMLInputElement>("instrumentalInput");
  readonly songInput = $<HTMLInputElement>("songInput");
  readonly loadStatus = $<HTMLElement>("loadStatus");
  readonly playBtn = $<HTMLButtonElement>("playBtn");
  readonly stopBtn = $<HTMLButtonElement>("stopBtn");
  readonly replayBtn = $<HTMLButtonElement>("replayBtn");
  readonly voiceVol = $<HTMLInputElement>("voiceVol");
  readonly saveBtn = $<HTMLButtonElement>("saveBtn");
  readonly micBtn = $<HTMLButtonElement>("micBtn");
  readonly tunerBtn = $<HTMLButtonElement>("tunerBtn");
  readonly sectionsBtn = $<HTMLButtonElement>("sectionsBtn");
  readonly guideBtn = $<HTMLButtonElement>("guideBtn");
  readonly guideVol = $<HTMLInputElement>("guideVol");
  readonly guideSync = $<HTMLElement>("guideSync");
  readonly guideSyncDown = $<HTMLButtonElement>("guideSyncDown");
  readonly guideSyncUp = $<HTMLButtonElement>("guideSyncUp");
  private guideSyncOut = $<HTMLElement>("guideSyncOut");
  // The Practice screen mirrors the same nudge readout.
  readonly prGuideSync = $<HTMLElement>("prGuideSync");
  readonly prGuideSyncDown = $<HTMLButtonElement>("prGuideSyncDown");
  readonly prGuideSyncUp = $<HTMLButtonElement>("prGuideSyncUp");
  private prGuideSyncOut = $<HTMLElement>("prGuideSyncOut");
  readonly seek = $<HTMLInputElement>("seek");
  readonly timeEl = $<HTMLElement>("time");
  readonly accuracyEl = $<HTMLElement>("accuracy");
  readonly lyricsEl = $<HTMLElement>("lyrics");
  readonly summaryEl = $<HTMLElement>("summary");
  readonly summaryBody = $<HTMLElement>("summaryBody");

  // Public so the Practice screen can mirror them (see main.ts settings mirror).
  readonly tol = $<HTMLInputElement>("tol");
  readonly lat = $<HTMLInputElement>("lat");
  readonly zoom = $<HTMLInputElement>("zoom");
  readonly oct = $<HTMLInputElement>("oct");
  readonly vol = $<HTMLInputElement>("vol");
  readonly boost = $<HTMLInputElement>("boost");
  private seeking = false;

  // Tuner panel.
  readonly tunerEl = $<HTMLElement>("tuner");
  readonly tunerMic = $<HTMLButtonElement>("tunerMic");
  private tunerTarget = $<HTMLSelectElement>("tunerTarget");
  private tunerNote = $<HTMLElement>("tunerNote");
  private tunerCents = $<HTMLElement>("tunerCents");
  private tunerNeedle = $<HTMLElement>("tunerNeedle");
  private tunerHint = $<HTMLElement>("tunerHint");
  tunerOpen = false;

  // Section-practice panel.
  readonly sectionsEl = $<HTMLElement>("sections");
  readonly sectionList = $<HTMLElement>("sectionList");
  readonly sectionHint = $<HTMLElement>("sectionHint");
  readonly sectionRange = $<HTMLElement>("sectionRange");
  readonly practiceBtn = $<HTMLButtonElement>("practiceBtn");
  readonly clearSection = $<HTMLButtonElement>("clearSection");
  readonly startBuf = $<HTMLInputElement>("startBuf");
  readonly endBuf = $<HTMLInputElement>("endBuf");
  sectionsOpen = false;

  constructor(private state: AppState) {
    this.bindSettings();
    this.populateTunerTargets();
    $("closeSummary").addEventListener("click", () => (this.summaryEl.hidden = true));
    $("closeTuner").addEventListener("click", () => this.closeTuner());
    $("closeSections").addEventListener("click", () => this.closeSections());
    this.seek.addEventListener("pointerdown", () => (this.seeking = true));
    this.seek.addEventListener("pointerup", () => (this.seeking = false));
  }

  private populateTunerTargets() {
    // C2 (midi 36) up to C5 (midi 72); default to C4 (midi 60).
    for (let m = 36; m <= 72; m++) {
      const opt = document.createElement("option");
      opt.value = String(m);
      opt.textContent = midiToName(m);
      if (m === 60) opt.selected = true;
      this.tunerTarget.append(opt);
    }
  }

  openTuner() {
    this.tunerOpen = true;
    this.tunerEl.hidden = false;
    this.tunerBtn.classList.add("on");
  }
  closeTuner() {
    this.tunerOpen = false;
    this.tunerEl.hidden = true;
    this.tunerBtn.classList.remove("on");
  }

  // --- Section practice ---------------------------------------------------

  openSections() {
    this.sectionsOpen = true;
    this.sectionsEl.hidden = false;
    this.sectionsBtn.classList.add("on");
  }
  closeSections() {
    this.sectionsOpen = false;
    this.sectionsEl.hidden = true;
    this.sectionsBtn.classList.remove("on");
  }

  /** Render the full lyric list as a clickable picker, highlighting the range. */
  renderSectionList(
    lines: { t: number; text: string }[],
    selStart: number,
    selEnd: number,
    onClick: (i: number) => void,
  ) {
    const hi = selEnd >= 0 ? selEnd : selStart;
    this.sectionList.innerHTML = "";
    lines.forEach((ln, i) => {
      const row = document.createElement("div");
      row.className = "section-row";
      if (i === selStart) row.classList.add("sel-start");
      if (selEnd >= 0 && i === selEnd) row.classList.add("sel-end");
      if (selStart >= 0 && i >= selStart && i <= hi) row.classList.add("in-range");
      const t = document.createElement("span");
      t.className = "srow-t mono";
      t.textContent = fmt(ln.t);
      const txt = document.createElement("span");
      txt.className = "srow-text";
      txt.textContent = ln.text || "♪";
      row.append(t, txt);
      row.addEventListener("click", () => onClick(i));
      this.sectionList.append(row);
    });
  }

  /** Footer readout + Practice-button enablement for the section picker. */
  setSectionRange(text: string, ready: boolean) {
    this.sectionRange.textContent = text;
    this.practiceBtn.disabled = !ready;
  }

  setTunerMic(on: boolean) {
    this.tunerMic.classList.toggle("on", on);
    this.tunerMic.disabled = on;
    this.tunerMic.textContent = on ? "🎙 Mic on" : "🎙 Enable mic";
    this.tunerHint.textContent = on
      ? "Sing and match the needle to the center."
      : "Click “Enable mic”, allow access, then sing.";
  }

  /** Live tuner readout: how close the sung pitch is to the selected target. */
  updateTuner(hz: number | null, clarity: number, tolCents: number) {
    const targetMidi = +this.tunerTarget.value;
    if (hz == null) {
      this.tunerNote.textContent = "—";
      this.tunerNote.classList.remove("in");
      // Distinguish "no signal" from "signal but unclear pitch" to aid debugging.
      this.tunerCents.textContent = clarity > 0.2 ? "listening… (unclear)" : "sing to begin";
      this.tunerNeedle.style.left = "50%";
      this.tunerNeedle.classList.remove("in");
      return;
    }
    const cents = centsBetween(hz, midiToHz(targetMidi));
    const onTarget = Math.round(hzToMidi(hz)) === targetMidi;
    const inTune = onTarget && Math.abs(cents) <= tolCents;

    this.tunerNote.textContent = midiToName(hzToMidi(hz));
    this.tunerNote.classList.toggle("in", inTune);
    const sign = cents > 0 ? "+" : "";
    this.tunerCents.textContent = `${sign}${Math.round(cents)}¢ from ${midiToName(targetMidi)}`;

    const clamped = Math.max(-50, Math.min(50, cents));
    this.tunerNeedle.style.left = `${50 + clamped}%`;
    this.tunerNeedle.classList.toggle("in", Math.abs(cents) <= tolCents);
  }

  private bindSettings() {
    const s = this.state.settings;
    const sync = () => {
      s.tolCents = +this.tol.value;
      s.latencyMs = +this.lat.value;
      s.zoomSec = +this.zoom.value;
      s.octaveShift = +this.oct.value;
      $("tolOut").textContent = this.tol.value;
      $("latOut").textContent = this.lat.value;
      $("zoomOut").textContent = (+this.zoom.value).toFixed(1);
      const o = +this.oct.value;
      $("octOut").textContent = o > 0 ? `+${o}` : String(o);
    };
    [this.tol, this.lat, this.zoom, this.oct].forEach((el) => el.addEventListener("input", sync));
    sync();
  }

  setStatus(text: string) {
    this.loadStatus.textContent = text;
  }

  /** Populate the song-preset picker. */
  setSongOptions(opts: { value: string; label: string }[]) {
    this.songSelect.innerHTML = "";
    for (const o of opts) {
      const el = document.createElement("option");
      el.value = o.value;
      el.textContent = o.label;
      this.songSelect.append(el);
    }
    this.songSelect.hidden = opts.length === 0;
  }

  enableTransport(duration: number) {
    this.playBtn.disabled = false;
    this.stopBtn.disabled = false;
    this.seek.disabled = false;
    this.seek.max = String(Math.max(1, Math.round(duration * 10)));
  }

  /** Reveal the replay + save controls once a recording exists. */
  enableReplay() {
    this.replayBtn.hidden = false;
    this.replayBtn.disabled = false;
    this.voiceVol.hidden = false;
    this.saveBtn.hidden = false;
  }
  disableReplay() {
    this.replayBtn.hidden = true;
    this.voiceVol.hidden = true;
    this.saveBtn.hidden = true;
  }
  setReplaying(on: boolean) {
    this.replayBtn.classList.toggle("on", on);
    this.replayBtn.textContent = on ? "⏹ Stop replay" : "↻ Replay";
  }

  setPlaying(playing: boolean) {
    this.playBtn.textContent = playing ? "⏸ Pause" : "▶ Play";
  }

  setMicOn(on: boolean) {
    this.micBtn.classList.toggle("on", on);
    this.micBtn.textContent = on ? "🎙 Mic on" : "🎙 Enable mic";
  }

  /** Reveal the guide-vocals controls once a vocal stem is available. */
  enableGuide() {
    this.guideBtn.hidden = false;
    this.guideVol.hidden = false;
    this.guideSync.hidden = false;
  }
  /** Hide the guide-vocals controls (song has no vocal stem). */
  disableGuide() {
    this.guideBtn.hidden = true;
    this.guideVol.hidden = true;
    this.guideSync.hidden = true;
  }

  /** Render the guide sync nudge readout (offset in seconds, + = guide earlier). */
  setGuideOffset(sec: number) {
    const ms = Math.round(sec * 1000);
    const sign = ms > 0 ? "+" : ms < 0 ? "−" : "";
    this.guideSyncOut.textContent = `${sign}${Math.abs(ms)} ms`;
    this.prGuideSyncOut.textContent = this.guideSyncOut.textContent;
    this.guideSyncOut.classList.toggle("nz", ms !== 0);
    this.prGuideSyncOut.classList.toggle("nz", ms !== 0);
  }

  setGuideOn(on: boolean) {
    this.guideBtn.classList.toggle("on", on);
    this.guideBtn.textContent = on ? "🎵 Vocals on" : "🎵 Guide vocals";
  }

  /** Called when the user drags the seek slider; returns target song-time. */
  bindSeek(onSeek: (t: number) => void) {
    this.seek.addEventListener("input", () => onSeek(+this.seek.value / 10));
  }

  updateTime(now: number, duration: number) {
    if (!this.seeking) this.seek.value = String(Math.round(now * 10));
    this.timeEl.textContent = `${fmt(now)} / ${fmt(duration)}`;
  }

  updateAccuracy() {
    const acc = this.state.accuracy();
    this.accuracyEl.textContent = acc == null ? "" : `On-pitch: ${(acc * 100).toFixed(0)}%`;
  }

  /** Render the active line large, with the next two lines as lead-in. */
  renderLyrics() {
    const st = this.state;
    if (!st.song) return;
    const lines = st.song.lines;
    if (!lines.length) {
      this.lyricsEl.innerHTML = `<div class="lrc-line">(no lyrics)</div>`;
      return;
    }
    const li = st.activeLine;
    const parts: string[] = [];

    if (li < 0) {
      // Before the first lyric: preview what's coming, with a countdown.
      const secs = Math.max(0, lines[0].t - st.now);
      const cd = secs <= 12 ? ` <span class="cd">in ${Math.ceil(secs)}s</span>` : "";
      parts.push(`<div class="lrc-line active dim">${escapeHtml(lines[0].text)}${cd}</div>`);
      if (lines[1]) parts.push(`<div class="lrc-line next">${escapeHtml(lines[1].text)}</div>`);
      if (lines[2]) parts.push(`<div class="lrc-line">${escapeHtml(lines[2].text)}</div>`);
    } else {
      const active = lines[li];
      const flaggedSet = this.flaggedWordSet(li);
      const wordsHtml = active.words
        .map((w, i) => {
          const cls = ["word"];
          if (i === st.activeWord) cls.push("on");
          if ((i === st.activeWord && st.wordFlagged) || flaggedSet.has(i)) cls.push("flag");
          return `<span class="${cls.join(" ")}">${escapeHtml(w.w)}</span>`;
        })
        .join(" ");
      parts.push(`<div class="lrc-line active">${wordsHtml || escapeHtml(active.text)}</div>`);
      if (lines[li + 1]) parts.push(`<div class="lrc-line next">${escapeHtml(lines[li + 1].text)}</div>`);
      if (lines[li + 2]) parts.push(`<div class="lrc-line">${escapeHtml(lines[li + 2].text)}</div>`);
    }
    this.lyricsEl.innerHTML = parts.join("");
  }

  private flaggedWordSet(lineIdx: number): Set<number> {
    const set = new Set<number>();
    for (const stat of this.state.wordStats.values()) {
      if (stat.lineIdx === lineIdx) set.add(stat.wordIdx);
    }
    return set;
  }

  showSummary() {
    const st = this.state;
    const flagged = st.flaggedWords();
    const acc = st.accuracy();
    const header =
      acc == null
        ? "<p>No sung audio was captured this session.</p>"
        : `<p><strong>${(acc * 100).toFixed(0)}%</strong> of your sung notes were on pitch
           (within ${st.settings.tolCents}¢).</p>`;

    let body = header;
    if (flagged.length === 0 && acc != null) {
      body += "<p>🎯 No sustained deviations — nice work!</p>";
    } else if (flagged.length) {
      const rows = flagged
        .map((f) => {
          const avg = f.count ? f.sumAbsCents / f.count : 0;
          return `<tr><td class="mono">${fmt(f.t)}</td><td>${escapeHtml(f.word)}</td>
            <td class="cents">±${avg.toFixed(0)}¢</td>
            <td class="mono">${f.flaggedDur.toFixed(1)}s</td></tr>`;
        })
        .join("");
      body += `<table><thead><tr><th>Time</th><th>Word</th><th>Avg off</th>
        <th>Duration</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
    this.summaryBody.innerHTML = body;
    this.summaryEl.hidden = false;
  }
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

// Exposed for potential note read-outs elsewhere.
export { midiToName };
