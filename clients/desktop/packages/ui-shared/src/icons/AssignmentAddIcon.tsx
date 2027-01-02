import type { JSX } from 'react';
import {
  AssignmentAddIcon as AppCatalogAssignmentAddIcon,
  type AppIconProps,
} from './AppIcons';

export function AssignmentAddIcon(props: AppIconProps): JSX.Element {
  return (
    <AppCatalogAssignmentAddIcon size="sm" aria-hidden="true" {...props} />
  );
}
