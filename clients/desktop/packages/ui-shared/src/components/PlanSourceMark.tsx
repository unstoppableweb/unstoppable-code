import type { JSX, ReactNode } from 'react';
import { CheckIcon as AppCatalogCheckIcon } from '../icons/AppIcons';

export type PlanSource =
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'pipeline'
  | 'imported'
  | 'detected';

export interface PlanSourceMarkProps {
  source: PlanSource;
  icon?: ReactNode;
  size?: number;
  className?: string;
}

export function PlanSourceMark({
  source,
  icon,
  size = 14,
  className,
}: PlanSourceMarkProps): JSX.Element {
  if (icon) {
    return (
      <span
        aria-hidden="true"
        data-plan-source={source}
        className={`shrink-0 ${className ?? ''}`}
      >
        {icon}
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-plan-source={source}
      className={`inline-flex shrink-0 items-center justify-center rounded-sm border border-sky-500/40 bg-sky-500/10 ${className ?? ''}`}
      style={{ width: size, height: size }}
    >
      <AppCatalogCheckIcon size="sm" className="text-sky-400" />
    </span>
  );
}
