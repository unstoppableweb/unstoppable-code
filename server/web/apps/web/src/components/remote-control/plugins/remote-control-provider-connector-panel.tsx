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
  /** The connector's name, as its row and the provider reads name it. */
  displayName: string;
  /** Each provider's read, as the paired desktop last synced it. */
  results: readonly ProviderConnectorInput[];
  curatedMcpServers: readonly CuratedMcpServerEntry[];
  /** True while the synced inventory is being read again. */
  refreshing: boolean;
  /** Reads the desktop's synced inventory again. */
  onRefresh: () => void;
  onClose: () => void;
}

/**
 * A provider account connector's detail on the web (CAN-7857), the same
 * shared detail the desktop opens. Linking or managing one happens on the
 * provider's own site, so the web opens that page in a new tab exactly as the
 * desktop opens it in a browser; no credential or account changes here.
 */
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
