// Shared data shapes for Soundbar.

/** A word span inside a lyric line (times are song-time seconds). */
export interface LyricWord {
  w: string;
  t: number;
  end: number;
}

/** One timed lyric line parsed from the LRC. */
export interface LyricLine {
  t: number;
  end: number;
  text: string;
  words: LyricWord[];
}

/** Reference pitch frames stored as parallel arrays (compact over the wire). */
export interface PitchFrames {
  t: number[];
  /** fundamental Hz, or null where unvoiced */
  f0: (number | null)[];
  /** voiced probability 0..1 */
  voiced: number[];
}

/** The whole preprocessed song (output of extract_pitch.py). */
export interface SongData {
  schema: number;
  source: string;
  /** instrumental filename served from /data/, auto-loaded by the app if present */
  instrumental?: string;
  /** original vocal-stem filename served from /data/, playable as a guide track */
  vocals?: string;
  duration: number;
  fps: number;
  fmin: number;
  fmax: number;
  frames: PitchFrames;
  lines: LyricLine[];
}

/** One live pitch sample captured from the mic, keyed to song-time. */
export interface LiveSample {
  t: number;
  /** detected Hz, or null when no clear pitch */
  f0: number | null;
  clarity: number;
  /** signed cents from reference at this time; null if not comparable */
  cents: number | null;
  /** true when |cents| exceeded tolerance and reference was voiced */
  flagged: boolean;
}
