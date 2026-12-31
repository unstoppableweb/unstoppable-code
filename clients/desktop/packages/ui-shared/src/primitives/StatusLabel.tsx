import type { JSX, ReactNode } from 'react';

export type StatusLabelTone = 'destructive' | 'attention' | 'positive';

export type StatusLabelSize = 'inherit' | '3xs' | '2xs' | 'xs' | 's';

const TONE_CLASS: Record<StatusLabelTone, string> = {
  destructive: 'fg-destructive',
  attention: 'fg-warning',
  positive: 'fg-success',
};

const SIZE_CLASS: Record<StatusLabelSize, string> = {
  inherit: '',
  '3xs': 'text-3xs',
  '2xs': 'text-2xs',
  xs: 'text-xs',
  s: 'text-s',
};

export interface StatusLabelProps {
  readonly children: ReactNode;
  readonly tone?: StatusLabelTone;
  readonly size?: StatusLabelSize;
  readonly className?: string;
  readonly title?: string;
  readonly id?: string;
  readonly 'data-testid'?: string;
}

export function StatusLabel({
  children,
  tone = 'destructive',
  size = 'inherit',
  className = '',
  title,
  id,
  'data-testid': dataTestId,
}: StatusLabelProps): JSX.Element {
  const classes = [SIZE_CLASS[size], TONE_CLASS[tone], className]
    .filter(Boolean)
    .join(' ');
  return (
    <span id={id} title={title} data-testid={dataTestId} className={classes}>
      {children}
    </span>
  );
}
