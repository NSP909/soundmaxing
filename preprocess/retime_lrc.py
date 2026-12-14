#!/usr/bin/env python3
"""
retime_lrc.py — shift/stretch an LRC file so its lines land on the vocals.

LRC files from lyric sites are timed to whichever release the transcriber
had (usually the album cut). Against a video upload they are typically a
constant fraction of a second early or late, sometimes with a slow drift.

What it does:
  1. Finds phrase onsets in the (already aligned) vocal stem: moments where
     the voice comes in after a gap of silence.
  2. Searches for the shift + stretch that puts the most LRC line starts on
     those onsets, then refines it with a least-squares fit:
         new_time = shift + stretch * old_time
  3. Rewrites every timestamp with that mapping. Text and metadata tags are
     left untouched, and the input file is never modified.

Usage:
    python retime_lrc.py --lrc "Artist - Song.lrc" --vocals aligned/vocals.mp3 \
        --out "../web/public/data/<slug>/Artist - Song.lrc"

Requires ffmpeg on PATH.
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys

import numpy as np

SR = 8000
HOP = 0.01  # envelope resolution, seconds
TS_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")


def decode(path: str) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR),
         "-f", "f32le", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).astype(np.float64)


def phrase_onsets(y: np.ndarray, min_gap: float) -> np.ndarray:
    """Times where the voice starts after at least `min_gap` seconds of silence."""
    hop = int(HOP * SR)
    n = len(y) // hop
    rms = np.sqrt(np.mean(y[:n * hop].reshape(n, hop) ** 2, axis=1))
    rms = np.convolve(rms, np.ones(5) / 5, mode="same")
    active = rms > 0.08 * np.percentile(rms, 95)
    onsets, silent = [], int(min_gap / HOP)  # treat the file start as silence
    for i, a in enumerate(active):
        if a:
            if silent >= min_gap / HOP:
                onsets.append(i * HOP)
            silent = 0
        else:
            silent += 1
    return np.array(onsets)


def nearest_dist(x: np.ndarray, onsets: np.ndarray):
    idx = np.clip(np.searchsorted(onsets, x), 1, len(onsets) - 1)
    left, right = onsets[idx - 1], onsets[idx]
    pick = np.where(np.abs(x - left) <= np.abs(x - right), left, right)
    return pick, np.abs(x - pick)


def solve(line_t: np.ndarray, onsets: np.ndarray, max_shift: float):
    best = (-1.0, 0.0, 1.0)
    for stretch in np.arange(0.995, 1.00501, 0.0005):
        for shift in np.arange(-max_shift, max_shift + 1e-9, 0.02):
            _, d = nearest_dist(shift + stretch * line_t, onsets)
            score = float(np.sum(np.exp(-(d / 0.12) ** 2)))
            if score > best[0]:
                best = (score, shift, stretch)
    _, shift, stretch = best
    matched = np.zeros(len(line_t), bool)
    for tol in (0.25, 0.15, 0.15):  # tighten as the fit improves
        pick, d = nearest_dist(shift + stretch * line_t, onsets)
        matched = d < tol
        if matched.sum() < 4:
            break
        stretch, shift = np.polyfit(line_t[matched], pick[matched], 1)
    pick, d = nearest_dist(shift + stretch * line_t, onsets)
    return float(shift), float(stretch), matched, d


def fmt(t: float) -> str:
    t = max(0.0, t)
    cs = round(t * 100)
    return f"[{cs // 6000:02d}:{(cs % 6000) / 100:05.2f}]"


def to_seconds(m: re.Match) -> float:
    frac = m.group(3)
    return int(m.group(1)) * 60 + int(m.group(2)) + (int(frac) / 10 ** len(frac) if frac else 0)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--lrc", required=True, help="source LRC (not modified)")
    ap.add_argument("--vocals", required=True, help="vocal stem, already on the target timeline")
    ap.add_argument("--out", required=True, help="where to write the retimed LRC")
    ap.add_argument("--max-shift", type=float, default=10.0, help="largest shift to try, seconds")
    ap.add_argument("--min-gap", type=float, default=0.35,
                    help="silence needed before a phrase onset, seconds")
    args = ap.parse_args()

    with open(args.lrc, encoding="utf-8-sig") as f:
        src = f.read().splitlines()
    line_t = []
    for ln in src:
        tags = list(TS_RE.finditer(ln))
        if tags and TS_RE.sub("", ln).strip():
            line_t += [to_seconds(m) for m in tags]
    line_t = np.array(sorted(line_t))
    onsets = phrase_onsets(decode(args.vocals), args.min_gap)
    if len(line_t) < 4 or len(onsets) < 4:
        print("error: too few lyric lines or vocal onsets to fit", file=sys.stderr)
        return 1

    shift, stretch, matched, d = solve(line_t, onsets, args.max_shift)
    drift = (stretch - 1) * (line_t[-1] - line_t[0])
    print(f"{len(line_t)} lyric lines, {len(onsets)} vocal phrase onsets")
    print(f"fit: new = {shift:+.3f}s + {stretch:.5f} * old   "
          f"(first line moves {shift + (stretch - 1) * line_t[0]:+.2f}s, "
          f"drift {drift:+.2f}s by the last line)")
    print(f"{int(matched.sum())}/{len(line_t)} lines sit on an onset, "
          f"median error {np.median(d[matched]) * 1000:.0f} ms")

    out = [TS_RE.sub(lambda m: fmt(shift + stretch * to_seconds(m)), ln) for ln in src]
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")
    print(f"wrote {args.out}")
    if matched.sum() < 6:
        print("warning: few lines matched — the fit may be wrong. Check a few "
              "lines by ear, or rerun with a different --min-gap.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
