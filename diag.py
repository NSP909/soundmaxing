#!/usr/bin/env python3
"""Diagnostic: measure per-window alignment offset between full mix and instrumental."""
import subprocess, tempfile, os, numpy as np, soundfile as sf
SR = 44100

def decode(path):
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False).name
    subprocess.run(["ffmpeg","-y","-loglevel","error","-i",path,"-ar",str(SR),"-ac","2",
                    "-c:a","pcm_f32le",tmp], check=True)
    a,_ = sf.read(tmp, dtype="float32", always_2d=True); os.unlink(tmp)
    return a.mean(axis=1)

def find_lag(short, long):
    """Return offset L such that long[L:L+len(short)] best aligns with short (PHAT-whitened)."""
    nfft = 1 << ((len(long)+len(short)-1).bit_length())
    S = np.fft.rfft(short, nfft); L = np.fft.rfft(long, nfft)
    R = L*np.conj(S); R /= np.abs(R)+1e-9
    cc = np.fft.irfft(R, nfft)
    valid = len(long)-len(short)+1
    k = int(np.argmax(cc[:valid]))
    return k, float(cc[k])

full = decode("Bring Me The Horizon - Doomed (Lyrics).mp3")
inst = decode("BRING ME THE HORIZON - DOOMED (OFFICIAL INSTRUMENTAL).mp3")
print(f"full {len(full)/SR:.2f}s  inst {len(inst)/SR:.2f}s")

win = 8*SR
print("\ninst_window_start(s)  best_full_offset(s)  (offset-start)(s)  peak")
for start in range(0, len(inst)-win, 30*SR):
    seg = inst[start:start+win]
    lag, peak = find_lag(seg, full)
    print(f"  {start/SR:8.1f}        {lag/SR:8.2f}        {(lag-start)/SR:+8.3f}     {peak:.3f}")
