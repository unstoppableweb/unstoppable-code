import type { JSX } from 'react';
import {
  GraphIcon as AppCatalogGraphIcon,
  type AppIconProps,
} from './AppIcons';

export function GraphIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogGraphIcon size="sm" {...props} />;
}
