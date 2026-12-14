#!/usr/bin/env python3
"""
align_stem.py — put a stem (vocals or instrumental) on the timeline of a
reference recording (normally the original song / video audio).

Stems pulled from different uploads rarely line up: they start at a different
offset and are often resampled a hair fast or slow (0.1% is common, which is
a quarter of a second by the end of a four-minute song).

What it does:
  1. Decodes both files to mono.
  2. Cuts the stem into windows and finds where each one sits in the reference
     with band-limited GCC-PHAT cross-correlation.
  3. Fits a line through those matches:  ref_time = offset + speed * stem_time
     (outlier windows — silence, bad matches — are rejected).
  4. Renders the stem resampled by `speed` and shifted by `offset`, padded or
     trimmed to the reference's length.
  5. Re-measures the rendered file and prints the residual error.

Usage:
    python align_stem.py --reference original.mp3 --stem vocals.mp3 --out aligned/vocals.mp3
    python align_stem.py --reference original.mp3 --stem vocals.mp3 --measure-only

Requires ffmpeg on PATH.
"""
from __future__ import annotations

import argparse
import itertools
import os
import subprocess
import sys

import numpy as np

SR = 8000          # analysis sample rate
BAND = (150, 3400)  # Hz kept in the correlation


def decode(path: str, sr: int = SR) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr),
         "-f", "f32le", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32).astype(np.float64)


def duration_of(path: str) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", path], check=True, capture_output=True, text=True).stdout
    return float(out.strip())


def measure(stem: np.ndarray, ref: np.ndarray, win_s: float, hop_s: float):
    """Return a list of (stem_time, ref_time, score) for each usable window."""
    win, hop = int(win_s * SR), int(hop_s * SR)
    nfft = 1 << (len(ref) + win - 1).bit_length()
    freqs = np.fft.rfftfreq(nfft, 1 / SR)
    band = (freqs >= BAND[0]) & (freqs <= BAND[1])
    REF = np.fft.rfft(ref, nfft)

    gate = 0.1 * np.sqrt(np.mean(stem ** 2))
    out = []
    for start in range(0, len(stem) - win + 1, hop):
        seg = stem[start:start + win]
        if np.sqrt(np.mean(seg ** 2)) < gate:
            continue  # mostly silence — nothing to match
        R = REF * np.conj(np.fft.rfft(seg, nfft))
        R = np.where(band, R / (np.abs(R) + 1e-12), 0)
        cc = np.fft.irfft(R, nfft)
        # lags 0..len(ref) are positive; the tail of the buffer holds negative lags
        neg = win
        cc = np.concatenate([cc[-neg:], cc[:len(ref)]])
        k = int(np.argmax(cc))
        score = float((cc[k] - cc.mean()) / (cc.std() + 1e-12))
        # Report the window's centre: with drift, the best match is where the
        # middle of the window lines up, not its first sample.
        half = win_s / 2
        out.append((start / SR + half, (k - neg) / SR + half, score))
    return out


def fit(points, tol: float = 0.03):
    """Robust line fit ref = offset + speed * stem. Returns (offset, speed, inliers)."""
    if len(points) < 2:
        raise SystemExit("error: not enough non-silent windows to align")
    ts = np.array([p[0] for p in points])
    tr = np.array([p[1] for p in points])
    best = None
    for i, j in itertools.combinations(range(len(points)), 2):
        if ts[j] - ts[i] < 1:
            continue
        speed = (tr[j] - tr[i]) / (ts[j] - ts[i])
        if abs(speed - 1) > 0.03:
            continue
        offset = tr[i] - speed * ts[i]
        inl = np.abs(offset + speed * ts - tr) < tol
        if best is None or inl.sum() > best.sum():
            best = inl
    if best is None or best.sum() < max(3, len(points) // 4):
        raise SystemExit(
            "error: windows don't agree on an alignment — is this the same "
            "recording as the reference (same version, same tempo)?")
    speed, offset = np.polyfit(ts[best], tr[best], 1)
    return float(offset), float(speed), best


def render(stem_path, out_path, offset, speed, ref_dur, sr, bitrate):
    # Shift first, then resample: the shift is in stem time, so it is divided
    # by speed. (adelay placed after asetrate in one chain is silently lost.)
    filters = [f"aresample={sr}"]
    shift = offset / speed
    if shift > 0:
        filters.append(f"adelay={round(shift * sr)}S:all=1")
    elif shift < 0:
        filters += [f"atrim=start={-shift:.6f}", "asetpts=PTS-STARTPTS"]
    if abs(speed - 1) > 2e-5:  # below that the drift is <6 ms over 5 minutes
        filters += [f"asetrate={sr / speed:.6f}", f"aresample={sr}"]
    filters += ["apad", f"atrim=end={ref_dur:.6f}"]
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    cmd = ["ffmpeg", "-y", "-v", "error", "-i", stem_path, "-vn",
           "-af", ",".join(filters)]
    if out_path.lower().endswith(".mp3"):
        cmd += ["-c:a", "libmp3lame", "-b:a", bitrate]
    subprocess.run(cmd + [out_path], check=True)


def report(label, offset, speed, points, inliers, ref_dur):
    resid = np.array([offset + speed * p[0] - p[1] for p in points])[inliers]
    print(f"{label}: offset {offset:+.3f}s  speed {speed:.6f} "
          f"({(speed - 1) * 100:+.3f}%, {(speed - 1) * ref_dur * 1000:+.0f} ms drift "
          f"over the song)  windows {int(inliers.sum())}/{len(points)} agree, "
          f"residual {np.abs(resid).max() * 1000:.0f} ms max")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--reference", required=True, help="original song (timeline to match)")
    ap.add_argument("--stem", required=True, help="vocals or instrumental to align")
    ap.add_argument("--out", help="aligned output file (.mp3 or .wav)")
    ap.add_argument("--measure-only", action="store_true", help="print offset/speed, write nothing")
    ap.add_argument("--window", type=float, default=10.0, help="window length, seconds")
    ap.add_argument("--hop", type=float, default=7.0, help="window spacing, seconds")
    ap.add_argument("--sr", type=int, default=44100, help="output sample rate")
    ap.add_argument("--bitrate", default="192k", help="mp3 bitrate")
    args = ap.parse_args()
    if not args.out and not args.measure_only:
        ap.error("give --out or --measure-only")

    ref = decode(args.reference)
    ref_dur = duration_of(args.reference)
    points = measure(decode(args.stem), ref, args.window, args.hop)
    offset, speed, inl = fit(points)
    report("measured", offset, speed, points, inl, ref_dur)
    if args.measure_only:
        return 0

    render(args.stem, args.out, offset, speed, ref_dur, args.sr, args.bitrate)
    points = measure(decode(args.out), ref, args.window, args.hop)
    o2, s2, inl2 = fit(points)
    report("after   ", o2, s2, points, inl2, ref_dur)
    worst = max(abs(o2), abs(o2 + (s2 - 1) * ref_dur))
    if worst > 0.02:
        print(f"warning: still {worst * 1000:.0f} ms off somewhere — inspect before using",
              file=sys.stderr)
        return 2
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
