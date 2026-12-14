#!/usr/bin/env python3
"""
Vocal extraction by phase cancellation.

Given a full mix (vocals + instrumental) and a separate official instrumental
(a DIFFERENT master), this:

  1. Decodes both to a common format (ffmpeg -> float WAV @ 44.1k stereo).
  2. Measures the time offset between them with GCC-PHAT (phase-whitened
     cross-correlation) at several points in the song. Whitening makes the
     match depend only on shared *timing*, not on each master's EQ/level.
  3. If those offsets grow linearly, the masters run at different clock rates,
     so it resamples the instrumental to match (length match). If they're
     constant (the usual case: just intro padding) it simply trims.
  4. Cancels the instrumental from the full mix with a per-frequency complex
     Wiener gain estimated over the whole song in the STFT domain. That single
     complex number per bin absorbs the masters' gain, EQ and fractional-sample
     delay/polarity differences. residual = vocal.

Usage:
    python extract_vocals.py FULL_MIX INSTRUMENTAL [-o OUT.wav]
"""

import argparse
import subprocess
import sys
import tempfile
import os
import numpy as np
import soundfile as sf
from scipy import signal

SR = 44100


# --------------------------------------------------------------------------- #
# IO
# --------------------------------------------------------------------------- #
def decode_to_wav(path, sr=SR):
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False).name
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", path,
         "-ar", str(sr), "-ac", "2", "-c:a", "pcm_f32le", tmp],
        check=True,
    )
    audio, file_sr = sf.read(tmp, dtype="float32", always_2d=True)
    os.unlink(tmp)
    assert file_sr == sr
    return audio


def mono(x):
    return x.mean(axis=1)


# --------------------------------------------------------------------------- #
# Alignment
# --------------------------------------------------------------------------- #
def find_lag(short, long):
    """
    GCC-PHAT: return offset L such that long[L:L+len(short)] best aligns with
    `short`, plus the (whitened) peak height. The cross-spectrum is normalised
    by its magnitude so only shared timing structure drives the peak.
    """
    nfft = 1 << ((len(long) + len(short) - 1).bit_length())
    S = np.fft.rfft(short, nfft)
    L = np.fft.rfft(long, nfft)
    R = L * np.conj(S)
    R /= np.abs(R) + 1e-9
    cc = np.fft.irfft(R, nfft)
    valid = len(long) - len(short) + 1
    k = int(np.argmax(cc[:valid]))
    return k, float(cc[k])


def measure_offsets(inst_m, full_m, win=8 * SR, step=30 * SR):
    """Sample inst windows across the song; return list of (inst_start, full_offset)."""
    pts = []
    for start in range(0, len(inst_m) - win, step):
        lag, _ = find_lag(inst_m[start:start + win], full_m)
        pts.append((start, lag))
    return pts


# --------------------------------------------------------------------------- #
# Cancellation
# --------------------------------------------------------------------------- #
def wiener_cancel(full, inst, nperseg=8192):
    """
    Per-channel, per-frequency complex Wiener gain estimated over the whole
    song in the STFT domain:  H(f) = <Y X*> / <|X|^2>.  pred = H*X; vocal = Y-pred.
    """
    n = min(full.shape[0], inst.shape[0])
    full = full[:n]
    inst = inst[:n]
    out = np.zeros((n, full.shape[1]), np.float32)
    noverlap = nperseg * 3 // 4

    for ch in range(full.shape[1]):
        f, t, X = signal.stft(inst[:, ch], nperseg=nperseg, noverlap=noverlap)
        _, _, Y = signal.stft(full[:, ch], nperseg=nperseg, noverlap=noverlap)
        Sxx = np.mean((X * np.conj(X)).real, axis=1)
        Sxy = np.mean(Y * np.conj(X), axis=1)
        H = Sxy / (Sxx + 1e-9 * Sxx.max())
        R = Y - H[:, None] * X
        _, r = signal.istft(R, nperseg=nperseg, noverlap=noverlap)
        m = min(len(r), n)
        out[:m, ch] = r[:m]
    return out


# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("full_mix")
    ap.add_argument("instrumental")
    ap.add_argument("-o", "--output", default="vocals.wav")
    ap.add_argument("--nperseg", type=int, default=8192)
    args = ap.parse_args()

    print("Decoding...")
    full = decode_to_wav(args.full_mix)
    inst = decode_to_wav(args.instrumental)
    print(f"  full mix:     {len(full)/SR:7.2f}s")
    print(f"  instrumental: {len(inst)/SR:7.2f}s")

    full_m, inst_m = mono(full), mono(inst)

    print("Measuring alignment across the song (GCC-PHAT)...")
    pts = measure_offsets(inst_m, full_m)
    starts = np.array([p[0] for p in pts], float)
    offs = np.array([p[1] for p in pts], float)
    deltas = offs - starts                          # full_offset - inst_start
    # robust linear fit: offset(inst_pos) = a*inst_pos + b
    a, b = np.polyfit(starts, offs, 1)
    drift_per_s = (a - 1.0)                          # extra full-samples per inst-sample
    print(f"  median offset: {np.median(deltas)/SR:+.3f}s   "
          f"slope a={a:.6f} (drift {drift_per_s*SR*1000:.2f} ms/s)")

    # decide: real clock drift (slope clearly != 1) vs constant offset
    if abs(a - 1.0) > 1e-4:
        ratio = a                                   # resample inst by this factor
        new_len = int(round(len(inst) * ratio))
        print(f"  clock drift detected -> resample inst x{ratio:.6f} "
              f"({len(inst)} -> {new_len})")
        inst = signal.resample(inst, new_len, axis=0).astype(np.float32)
        inst_m = mono(inst)
        # re-measure constant offset after rate match
        lag, _ = find_lag(inst_m[len(inst_m)//2 - 4*SR: len(inst_m)//2 + 4*SR], full_m)
        off = lag - (len(inst_m)//2 - 4*SR)
    else:
        off = int(round(np.median(deltas)))         # constant offset
        print(f"  constant offset (no drift): {off} samples ({off/SR:+.3f}s)")

    # apply integer alignment so inst[i] <-> full[i]
    # inst[start] aligns with full[start+off]  =>  drop `off` from front of full
    if off > 0:
        full = full[off:]
    elif off < 0:
        inst = inst[-off:]

    n = min(len(full), len(inst))
    full, inst = full[:n], inst[:n]

    # fine sub-window check of residual delay (sanity)
    fl, _ = find_lag(mono(inst)[n//2-4*SR:n//2+4*SR], mono(full))
    print(f"  residual fine offset near center: {(fl-(n//2-4*SR))/SR*1000:+.1f} ms")

    print("Cancelling instrumental (STFT Wiener)...")
    vocals = wiener_cancel(full, inst, nperseg=args.nperseg)

    e_in = np.mean(full ** 2)
    e_out = np.mean(vocals ** 2)
    print(f"  energy removed: {10*np.log10(e_in/(e_out+1e-12)):.1f} dB")

    peak = np.abs(vocals).max()
    if peak > 0:
        vocals = (vocals / peak * 0.98).astype(np.float32)

    sf.write(args.output, vocals, SR)
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()
