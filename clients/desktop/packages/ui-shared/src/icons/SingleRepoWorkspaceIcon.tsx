import type { JSX } from 'react';
import {
  SingleRepoWorkspaceIcon as AppCatalogSingleRepoWorkspaceIcon,
  type AppIconProps,
} from './AppIcons';

export function SingleRepoWorkspaceIcon(props: AppIconProps): JSX.Element {
  return (
    <AppCatalogSingleRepoWorkspaceIcon
      size="sm"
      aria-hidden="true"
      {...props}
    />
  );
}
