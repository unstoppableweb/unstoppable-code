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
  canDelete?: boolean;
  owner: ExistingShareOwner;
  name: string;
  shareScope?: ShareScope | null;
  createdAt?: string;
  publicShare?: {
    externalId: string;
    upToDate?: boolean;
    createdAt?: string;
    updatedAt?: string;
  } | null;
}

export interface RemoteControlSharedByYouResource {
  kind: SharedLinkKind;
  origin?: string;
  shareId: string;
  publicId?: string;
  name: string;
  facts: SharedByYouFacts;
}

export function sharedDetailUnshare(
  kind: SharedLinkKind,
  detail: ManagedShare,
  shareId: string,
): RemoteControlSharedResourceUnshare | undefined {
  if (detail.canDelete !== true) return undefined;
  return {
    kind,
    shareId,
    name: detail.name,
    ownerName: sharedDetailOwnerName(detail.owner),
  };
}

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
