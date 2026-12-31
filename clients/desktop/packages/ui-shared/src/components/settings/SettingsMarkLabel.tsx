import type { JSX, ReactNode } from 'react';

export interface SettingsMarkLabelProps {
  readonly mark: ReactNode;
  readonly markFit?: 'icon' | 'wide';
  readonly title: ReactNode;
  readonly badge?: ReactNode;
  readonly status?: ReactNode;
  readonly subtitle?: ReactNode;
}

export function SettingsMarkLabel({
  mark,
  markFit = 'icon',
  title,
  badge,
  status,
  subtitle,
}: SettingsMarkLabelProps): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-4">
      <span
        aria-hidden="true"
        data-settings-row-mark={markFit === 'wide' ? 'wide' : ''}
        className={
          markFit === 'wide'
            ? 'flex h-4 w-8 shrink-0 items-center justify-start'
            : 'flex size-4 shrink-0 items-center justify-center *:max-h-4 *:max-w-4'
        }
      >
        {mark}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {badge || status ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0">{title}</span>
            {status}
            {badge}
          </span>
        ) : (
          <span className="min-w-0">{title}</span>
        )}
        {subtitle ? (
          <span className="text-caption font-normal text-pretty fg-secondary">
            {subtitle}
          </span>
        ) : null}
      </span>
    </span>
  );
}
