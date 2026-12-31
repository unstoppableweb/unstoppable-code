'use client';

import type { JSX } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Minus,
} from '@canopy/ui-shared/icons/AppIcons';
import { computeTrend, type TrendDirection } from './format';

export type TrendColorScheme = 'cost' | 'flex';

interface TrendIndicatorProps {
  current: number;
  previous: number | null;
  scheme?: TrendColorScheme;
  requireComputablePercent?: boolean;
  comparisonLabel?: string;
  'data-testid'?: string;
}

export function TrendIndicator({
  current,
  previous,
  scheme = 'cost',
  requireComputablePercent = false,
  comparisonLabel,
  'data-testid': testId,
}: TrendIndicatorProps): JSX.Element | null {
  const trend = computeTrend(current, previous);
  if (trend.label === '—') return null;
  if (
    requireComputablePercent &&
    (trend.deltaPct === null || previous === null || previous <= 0)
  ) {
    return null;
  }

  return (
    <p
      className={`pt-1 inline-flex items-center gap-1 text-xs font-medium ${trendColor(
        trend.direction,
        scheme,
      )}`}
      data-testid={testId}
    >
      {TREND_GLYPHS[trend.direction]}
      {trend.label}
      {trend.deltaPct !== null && comparisonLabel && (
        <span className="fg-secondary">{comparisonLabel}</span>
      )}
    </p>
  );
}

function trendColor(
  direction: TrendDirection,
  scheme: TrendColorScheme,
): string {
  switch (direction) {
    case 'up':
      return scheme === 'flex' ? 'fg-success' : 'fg-warning';
    case 'down':
      return scheme === 'flex' ? 'fg-destructive' : 'fg-success';
    default:
      return 'fg-secondary';
  }
}

const TREND_GLYPHS: Readonly<Record<TrendDirection, JSX.Element>> = {
  up: <ArrowUpRight size="sm" aria-hidden="true" />,
  down: <ArrowDownRight size="sm" aria-hidden="true" />,
  flat: <Minus size="sm" aria-hidden="true" />,
};
