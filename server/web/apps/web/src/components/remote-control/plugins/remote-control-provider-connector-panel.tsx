'use client';

import type { JSX } from 'react';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import { providerConnectorSettingsUrl } from '@canopy/protocol/mcp-servers';
import {
  ProviderConnectorDetail,
  type ProviderConnectorInput,
} from '@canopy/ui-app/capability';
import { DialogModal } from '@canopy/ui-shared/components';
import { useBrand } from '@/components/brand-provider';
import { WebMcpServerLogo } from './remote-control-plugins-page';

export interface RemoteControlProviderConnectorPanelProps {
  displayName: string;
  results: readonly ProviderConnectorInput[];
  curatedMcpServers: readonly CuratedMcpServerEntry[];
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

export function RemoteControlProviderConnectorPanel({
  displayName,
  results,
  curatedMcpServers,
  refreshing,
  onRefresh,
  onClose,
}: RemoteControlProviderConnectorPanelProps): JSX.Element {
  const brand = useBrand();
  return (
    <DialogModal onClose={onClose} title={displayName} trapFocus>
      <ProviderConnectorDetail
        displayName={displayName}
        results={results}
        curatedMcpServers={curatedMcpServers}
        loading={refreshing}
        onConnected={onRefresh}
        appName={brand.displayName}
        McpServerLogoComponent={WebMcpServerLogo}
        onOpenProviderSettings={(request) => {
          const target = providerConnectorSettingsUrl(request);
          if (target !== null)
            window.open(target, '_blank', 'noopener,noreferrer');
          return Promise.resolve();
        }}
      />
    </DialogModal>
  );
}
