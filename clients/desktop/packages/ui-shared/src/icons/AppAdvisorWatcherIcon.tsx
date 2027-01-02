import type { JSX } from 'react';
import {
  AppAdvisorWatcherIcon as AppCatalogAppAdvisorWatcherIcon,
  type AppIconProps,
} from './AppIcons';

export function AppAdvisorWatcherIcon(props: AppIconProps): JSX.Element {
  return (
    <AppCatalogAppAdvisorWatcherIcon size="sm" aria-hidden="true" {...props} />
  );
}
