import type { JSX } from 'react';
import { Cloud as AppCatalogCloud, type AppIconProps } from './AppIcons';

export function CloudBackendIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogCloud size="sm" aria-hidden="true" {...props} />;
}
