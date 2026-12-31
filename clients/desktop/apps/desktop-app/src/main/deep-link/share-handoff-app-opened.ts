import type { DesktopShareDeepLink } from '@canopy/protocol';
import type { ShareHandoffEventInput } from '../canopy-cloud/share-handoff-events';

export function buildShareHandoffAppOpenedEvent(
  link: DesktopShareDeepLink,
): ShareHandoffEventInput | null {
  if (
    link.entity === 'shared-container' ||
    link.automationSource === 'curated'
  ) {
    return null;
  }
  return {
    entity: link.entity,
    externalId: link.externalId,
    eventType: 'APP_OPENED',
    audience: link.audience,
  };
}
