import { cache } from 'react';
import { externalAgentsEnabledForBrowserUser } from '@/lib/external-agents/access';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Whether outside agents (the hosted MCP servers) are on for the signed-in
 * viewer: the global server gate and the viewer's rollout gate. Only the
 * settings route reads it, for the owner-only External agents card in
 * Policies, so the other organization pages don't evaluate the flag.
 *
 * Kept out of `loadTeamPageData` on purpose: that loader is bundled with
 * stubbed server seams by the settings-nav request-cache render test, and this
 * module's flag dependencies would pull real server code into that bundle.
 * The viewer read is the same request-cached session read the loader uses.
 */
export const loadExternalAgentsEnabled = cache(async (): Promise<boolean> => {
  const user = await loadSettingsNavViewer();
  if (user === null) return false;
  return externalAgentsEnabledForBrowserUser(user);
});
