import type { SharedLinkKind } from '@canopy/ui-app/sharing';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  MarketplaceUnshareError,
  marketplaceUnsharedNotice,
  marketplaceUnshareReasonForStatus,
} from '@canopy/ui-shared/lib/marketplace-unshare';
import { readSharedResourceErrorStatus } from './sharedResourceErrors';
import { postShareToast } from './share-toast';
import {
  SHARED_AGENTS_CHANGED_EVENT,
  SHARED_PLUGINS_CHANGED_EVENT,
} from '@/hooks/useSharedMarketplaceShares';

export async function unshareMarketplaceResource(
  kind: SharedLinkKind,
  shareId: string,
): Promise<void> {
  try {
    switch (kind) {
      case 'pipeline': {
        const result = await window.pipelines.deleteShared({
          remoteId: shareId,
        });
        if (!result.success) throw new Error(result.error ?? 'Unshare failed');
        window.dispatchEvent(new Event('canopy:pipeline-public-share-changed'));
        return;
      }
      case 'automation':
        await window.api.automations.deleteShared({ automationId: shareId });
        window.dispatchEvent(
          new Event('canopy:automation-public-share-changed'),
        );
        return;
      case 'skill':
        await window.skills.deleteShared({ skillId: shareId });
        return;
      case 'collection':
        await window.collections.deleteShared({ collectionId: shareId });
        return;
      case 'agent':
        await window.agents.deleteShared({ agentId: shareId });
        return;
      case 'plugin': {
        const result = await window.plugins.deleteShared({
          serverId: CANOPY_CLOUD_SERVER_ID,
          remoteId: shareId,
        });
        if (!result.success) throw new Error(result.error ?? 'Unshare failed');
        return;
      }
    }
  } catch (error: unknown) {
    throw new MarketplaceUnshareError(
      marketplaceUnshareReasonForStatus(readSharedResourceErrorStatus(error)),
      error instanceof Error ? error.message : undefined,
      {
        alreadyReported:
          toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
      },
    );
  }
}

export function unshareOwnerName(owner: {
  type: string;
  name?: string | null;
}): string | null {
  if (owner.type !== 'team' && owner.type !== 'organization') return null;
  return owner.name?.trim() || null;
}

export function followMarketplaceUnshare(
  kind: SharedLinkKind,
  name: string,
  refresh: {
    readonly sharedSkills: () => Promise<void>;
    readonly sharedCollections: () => Promise<void>;
  },
): void {
  if (kind === 'skill') void refresh.sharedSkills().catch(() => {});
  if (kind === 'collection') void refresh.sharedCollections().catch(() => {});
  if (kind === 'agent')
    window.dispatchEvent(new Event(SHARED_AGENTS_CHANGED_EVENT));
  if (kind === 'plugin')
    window.dispatchEvent(new Event(SHARED_PLUGINS_CHANGED_EVENT));
  postShareToast({
    tone: 'success',
    message: marketplaceUnsharedNotice(name),
    blockMessageFromReplay: true,
  });
}
