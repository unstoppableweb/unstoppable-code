import type { JSX } from 'react';
import {
  ThumbsDownIcon as AppCatalogThumbsDownIcon,
  type AppIconProps,
} from './AppIcons';

export function ThumbsDownIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogThumbsDownIcon size="sm" {...props} />;
}
