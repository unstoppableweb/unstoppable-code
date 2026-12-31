import { BRAND } from '@canopy/brand/current';
import type { DesktopShareDeepLinkAudience } from '@canopy/protocol';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
  requestCanopyCloudJson,
  requestCanopyCloudPublicJson,
} from './client';

export interface ShareHandoffEventInput {
  entity:
    | 'skill'
    | 'pipeline'
    | 'plugin'
    | 'agent'
    | 'bot'
    | 'workspace'
    | 'collection'
    | 'automation';
  externalId: string;
  eventType: 'APP_OPENED' | 'INSTALLED' | 'TRY_NOW';
  audience?: DesktopShareDeepLinkAudience;
}

function beaconPath(): string {
  return `/api/v1/${BRAND.web.apiNamespace}/share-events/desktop-handoff`;
}

export async function reportShareHandoffEvent(
  input: ShareHandoffEventInput,
  credentialContext?: CanopyCloudCredentialContext,
): Promise<void> {
  const body = JSON.stringify({
    entityType:
      input.entity === 'skill'
        ? 'SKILL'
        : input.entity === 'pipeline'
          ? 'PIPELINE'
          : input.entity === 'plugin'
            ? 'PLUGIN'
            : input.entity === 'agent'
              ? 'AGENT'
              : input.entity === 'bot'
                ? 'BOT'
                : input.entity === 'collection'
                  ? 'COLLECTION'
                  : input.entity === 'automation'
                    ? 'AUTOMATION'
                    : 'WORKSPACE_TEMPLATE',
    eventType: input.eventType,
    audience: input.audience ?? 'PUBLIC',
    entityExternalId: input.externalId,
  });
  try {
    await requestCanopyCloudJson(beaconPath(), {
      method: 'POST',
      body,
      credentialContext,
    });
  } catch (error) {
    if (credentialContext !== undefined) return;
    const missingCredentials =
      error instanceof CanopyCloudClientError &&
      (error.code === 'missing-api-key' ||
        error.code === 'cloud-not-configured');
    if (!missingCredentials) return;
    try {
      await requestCanopyCloudPublicJson(beaconPath(), {
        method: 'POST',
        body,
      });
    } catch {}
  }
}
