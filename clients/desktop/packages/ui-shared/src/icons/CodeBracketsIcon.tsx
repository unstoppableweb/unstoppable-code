import type { JSX } from 'react';
import {
  CodeBracketsIcon as AppCatalogCodeBracketsIcon,
  type AppIconProps,
} from './AppIcons';

export function CodeBracketsIcon(props: AppIconProps): JSX.Element {
  return <AppCatalogCodeBracketsIcon size="sm" {...props} />;
}
