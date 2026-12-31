import type { JSX } from 'react';
import { ProgressBar, type ProgressTone } from '../primitives/Progress';

function getMeterTone(percentage: number): ProgressTone {
  if (percentage >= 90) return 'destructive';
  if (percentage >= 70) return 'warning';
  return 'accent';
}

export { USAGE_TOUCH_FLOOR_CLASS } from '../primitives/control-button-shared';

export function formatUsagePercent(percentage: number): string {
  if (percentage > 0 && percentage < 1) return '<1%';
  return `${Math.round(percentage)}%`;
}

export function usageRemainingPercent(usedPercent: number): number {
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

export function formatUsageLeft(usedPercent: number): string {
  return `${formatUsagePercent(usageRemainingPercent(usedPercent))} left`;
}

export function UsageMeter({
  percentage,
  label,
  showRemaining = false,
}: {
  percentage: number;
  label: string;
  showRemaining?: boolean;
}): JSX.Element {
  return (
    <ProgressBar
      value={showRemaining ? usageRemainingPercent(percentage) : percentage}
      valueText={showRemaining ? formatUsageLeft(percentage) : undefined}
      tone={getMeterTone(percentage)}
      label={label}
      hideLabel
    />
  );
}
