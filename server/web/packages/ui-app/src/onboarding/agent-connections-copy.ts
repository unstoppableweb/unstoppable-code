import { PROVIDER_ROW_DESCRIPTIONS as SHARED_PROVIDER_ROW_DESCRIPTIONS } from '@canopy/ui-shared/components';

export function agentConnectionsIntro({
  appName,
  sources = 'subscriptions',
}: {
  readonly appName: string;
  readonly sources?: 'subscriptions' | 'api-keys';
}): string {
  return sources === 'api-keys'
    ? `Use your own API key, AI gateway, or ${appName} account.`
    : `Bring your own subscription or use your ${appName} account.`;
}

export const PROVIDER_ROW_DESCRIPTIONS = SHARED_PROVIDER_ROW_DESCRIPTIONS;
