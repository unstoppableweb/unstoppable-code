import type { JSX, SVGProps } from 'react';
import { LayoutDashboardIcon as AppCatalogLayoutDashboardIcon } from './AppIcons';

export function LayoutDashboardIcon(
  props: SVGProps<SVGSVGElement>,
): JSX.Element {
  return (
    <AppCatalogLayoutDashboardIcon
      width="15"
      height="15"
      aria-hidden="true"
      {...props}
    />
  );
}
