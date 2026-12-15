import type { CanopyReleaseFlavor } from '../lib/app-identity';

// CAN-2781: canopy-branded staging share pages emit canopy:// links while the
// internal desktop build retains its unstoppable-code primary identity.
export const INTERNAL_DEEP_LINK_COMPATIBILITY_SCHEME = 'canopy';

export function resolveDeepLinkSchemes(
  internalName: string,
  releaseFlavor: CanopyReleaseFlavor,
): readonly string[] {
  return Array.from(
    new Set([
      internalName,
      ...(releaseFlavor === 'internal'
        ? [INTERNAL_DEEP_LINK_COMPATIBILITY_SCHEME]
        : []),
    ]),
  );
}
