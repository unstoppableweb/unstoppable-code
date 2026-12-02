import type { JSX } from 'react';
import type { AccountSettingsRoute } from '@canopy/protocol/settings';
import {
  CenteredLoadingSpinner,
  DialogModal,
} from '@canopy/ui-shared/components';
import {
  HostedSettingsErrorState,
  HostedSettingsPageContent,
} from '@canopy/ui-app/settings/pages';
import { useDeviceAiGatewaySettingsAvailable } from '@/hooks/useDeviceAiGatewaySettingsAvailable';
import { lazyLoadErrorBoundaryHost } from '@/lib/desktop-error-boundary-host';
import { useNavigationStore } from '@/stores/navigationStore';
import { useHostedSettingsAccount } from './desktop-settings-host-context';
import { DeviceAiGatewayPage } from './DeviceAiGatewayPage';
import { AiGatewayEditorFrame } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEditor';

const AI_GATEWAY_ROUTE: AccountSettingsRoute = {
  scope: 'account',
  page: 'ai-gateway',
};

/**
 * The gateway editor the AI gateway page shows, for the dialog: the
 * account's own gateway when signed in, this computer's while signed out or
 * a guest, and the sign-in prompt where a signed-out computer has no gateway
 * of its own.
 */
function AiGatewayDialogBody({
  onClose,
}: {
  readonly onClose: () => void;
}): JSX.Element {
  const account = useHostedSettingsAccount();
  const deviceGatewayAvailable = useDeviceAiGatewaySettingsAvailable();
  if (account.status === 'loading') return <CenteredLoadingSpinner />;
  if (account.status === 'signed_out') {
    if (deviceGatewayAvailable) return <DeviceAiGatewayPage />;
    return (
      <HostedSettingsErrorState
        code="signed_out"
        signedOutMessage="Sign in to set up your AI gateway."
        onSignIn={(): void => {
          onClose();
          useNavigationStore.getState().openAccountOrganizationSettings({
            scope: 'account',
            page: 'account',
          });
        }}
      />
    );
  }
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
        <AiGatewayDialogBody onClose={onClose} />
      </AiGatewayEditorFrame>
    </DialogModal>
  );
}
