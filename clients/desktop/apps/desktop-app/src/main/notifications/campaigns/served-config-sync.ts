import {
  parseServedCampaignConfig,
  type ServedCampaignConfig,
} from '@canopy/protocol/notification-campaigns';
import { notificationDaemonSession } from '../../canopy-runtime/daemon-space-notifications-route';
import type { ActivationCampaignId } from '@canopy/desktop-shared/types';
import {
  ACTIVATION_CAMPAIGNS,
  type CampaignDefinition,
  type CampaignVariant,
} from './campaign-config';
import { mapServedCampaigns } from './served-config-mapper';

let activeCampaigns: readonly CampaignDefinition[] | null = null;

export function getActiveCampaigns(): readonly CampaignDefinition[] {
  return activeCampaigns ?? ACTIVATION_CAMPAIGNS;
}

function applyDocument(raw: unknown): ServedCampaignConfig | null {
  const parsed = parseServedCampaignConfig(raw);
  if (parsed === null) return null;
  const mapped = mapServedCampaigns(parsed);
  if (mapped === null) return null;
  activeCampaigns = mapped;
  return parsed;
}

const EVENTS = 'core.notification.campaignConfig.events';
const GET = 'core.notification.campaignConfig.get';
let stopFollowing: (() => void) | null = null;

export async function followServedCampaigns(
  onApplied: () => void,
): Promise<void> {
  stopFollowing?.();
  stopFollowing = null;
  let revision = -1;
  const take = (snapshot: { revision: number; document: unknown }): boolean => {
    if (snapshot.revision <= revision) return false;
    revision = snapshot.revision;
    return (
      snapshot.document !== null && applyDocument(snapshot.document) !== null
    );
  };
  try {
    const client = await notificationDaemonSession();
    if (take(await client.query(GET, { refresh: true }))) onApplied();
    const handle = await client.openStream(EVENTS, { cursor: null }, {});
    stopFollowing = (): void => handle.close();
    handle.onFrame((frame) => {
      if (frame.kind !== 'end' && take(frame.item)) onApplied();
    });
  } catch {}
}

export function stopFollowingServedCampaigns(): void {
  stopFollowing?.();
  stopFollowing = null;
}

export function getCampaignDefinition(
  id: ActivationCampaignId,
): CampaignDefinition | undefined {
  return getActiveCampaigns().find((campaign) => campaign.id === id);
}

export function getCampaignVariant(
  id: ActivationCampaignId,
  variantKey: string,
): CampaignVariant | undefined {
  return getCampaignDefinition(id)?.variants[variantKey];
}
