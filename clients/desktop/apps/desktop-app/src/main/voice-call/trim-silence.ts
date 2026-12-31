/**
 * Trimming a phrase's leading and trailing silence. Pure, so desktop main
 * trims the cloud voice's audio without loading the speech runtime.
 */

/**
 * Below this a sample is silence: about -50 dBFS, far under any speech
 * sound, far over the engine's silence (about 1e-5).
 */
const SILENCE_LEVEL = 0.003;
/** Silence kept before the first sound, so its onset isn't clipped. */
const LEAD_SECONDS = 0.05;
/** Silence kept after the last sound: the pause before the next phrase. */
const TAIL_SECONDS = 0.25;

/**
 * `samples` with the engine's padding cut to a natural pause. Each phrase
 * comes back with about 0.35 s of silence before it and 0.45 s after, and
 * phrases play back to back, so sentences sat about 0.8 s apart. This keeps
 * {@link LEAD_SECONDS} before and {@link TAIL_SECONDS} after, about 0.3 s
 * between phrases. A clip with no sound passes through unchanged.
 */
export function trimSilence(
  samples: Float32Array,
  sampleRate: number,
): Float32Array {
  let first = 0;
  while (
    first < samples.length &&
    Math.abs(samples[first] ?? 0) < SILENCE_LEVEL
  )
    first += 1;
  if (first === samples.length) return samples;
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last] ?? 0) < SILENCE_LEVEL)
    last -= 1;
  const start = Math.max(0, first - Math.round(LEAD_SECONDS * sampleRate));
  const end = Math.min(
    samples.length,
    last + 1 + Math.round(TAIL_SECONDS * sampleRate),
  );
  return start === 0 && end === samples.length
    ? samples
    : // A copy, so only the trimmed audio crosses the port.
      samples.slice(start, end);
}
