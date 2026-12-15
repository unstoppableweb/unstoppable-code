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

/**
 * Hub-served campaign config (CAN-2765), mirrored from core-daemon (CAN-9905).
 *
 * The compiled `ACTIVATION_CAMPAIGNS` table is the floor, not the default: it
 * is what runs when nothing valid has ever been served. Core-daemon fetches,
 * caches and serves the document, so a cached document is used on later
 * launches even offline; main maps it here.
 *
 * Every path into `activeCampaigns` goes through the protocol parser and then
 * the mapper, and both are all-or-nothing. There is no state in which a
 * partially-applied document is scheduling notifications.
 */

let activeCampaigns: readonly CampaignDefinition[] | null = null;

/**
 * Campaigns the scheduler should run. Falls back to the compiled table until
 * a served document has been successfully applied.
 */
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

/**
 * Apply the daemon's served document (the cached one first), ask it to fetch
 * a newer one in the background, and apply each one it serves after that.
 * Resolves once the cached answer is applied; an unreachable daemon leaves
 * the compiled (or last applied) table in place. `onApplied` runs for every
 * document applied, the cached one included.
 */
export async function followServedCampaigns(
  onApplied: () => void,
  session = notificationDaemonSession,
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
    const client = await session();
    if (take(await client.query(GET, { refresh: true }))) onApplied();
    const handle = await client.openStream(EVENTS, { cursor: null }, {});
    stopFollowing = (): void => handle.close();
    handle.onFrame((frame) => {
      if (frame.kind !== 'end' && take(frame.item)) onApplied();
    });
  } catch {
    // The cached or compiled table keeps running.
  }
}

/** Shutdown and tests: stop following the daemon's document. */
export function stopFollowingServedCampaigns(): void {
  stopFollowing?.();
  stopFollowing = null;
}

/**
 * Campaign lookups resolve against the ACTIVE table, not the compiled one.
 *
 * They live here rather than beside the compiled definitions because "which
 * campaign is this id" is a question about current config, and answering it
 * from the compiled table would make a click on a served campaign route to
 * the destination that shipped in the binary.
 */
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

/** Test-only: drop the applied document so the compiled table is used again. */
export function resetServedCampaignsForTests(): void {
  activeCampaigns = null;
}
