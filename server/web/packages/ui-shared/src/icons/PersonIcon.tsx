import type { JSX } from 'react';
import {
  PersonIcon as AppCatalogPersonIcon,
  type AppIconProps,
} from './AppIcons';

export function PersonIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogPersonIcon size="sm" {...props} />;
}
