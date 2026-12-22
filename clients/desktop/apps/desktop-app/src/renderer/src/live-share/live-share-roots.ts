import { LiveShareHostFileRootSchema } from '@canopy/protocol/canopy-core';
import { z } from 'zod';

/*
 * A view's shared roots (CAN-10739): read once per connection and kept while
 * the view is open, so each file pane can name the root its path starts
 * from, as the owner's file panel does, without a read of its own.
 */

const RootsSchema = z.object({ roots: z.array(LiveShareHostFileRootSchema) });
type LiveShareHostFileRoot = z.output<typeof LiveShareHostFileRootSchema>;

const rootsByGrant = new Map<
  string,
  Promise<readonly LiveShareHostFileRoot[]>
>();

/** The view's shared roots, read once while the view is open. */
export function readLiveShareRoots(
  grantId: string,
): Promise<readonly LiveShareHostFileRoot[]> {
  const cached = rootsByGrant.get(grantId);
  if (cached) return cached;
  const read: Promise<readonly LiveShareHostFileRoot[]> = window.api.liveShare
    .viewer({
      type: 'call',
      grantId,
      operation: 'core.liveShareHost.files.roots',
      params: {},
    })
    .then((result) => {
      if (!result.ok) throw new Error(result.message);
      return RootsSchema.parse(result.value).roots;
    })
    .catch((error: unknown) => {
      // A failed read is tried again by the next pane that asks.
      if (rootsByGrant.get(grantId) === read) rootsByGrant.delete(grantId);
      throw error;
    });
  rootsByGrant.set(grantId, read);
  return read;
}

/** Forgets a view's roots: it closed, or reconnected and reads them again. */
export function forgetLiveShareRoots(grantId: string): void {
  rootsByGrant.delete(grantId);
}
