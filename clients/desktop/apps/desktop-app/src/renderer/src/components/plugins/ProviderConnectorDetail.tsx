import type { JSX } from 'react';
import {
  ProviderConnectorDetail as ProviderConnectorDetailCore,
  type ProviderConnectorDetailProps as CoreProps,
} from '@canopy/ui-app';
import { brandText } from '@/lib/brand';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import { useNavigationStore } from '@/stores/navigationStore';
import { McpServerLogo } from '../shared/McpServerLogo';

type ProviderConnectorDetailProps = Omit<
  CoreProps,
  | 'appName'
  | 'onOpenProviderSettings'
  | 'onManageConnections'
  | 'McpServerLogoComponent'
> & {
  onConnectStarted?: () => void;
};

export function ProviderConnectorDetail({
  onConnectStarted,
  ...props
}: ProviderConnectorDetailProps): JSX.Element {
  const canManageConnections = useIsPageAvailable('plugins');
  const navigate = useNavigationStore((state) => state.navigate);
  return (
    <ProviderConnectorDetailCore
      {...props}
      appName={brandText.appName}
      onManageConnections={
        canManageConnections
          ? () => navigate('mcp-account-connections')
          : undefined
      }
      McpServerLogoComponent={McpServerLogo}
      onOpenProviderSettings={async (request) => {
        await window.mcpServers.openProviderConnectorSettings(request);
        onConnectStarted?.();
      }}
    />
  );
}
