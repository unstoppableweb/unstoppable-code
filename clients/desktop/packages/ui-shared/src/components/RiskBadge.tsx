import type { JSX } from 'react';
import { badgeClassName, type BadgeTone } from '../lib/badge';

export type RiskBadgeLevel =
  | 'safe'
  | 'low'
  | 'medium'
  | 'high'
  | 'critical'
  | (string & {});

export interface RiskBadgeProps {
  level: RiskBadgeLevel;
  variant?: 'stacked' | 'inline';
}

export function riskBadgeTone(level: RiskBadgeLevel): BadgeTone {
  switch (level) {
    case 'safe':
    case 'low':
      return 'success';
    case 'medium':
      return 'warning';
    case 'high':
    case 'critical':
      return 'danger';
    default:
      return 'neutral';
  }
}

function formatRiskLevel(level: string): string {
  return level.length > 0
    ? `${level[0].toUpperCase()}${level.slice(1)}`
    : level;
}

export function RiskBadge({
  level,
  variant = 'stacked',
}: RiskBadgeProps): JSX.Element {
  const badge = (
    <span className={badgeClassName(riskBadgeTone(level))}>
      {formatRiskLevel(level)}
    </span>
  );
  if (variant === 'inline') return badge;
  return (
    <div className="flex flex-col items-end">
      <span className="text-3xs fg-secondary mb-0.5">Risk level</span>
      {badge}
    </div>
  );
}
