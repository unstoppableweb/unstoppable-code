import type { DesktopShareDeepLink } from '@canopy/protocol';
import type { ShareHandoffEventInput } from '../canopy-cloud/share-handoff-events';

// APP_OPENED funnel leg (CAN-2361 PR4): reported at delivery, when the
// link demonstrably reached a live window. Fire-and-forget.
// A shared-container externalId is the capability token itself. It must
// never enter public-share analytics or logs.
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
