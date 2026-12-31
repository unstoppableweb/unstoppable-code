import { cache } from 'react';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

export const loadAiGatewayEnabled = cache(async (): Promise<boolean> => {
  return (await loadSettingsNavViewer()) !== null;
});
