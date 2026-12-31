'use client';

import type {
  DesktopShareDeepLinkAudience,
  DesktopShareDeepLinkEntity,
} from '@canopy/protocol';
import type { ShareEventEntityType } from '../../../generated/client';
import { backendApiUrl, fetchBackendUrl } from '@/lib/backend-api/base';

const HANDOFF_ENTITY_TYPE_BY_DEEP_LINK_ENTITY = {
  skill: 'SKILL',
  pipeline: 'PIPELINE',
  plugin: 'PLUGIN',
  agent: 'AGENT',
  bot: 'BOT',
  automation: 'AUTOMATION',
  workspace: 'WORKSPACE_TEMPLATE',
  collection: 'COLLECTION',
} as const satisfies Record<
  Exclude<DesktopShareDeepLinkEntity, 'shared-container'>,
  ShareEventEntityType
>;

export function reportShareHandoffCtaClick(
  apiNamespace: string,
  entity: DesktopShareDeepLinkEntity,
  externalId: string,
  audience: DesktopShareDeepLinkAudience = 'PUBLIC',
): void {
  if (entity === 'shared-container') return;
  const path = `/v1/${apiNamespace}/share-events/desktop-handoff`;
  const payload = JSON.stringify({
    entityType: HANDOFF_ENTITY_TYPE_BY_DEEP_LINK_ENTITY[entity],
    eventType: 'CTA_CLICKED',
    audience,
    entityExternalId: externalId,
  });
  try {
    if (typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
      navigator.sendBeacon(
        backendApiUrl(path),
        new Blob([payload], { type: 'application/json' }),
      );
      return;
    }
    void fetchBackendUrl(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    }).catch((): void => {});
  } catch {}
}
