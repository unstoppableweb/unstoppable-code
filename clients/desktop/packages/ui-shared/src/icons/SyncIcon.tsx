import type { JSX, SVGProps } from 'react';
import { SyncIcon as AppCatalogSyncIcon } from './AppIcons';

export function SyncIcon(props: SVGProps<SVGSVGElement>): JSX.Element {
  return <AppCatalogSyncIcon width="14" height="14" {...props} />;
}
