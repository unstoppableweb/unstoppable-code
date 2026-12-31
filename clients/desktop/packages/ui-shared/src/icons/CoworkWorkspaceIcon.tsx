import type { JSX } from 'react';
import {
  CoworkWorkspaceIcon as AppCatalogCoworkWorkspaceIcon,
  type AppIconProps,
} from './AppIcons';

export function CoworkWorkspaceIcon(props: AppIconProps): JSX.Element {
  return (
    <AppCatalogCoworkWorkspaceIcon size="sm" aria-hidden="true" {...props} />
  );
}
