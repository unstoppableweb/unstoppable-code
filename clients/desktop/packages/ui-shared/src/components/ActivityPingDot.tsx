import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';
import type { JSX, ReactNode } from 'react';
import { Dot } from '../primitives/Badge';

export interface ActivityPingDotProps {
  label: string;
  testId: string;
}

export function ActivityPingDot({
  label,
  testId,
}: ActivityPingDotProps): JSX.Element {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="relative ml-0.5 inline-flex h-2 w-2 shrink-0 items-center justify-center"
      data-testid={testId}
    >
      <span
        className={`absolute inline-flex h-full w-full animate-ping rounded-full motion-reduce:animate-none ${OPERATIONAL_STATUS_COLORS.success.backgroundPing}`}
      />
      <Dot tone="working" className="relative" />
    </span>
  );
}

export function PanelActivityIndicator({
  children,
  active,
  label,
  testId,
}: {
  readonly children: ReactNode;
  readonly active: boolean;
  readonly label: string;
  readonly testId: string;
}): JSX.Element {
  return (
    <span
      className={`inline-flex shrink-0 items-center${active ? ` canopy-status-pulse ${OPERATIONAL_STATUS_COLORS.active.foreground}` : ''}`}
      role={active ? 'img' : undefined}
      aria-label={active ? label : undefined}
      title={active ? label : undefined}
      data-testid={active ? testId : undefined}
    >
      {children}
    </span>
  );
}
