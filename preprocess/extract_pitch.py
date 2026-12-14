#!/usr/bin/env python3
"""
extract_pitch.py — Soundbar reference-pitch + lyrics preprocessor.

Takes an isolated vocal track and a line-level LRC lyrics file, extracts the
reference pitch contour with librosa's probabilistic-YIN (pyin), and writes a
single song.json the web app consumes.

Usage:
    python extract_pitch.py \
        --vocals ../data/vocals.wav \
        --lrc    ../data/lyrics.lrc \
        --out    ../web/public/data/song.json

Any audio format ffmpeg/soundfile can read works (wav, mp3, flac, m4a...).

Output schema (song.json):
{
  "schema": 1,
  "source": "vocals.wav",
  "duration": 184.32,            # seconds
  "fps": 100,                    # pitch frames per second
  "fmin": 65.4, "fmax": 1046.5, # pyin search range used (Hz)
  "frames": {                    # parallel arrays, length N (compact)
      "t":    [0.00, 0.01, ...], # frame time, seconds
      "f0":   [null, 220.1, ...],# fundamental Hz, null where unvoiced
      "voiced":[0.0, 0.93, ...]  # voiced probability 0..1
  },
  "lines": [                     # parsed LRC, sorted by time
      {"t": 12.34, "end": 16.01, "text": "the whole line",
       "words": [{"w": "the", "t": 12.34, "end": 12.71}, ...]}
  ]
}
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from typing import List, Optional

import numpy as np


# --- LRC parsing ----------------------------------------------------------

# [mm:ss.xx] or [mm:ss.xxx] or [mm:ss] timestamp tags. A line may carry several
# tags (repeated lyrics); each produces its own timed line.
_TS_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")


def _parse_ts(mm: str, ss: str, frac: Optional[str]) -> float:
    seconds = int(mm) * 60 + int(ss)
    if frac:
        seconds += int(frac) / (10 ** len(frac))
    return seconds


def parse_lrc(path: str, total_duration: float) -> List[dict]:
    """Parse a line-level LRC file into time-sorted lines with word spans.

    Word timings are interpolated within each line, proportional to word length
    (line-level LRC has no per-word timing). Each line's end is the start of the
    next line (or the track duration for the last line).
    """
    raw: List[tuple[float, str]] = []
    with open(path, "r", encoding="utf-8-sig") as f:
        for line in f:
            tags = list(_TS_RE.finditer(line))
            if not tags:
                continue  # metadata like [ti:], [ar:], or blank — skip
            text = _TS_RE.sub("", line).strip()
            if not text:
                continue
            for m in tags:
                raw.append((_parse_ts(m.group(1), m.group(2), m.group(3)), text))

    raw.sort(key=lambda x: x[0])

    lines: List[dict] = []
    for i, (t, text) in enumerate(raw):
        end = raw[i + 1][0] if i + 1 < len(raw) else total_duration
        if end <= t:  # guard against duplicate/zero-length tags
            end = t + 0.01
        lines.append({"t": round(t, 3), "end": round(end, 3), "text": text,
                      "words": _split_words(text, t, end)})
    return lines


def _split_words(text: str, start: float, end: float) -> List[dict]:
    words = text.split()
    if not words:
        return []
    # Weight each word by character length so longer words get more time.
    weights = [max(len(w), 1) for w in words]
    total = sum(weights)
    span = end - start
    out, cursor = [], start
    for w, wt in zip(words, weights):
        w_start = cursor
        w_end = w_start + span * (wt / total)
        out.append({"w": w, "t": round(w_start, 3), "end": round(w_end, 3)})
        cursor = w_end
    return out


# --- Pitch extraction -----------------------------------------------------

def extract_pitch(vocals_path: str, fps: int, fmin: float, fmax: float):
    import librosa  # imported lazily so --help works without the heavy dep

    y, sr = librosa.load(vocals_path, sr=None, mono=True)
    hop_length = max(1, round(sr / fps))

    f0, voiced_flag, voiced_prob = librosa.pyin(
        y, fmin=fmin, fmax=fmax, sr=sr, hop_length=hop_length,
        fill_na=np.nan,
    )
    times = librosa.times_like(f0, sr=sr, hop_length=hop_length)
    duration = float(librosa.get_duration(y=y, sr=sr))
    return times, f0, voiced_prob, duration


def extract_pitch_crepe(vocals_path: str, fps: int, fmin: float, fmax: float,
                        model: str, device: str, conf_low: float):
    """Pitch via CREPE (a CNN pitch tracker) using torchcrepe.

    More robust than pyin on noisy/breathy/source-separated vocals. Returns the
    same (times, f0, confidence, duration) shape as extract_pitch, with f0 set
    to NaN where CREPE's periodicity (its voicing confidence) is below the floor
    so note boundaries form for the shared cleaning pass.
    """
    import librosa
    import torch
    import torchcrepe

    sr = torchcrepe.SAMPLE_RATE  # CREPE operates at 16 kHz
    y, _ = librosa.load(vocals_path, sr=sr, mono=True)
    duration = len(y) / sr
    audio = torch.tensor(y, dtype=torch.float32)[None]  # (1, samples)
    hop = max(1, round(sr / fps))
    fmax = min(fmax, 1997.0)  # CREPE's usable ceiling

    if device == "auto":
        device = "mps" if torch.backends.mps.is_available() else "cpu"

    pitch, periodicity = torchcrepe.predict(
        audio, sr, hop_length=hop, fmin=fmin, fmax=fmax, model=model,
        return_periodicity=True, batch_size=1024, device=device, pad=True,
    )
    f0 = pitch.squeeze(0).cpu().numpy().astype(float)
    conf = periodicity.squeeze(0).cpu().numpy().astype(float)
    f0[conf < conf_low] = np.nan  # carve silence/noise into note boundaries
    times = np.arange(len(f0)) * hop / sr
    return times, f0, conf, duration


# --- Contour cleaning -----------------------------------------------------
#
# Raw pyin emits an f0 for many frames it isn't actually confident about — note
# onsets/offsets, breaths, consonants, and source-separation bleed all come back
# weakly voiced (voiced_prob near 0). Drawn as-is, the reference ribbon wanders
# all over the place. We keep only the confident core of each note and tidy it:
#   1. keep a voiced run only if it contains a high-confidence frame ("note core")
#   2. trim that run's faint leading/trailing edges (below the low threshold)
#   3. drop runs too short to be a real note
#   4. median-smooth within each run (in the log/semitone domain) to kill jitter

def _voiced_runs(mask):
    """Yield (start, end) index spans of consecutive True values in `mask`."""
    out = []
    i, n = 0, len(mask)
    while i < n:
        if mask[i]:
            j = i
            while j < n and mask[j]:
                j += 1
            out.append((i, j))
            i = j
        else:
            i += 1
    return out


def clean_contour(f0, voiced_prob, fps, *, conf_low, conf_high,
                  min_note_ms, smooth_ms):
    """Return (f0_clean, voiced_clean): a denoised contour plus a voiced array
    zeroed wherever a frame was dropped, so f0 and voiced stay consistent."""
    from scipy.ndimage import median_filter

    f0 = np.asarray(f0, dtype=float).copy()
    vp = np.asarray(voiced_prob, dtype=float)

    # 1+2. Run-level confidence gate with edge trimming.
    for a, b in _voiced_runs(~np.isnan(f0)):
        seg = vp[a:b]
        if seg.max() < conf_high:          # no confident core -> not a real note
            f0[a:b] = np.nan
            continue
        keep = np.where(seg >= conf_low)[0]  # trim faint edges only
        if len(keep) == 0:
            f0[a:b] = np.nan
            continue
        f0[a:a + keep[0]] = np.nan
        f0[a + keep[-1] + 1:b] = np.nan

    # 3. Remove runs shorter than a plausible note.
    min_frames = max(1, round(min_note_ms / 1000 * fps))
    for a, b in _voiced_runs(~np.isnan(f0)):
        if b - a < min_frames:
            f0[a:b] = np.nan

    # 4. Median-smooth each surviving run in the semitone domain.
    k = max(3, round(smooth_ms / 1000 * fps) | 1)  # force odd
    semi = 12.0 * np.log2(f0 / 440.0)
    for a, b in _voiced_runs(~np.isnan(f0)):
        n = b - a
        if n >= 3:
            ks = min(k, n if n % 2 else n - 1)
            semi[a:b] = median_filter(semi[a:b], size=max(3, ks), mode="nearest")
    f0 = 440.0 * 2.0 ** (semi / 12.0)

    # The cleaning step is now the authority on which frames to use, so emit a
    # definitive keep-mask (1 = kept). The app gates the ribbon and the scorer
    # on this, so every surviving frame — including trimmed note edges below the
    # raw confidence threshold — renders and counts consistently.
    voiced_clean = np.where(np.isnan(f0), 0.0, 1.0)
    return f0, voiced_clean


def main() -> int:
    ap = argparse.ArgumentParser(description="Soundbar pitch + lyrics preprocessor")
    ap.add_argument("--vocals", required=True, help="isolated vocal track (any ffmpeg format)")
    ap.add_argument("--lrc", required=True, help="line-level LRC lyrics file")
    ap.add_argument("--out", required=True, help="output song.json path")
    ap.add_argument("--instrumental", help="instrumental track to bundle for auto-load "
                                           "(copied next to --out so the web app loads it)")
    ap.add_argument("--bundle-vocals", action="store_true",
                    help="also copy the vocal stem next to --out so it can be played "
                         "as a guide track alongside the instrumental")
    ap.add_argument("--fps", type=int, default=100, help="pitch frames per second (default 100)")
    ap.add_argument("--fmin", type=float, default=librosa_note("C2"), help="min Hz (default C2)")
    ap.add_argument("--fmax", type=float, default=librosa_note("C6"), help="max Hz (default C6)")
    ap.add_argument("--engine", choices=["pyin", "crepe"], default="pyin",
                    help="pitch tracker: pyin (librosa, no extra deps) or crepe "
                         "(torchcrepe CNN, more robust on noisy vocals)")
    ap.add_argument("--crepe-model", choices=["full", "tiny"], default="full",
                    help="CREPE model size (default full; tiny is faster/rougher)")
    ap.add_argument("--device", choices=["auto", "cpu", "mps"], default="auto",
                    help="torch device for CREPE (auto picks the M-series GPU if present)")
    # Contour cleaning (post-pyin denoise). Loosen the thresholds to keep more
    # of a quiet/breathy vocal; raise them for a tighter, more conservative line.
    ap.add_argument("--no-clean", action="store_true",
                    help="skip contour cleaning and emit raw pyin output")
    ap.add_argument("--conf-low", type=float, default=0.2,
                    help="trim note edges below this voiced prob (default 0.2)")
    ap.add_argument("--conf-high", type=float, default=0.5,
                    help="a note must reach this voiced prob to be kept (default 0.5)")
    ap.add_argument("--min-note-ms", type=float, default=70,
                    help="drop voiced runs shorter than this (default 70ms)")
    ap.add_argument("--smooth-ms", type=float, default=45,
                    help="median-smoothing window within a note (default 45ms)")
    args = ap.parse_args()

    for p in (args.vocals, args.lrc):
        if not os.path.exists(p):
            print(f"error: file not found: {p}", file=sys.stderr)
            return 1

    print(f"[1/3] Extracting pitch from {args.vocals} via {args.engine} "
          f"(this can take a minute)...")
    if args.engine == "crepe":
        times, f0, voiced_prob, duration = extract_pitch_crepe(
            args.vocals, args.fps, args.fmin, args.fmax,
            args.crepe_model, args.device, args.conf_low)
    else:
        times, f0, voiced_prob, duration = extract_pitch(
            args.vocals, args.fps, args.fmin, args.fmax)

    if not args.no_clean:
        raw_voiced = int(np.count_nonzero(~np.isnan(f0)))
        f0, voiced_prob = clean_contour(
            f0, voiced_prob, args.fps,
            conf_low=args.conf_low, conf_high=args.conf_high,
            min_note_ms=args.min_note_ms, smooth_ms=args.smooth_ms)
        kept = int(np.count_nonzero(~np.isnan(f0)))
        print(f"      cleaned contour: kept {kept}/{raw_voiced} voiced frames "
              f"({100 * kept / max(1, raw_voiced):.0f}%)")

    print(f"[2/3] Parsing lyrics from {args.lrc}...")
    lines = parse_lrc(args.lrc, duration)

    out_dir = os.path.dirname(os.path.abspath(args.out))
    instrumental_name = None
    if args.instrumental:
        if not os.path.exists(args.instrumental):
            print(f"error: instrumental not found: {args.instrumental}", file=sys.stderr)
            return 1
        os.makedirs(out_dir, exist_ok=True)
        instrumental_name = os.path.basename(args.instrumental)
        dest = os.path.join(out_dir, instrumental_name)
        if os.path.abspath(args.instrumental) != os.path.abspath(dest):
            shutil.copyfile(args.instrumental, dest)
        print(f"      bundled instrumental -> {dest}")

    vocals_name = None
    if args.bundle_vocals:
        os.makedirs(out_dir, exist_ok=True)
        vocals_name = os.path.basename(args.vocals)
        dest = os.path.join(out_dir, vocals_name)
        if os.path.abspath(args.vocals) != os.path.abspath(dest):
            shutil.copyfile(args.vocals, dest)
        print(f"      bundled vocal stem -> {dest}")

    # Compact, JSON-safe frame arrays (NaN -> null).
    t_arr = [round(float(t), 4) for t in times]
    f0_arr = [None if (x is None or np.isnan(x)) else round(float(x), 3) for x in f0]
    vp_arr = [0.0 if np.isnan(x) else round(float(x), 3) for x in voiced_prob]

    voiced_count = sum(1 for x in f0_arr if x is not None)
    payload = {
        "schema": 1,
        "source": os.path.basename(args.vocals),
        "instrumental": instrumental_name,
        "vocals": vocals_name,
        "duration": round(duration, 3),
        "fps": args.fps,
        "fmin": round(args.fmin, 3),
        "fmax": round(args.fmax, 3),
        "frames": {"t": t_arr, "f0": f0_arr, "voiced": vp_arr},
        "lines": lines,
    }

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f, separators=(",", ":"))

    print(f"[3/3] Wrote {args.out}")
    print(f"      duration={duration:.1f}s  frames={len(t_arr)} "
          f"({voiced_count} voiced)  lines={len(lines)}")
    return 0


def librosa_note(name: str) -> float:
    """note name -> Hz without importing librosa at parse time."""
    notes = {"C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5,
             "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11}
    m = re.match(r"^([A-G]#?)(-?\d+)$", name)
    if not m:
        raise ValueError(f"bad note name: {name}")
    midi = notes[m.group(1)] + (int(m.group(2)) + 1) * 12
    return 440.0 * 2 ** ((midi - 69) / 12)


if __name__ == "__main__":
    raise SystemExit(main())
