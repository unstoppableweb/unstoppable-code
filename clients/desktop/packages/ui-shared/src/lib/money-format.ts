export function compactNumber(value: number, fractionDigits: number): string {
  const abs = Math.abs(value);
  if (abs < 1000) {
    return Number.isInteger(value)
      ? value.toLocaleString('en-US')
      : value.toFixed(fractionDigits);
  }
  const units: ReadonlyArray<{ threshold: number; suffix: string }> = [
    { threshold: 1_000_000_000, suffix: 'B' },
    { threshold: 1_000_000, suffix: 'M' },
    { threshold: 1_000, suffix: 'K' },
  ];
  for (let i = 0; i < units.length; i++) {
    const { threshold, suffix } = units[i];
    if (abs < threshold) {
      continue;
    }
    const scaled = (value / threshold).toFixed(fractionDigits);
    if (Math.abs(parseFloat(scaled)) >= 1000 && i > 0) {
      const bigger = units[i - 1];
      return `${(value / bigger.threshold).toFixed(fractionDigits)}${bigger.suffix}`;
    }
    return `${scaled}${suffix}`;
  }
  return value.toFixed(fractionDigits);
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) {
    return '$0.00';
  }
  const abs = Math.abs(value);
  if (abs !== 0 && abs < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  if (abs < 1000) {
    return `$${value.toFixed(2)}`;
  }
  return `$${compactNumber(value, 2)}`;
}

const USD_EXACT_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const COUNT_EXACT_FORMATTER = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});
const IMPACT_FORMATTER = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
});

export function formatUsdExact(value: number): string {
  if (!Number.isFinite(value)) {
    return '$0.00';
  }
  const abs = Math.abs(value);
  if (abs !== 0 && abs < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  return `$${USD_EXACT_FORMATTER.format(value)}`;
}

export function formatCountExact(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return COUNT_EXACT_FORMATTER.format(value);
}

export function formatImpactScore(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return IMPACT_FORMATTER.format(value);
}
