import type { JSX, ReactNode } from 'react';

export interface ModelGroupHeaderProps {
  label: string;
  icon?: ReactNode;
  trailing?: ReactNode;
  containerTestId?: string;
  iconTestId?: string;
  labelTestId?: string;
  className?: string;
  variant?: 'default' | 'picker';
}

export function ModelGroupHeader({
  label,
  icon,
  trailing,
  containerTestId,
  iconTestId,
  labelTestId,
  className = '',
  variant = 'default',
}: ModelGroupHeaderProps): JSX.Element {
  return (
    <div
      data-testid={containerTestId}
      className={`${variant === 'picker' ? 'flex items-center gap-2 px-2 pb-1.5 pt-1.5 text-xs font-normal fg-tertiary' : 'flex items-center gap-2 px-2 pb-0.5 pt-1.5 text-xs font-normal fg-secondary'}${className ? ` ${className}` : ''}`}
    >
      {icon !== undefined && (
        <span
          data-testid={iconTestId}
          aria-hidden="true"
          className="flex h-4 w-4 shrink-0 items-center justify-center"
        >
          {icon}
        </span>
      )}
      <span data-testid={labelTestId} className="min-w-0 flex-1 truncate">
        {label}
      </span>
      {trailing}
    </div>
  );
}
