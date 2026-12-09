import type { JSX } from 'react';
import type { AccountSettingsRoute } from '@canopy/protocol/settings';
import {
  CenteredLoadingSpinner,
  DialogModal,
} from '@canopy/ui-shared/components';
import { HostedSettingsPageContent } from '@canopy/ui-app/settings/pages';
import { lazyLoadErrorBoundaryHost } from '@/lib/desktop-error-boundary-host';
import { useHostedSettingsAccount } from './desktop-settings-host-context';
import { DeviceAiGatewayPage } from './DeviceAiGatewayPage';
import { AiGatewayEditorFrame } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEditor';

const AI_GATEWAY_ROUTE: AccountSettingsRoute = {
  scope: 'account',
  page: 'ai-gateway',
};

/**
 * The gateway editor the AI gateway page shows, for the dialog: the
 * account's own gateway when signed in, and this computer's while signed out
 * or a guest.
 */
function AiGatewayDialogBody(): JSX.Element {
  const account = useHostedSettingsAccount();
  if (account.status === 'loading') return <CenteredLoadingSpinner />;
  // Signed out, the dialog sets up this device's own gateway.
  if (account.status === 'signed_out') return <DeviceAiGatewayPage />;
  return (
    <HostedSettingsPageContent
      route={AI_GATEWAY_ROUTE}
      errorBoundaryHost={lazyLoadErrorBoundaryHost}
    />
  );
}

/**
 * Setting up an AI gateway, opened from its row on Settings, Providers. It
 * stays open through the setup: the row that opened it is replaced by the
 * gateway's own row once the gateway exists.
 */
export function AiGatewayDialog({
  onClose,
}: {
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <DialogModal
      title="AI gateway"
      subtitle="Use models through your own gateway."
      maxWidth="xl"
      onClose={onClose}
      dataTestId="settings-ai-gateway-dialog"
    >
      {/* The dialog is the setup's surface: no settings box inside it. */}
      <AiGatewayEditorFrame framed={false}>
        <AiGatewayDialogBody />
      </AiGatewayEditorFrame>
    </DialogModal>
  );
}
