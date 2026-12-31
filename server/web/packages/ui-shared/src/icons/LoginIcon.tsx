import type { JSX, SVGProps } from 'react';
import { LoginIcon as AppCatalogLoginIcon } from './AppIcons';

export function LoginIcon(props: SVGProps<SVGSVGElement>): JSX.Element {
  return <AppCatalogLoginIcon width="14" height="14" {...props} />;
}
