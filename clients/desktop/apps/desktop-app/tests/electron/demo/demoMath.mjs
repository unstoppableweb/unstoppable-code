export function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

export function cursorTravelMs(distance, pace) {
  const natural = Math.min(950, Math.max(320, 260 + distance * 0.45));
  return Math.round(natural * pace);
}

export function cursorPath(from, to, { durationMs, frameMs = 16, rng }) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1 || durationMs <= 0) return [{ ...to, atMs: 0 }];
  const bow = distance * (0.06 + rng() * 0.1) * (rng() < 0.5 ? -1 : 1);
  const control = {
    x: from.x + dx / 2 + (-dy / distance) * bow,
    y: from.y + dy / 2 + (dx / distance) * bow,
  };
  const steps = Math.max(2, Math.round(durationMs / frameMs));
  const points = [];
  for (let step = 1; step <= steps; step += 1) {
    const t = easeInOutCubic(step / steps);
    const inverse = 1 - t;
    points.push({
      x:
        inverse * inverse * from.x + 2 * inverse * t * control.x + t * t * to.x,
      y:
        inverse * inverse * from.y + 2 * inverse * t * control.y + t * t * to.y,
      atMs: Math.round((durationMs * step) / steps),
    });
  }
  points[points.length - 1] = { ...to, atMs: durationMs };
  return points;
}

export function clickPoint(box, rng) {
  const spreadX = Math.min(6, box.width * 0.15);
  const spreadY = Math.min(4, box.height * 0.15);
  return {
    x: Math.round(box.x + box.width / 2 + (rng() * 2 - 1) * spreadX),
    y: Math.round(box.y + box.height / 2 + (rng() * 2 - 1) * spreadY),
  };
}

export function typingDelays(text, { wpm, pace, rng }) {
  const baseMs = 60_000 / (wpm * 5);
  return Array.from(text, (char) => {
    let delay = baseMs * (0.7 + rng() * 0.6);
    if (char === ' ') delay += baseMs * 0.25 * rng();
    if (/[.,!?;:]/.test(char)) delay += baseMs * (0.6 + rng() * 0.6);
    return Math.round(delay * pace);
  });
}

export function expandFrameTimeline(frames, { startSeconds, endSeconds, fps }) {
  if (frames.length === 0) return [];
  const frameIndexAt = (seconds) =>
    Math.round((Math.max(seconds, startSeconds) - startSeconds) * fps);
  const totalFrames = Math.max(1, frameIndexAt(endSeconds));
  const expanded = [];
  for (let index = 0; index < frames.length; index += 1) {
    const from = index === 0 ? 0 : frameIndexAt(frames[index].timestamp);
    const to =
      index + 1 < frames.length
        ? frameIndexAt(frames[index + 1].timestamp)
        : totalFrames;
    const repeat = Math.min(to, totalFrames) - from;
    if (repeat > 0) expanded.push({ frame: frames[index].frame, repeat });
  }
  if (expanded.length === 0) {
    expanded.push({ frame: frames[frames.length - 1].frame, repeat: 1 });
  }
  return expanded;
}

export function evenPixels(value) {
  return Math.max(2, Math.floor(value / 2) * 2);
}
