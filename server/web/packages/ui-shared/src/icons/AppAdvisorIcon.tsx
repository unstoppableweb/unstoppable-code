import type { JSX } from 'react';
import {
  AppAdvisorIcon as AppCatalogAppAdvisorIcon,
  type AppIconProps,
} from './AppIcons';

export function AppAdvisorIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogAppAdvisorIcon size="sm" aria-hidden="true" {...props} />;
}
