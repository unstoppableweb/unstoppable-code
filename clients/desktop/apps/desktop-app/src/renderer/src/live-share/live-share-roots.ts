import { LiveShareHostFileRootSchema } from '@canopy/protocol/canopy-core';
import { z } from 'zod';

const RootsSchema = z.object({ roots: z.array(LiveShareHostFileRootSchema) });
type LiveShareHostFileRoot = z.output<typeof LiveShareHostFileRootSchema>;

const rootsByGrant = new Map<
  string,
  Promise<readonly LiveShareHostFileRoot[]>
>();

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
      if (rootsByGrant.get(grantId) === read) rootsByGrant.delete(grantId);
      throw error;
    });
  rootsByGrant.set(grantId, read);
  return read;
}

export function forgetLiveShareRoots(grantId: string): void {
  rootsByGrant.delete(grantId);
}
