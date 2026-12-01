import { cache } from 'react';
import { isSharedArtifactsEnabledFor } from '@/lib/feature-flags/shared-artifacts';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

/**
 * Whether `canopy-shared-artifacts` is on for the signed-in viewer
 * (CAN-8018). The organization layout reads it to mount the view-only
 * shared artifact host port that the Policies card's "Allow public
 * artifacts" row and Public artifacts list need. A guest or a failed
 * evaluation answers false, so the row stays hidden. The viewer read is the
 * same request-cached session read the layout and pages use.
 */
export const loadSharedArtifactsEnabled = cache(async (): Promise<boolean> => {
  const user = await loadSettingsNavViewer();
  if (user === null) return false;
  return isSharedArtifactsEnabledFor(user);
});
