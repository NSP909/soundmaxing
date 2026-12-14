#!/usr/bin/env python3
"""
make_demo.py — generate a synthetic "vocal" track + matching LRC so the whole
pipeline can be exercised without real stems.

Writes:
    data/demo_vocals.wav   a sequence of sung notes (sine + light vibrato)
    data/demo.lrc          line-level lyrics aligned to those notes

Then run:
    python extract_pitch.py --vocals ../data/demo_vocals.wav \
        --lrc ../data/demo.lrc --out ../web/public/data/song.json
"""
from __future__ import annotations

import math
import os
import struct
import wave

SR = 22050

# (note name -> Hz). A simple melody.
NOTES = {
    "C4": 261.63, "D4": 293.66, "E4": 329.63, "F4": 349.23,
    "G4": 392.00, "A4": 440.00, "B4": 493.88, "C5": 523.25,
}

# Each tuple: (lyric word, note, duration seconds). A short rest splits lines.
MELODY = [
    ("Twin", "C4", 0.5), ("kle", "C4", 0.5), ("twin", "G4", 0.5), ("kle", "G4", 0.5),
    ("lit", "A4", 0.5), ("tle", "A4", 0.5), ("star", "G4", 1.0),
    ("how", "F4", 0.5), ("I", "F4", 0.5), ("won", "E4", 0.5), ("der", "E4", 0.5),
    ("what", "D4", 0.5), ("you", "D4", 0.5), ("are", "C4", 1.0),
]

LINE_BREAK_AFTER = {6, 13}  # indices after which a new lyric line starts


def synth():
    samples = []
    timeline = []  # (word, start_time)
    t = 0.0
    for i, (word, note, dur) in enumerate(MELODY):
        timeline.append((word, t, note))
        f = NOTES[note]
        n = int(dur * SR)
        for k in range(n):
            tt = k / SR
            vib = 1 + 0.006 * math.sin(2 * math.pi * 5 * tt)  # gentle vibrato
            env = min(1.0, tt / 0.02, (dur - tt) / 0.05)  # attack/release
            samples.append(0.6 * env * math.sin(2 * math.pi * f * vib * tt))
        t += dur
    return samples, timeline, t


def write_wav(path: str, samples):
    with wave.open(path, "w") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        frames = b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32767)) for s in samples)
        w.writeframes(frames)


def fmt_ts(t: float) -> str:
    m = int(t // 60)
    s = t - m * 60
    return f"[{m:02d}:{s:05.2f}]"


def write_lrc(path: str, timeline):
    lines, cur, cur_start = [], [], None
    for i, (word, start, _note) in enumerate(timeline):
        if cur_start is None:
            cur_start = start
        cur.append(word)
        if i in LINE_BREAK_AFTER or i == len(timeline) - 1:
            lines.append((cur_start, " ".join(cur)))
            cur, cur_start = [], None
    with open(path, "w", encoding="utf-8") as f:
        f.write("[ti:Twinkle Demo]\n[ar:Soundbar]\n")
        for start, text in lines:
            f.write(f"{fmt_ts(start)}{text}\n")


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    data = os.path.join(here, "..", "data")
    os.makedirs(data, exist_ok=True)
    samples, timeline, dur = synth()
    wav_path = os.path.join(data, "demo_vocals.wav")
    lrc_path = os.path.join(data, "demo.lrc")
    write_wav(wav_path, samples)
    write_lrc(lrc_path, timeline)
    print(f"wrote {wav_path} ({dur:.1f}s) and {lrc_path}")


if __name__ == "__main__":
    main()
