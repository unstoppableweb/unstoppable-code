import { reportWebAppError } from '@/lib/web-app-error';
import type { SharedLinkKind } from '@canopy/ui-app/sharing';
import {
  MarketplaceUnshareError,
  marketplaceUnshareReasonForStatus,
} from '@canopy/ui-shared/lib/marketplace-unshare';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  SHARED_AGENTS_PATH,
  SHARED_COLLECTIONS_PATH,
  SHARED_PLUGINS_PATH,
  SHARED_SKILLS_PATH,
} from '@/lib/first-screen/first-screen-paths';

const SHARED_PATHS: Readonly<Partial<Record<SharedLinkKind, string>>> = {
  skill: SHARED_SKILLS_PATH,
  collection: SHARED_COLLECTIONS_PATH,
  agent: SHARED_AGENTS_PATH,
  plugin: SHARED_PLUGINS_PATH,
};

/** Whether the browser session can delete this kind's account share. */
export function remoteControlSharedUnshareAvailable(
  kind: SharedLinkKind,
): boolean {
  return Object.hasOwn(SHARED_PATHS, kind);
}

/**
 * `DELETE /api/account/{kind}s/shared/[id]` with the browser session. The
 * id is the account share's canonical identifier: the member detail `id`
 * for skills, collections and agents, and the plugin's `externalId`.
 * Resolves only on the empty 204; any other answer rejects with the refusal
 * the confirmation dialog explains. The service reauthorizes every request.
 */
export async function deleteRemoteControlSharedResource(
  kind: SharedLinkKind,
  shareId: string,
): Promise<void> {
  const path = SHARED_PATHS[kind];
  if (!path) throw new MarketplaceUnshareError('unknown');
  let response: Response;
  try {
    response = await fetchBackendUrl(`${path}/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
    });
  } catch (error) {
    reportWebAppError(error, { surface: 'window' });
    throw new MarketplaceUnshareError('unknown', undefined, {
      alreadyReported: true,
    });
  }
  if (response.status === 204) return;
  throw new MarketplaceUnshareError(
    marketplaceUnshareReasonForStatus(response.status),
  );
}
