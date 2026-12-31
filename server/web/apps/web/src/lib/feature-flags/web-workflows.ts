import type { BrowserFeatureFlagUser } from './context';
import { isCloudAgentsEnabledForBrowserUser } from './cloud';
import { isCloudPipelinesEnabledFor } from './cloud-pipelines';
import { isRealtimeStreamEnabled } from '../realtime/route-support';

export async function isWebWorkflowsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (!isRealtimeStreamEnabled()) return false;
  const [cloud, pipelines] = await Promise.all([
    isCloudAgentsEnabledForBrowserUser(),
    isCloudPipelinesEnabledFor(user),
  ]);
  return cloud && pipelines;
}
