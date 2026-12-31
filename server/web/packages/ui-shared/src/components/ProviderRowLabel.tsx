import type { JSX, ReactNode } from 'react';

export type ProviderStatusDotTone =
  | 'connected'
  | 'failed'
  | 'limited'
  | 'pending'
  | 'idle'
  | 'signed-out';

const DOT_TONE_CLASS: Readonly<Record<ProviderStatusDotTone, string>> = {
  connected: 'bg-success',
  failed: 'bg-destructive',
  limited: 'bg-warning',
  pending: 'bg-info',
  idle: 'bg-fg-tertiary',
  'signed-out': 'ring-1 ring-inset ring-fg-quaternary',
};

export interface ProviderStatusDotProps {
  readonly tone: ProviderStatusDotTone;
  readonly label?: string;
  readonly 'data-testid'?: string;
  readonly 'data-status'?: string;
}

export function ProviderStatusDot({
  tone,
  label,
  'data-testid': dataTestId,
  'data-status': dataStatus,
}: ProviderStatusDotProps): JSX.Element {
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
      data-testid={dataTestId}
      data-status={dataStatus}
      data-tone={tone}
      className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${DOT_TONE_CLASS[tone]}`}
    />
  );
}

export interface ProviderRowLabelProps {
  readonly icon?: ReactNode;
  readonly name: ReactNode;
  readonly status?: ReactNode;
}

export function ProviderRowLabel({
  icon,
  name,
  status,
}: ProviderRowLabelProps): JSX.Element {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {icon}
      {name}
      {status}
    </span>
  );
}
