import { serverOnlyVariation } from '../feature-flags/server';
import { SERVER_ONLY_FEATURE_FLAGS } from '../feature-flags/server-only';

const NOTIFICATION_CAMPAIGN_CONFIG_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled;

/**
 * Launch gate for the public v1 campaign config endpoint. Off means the route
 * returns **404** — never an empty campaign list.
 *
 * That distinction is the whole point. `campaigns: []` is a real instruction
 * on the client: it REPLACES the desktop engine's compiled campaign table, so
 * serving one here would let this gate being off (or a LaunchDarkly incident
 * resolving it off) durably disable the activation journey on every install,
 * cached across relaunches. A 404 makes the fetch throw and the client keeps
 * what it had. An empty list stays reserved for an author deliberately
 * publishing zero campaigns.
 *
 * Evaluated with a stable service context rather than a per-user one: this is
 * a catalog-wide kill switch, not a per-user rollout, and the endpoint is
 * public so there is no user to key on.
 */
export async function isNotificationCampaignConfigEnabled(): Promise<boolean> {
  return serverOnlyVariation(NOTIFICATION_CAMPAIGN_CONFIG_FLAG.key, {
    kind: 'user',
    key: 'notification-campaign-config',
    anonymous: true,
  });
}
