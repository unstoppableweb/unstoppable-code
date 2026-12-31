import type { SharedLinkKind } from '@canopy/ui-app/sharing';
import {
  MarketplaceUnshareError,
  marketplaceUnshareReasonForStatus,
} from '@canopy/ui-shared/lib/marketplace-unshare';
import { readSharedResourceErrorStatus } from './sharedResourceErrors';

export async function revokeMarketplacePublicShare(
  kind: SharedLinkKind,
  shareId: string,
): Promise<void> {
  try {
    switch (kind) {
      case 'pipeline': {
        const result = await window.pipelines.revokePublicShare(shareId);
        if (!result.success)
          throw new Error(result.error ?? 'Remove public link failed');
        window.dispatchEvent(new Event('canopy:pipeline-public-share-changed'));
        return;
      }
      case 'automation':
        await window.api.automations.revokePublicShare(shareId);
        window.dispatchEvent(
          new Event('canopy:automation-public-share-changed'),
        );
        return;
      case 'skill':
        await window.skills.revokePublicShare(shareId);
        return;
      case 'collection':
        await window.collections.revokePublicShare(shareId);
        return;
      case 'agent':
        await window.agents.revokePublicShare(shareId);
        return;
      case 'plugin': {
        const result = await window.plugins.revokePublicShare(shareId);
        if (!result.success) {
          throw new Error(result.error ?? 'Remove public link failed');
        }
        return;
      }
    }
  } catch (error: unknown) {
    throw new MarketplaceUnshareError(
      marketplaceUnshareReasonForStatus(readSharedResourceErrorStatus(error)),
      error instanceof Error ? error.message : undefined,
    );
  }
}
