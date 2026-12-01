'use client';

import type { JSX } from 'react';
import {
  MarketplaceEntityHeader,
  type MarketplaceEntityHeaderProps,
} from '@canopy/ui-app/capability';
import { WebMcpServerLogo } from '@/components/remote-control/plugins/remote-control-plugins-page';

export type ShareEntityHeaderProps = Omit<
  MarketplaceEntityHeaderProps,
  'McpServerLogoComponent'
>;

/**
 * The public landers' identity block: the shared `MarketplaceEntityHeader`
 * with the web logo component bound. Client-side so the server pages never
 * import the `@canopy/ui-app/capability` barrel directly — it reaches the
 * ui-shared root barrel, which Turbopack rejects from a Server Component.
 */
export function ShareEntityHeader(props: ShareEntityHeaderProps): JSX.Element {
  return (
    <MarketplaceEntityHeader
      {...props}
      McpServerLogoComponent={WebMcpServerLogo}
    />
  );
}
