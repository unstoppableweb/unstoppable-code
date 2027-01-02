import type { JSX } from 'react';
import {
  MultiRepoIcon as AppCatalogMultiRepoIcon,
  type AppIconProps,
} from './AppIcons';

export function MultiRepoIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogMultiRepoIcon size="sm" aria-hidden="true" {...props} />;
}
