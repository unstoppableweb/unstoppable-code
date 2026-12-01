import { cache } from 'react';
import { isAiGatewaySettingsEnabled } from '@/lib/feature-flags/ai-gateway';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Whether AI gateway setup is on for the signed-in viewer. Only the settings
 * route reads it, for the AI gateway page and the Policies requirement row.
 * Kept out of `loadTeamPageData` for the reason `external-agents-enabled.ts`
 * gives.
 */
export const loadAiGatewayEnabled = cache(async (): Promise<boolean> => {
  const user = await loadSettingsNavViewer();
  if (user === null) return false;
  return isAiGatewaySettingsEnabled(user);
});
