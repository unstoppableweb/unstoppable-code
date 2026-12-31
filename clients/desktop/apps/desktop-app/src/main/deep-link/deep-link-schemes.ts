import type { CanopyReleaseFlavor } from '../lib/app-identity';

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
