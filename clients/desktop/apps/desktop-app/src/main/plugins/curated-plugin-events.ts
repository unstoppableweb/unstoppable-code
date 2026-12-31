import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import type { CuratedPluginEventRequest } from '@canopy/protocol/plugin-catalog';
import { requestCanopyCloudNoContent } from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

export async function reportCuratedPluginInstalled(
  curatedPluginKey: string,
): Promise<boolean> {
  const event: CuratedPluginEventRequest = {
    clientEventId: randomUUID(),
    curatedPluginKey,
    eventType: 'INSTALLED',
    occurredAt: new Date().toISOString(),
  };
  try {
    await requestCanopyCloudNoContent(`${API_PREFIX}/plugins/curated/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    return true;
  } catch {
    return false;
  }
}
