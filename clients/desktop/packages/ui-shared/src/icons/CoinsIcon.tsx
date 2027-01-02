import type { JSX, SVGProps } from 'react';
import { CoinsIcon as AppCatalogCoinsIcon } from './AppIcons';

export function CoinsIcon(props: SVGProps<SVGSVGElement>): JSX.Element {
  return (
    <AppCatalogCoinsIcon width="14" height="14" aria-hidden="true" {...props} />
  );
}
