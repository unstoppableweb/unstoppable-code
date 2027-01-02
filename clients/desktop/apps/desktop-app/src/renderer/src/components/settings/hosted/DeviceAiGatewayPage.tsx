import { useMemo, type JSX } from 'react';
import {
  CenteredLoadingSpinner,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { SettingsHostProvider } from '@canopy/ui-app/settings/host';
import { AiGatewayEditor } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEditor';
import {
  personalGatewayEditorConfig,
  usePersonalAiGatewayAdapter,
} from '@canopy/ui-app/settings/ai-gateway/ai-gateway-adapter';
import { createDeviceAiGatewaySettingsClient } from '@/client/device-ai-gateway-settings-client';
import {
  refreshLocalModelGateway,
  useLocalModelGateway,
} from '@/hooks/useLocalModelGateway';
import type { LocalModelGatewayState } from '@canopy/desktop-shared/types';
import { useDesktopStandaloneSettingsHost } from './DesktopSettingsHost';

export function DeviceAiGatewayPage(): JSX.Element {
  const device = useLocalModelGateway();
  if (device === undefined) return <CenteredLoadingSpinner />;
  if (device === null)
    return (
      <ErrorBanner
        errorSource="device-ai-gateway-page"
        error="Couldn't load your AI gateway. Try again."
        onRetry={refreshLocalModelGateway}
      />
    );
  const configured = device.gateway?.baseUrl ? 'configured' : 'empty';
  return (
    <DeviceAiGatewayEditor
      key={`${device.organizationId}/${configured}`}
      device={device}
    />
  );
}

function DeviceAiGatewayEditor({
  device,
}: {
  readonly device: LocalModelGatewayState;
}): JSX.Element {
  const client = useMemo(createDeviceAiGatewaySettingsClient, []);
  const host = useDesktopStandaloneSettingsHost(client);
  const adapter = usePersonalAiGatewayAdapter(client, device.organizationId);
  return (
    <SettingsHostProvider host={host}>
      <div data-testid="device-ai-gateway-page">
        <AiGatewayEditor
          adapter={adapter}
          initial={personalGatewayEditorConfig(
            device.gateway,
            true,
            device.gatewayKind ?? null,
          )}
        />
      </div>
    </SettingsHostProvider>
  );
}
