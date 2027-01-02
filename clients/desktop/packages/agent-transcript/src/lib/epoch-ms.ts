export function normalizeEpochMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return value < 1e10 ? value * 1000 : value;
}
