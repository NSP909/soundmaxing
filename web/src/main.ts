// App bootstrap: wires loaders, transport, mic, the scrolling graph, and the
// per-frame loop that captures live pitch, compares it to the reference, and
// drives the visuals.

import "./style.css";
import type { SongData } from "./types";
import { AppState } from "./state";
import { Player } from "./audio/player";
import { MicPitch } from "./audio/micPitch";
import { PianoRoll } from "./graph/pianoRoll";
import { UI } from "./ui/controls";
import { Practice } from "./practice/practice";
import { VoiceAnalyzer } from "./analyze/voiceAnalyzer";

const state = new AppState();
const ui = new UI(state);
const player = new Player();
const mic = new MicPitch();
const roll = new PianoRoll(document.getElementById("roll") as HTMLCanvasElement);
const practice = new Practice(state, player, mic, (on) => ui.setMicOn(on), () => {
  // Resume the main loop cleanly where the practice transport left off.
  prevNow = player.currentTime();
  ui.setPlaying(player.playing);
  ui.setGuideOn(player.guideEnabled); // practice may have toggled the guide
});

let prevNow = 0;
let sessionStarted = false;
let lastHL = "";
let currentSongKey = ""; // identifies the song for per-song guide-sync persistence

// Guide-vocal sync nudge, persisted per song. Positive = guide plays earlier.
const GUIDE_SYNC_STEP = 0.02; // 20 ms per click
const GUIDE_SYNC_MAX = 1.0; // ±1 s
function guideSyncStorageKey(key: string) {
  return `soundbar:guideSync:${key}`;
}
function applyGuideOffset(sec: number, persist: boolean) {
  const clamped = Math.max(-GUIDE_SYNC_MAX, Math.min(GUIDE_SYNC_MAX, sec));
  player.setGuideOffset(clamped);
  ui.setGuideOffset(clamped);
  if (persist && currentSongKey) {
    try {
      localStorage.setItem(guideSyncStorageKey(currentSongKey), String(clamped));
    } catch {
      /* storage unavailable — offset still applies for this session */
    }
  }
}
function loadGuideOffset(key: string): number {
  try {
    const v = localStorage.getItem(guideSyncStorageKey(key));
    return v == null ? 0 : +v || 0;
  } catch {
    return 0;
  }
}

// Recording + replay of the user's performance.
let recordStartSongTime = 0; // song-time the current recording began at
let recordEndSongTime = 0; // song-time the session was stopped at
let recordingActive = false;
let replaying = false;
let lastRecordingBlob: Blob | null = null; // most recent take, for download

// Section picker selection (drives the dedicated Practice screen).
let selStart = -1; // selected start line index in the section picker
let selEnd = -1; // selected end line index (-1 = single-line selection)

function clearRecording() {
  mic.discardRecording();
  player.setVoice(false);
  player.clearVoice();
  recordingActive = false;
  lastRecordingBlob = null;
  ui.disableReplay();
}

async function finalizeRecording() {
  if (!recordingActive) return;
  recordingActive = false;
  const blob = await mic.stopRecording();
  lastRecordingBlob = blob && blob.size > 0 ? blob : null;
  if (blob && blob.size > 0) {
    try {
      await player.loadVoiceBlob(blob, recordStartSongTime);
      ui.enableReplay();
    } catch (e) {
      ui.setStatus(`couldn't decode recording: ${(e as Error).message}`);
    }
  }
}

// --- Loading -------------------------------------------------------------

ui.instrumentalInput.addEventListener("change", async () => {
  const file = ui.instrumentalInput.files?.[0];
  if (!file) return;
  ui.setStatus(`decoding ${file.name}…`);
  try {
    await player.load(file);
    ui.enableTransport(player.duration);
    refreshStatus();
  } catch (e) {
    ui.setStatus(`couldn't decode audio: ${(e as Error).message}`);
  }
});

ui.songInput.addEventListener("change", async () => {
  const file = ui.songInput.files?.[0];
  if (!file) return;
  try {
    await loadSong(JSON.parse(await file.text()) as SongData, file.name);
  } catch (e) {
    ui.setStatus(`bad song.json: ${(e as Error).message}`);
  }
});

/**
 * Load a parsed song. `baseDir` is the preset folder under /data (e.g. "doomed");
 * tracks bundled in song.json are fetched from there. In preset mode the backing
 * track + guide are always (re)loaded so swapping songs swaps the audio too; in
 * manual file-drop mode (no baseDir) we only fill a gap.
 */
async function loadSong(song: SongData, name: string, baseDir = "") {
  if (!song.frames || !song.lines) throw new Error("missing frames/lines");
  const prefix = baseDir ? `/data/${encodeURIComponent(baseDir)}/` : "/data/";
  currentSongKey = baseDir || name;
  state.loadSong(song);
  roll.setSong(song);
  ui.sectionsBtn.disabled = song.lines.length === 0;
  // A new song invalidates any previously selected section.
  if (practice.active) practice.exit();
  selStart = -1;
  selEnd = -1;
  ui.setStatus(`loaded ${name} — ${song.lines.length} lines`);

  if (song.instrumental && (baseDir || !player.loaded)) {
    try {
      ui.setStatus(`loading backing track…`);
      await player.loadUrl(`${prefix}${encodeURIComponent(song.instrumental)}`);
      ui.enableTransport(player.duration);
    } catch (e) {
      ui.setStatus(`pick the instrumental manually (auto-load failed: ${(e as Error).message})`);
    }
  }

  // Optional original-vocal guide stem — swap it out with the song.
  player.clearGuide();
  ui.setGuideOn(false);
  if (song.vocals) {
    try {
      await player.loadGuideUrl(`${prefix}${encodeURIComponent(song.vocals)}`);
      ui.enableGuide();
      applyGuideOffset(loadGuideOffset(currentSongKey), false); // restore saved nudge
    } catch {
      ui.disableGuide();
    }
  } else {
    ui.disableGuide();
  }
  refreshStatus();
}

/** Tear down any in-progress take/replay/practice before swapping songs. */
function resetForNewSong() {
  if (replaying) stopReplay();
  if (practice.active) practice.exit();
  player.pause();
  ui.setPlaying(false);
  player.seek(0);
  prevNow = 0;
  state.resetSession();
  clearRecording();
  sessionStarted = false;
  ui.summaryEl.hidden = true;
  lastHL = "";
}

/** Fetch + load a preset by its /data subfolder. */
async function loadPreset(dir: string, title: string) {
  resetForNewSong();
  try {
    const res = await fetch(`/data/${encodeURIComponent(dir)}/song.json`);
    if (!res.ok) throw new Error(`song.json → ${res.status}`);
    await loadSong((await res.json()) as SongData, title, dir);
  } catch (e) {
    ui.setStatus(`couldn't load ${title}: ${(e as Error).message}`);
  }
}

function refreshStatus() {
  if (player.loaded && state.song) {
    ui.setStatus(`ready · ${state.song.source} · ${state.song.lines.length} lines`);
  } else if (player.loaded) {
    ui.setStatus("instrumental loaded — now load song.json");
  } else if (state.song) {
    ui.setStatus("song.json loaded — now load the instrumental");
  }
}

// Song presets: read /data/index.json, fill the song picker, load the first one.
// index.json is local-only (your own songs, gitignored); a fresh clone falls back
// to the committed /data/index.sample.json, then to a legacy /data/song.json.
interface PresetEntry {
  id: string;
  title: string;
  dir: string;
}

ui.songSelect.addEventListener("change", () => {
  const opt = ui.songSelect.selectedOptions[0];
  loadPreset(ui.songSelect.value, opt?.textContent || ui.songSelect.value);
});

(async () => {
  for (const url of ["/data/index.json", "/data/index.sample.json"]) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const manifest = (await res.json()) as { songs?: PresetEntry[] };
      if (manifest.songs && manifest.songs.length) {
        ui.setSongOptions(manifest.songs.map((s) => ({ value: s.dir, label: s.title })));
        const first = manifest.songs[0];
        await loadPreset(first.dir, first.title);
        return;
      }
    } catch {
      /* missing or not JSON — try the next manifest */
    }
  }
  try {
    const res = await fetch("/data/song.json");
    if (res.ok) await loadSong((await res.json()) as SongData, "song.json (auto)");
  } catch {
    /* none present — user will load manually */
  }
})();

// --- Transport -----------------------------------------------------------

ui.playBtn.addEventListener("click", async () => {
  if (replaying) stopReplay();

  if (player.playing) {
    player.pause();
    mic.pauseRecording(); // pauses in lockstep so replay time stays linear
    ui.setPlaying(false);
    return;
  }

  const fresh = player.currentTime() <= 0.05 || !sessionStarted;
  if (fresh) {
    state.resetSession();
    clearRecording();
    sessionStarted = true;
  }
  await player.play();
  ui.setPlaying(true);
  ui.summaryEl.hidden = true;

  if (mic.enabled) {
    if (recordingActive) mic.resumeRecording();
    else startRecordingNow();
  }
});

ui.stopBtn.addEventListener("click", () => stopAndReview());

function startRecordingNow() {
  mic.startRecording();
  recordStartSongTime = player.currentTime();
  recordingActive = true;
}

async function stopAndReview() {
  if (replaying) {
    stopReplay();
    return;
  }
  recordEndSongTime = player.currentTime();
  player.pause();
  ui.setPlaying(false);
  await finalizeRecording();
  sessionStarted = false; // next Play starts a fresh segment
  ui.showSummary();
}

player.onEnded = () => {
  if (practice.active) return; // practice owns the transport while active
  if (replaying) {
    stopReplay();
    return;
  }
  recordEndSongTime = player.duration;
  ui.setPlaying(false);
  sessionStarted = false;
  finalizeRecording().then(() => ui.showSummary());
};

// --- Replay --------------------------------------------------------------

ui.replayBtn.addEventListener("click", () => {
  if (replaying) stopReplay();
  else startReplay();
});

function startReplay() {
  if (!player.voiceAvailable) return;
  replaying = true;
  ui.summaryEl.hidden = true;
  ui.setReplaying(true);

  // Instrumental is the clock; your recorded voice plays over it in sync.
  player.setVoice(true);
  player.seek(recordStartSongTime);
  player.play();
  ui.setPlaying(true);
  prevNow = recordStartSongTime;
}

function stopReplay() {
  if (!replaying) return;
  replaying = false;
  ui.setReplaying(false);
  player.setVoice(false);
  player.pause();
  ui.setPlaying(false);
}

ui.bindSeek((t) => {
  player.seek(t);
  prevNow = t;
});
roll.onSeek = (t) => {
  player.seek(t);
  prevNow = player.currentTime();
};

ui.micBtn.addEventListener("click", async () => {
  if (mic.enabled) {
    await finalizeRecording(); // keep whatever was captured for replay
    mic.disable();
    ui.setMicOn(false);
    return;
  }
  try {
    await mic.enable();
    ui.setMicOn(true);
    // If a take is already playing, start capturing from here.
    if (player.playing && !replaying && sessionStarted && !recordingActive) startRecordingNow();
  } catch (e) {
    ui.setStatus(`mic blocked: ${(e as Error).message}`);
  }
});
ui.micBtn.disabled = false;

ui.guideBtn.addEventListener("click", () => {
  const on = !player.guideEnabled;
  player.setGuide(on);
  ui.setGuideOn(on);
});
// Volume sliders show their level as a tooltip (they sit inline, unlabeled).
const pctTitle = (el: HTMLInputElement, what: string) => {
  const t = `${what}: ${Math.round(+el.value * 100)}%`;
  el.title = t;
  const twin = document.getElementById(el.id === "guideVol" ? "prGuideVol" : "prVoiceVol");
  if (twin) twin.title = t;
};
ui.guideVol.addEventListener("input", () => {
  player.setGuideVolume(+ui.guideVol.value);
  pctTitle(ui.guideVol, "Guide vocal volume");
});
const nudgeGuideUp = () => applyGuideOffset(player.guideOffsetSec + GUIDE_SYNC_STEP, true);
const nudgeGuideDown = () => applyGuideOffset(player.guideOffsetSec - GUIDE_SYNC_STEP, true);
ui.guideSyncUp.addEventListener("click", nudgeGuideUp);
ui.guideSyncDown.addEventListener("click", nudgeGuideDown);
ui.prGuideSyncUp.addEventListener("click", nudgeGuideUp);
ui.prGuideSyncDown.addEventListener("click", nudgeGuideDown);
ui.voiceVol.addEventListener("input", () => {
  player.setVoiceVolume(+ui.voiceVol.value);
  pctTitle(ui.voiceVol, "Your recorded-voice volume on replay");
});

ui.vol.addEventListener("input", () => {
  player.setVolume(+ui.vol.value / 100);
  document.getElementById("volOut")!.textContent = ui.vol.value;
});
ui.boost.addEventListener("input", () => {
  mic.setBoost(+ui.boost.value);
  document.getElementById("boostOut")!.textContent = (+ui.boost.value).toFixed(1);
});

// --- Practice settings mirror --------------------------------------------
// The Practice screen exposes the same controls as the main transport. Rather
// than duplicate the apply logic, each practice slider drives its main twin and
// re-dispatches its `input` event, so the existing handlers do the real work and
// both DOMs stay in sync. syncPracticeSettings() copies the current values back
// the other way whenever the Practice screen opens.
const $el = (id: string) => document.getElementById(id) as HTMLInputElement;
const settingMirror: { pr: string; main: HTMLInputElement; prOut?: string; mainOut?: string }[] = [
  { pr: "prVol", main: ui.vol, prOut: "prVolOut", mainOut: "volOut" },
  { pr: "prBoost", main: ui.boost, prOut: "prBoostOut", mainOut: "boostOut" },
  { pr: "prOct", main: ui.oct, prOut: "prOctOut", mainOut: "octOut" },
  { pr: "prTol", main: ui.tol, prOut: "prTolOut", mainOut: "tolOut" },
  { pr: "prLat", main: ui.lat, prOut: "prLatOut", mainOut: "latOut" },
  { pr: "prZoom", main: ui.zoom, prOut: "prZoomOut", mainOut: "zoomOut" },
  { pr: "prGuideVol", main: ui.guideVol },
  { pr: "prVoiceVol", main: ui.voiceVol },
];
for (const m of settingMirror) {
  $el(m.pr).addEventListener("input", () => {
    m.main.value = $el(m.pr).value;
    m.main.dispatchEvent(new Event("input", { bubbles: true }));
    if (m.prOut && m.mainOut) {
      document.getElementById(m.prOut)!.textContent = document.getElementById(m.mainOut)!.textContent;
    }
  });
}
function syncPracticeSettings() {
  for (const m of settingMirror) {
    $el(m.pr).value = m.main.value;
    if (m.prOut && m.mainOut) {
      document.getElementById(m.prOut)!.textContent = document.getElementById(m.mainOut)!.textContent;
    }
  }
}

// --- Voice analyzer (assess the natural instrument) ----------------------

const analyzer = new VoiceAnalyzer(mic, (on) => ui.setMicOn(on));
document.getElementById("analyzerBtn")!.addEventListener("click", () => {
  if (analyzer.open) analyzer.close();
  else analyzer.openPanel();
});

// --- Tuner (warm-up: match your voice to a target note) ------------------

ui.tunerBtn.addEventListener("click", () => {
  if (ui.tunerOpen) ui.closeTuner();
  else {
    ui.setTunerMic(mic.enabled);
    ui.openTuner();
  }
});

ui.tunerMic.addEventListener("click", async () => {
  try {
    await mic.enable();
    ui.setMicOn(true);
    ui.setTunerMic(true);
  } catch (e) {
    ui.setStatus(`mic blocked: ${(e as Error).message}`);
  }
});

// --- Section practice ----------------------------------------------------

ui.sectionsBtn.addEventListener("click", () => {
  if (ui.sectionsOpen) ui.closeSections();
  else openSections();
});
ui.clearSection.addEventListener("click", () => {
  selStart = -1;
  selEnd = -1;
  refreshSectionPicker();
});
[ui.startBuf, ui.endBuf].forEach((el) =>
  el.addEventListener("input", () => {
    document.getElementById("startBufOut")!.textContent = (+ui.startBuf.value).toFixed(1);
    document.getElementById("endBufOut")!.textContent = (+ui.endBuf.value).toFixed(1);
    refreshSectionPicker();
  }),
);
ui.practiceBtn.addEventListener("click", () => {
  const w = currentWindow();
  if (!w || !state.song) return;
  const lines = state.song.lines;
  const sl = lines[selStart];
  const el = lines[selEnd >= 0 ? selEnd : selStart];
  const startTxt = sl.text || "♪";
  const endTxt = el.text || "♪";
  const label = selEnd >= 0 && selEnd !== selStart ? `${startTxt}  …  ${endTxt}` : startTxt;

  ui.closeSections();
  if (replaying) stopReplay();
  if (player.playing) {
    player.pause();
    ui.setPlaying(false);
  }
  ui.summaryEl.hidden = true;
  sessionStarted = false;
  syncPracticeSettings();
  practice.enter({ startT: w.startT, endT: w.endT, lyricStartT: sl.t, label });
});

function openSections() {
  if (!state.song || !state.song.lines.length) {
    ui.setStatus("load a song with lyrics first");
    return;
  }
  ui.openSections();
  refreshSectionPicker();
}

/** Re-render the picker list + footer from the current selection/buffers. */
function refreshSectionPicker() {
  if (!state.song) return;
  ui.renderSectionList(state.song.lines, selStart, selEnd, onLineClick);
  const w = currentWindow();
  if (w) {
    ui.setSectionRange(`${fmt(w.startT)} → ${fmt(w.endT)}  ·  ${(w.endT - w.startT).toFixed(1)}s`, true);
  } else {
    ui.setSectionRange("No section selected", false);
  }
}

/** Two-tap selection: first tap sets the start, second sets the end. */
function onLineClick(i: number) {
  if (selStart < 0 || selEnd >= 0) {
    selStart = i;
    selEnd = -1;
  } else if (i < selStart) {
    selEnd = selStart;
    selStart = i;
  } else {
    selEnd = i;
  }
  refreshSectionPicker();
}

/** Compute the padded [startT, endT] window from the current selection. */
function currentWindow(): { startT: number; endT: number } | null {
  if (!state.song || selStart < 0) return null;
  const lines = state.song.lines;
  const sl = lines[selStart];
  const el = lines[selEnd >= 0 ? selEnd : selStart];
  const startBuf = +ui.startBuf.value;
  const endBuf = +ui.endBuf.value;
  const dur = player.duration || el.end + endBuf;
  const startT = Math.max(0, sl.t - startBuf);
  const endT = Math.min(dur, el.end + endBuf);
  return endT > startT ? { startT, endT } : null;
}

// --- Save recording ------------------------------------------------------

ui.saveBtn.addEventListener("click", () => {
  if (!lastRecordingBlob) return;
  const ext = lastRecordingBlob.type.includes("ogg") ? "ogg" : "webm";
  const name = `soundbar_take_${stamp(recordStartSongTime)}-${stamp(recordEndSongTime)}.${ext}`;
  downloadBlob(lastRecordingBlob, name);
});

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** "1m05s"-style timestamp for filenames. */
function stamp(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${s.toString().padStart(2, "0")}s`;
}

/** "m:ss" for on-screen readouts. */
function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// --- Render / capture loop ----------------------------------------------

function frame() {
  // While the dedicated Practice screen is up it owns the transport + mic and
  // runs its own loop; the main loop stands down to avoid fighting over them.
  if (practice.active) {
    requestAnimationFrame(frame);
    return;
  }

  const now = player.currentTime();
  const dt = now - prevNow;

  state.setActiveTime(now); // lyrics follow the playback clock, mic or not

  // Tuner runs independently of playback.
  if (ui.tunerOpen) {
    const r = mic.enabled ? mic.read() : { hz: null, clarity: 0 };
    ui.updateTuner(r.hz, r.clarity, state.settings.tolCents);
  }

  if (!replaying && player.playing && mic.enabled) {
    const { hz, clarity } = mic.read();
    const sampleT = now - state.settings.latencyMs / 1000;
    state.pushLive(sampleT, hz, clarity, dt > 0 ? dt : 0);
  } else {
    state.wordFlagged = false;
  }

  // End replay once it passes where the recording stopped.
  if (replaying && player.playing && now >= recordEndSongTime - 0.02) stopReplay();

  roll.syncScrub(now, state.settings.zoomSec);
  roll.render(now, state.live, state.settings);

  ui.updateTime(now, player.duration);
  ui.updateAccuracy();

  // Re-render lyrics DOM only when the highlight actually changes.
  const hl = state.highlightKey();
  if (hl !== lastHL) {
    ui.renderLyrics();
    lastHL = hl;
  }

  prevNow = now;
  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
