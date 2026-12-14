// One AudioContext shared by playback and mic capture so both run on the same
// clock. Created lazily and resumed on a user gesture (browser autoplay policy).

let ctx: AudioContext | null = null;

export function getAudioContext(): AudioContext {
  if (!ctx) ctx = new AudioContext();
  return ctx;
}

export async function resumeAudio(): Promise<void> {
  const c = getAudioContext();
  if (c.state === "suspended") await c.resume();
}
