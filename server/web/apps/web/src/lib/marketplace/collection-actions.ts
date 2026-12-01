'use server';

import { headers } from 'next/headers';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import {
  CollectionServiceError,
  saveSharedCollectionCopy,
} from '@/lib/collections/collection-service';
import { withServerActionLog } from '@/lib/observability/server-action';

export interface SaveSharedCollectionActionResult {
  ok: boolean;
  error?: string;
}

export async function saveSharedCollectionAction(
  collectionExternalId: string,
  contentHash: string,
  packageDigest: string,
): Promise<SaveSharedCollectionActionResult> {
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous)
    return { ok: false, error: 'Sign in to save a copy.' };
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
