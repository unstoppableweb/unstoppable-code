import type { JSX } from 'react';
import {
  BuildingIcon as AppCatalogBuildingIcon,
  type AppIconProps,
} from './AppIcons';

export function BuildingIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogBuildingIcon size="xl" aria-hidden="true" {...props} />;
}
