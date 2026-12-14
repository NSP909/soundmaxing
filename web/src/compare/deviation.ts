// Aligns live mic pitch against the reference contour by song-time and decides
// whether a sample deviates (exact pitch: octave errors count).

import type { PitchFrames } from "../types";
import { centsBetween } from "../pitch/pitchModel";

/** Voiced-probability below which a reference frame is treated as silence. */
const REF_VOICED_MIN = 0.5;

/** Fast nearest-frame reference lookup over the compact frame arrays. */
export class ReferenceTrack {
  private t: number[];
  private f0: (number | null)[];
  private voiced: number[];
  private t0: number;
  private fps: number;

  constructor(frames: PitchFrames, fps: number) {
    this.t = frames.t;
    this.f0 = frames.f0;
    this.voiced = frames.voiced;
    this.t0 = frames.t.length ? frames.t[0] : 0;
    this.fps = fps;
  }

  /** Reference Hz at song-time `t`, or null if out of range / unvoiced. */
  f0At(t: number): number | null {
    if (this.t.length === 0) return null;
    let i = Math.round((t - this.t0) * this.fps);
    if (i < 0 || i >= this.f0.length) return null;
    if (this.voiced[i] < REF_VOICED_MIN) return null;
    return this.f0[i];
  }
}

export interface Comparison {
  cents: number | null; // signed cents from reference; null if not comparable
  flagged: boolean; // |cents| over tolerance while both voiced
}

/**
 * Compare one live pitch reading to the reference.
 * @param liveHz   detected mic Hz, or null when unvoiced/unclear
 * @param refHz    reference Hz at the (latency-adjusted) song-time, or null
 * @param tolCents tolerance threshold in cents
 */
export function compare(
  liveHz: number | null,
  refHz: number | null,
  tolCents: number,
): Comparison {
  if (liveHz == null || refHz == null) return { cents: null, flagged: false };
  const cents = centsBetween(liveHz, refHz);
  return { cents, flagged: Math.abs(cents) > tolCents };
}
