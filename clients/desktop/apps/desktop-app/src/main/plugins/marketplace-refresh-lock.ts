import { createMarketplaceMutationLock } from '@canopy/core-platform/marketplace-lock';
import { getDataDir } from '../lib/paths';

/**
 * Serializes provider mutations across processes by acquiring each canonical
 * provider state-root lock (CAN-9911 T06 D3): the same lock the daemon's
 * marketplace service holds, so main's remaining marketplace mutations and
 * the daemon's never interleave. Re-entrant within one held scope.
 */
export async function withMarketplaceRefreshLock<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return createMarketplaceMutationLock({
    dataRoot: getDataDir(),
    identityScope: process.env.NODE_ENV === 'test' ? `:${process.pid}` : '',
  }).run(operation);
}
