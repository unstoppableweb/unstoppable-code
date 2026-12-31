import { cache } from 'react';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';

export const loadSharedArtifactsEnabled = cache(async (): Promise<boolean> => {
  const user = await loadSettingsNavViewer();
  return user !== null && !user.isAnonymous;
});
