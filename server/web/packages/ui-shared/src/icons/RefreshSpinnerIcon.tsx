import type { JSX, SVGProps } from 'react';
import { RefreshSpinnerIcon as AppCatalogRefreshSpinnerIcon } from './AppIcons';

interface RefreshSpinnerIconProps extends SVGProps<SVGSVGElement> {
  spinning?: boolean;
  size?: number;
}

export function RefreshSpinnerIcon({
  spinning = false,
  size = 14,
  className,
  ...rest
}: RefreshSpinnerIconProps): JSX.Element {
  return (
    <AppCatalogRefreshSpinnerIcon
      width={size}
      height={size}
      spinning={spinning}
      className={className}
      {...rest}
    />
  );
}
