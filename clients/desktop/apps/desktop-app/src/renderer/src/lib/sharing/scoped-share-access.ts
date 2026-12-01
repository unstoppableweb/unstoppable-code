import {
  SHARED_ORGANIZATION_FALLBACK_NAME,
  SHARED_TEAM_FALLBACK_NAME,
  type ShareAccess,
} from '@canopy/ui-app/sharing';

/**
 * A team or organization share's access, from its stored ids and names. A
 * share stored without its id is still shared: it keeps a generic audience.
 */
export function scopedShareAccess(share: {
  readonly scope: 'team' | 'organization' | 'private' | 'public';
  readonly teamId?: string;
  readonly teamName?: string;
  readonly organizationId?: string;
  readonly organizationName?: string;
}): ShareAccess {
  if (share.scope === 'team')
    return {
      kind: 'team',
      target: {
        id: share.teamId ?? '',
        name: share.teamName ?? SHARED_TEAM_FALLBACK_NAME,
        ...(share.organizationId === undefined
          ? {}
          : { organizationId: share.organizationId }),
        ...(share.organizationName === undefined
          ? {}
          : { secondaryLabel: share.organizationName }),
      },
    };
  if (share.scope === 'organization')
    return {
      kind: 'organization',
      target: {
        id: share.organizationId ?? '',
        name: share.organizationName ?? SHARED_ORGANIZATION_FALLBACK_NAME,
      },
    };
  return { kind: 'none' };
}
