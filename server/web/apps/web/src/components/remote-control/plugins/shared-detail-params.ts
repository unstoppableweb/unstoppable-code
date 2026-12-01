import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  shareAttributionParts,
  shareAttributionText,
} from '@canopy/ui-app/sharing/share-install-copy';

/** Shared resource ids are canonical UUIDs; the desktop handoff accepts nothing else. */
const SHARED_RESOURCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The shared resource id a `/portal/plugins/.../shared/[id]` route was opened
 * with, lower-cased, or `null` when the segment is not a UUID. The value goes
 * into a server read and a desktop deep link, so anything else 404s.
 */
export function parseSharedResourceIdParam(raw: string): string | null {
  const id = raw.toLowerCase();
  return SHARED_RESOURCE_ID_PATTERN.test(id) ? id : null;
}

/** The team or organization a share is visible to, as the handoff names it. */
export type SharedDetailAudience = 'TEAM' | 'ORGANIZATION';

/**
 * The Marketplace lists only team and organization shares. A `private` row is
 * its owner's alone (the storage behind a public link), so it has no detail
 * page here.
 */
export function sharedDetailAudience(
  shareScope: string,
): SharedDetailAudience | null {
  if (shareScope === 'team') return 'TEAM';
  if (shareScope === 'organization') return 'ORGANIZATION';
  return null;
}

/** The owning team's or organization's name, when the share has one. */
export function sharedDetailOwnerName(
  owner: Pick<ResourceOwner, 'type'> & { name?: string | null },
): string | null {
  if (owner.type !== 'team' && owner.type !== 'organization') return null;
  return owner.name?.trim() || null;
}

/** Who it comes from, when known: `Shared by Ada · Platform`. */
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

/** Who else can see the share: `Only members of Platform can view this skill.` */
export function sharedDetailVisibilityNote(
  ownerName: string | null,
  audience: SharedDetailAudience,
  noun: string,
): string {
  const members =
    ownerName ?? (audience === 'TEAM' ? 'this team' : 'this organization');
  return `Only members of ${members} can view this ${noun}.`;
}
