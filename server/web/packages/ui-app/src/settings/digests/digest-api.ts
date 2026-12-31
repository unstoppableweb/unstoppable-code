import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { DigestPreferences } from '@canopy/protocol/digests';
import type {
  DigestOnDemandRequest,
  DigestOnDemandRequestResult,
  DigestProfileFeatureResponse,
} from '@canopy/protocol/settings';

export type DigestOwner =
  | { kind: 'account' }
  | { kind: 'organization'; organizationId: string };

export const ACCOUNT_DIGEST_OWNER: DigestOwner = { kind: 'account' };

export type DigestShareUpdate =
  | { action: 'rotate' }
  | { action: 'set-sharing'; sharingEnabled: boolean };

export interface DigestShareUpdateResult {
  sharePath?: string;
  sharingEnabled: boolean;
}

export function requestDigest(
  client: AccountOrganizationSettingsClient,
  owner: DigestOwner,
  range: DigestOnDemandRequest,
): Promise<DigestOnDemandRequestResult> {
  if (owner.kind === 'account') {
    return client.write('account.digests.request', {
      startDate: range.startDate,
      endDate: range.endDate,
    });
  }
  return client.write('organization.digests.request', {
    organizationId: owner.organizationId,
    startDate: range.startDate,
    endDate: range.endDate,
  });
}

export function readDigestPreferences(
  client: AccountOrganizationSettingsClient,
  owner: DigestOwner,
): Promise<unknown> {
  if (owner.kind === 'account') {
    return client.read('account.notifications.digestPreferences.read', {});
  }
  return client.read('organization.digests.preferences', {
    organizationId: owner.organizationId,
  });
}

export function updateDigestPreferences(
  client: AccountOrganizationSettingsClient,
  owner: DigestOwner,
  preferences: DigestPreferences,
): Promise<unknown> {
  const body = {
    daily: preferences.daily,
    weekly: preferences.weekly,
    monthly: preferences.monthly,
    weeklyAnchorDay: preferences.weeklyAnchorDay,
    monthlyAnchorDay: preferences.monthlyAnchorDay,
  };
  if (owner.kind === 'account') {
    return client.write('account.notifications.digestPreferences.update', body);
  }
  return client.write('organization.digests.preferences.update', {
    organizationId: owner.organizationId,
    ...body,
  });
}

export async function updateDigestSharing(
  client: AccountOrganizationSettingsClient,
  owner: DigestOwner,
  digestId: string,
  update: DigestShareUpdate,
): Promise<DigestShareUpdateResult> {
  if (owner.kind === 'account') {
    const result =
      update.action === 'rotate'
        ? await client.write('account.digests.share.update', {
            digestId,
            action: 'rotate',
          })
        : await client.write('account.digests.share.update', {
            digestId,
            action: 'set-sharing',
            sharingEnabled: update.sharingEnabled,
          });
    return shareResult(result.sharingEnabled === true, result.sharePath);
  }
  const result =
    update.action === 'rotate'
      ? await client.write('organization.digests.sharing.update', {
          organizationId: owner.organizationId,
          digestId,
          action: 'rotate',
        })
      : await client.write('organization.digests.sharing.update', {
          organizationId: owner.organizationId,
          digestId,
          action: 'set-sharing',
          sharingEnabled: update.sharingEnabled,
        });
  return shareResult(result.sharingEnabled, result.sharePath);
}

function shareResult(
  sharingEnabled: boolean,
  sharePath: string | undefined,
): DigestShareUpdateResult {
  return sharePath === undefined
    ? { sharingEnabled }
    : { sharingEnabled, sharePath };
}

export function setDigestProfileFeature(
  client: AccountOrganizationSettingsClient,
  digestId: string,
  organizationId: string,
  featured: boolean,
): Promise<DigestProfileFeatureResponse> {
  return client.write('account.digests.profileFeature.set', {
    digestId,
    organizationId,
    featured,
  });
}
