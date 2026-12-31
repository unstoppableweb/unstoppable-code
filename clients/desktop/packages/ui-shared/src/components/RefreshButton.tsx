import type { JSX } from 'react';
import { RefreshSpinnerIcon } from '../icons/AppIcons';
import { HeaderActionButton } from './HeaderActionButton';

export interface RefreshButtonProps {
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  size?: number;
  iconClassName?: string;
  dataTestId?: string;
}

export function RefreshButton({
  onClick,
  busy = false,
  disabled = false,
  ariaLabel = 'Refresh',
  title,
  size = 16,
  iconClassName,
  dataTestId,
}: RefreshButtonProps): JSX.Element {
  return (
    <HeaderActionButton
      iconOnly
      data-testid={dataTestId}
      onClick={onClick}
      disabled={disabled || busy}
      quietWhenDisabled
      aria-label={busy ? `${ariaLabel} (in progress)` : ariaLabel}
      title={title ?? ariaLabel}
    >
      <RefreshSpinnerIcon
        spinning={busy}
        size={size}
        className={iconClassName}
      />
    </HeaderActionButton>
  );
}
