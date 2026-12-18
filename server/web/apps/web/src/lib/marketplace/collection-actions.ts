'use server';

import { headers } from 'next/headers';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
import {
  CollectionServiceError,
  saveSharedCollectionCopy,
} from '@/lib/collections/collection-service';
import { withServerActionLog } from '@/lib/observability/server-action';

export interface SaveSharedCollectionActionResult {
  ok: boolean;
  error?: string;
  /** The viewer's two-factor proof is pending; nothing was saved (CAN-10454). */
  twoFactorRequired?: true;
}

export async function saveSharedCollectionAction(
  collectionExternalId: string,
  contentHash: string,
  packageDigest: string,
): Promise<SaveSharedCollectionActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required')
    return { ok: false, twoFactorRequired: true };
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous)
    return { ok: false, error: 'Log in to save a copy.' };
  const { user } = viewer;
  try {
    await withServerActionLog(
      'marketplace/collection-actions',
      () =>
        saveSharedCollectionCopy(user, collectionExternalId, {
          contentHash,
          packageDigest,
        }),
      { isExpected: (error) => error instanceof CollectionServiceError },
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof CollectionServiceError
          ? error.message
          : "Couldn't save this collection.",
    };
  }
}
