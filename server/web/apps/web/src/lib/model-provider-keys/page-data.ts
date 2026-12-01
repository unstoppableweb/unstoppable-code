import 'server-only';
import type { AccountModelProvidersPageData } from '@canopy/protocol/settings';
import {
  ProviderKeyError,
  readProviderKeyStatuses,
} from './provider-key-service';

/**
 * `/account/model-providers` first-screen data, or `null` while the
 * provider-keys flag is off or the account can't hold keys, so the web route
 * redirects and `settings.pageData` answers not found. The service re-checks
 * the flag on every read.
 */
export async function readModelProvidersPageData(
  userId: number,
): Promise<AccountModelProvidersPageData | null> {
  try {
    return {
      kind: 'account.model-providers',
      data: { keys: await readProviderKeyStatuses(userId) },
    };
  } catch (error) {
    if (
      error instanceof ProviderKeyError &&
      (error.kind === 'flag_off' || error.kind === 'user_unavailable')
    )
      return null;
    throw error;
  }
}
