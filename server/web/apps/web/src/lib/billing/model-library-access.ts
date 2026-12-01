// No 'server-only' marker: the standalone workers bundle this module for plain
// Node, where the marker throws on load (see docker/worker-bundles.test.mjs).
import {
  decideModelLibraryAccess,
  type ModelLibraryAccess,
} from '@canopy/protocol';
import { modelLibrary } from '@/hosted/registry';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { isModelLibraryRequiresPurchaseForUserId } from '@/lib/feature-flags/model-library';

/** Owner must already be authorized by the host's resource boundary. */
export async function resolveModelLibraryAccess(input: {
  principal: { id: number; isGuest: boolean };
  owner: VerifiedWorkOwner;
  requiresPurchase: boolean;
}): Promise<ModelLibraryAccess> {
  const { principal, owner, requiresPurchase } = input;
  if (principal.isGuest || !requiresPurchase)
    return decideModelLibraryAccess({
      isGuest: principal.isGuest,
      requiresPurchase,
      hasQualifyingPurchaseOrCoverage: false,
    });
  // Only the owner's own unlock purchase qualifies.
  const unlocked = await modelLibrary.hasOwnerUnlock({
    principalId: principal.id,
    owner,
  });
  return unlocked ? 'unlocked' : 'needs_purchase';
}

/** Explicit request-local memo: no identity/owner/version state survives it. */
export function createModelLibraryAccessResolver(
  principal: { id: number; isGuest: boolean },
  evaluate: () => Promise<boolean> = () =>
    isModelLibraryRequiresPurchaseForUserId(principal.id),
): (owner: VerifiedWorkOwner) => Promise<ModelLibraryAccess> {
  let flag: Promise<boolean> | undefined;
  const results = new Map<string, Promise<ModelLibraryAccess>>();
  return (owner) => {
    const key = owner.kind === 'personal' ? 'personal' : `org:${owner.id}`;
    let result = results.get(key);
    if (!result) {
      flag ??= evaluate();
      result = flag.then((requiresPurchase) =>
        resolveModelLibraryAccess({ principal, owner, requiresPurchase }),
      );
      results.set(key, result);
    }
    return result;
  };
}
