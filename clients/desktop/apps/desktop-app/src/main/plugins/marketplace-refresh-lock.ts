import { createMarketplaceMutationLock } from '@canopy/core-platform/marketplace-lock';
import { getDataDir } from '../lib/paths';

export async function withMarketplaceRefreshLock<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return createMarketplaceMutationLock({
    dataRoot: getDataDir(),
    identityScope: process.env.NODE_ENV === 'test' ? `:${process.pid}` : '',
  }).run(operation);
}
