const CLAIM_OWNER = 'core.runtime.claimOwner';
const PROVEN_DESKTOP_ONLY = 'core.memory.snapshot.list';

interface ConnectionOffers {
  readonly manifest: {
    has(kind: 'operations', name: string): boolean;
  };
}

export function offersOwnerClaim({ manifest }: ConnectionOffers): boolean {
  return manifest.has('operations', CLAIM_OWNER);
}

export function hasDesktopProof({ manifest }: ConnectionOffers): boolean {
  return manifest.has('operations', PROVEN_DESKTOP_ONLY);
}
