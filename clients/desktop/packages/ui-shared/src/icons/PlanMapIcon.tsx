import type { JSX } from 'react';
import { MapIcon as AppCatalogMapIcon, type AppIconProps } from './AppIcons';

export function PlanMapIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogMapIcon size="sm" aria-hidden="true" {...props} />;
}
