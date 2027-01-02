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

function AiGatewayDialogBody(): JSX.Element {
  const account = useHostedSettingsAccount();
  if (account.status === 'loading') return <CenteredLoadingSpinner />;
  if (account.status === 'signed_out') return <DeviceAiGatewayPage />;
  return (
    <HostedSettingsPageContent
      route={AI_GATEWAY_ROUTE}
      errorBoundaryHost={lazyLoadErrorBoundaryHost}
    />
  );
}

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
      <AiGatewayEditorFrame framed={false}>
        <AiGatewayDialogBody />
      </AiGatewayEditorFrame>
    </DialogModal>
  );
}
