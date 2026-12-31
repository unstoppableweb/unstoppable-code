import { openAccountOrganizationPage } from '@/lib/navigation/settings-destinations';
import { useGitHubStore } from '@/stores/githubStore';

export const DEVICE_AI_GATEWAY_CONFLICT_MESSAGE =
  'Your account and this computer have different AI gateways.';

export function showDeviceAiGatewayConflictToast(): void {
  useGitHubStore
    .getState()
    .addToast(DEVICE_AI_GATEWAY_CONFLICT_MESSAGE, 'info', undefined, {
      category: 'Account',
      messageContext: 'Choose which one to keep.',
      persistent: true,
      action: {
        label: 'Choose',
        testId: 'device-ai-gateway-conflict-view',
        onClick: (): void => {
          openAccountOrganizationPage({ scope: 'account', page: 'ai-gateway' });
        },
      },
    });
}
