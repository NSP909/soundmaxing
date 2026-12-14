#!/usr/bin/env python3
"""
make_sample.py — synthesize the copyright-free sample song that ships with
the repo: a "vocal" stem, a backing track and a matching LRC.

The tune is "Twinkle, Twinkle, Little Star" (melody: traditional French,
18th century; words: Jane Taylor, 1806 — both public domain). Every sample is
generated here from sine waves, so nothing in the output is anyone's recording.

Writes into web/public/data/sample/:
    vocals.mp3         synthetic voice singing the melody
    instrumental.mp3   chords + bass + a soft click, with a one-bar count-in
    lyrics.lrc         line-level lyrics

Then build song.json the same way as for a real song:
    python extract_pitch.py --vocals ../web/public/data/sample/vocals.mp3 \
        --lrc ../web/public/data/sample/lyrics.lrc \
        --instrumental ../web/public/data/sample/instrumental.mp3 \
        --bundle-vocals --out ../web/public/data/sample/song.json

Requires numpy, soundfile and ffmpeg.
"""
from __future__ import annotations

import os
import subprocess
import tempfile

import numpy as np
import soundfile as sf

SR = 44100
BEAT = 0.6          # seconds per beat (100 bpm)
INTRO_BEATS = 4     # count-in before the first line

HZ = {"C2": 65.41, "F2": 87.31, "G2": 98.00,
      "C3": 130.81, "E3": 164.81, "F3": 174.61, "G3": 196.00, "A3": 220.00,
      "B3": 246.94, "C4": 261.63, "D4": 293.66, "E4": 329.63, "F4": 349.23,
      "G4": 392.00, "A4": 440.00}

CHORDS = {"C": ("C2", ["C3", "E3", "G3"]),
          "F": ("F2", ["C3", "F3", "A3"]),
          "G": ("G2", ["B3", "D4", "G3"])}

# One entry per lyric line: syllables, notes (six quarter notes + one half
# note = 8 beats), and the chord for each pair of beats.
A = (["C4", "C4", "G4", "G4", "A4", "A4", "G4"], ["C", "C", "F", "C"])
B = (["F4", "F4", "E4", "E4", "D4", "D4", "C4"], ["F", "C", "G", "C"])
M = (["G4", "G4", "F4", "F4", "E4", "E4", "D4"], ["C", "F", "C", "G"])
LINES = [
    ("Twinkle, twinkle, little star", *A),
    ("How I wonder what you are", *B),
    ("Up above the world so high", *M),
    ("Like a diamond in the sky", *M),
    ("Twinkle, twinkle, little star", *A),
    ("How I wonder what you are", *B),
]
DURS = [1, 1, 1, 1, 1, 1, 2]  # beats per note


def tone(freq, dur, harmonics, vibrato=0.0, attack=0.02, release=0.08):
    t = np.arange(int(dur * SR)) / SR
    phase = 2 * np.pi * freq * t
    if vibrato:
        # vibrato fades in after the note settles, like a sung note
        depth = vibrato * np.clip((t - 0.15) / 0.2, 0, 1)
        phase += depth * freq / 5.5 * np.sin(2 * np.pi * 5.5 * t)
    y = sum(a * np.sin(k * phase) for k, a in enumerate(harmonics, 1))
    env = np.minimum(1, np.minimum(t / attack, (dur - t) / release))
    return y * np.clip(env, 0, 1)


def place(buf, start, y):
    i = int(start * SR)
    buf[i:i + len(y)] += y[:len(buf) - i]


def build():
    total = (INTRO_BEATS + 8 * len(LINES) + 4) * BEAT
    vocals = np.zeros(int(total * SR))
    music = np.zeros_like(vocals)
    lrc = ["[ti:Twinkle, Twinkle, Little Star]", "[ar:Soundbar sample (public domain)]"]

    for b in range(int(total / BEAT) - 2):  # soft click on every beat
        click = tone(1600 if b % 4 == 0 else 1100, 0.03, [1], attack=0.001, release=0.025)
        place(music, b * BEAT, 0.12 * click)

    for n, (text, notes, chords) in enumerate(LINES):
        t0 = (INTRO_BEATS + 8 * n) * BEAT
        lrc.append(f"[{int(t0 // 60):02d}:{t0 % 60:05.2f}]{text}")
        beat = 0
        for note, d in zip(notes, DURS):
            # leave a small gap so repeated notes are heard as separate notes
            y = tone(HZ[note], d * BEAT - 0.07, [1, 0.5, 0.33, 0.2, 0.1], vibrato=0.006)
            place(vocals, t0 + beat * BEAT, 0.45 * y)
            beat += d
        for c, name in enumerate(chords):
            bass, triad = CHORDS[name]
            ct = t0 + 2 * c * BEAT
            place(music, ct, 0.30 * tone(HZ[bass], 2 * BEAT, [1, 0.4, 0.15], release=0.15))
            for h in triad:
                place(music, ct, 0.10 * tone(HZ[h], 2 * BEAT, [1, 0.3, 0.1],
                                             attack=0.04, release=0.2))
    return vocals, music, lrc


def write_mp3(path, y):
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        wav = tmp.name
    try:
        sf.write(wav, y / max(1.0, np.abs(y).max() / 0.95), SR, subtype="PCM_16")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", wav, "-ac", "1",
                        "-c:a", "libmp3lame", "-b:a", "128k", path], check=True)
    finally:
        os.unlink(wav)


def main():
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                       "..", "web", "public", "data", "sample")
    os.makedirs(out, exist_ok=True)
    vocals, music, lrc = build()
    write_mp3(os.path.join(out, "vocals.mp3"), vocals)
    write_mp3(os.path.join(out, "instrumental.mp3"), music)
    with open(os.path.join(out, "lyrics.lrc"), "w", encoding="utf-8") as f:
        f.write("\n".join(lrc) + "\n")
    print(f"wrote vocals.mp3, instrumental.mp3, lyrics.lrc to {os.path.normpath(out)} "
          f"({len(vocals) / SR:.1f}s)")


if __name__ == "__main__":
    main()
