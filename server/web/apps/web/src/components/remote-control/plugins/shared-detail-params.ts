import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  shareAttributionParts,
  shareAttributionText,
} from '@canopy/ui-app/sharing/share-install-copy';

const SHARED_RESOURCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseSharedResourceIdParam(raw: string): string | null {
  const id = raw.toLowerCase();
  return SHARED_RESOURCE_ID_PATTERN.test(id) ? id : null;
}

export type SharedDetailAudience = 'TEAM' | 'ORGANIZATION';

export function sharedDetailAudience(
  shareScope: string,
): SharedDetailAudience | null {
  if (shareScope === 'team') return 'TEAM';
  if (shareScope === 'organization') return 'ORGANIZATION';
  return null;
}

export function sharedDetailOwnerName(
  owner: Pick<ResourceOwner, 'type'> & { name?: string | null },
): string | null {
  if (owner.type !== 'team' && owner.type !== 'organization') return null;
  return owner.name?.trim() || null;
}

export function sharedDetailAttribution(
  sharedBy: string | null | undefined,
  ownerName: string | null,
): string | null {
  return (
    shareAttributionText(
      shareAttributionParts({
        sharerName: sharedBy,
        ownerName,
        preserveOwnerWhitespace: true,
      }),
    ) || null
  );
}

export function sharedDetailVisibilityNote(
  ownerName: string | null,
  audience: SharedDetailAudience,
  noun: string,
): string {
  const members =
    ownerName ?? (audience === 'TEAM' ? 'this team' : 'this organization');
  return `Only members of ${members} can view this ${noun}.`;
}
