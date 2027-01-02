import type { JSX } from 'react';
import {
  ThumbsUpIcon as AppCatalogThumbsUpIcon,
  type AppIconProps,
} from './AppIcons';

export function ThumbsUpIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogThumbsUpIcon size="sm" {...props} />;
}
