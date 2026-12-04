import type { BrowserFeatureFlagUser } from './context';
import { isCloudAgentsEnabledForBrowserUser } from './cloud';
import { isCloudPipelinesEnabledFor } from './cloud-pipelines';
import { isRealtimeStreamEnabled } from '../realtime/route-support';

/**
 * Whether the web Workflows page is served (CAN-6341): it lists and controls
 * the account's cloud runs over the browser's web core connection, so it
 * needs that connection (the realtime push stream carries its replies;
 * CAN-6924 retired its rollout flag), the cloud surface its
 * route is served behind (`canopy-cloud-agents`) and cloud runs
 * (`canopy-cloud-pipelines`), which the web core serves behind the same
 * flag. Each fails closed, so an unconfigured or failing provider keeps the
 * rail's Workflows row on Customize › Pipelines.
 */
export async function isWebWorkflowsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (!isRealtimeStreamEnabled()) return false;
  const [cloud, pipelines] = await Promise.all([
    isCloudAgentsEnabledForBrowserUser(user).catch(() => false),
    isCloudPipelinesEnabledFor(user),
  ]);
  return cloud && pipelines;
}
