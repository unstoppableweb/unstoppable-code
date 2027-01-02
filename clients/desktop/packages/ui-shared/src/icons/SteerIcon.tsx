import type { JSX } from 'react';
import {
  SteerIcon as AppCatalogSteerIcon,
  type AppIconProps,
} from './AppIcons';

export function SteerIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogSteerIcon size="sm" aria-hidden="true" {...props} />;
}
