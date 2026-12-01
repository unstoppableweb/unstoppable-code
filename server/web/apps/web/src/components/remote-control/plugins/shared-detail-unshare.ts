import type { SharedLinkKind } from '@canopy/ui-app/sharing';
import type { ShareScope } from '@canopy/protocol/sharing';
import type {
  ExistingShareOwner,
  SharedByYouFacts,
} from '@canopy/ui-app/sharing';
import type { PublicMarketplaceShareManagement } from '@/lib/marketplace/marketplace-detail';
import type { RemoteControlSharedResourceUnshare } from './remote-control-shared-unshare-action';
import { sharedDetailOwnerName } from './shared-detail-params';

interface ManagedShare {
  /** The viewer's canonical delete verdict; absent on older servers. */
  canDelete?: boolean;
  owner: ExistingShareOwner;
  name: string;
  /** The stored scope; a public share is stored as `private` plus a link. */
  shareScope?: ShareScope | null;
  /** When the account share was created. */
  createdAt?: string;
  /** The share's public link, when it has one. */
  publicShare?: {
    externalId: string;
    upToDate?: boolean;
    createdAt?: string;
    updatedAt?: string;
  } | null;
}

/** What the web Shared by you section reads for one owned share (CAN-4842). */
export interface RemoteControlSharedByYouResource {
  kind: SharedLinkKind;
  origin?: string;
  /** The account share's own identifier, as `deleteRemoteControlSharedResource` takes it. */
  shareId: string;
  /** An agent's public directory card id, when it differs from `shareId`. */
  publicId?: string;
  name: string;
  facts: SharedByYouFacts;
}

/**
 * The Unshare a member detail offers, or `undefined` unless the viewer's
 * current verdict is exactly `canDelete === true`. The id is the account
 * share's own identifier for its kind, never a fallback between fields.
 */
export function sharedDetailUnshare(
  kind: SharedLinkKind,
  detail: ManagedShare,
  shareId: string,
): RemoteControlSharedResourceUnshare | undefined {
  if (detail.canDelete !== true) return undefined;
  return {
    kind,
    shareId,
    // An agent's public directory card uses its public share's own id; the
    // other kinds' cards use the account share's id.
    name: detail.name,
    ownerName: sharedDetailOwnerName(detail.owner),
  };
}

/**
 * The Unshare a public detail offers its signed-in owner, from the separate
 * member-scoped facts the resolver read for the same share. A guest, a
 * refused member read, or a mismatched kind offers none.
 */
export function publicShareUnshare(
  kind: SharedLinkKind,
  management: PublicMarketplaceShareManagement | null | undefined,
): RemoteControlSharedResourceUnshare | undefined {
  if (!management || management.kind !== kind) return undefined;
  switch (management.kind) {
    case 'pipeline':
      return sharedDetailUnshare(
        'pipeline',
        management.data,
        management.data.id,
      );
    case 'automation':
      return sharedDetailUnshare(
        'automation',
        { ...management.data, name: management.data.automation.name },
        management.data.id,
      );
    case 'skill':
      return sharedDetailUnshare('skill', management.data, management.data.id);
    case 'collection':
      return sharedDetailUnshare(
        'collection',
        management.data,
        management.data.id,
      );
    case 'agent':
      return sharedDetailUnshare('agent', management.data, management.data.id);
    case 'plugin':
      return sharedDetailUnshare(
        'plugin',
        management.data,
        management.data.externalId,
      );
  }
}

/**
 * The Shared by you section a member detail offers, or `undefined` unless
 * the viewer's current verdict is exactly `canDelete === true`, the same gate
 * and identifiers as {@link sharedDetailUnshare}.
 */
export function sharedDetailSharedByYou(
  kind: SharedLinkKind,
  detail: ManagedShare,
  shareId: string,
): RemoteControlSharedByYouResource | undefined {
  if (detail.canDelete !== true) return undefined;
  return {
    kind,
    shareId,
    name: detail.name,
    facts: {
      canDelete: true,
      owner: detail.owner,
      shareScope: detail.shareScope ?? null,
      ...(detail.createdAt ? { createdAt: detail.createdAt } : {}),
      publicShare: detail.publicShare ?? null,
    },
  };
}

/**
 * The Shared by you section a public detail offers its signed-in owner, from
 * the member-scoped facts the resolver read for the same share. A guest, a
 * refused member read, or a mismatched kind offers none.
 */
export function publicShareSharedByYou(
  kind: SharedLinkKind,
  management: PublicMarketplaceShareManagement | null | undefined,
): RemoteControlSharedByYouResource | undefined {
  if (!management || management.kind !== kind) return undefined;
  switch (management.kind) {
    case 'pipeline':
      return sharedDetailSharedByYou(
        'pipeline',
        management.data,
        management.data.id,
      );
    case 'automation':
      return sharedDetailSharedByYou(
        'automation',
        { ...management.data, name: management.data.automation.name },
        management.data.id,
      );
    case 'skill':
      return sharedDetailSharedByYou(
        'skill',
        management.data,
        management.data.id,
      );
    case 'collection':
      return sharedDetailSharedByYou(
        'collection',
        management.data,
        management.data.id,
      );
    case 'agent':
      return sharedDetailSharedByYou(
        'agent',
        management.data,
        management.data.id,
      );
    case 'plugin':
      return sharedDetailSharedByYou(
        'plugin',
        management.data,
        management.data.externalId,
      );
  }
}
