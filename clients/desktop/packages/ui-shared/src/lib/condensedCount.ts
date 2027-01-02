const CONDENSED_UNITS: ReadonlyArray<{ threshold: number; suffix: string }> = [
  { threshold: 1_000_000_000, suffix: 'B' },
  { threshold: 1_000_000, suffix: 'M' },
  { threshold: 1_000, suffix: 'k' },
];

export function formatCondensedCount(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const sign = value < 0 ? '-' : '';
  const magnitude = Math.floor(Math.abs(value));
  for (const { threshold, suffix } of CONDENSED_UNITS) {
    if (magnitude >= threshold) {
      return `${sign}${Math.floor(magnitude / threshold)}${suffix}`;
    }
  }
  return `${sign}${magnitude}`;
}
