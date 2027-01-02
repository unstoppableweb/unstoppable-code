const SILENCE_LEVEL = 0.003;
const LEAD_SECONDS = 0.05;
const TAIL_SECONDS = 0.25;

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
    : samples.slice(start, end);
}
