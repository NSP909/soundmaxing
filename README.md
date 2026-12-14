# 🎤 Soundbar

Sing along to an instrumental with synced lyrics and get **real-time pitch
feedback**: a scrolling piano-roll shows the original vocal melody as a blue
ribbon, your live voice as a trail that turns **red wherever you drift off the
note**, and the lyrics highlight the exact word you missed.

It takes three inputs:

1. **Instrumental track** — what you sing over (any audio format).
2. **Vocal track** — the isolated original vocals (used once, offline, to
   extract the reference pitch).
3. **Lyrics** — a line-level **LRC** file (`[mm:ss.xx]` timestamps).

Pitch comparison is **exact** (singing the melody an octave off counts as a
deviation).

---

## How it works

```
 vocals.wav ┐                      ┌── song.json ──┐
 lyrics.lrc ┴─▶ extract_pitch.py ──┘   (pitch +     ├─▶  web app (browser)
                 (librosa pYIN)         lyrics)     │     • plays instrumental
                                                    │     • mic pitch (pitchy)
 instrumental.mp3 ─────────────────────────────────┘     • overlay + highlight
```

- **`preprocess/align_stem.py`** and **`retime_lrc.py`** put the stems and the
  lyrics on the original recording's timeline.
- **`preprocess/extract_pitch.py`** runs once per song: it tracks the reference
  vocal pitch with librosa's probabilistic-YIN and bundles it with the parsed
  lyrics into a single `song.json`.
- **`web/`** is a Vite + TypeScript app. It plays the instrumental, captures
  your mic, detects your pitch live (McLeod Pitch Method via `pitchy`), and
  draws the scrolling comparison graph at 60 fps.

---

## Quick start (sample song included)

No real songs are in this repo (copyright). It ships one synthetic sample —
"Twinkle, Twinkle, Little Star" (public domain), generated from sine waves by
`preprocess/make_sample.py` — so the app works straight after cloning:

```bash
cd web
npm install
npm run dev          # opens http://localhost:5173
```

1. Click **🎙 Enable mic** and allow microphone access.
2. Press **▶ Play** and sing. The graph scrolls, your trail turns red on
   off-pitch notes, and missed words light up red in the lyric strip.

The sample lives in `web/public/data/sample/`:

| File | What it is |
|---|---|
| `vocals.mp3` | the "vocal" stem (reference pitch source + guide track) |
| `instrumental.mp3` | the backing track you sing over |
| `lyrics.lrc` | line-level lyrics |
| `song.json` | built from the three above by `extract_pitch.py` |

---

## Adding your own song

This is the full procedure, written so that a person or a coding agent
(e.g. Claude Code) can follow it end to end. The inputs are three YouTube
links — **original song**, **vocals only**, **instrumental** — and an **LRC**
lyrics file.

**The original recording is the reference timeline.** Vocals, instrumental
and lyrics all get aligned to it. Skipping alignment is the usual reason a
song feels "off": stems from different uploads start at different offsets
and often run ~0.1% fast or slow (a quarter second by the end of a song), and
LRC files are timed to the album cut, not the upload you downloaded.

### 0. One-time setup

```bash
brew install ffmpeg yt-dlp           # or your platform's equivalent
cd preprocess
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt      # torch/torchcrepe are only for --engine crepe
```

All commands below run from `preprocess/` with the venv active. Pick a
lowercase `slug` for the song, e.g. `my-song`.

### 1. Download the three tracks (audio only)

```bash
mkdir -p ../downloads/my-song
yt-dlp -x --audio-format mp3 -o "../downloads/my-song/original.%(ext)s"     "<original URL>"
yt-dlp -x --audio-format mp3 -o "../downloads/my-song/vocals.%(ext)s"       "<vocals-only URL>"
yt-dlp -x --audio-format mp3 -o "../downloads/my-song/instrumental.%(ext)s" "<instrumental URL>"
```

Get a line-level LRC (`[mm:ss.xx]text` per line) and save it as
`../Artist - Title.lrc`. Check that the three uploads are the **same version**
of the song (same length give or take a few seconds, not a live cut or remix).

`downloads/`, root-level audio and `*.lrc` are gitignored. Keep it that way.

### 2. Align both stems to the original

```bash
python align_stem.py --reference ../downloads/my-song/original.mp3 \
    --stem ../downloads/my-song/vocals.mp3 \
    --out  "../downloads/my-song/aligned/Artist - Title (Vocals Only).mp3"

python align_stem.py --reference ../downloads/my-song/original.mp3 \
    --stem ../downloads/my-song/instrumental.mp3 \
    --out  "../downloads/my-song/aligned/Artist - Title (Instrumental).mp3"
```

`align_stem.py` cross-correlates 10-second windows of the stem against the
original (band-limited GCC-PHAT), fits `ref_time = offset + speed × stem_time`
through the matches, then resamples and shifts the stem and pads/trims it to
the original's length. It prints what it measured and re-measures the result:

```
measured: offset +0.536s  speed 0.999013 (-0.099%, -236 ms drift over the song)  windows 29/32 agree, residual 6 ms max
after   : offset +0.001s  speed 1.000003 (+0.000%, +1 ms drift over the song)  windows 31/31 agree, residual 0 ms max
```

What to check:

- **`after` should be within a few ms** on both offset and drift. The script
  exits with status 2 and a warning if it is still more than 20 ms off.
- **Most windows should agree.** If it reports that windows don't agree on an
  alignment, the stem is a different recording/tempo than the original — find
  a different upload rather than forcing it.
- `--measure-only` prints the numbers without writing anything.

### 3. Retime the lyrics to the aligned vocals

```bash
mkdir -p ../web/public/data/my-song
python retime_lrc.py --lrc "../Artist - Title.lrc" \
    --vocals "../downloads/my-song/aligned/Artist - Title (Vocals Only).mp3" \
    --out    "../web/public/data/my-song/Artist - Title.lrc"
```

`retime_lrc.py` finds phrase onsets in the vocal stem (voice coming in after
silence), searches for the shift + stretch that lands the most lyric lines on
them, and rewrites every timestamp with `new = shift + stretch × old`. The
source LRC is never modified — the retimed copy goes in the song folder.

```
fit: new = +0.758s + 0.99947 * old   (first line moves +0.75s, drift -0.12s by the last line)
8/41 lines sit on an onset, median error 38 ms
```

Only lines that start after a pause can match, so a fraction matching is
normal. Fewer than 6 triggers a warning: try `--min-gap 0.2`, and spot-check
by ear. If the LRC is for a different edit (extra chorus, different intro) a
linear fit cannot fix it — get another LRC or fix the lines by hand.

### 4. Build the song folder

```bash
python extract_pitch.py \
    --vocals       "../downloads/my-song/aligned/Artist - Title (Vocals Only).mp3" \
    --lrc          "../web/public/data/my-song/Artist - Title.lrc" \
    --instrumental "../downloads/my-song/aligned/Artist - Title (Instrumental).mp3" \
    --bundle-vocals \
    --out          ../web/public/data/my-song/song.json
```

This tracks the vocal pitch (pYIN, ~1 minute per song), parses the lyrics and
writes `song.json`, copying both stems next to it. `--bundle-vocals` makes the
vocal stem playable as the 🎵 guide track. For noisy or breathy stems add
`--engine crepe` (needs torch; much faster with `--device mps` on Apple
Silicon).

### 5. Register it

The song picker reads `web/public/data/index.json`. That file is gitignored
(it lists your local songs); create it on first use. The first entry is the
song loaded at startup. `dir` is the folder name under `web/public/data/`.

```json
{
  "songs": [
    {"id": "my-song", "title": "Artist — Title", "dir": "my-song"},
    {"id": "sample", "title": "Sample — Twinkle, Twinkle, Little Star", "dir": "sample"}
  ]
}
```

Without an `index.json` the app falls back to the committed
`index.sample.json` (sample song only).

### 6. Verify

Run `npm run dev` in `web/`, pick the song, turn on **🎵 Guide vocals** and
play: the guide should sit exactly on the instrumental, the lyric highlight
should change as each line starts, and the blue ribbon should follow the
voice. Check the start, the middle and the end — drift only shows up late.

### No isolated vocals available?

`extract_vocals.py` (repo root) recovers a vocal stem from the full mix and an
official instrumental by phase cancellation:
`python extract_vocals.py FULL_MIX INSTRUMENTAL -o vocals.wav`. It only works
when the instrumental is the same master as the mix. Otherwise use a source
separator (Demucs, UVR) and continue from step 2.

### Regenerating the sample

```bash
python make_sample.py
python extract_pitch.py --vocals ../web/public/data/sample/vocals.mp3 \
    --lrc ../web/public/data/sample/lyrics.lrc \
    --instrumental ../web/public/data/sample/instrumental.mp3 \
    --bundle-vocals --out ../web/public/data/sample/song.json
```

---

## Using the app

> Songs listed in the manifest load themselves. The **Instrumental** and
> **song.json** file pickers are there as a manual fallback.

### Controls

| Control | What it does |
|---|---|
| **Tolerance** | Cents of pitch error allowed before a note is flagged (default 50¢). |
| **Mic latency** | Shift your live trail in time to compensate for mic round-trip delay. Bump it up until your trail lines up with where you actually sang. |
| **Zoom** | Seconds of timeline visible at once. |
| **🎵 Guide vocals** | Play the original vocal stem in sync with the instrumental (with its own volume) so you can hear the melody you're matching. |
| **⏹ Stop & review** | End the session at any point and get a summary of *just that segment* — overall on-pitch %, and every word you drifted on. |
| **↻ Replay** | Play back your recorded take over the instrumental with both pitch lines on the scrolling graph, so you can see and hear exactly where you went off. The slider next to it sets how loud your recorded voice is. |
| **🎯 Tuner** | Warm-up tuner: pick a target note (defaults to **C4**) and sing — a needle shows how many cents sharp/flat you are, turning green when you're locked on. Use it to find the base octave before a take. |
| Drag the graph | Scrub through the song. |

The lyric strip shows the current line large plus the next two lines as lead-in
(and a countdown before the first line), so you always see what's coming.

### Review & replay

While the mic is on, your performance is recorded. Hit **⏹ Stop & review** (or let
the track finish) to get the segment summary, then **↻ Replay** to re-watch your
take: the graph scrolls through your recorded pitch trail against the reference
ribbon while your voice plays over the instrumental. Pressing **▶ Play** again
starts a fresh take.

When the track ends you get a **session summary**: overall on-pitch %, and every
word you drifted on with its average error and how long.

---

## Notes & limitations

- **Word highlighting** is interpolated from line-level LRC (a line's duration is
  split across its words by length). For exact per-word timing, a forced-aligner
  (e.g. WhisperX) could populate true word times — the `song.json` schema already
  has a `words[]` slot for it.
- **Mic latency** varies by device; calibrate it once with the slider.
- The reference uses **pYIN**; swapping in CREPE for higher accuracy is possible
  behind the same `song.json` schema.

## Layout

```
preprocess/
  align_stem.py      align a stem to the original (offset + speed)
  retime_lrc.py      fit LRC timestamps to the aligned vocals
  extract_pitch.py   vocals + LRC -> song.json (pYIN or CREPE)
  make_sample.py     generates the bundled public-domain sample
  make_demo.py       tiny synthetic vocal for pipeline tests
extract_vocals.py    vocals from full mix + instrumental (phase cancellation)
web/public/data/
  index.sample.json  committed manifest (sample only)
  index.json         your manifest (gitignored)
  sample/            the bundled sample song
  <slug>/            your songs (gitignored)
web/src/
  audio/      player.ts · micPitch.ts · audioContext.ts
  pitch/      pitchModel.ts          (Hz↔MIDI↔cents, exact-pitch deviation)
  lyrics/     lrc.ts · syllables.ts  (LRC parse + active line/word lookup)
  compare/    deviation.ts           (reference lookup + flagging)
  graph/      pianoRoll.ts           (scrolling canvas)
  analyze/    voiceAnalyzer.ts
  practice/   practice.ts            (section practice)
  ui/         controls.ts            (DOM, lyrics, summary)
  state.ts · main.ts · types.ts
```
