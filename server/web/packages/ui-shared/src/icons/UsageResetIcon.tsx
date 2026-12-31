import type { JSX } from 'react';
import {
  ScheduleIcon as AppCatalogScheduleIcon,
  type IconSize,
} from './AppIcons';

interface UsageResetIconProps {
  size?: IconSize;
  className?: string;
}

export function UsageResetIcon({
  size = 'sm',
  className = 'shrink-0',
}: UsageResetIconProps): JSX.Element {
  return (
    <AppCatalogScheduleIcon
      aria-hidden="true"
      size={size}
      className={className}
    />
  );
}
