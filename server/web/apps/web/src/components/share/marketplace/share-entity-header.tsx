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

export function ShareEntityHeader(props: ShareEntityHeaderProps): JSX.Element {
  return (
    <MarketplaceEntityHeader
      {...props}
      McpServerLogoComponent={WebMcpServerLogo}
    />
  );
}
