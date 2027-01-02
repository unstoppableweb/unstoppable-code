import type { JSX, SVGProps } from 'react';
import { AddChatIcon as AppCatalogAddChatIcon } from './AppIcons';

export function AddChatIcon(props: SVGProps<SVGSVGElement>): JSX.Element {
  return (
    <AppCatalogAddChatIcon
      width="14"
      height="14"
      aria-hidden="true"
      {...props}
    />
  );
}
