import type { JSX } from 'react';
import {
  MonitorIcon as AppCatalogMonitorIcon,
  type AppIconProps,
} from './AppIcons';

export function DeviceBackendIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogMonitorIcon size="sm" aria-hidden="true" {...props} />;
}
