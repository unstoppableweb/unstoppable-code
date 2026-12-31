import type { JSX } from 'react';
import {
  AssignmentIcon as AppCatalogAssignmentIcon,
  type AppIconProps,
} from './AppIcons';

export function AssignmentIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogAssignmentIcon size="sm" aria-hidden="true" {...props} />;
}
