import { cache } from 'react';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Whether the viewer has shared artifacts (CAN-8018): any signed-in viewer
 * but a guest. The organization layout reads it to mount the view-only
 * shared artifact host port that the Policies card's "Allow public
 * artifacts" row and Public artifacts list need. The viewer read is the
 * same request-cached session read the layout and pages use.
 */
export const loadSharedArtifactsEnabled = cache(async (): Promise<boolean> => {
  const user = await loadSettingsNavViewer();
  return user !== null && !user.isAnonymous;
});
