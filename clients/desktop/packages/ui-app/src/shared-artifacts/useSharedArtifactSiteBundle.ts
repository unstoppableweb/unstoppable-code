import { useMemo } from 'react';
import type { SharedArtifactContentState } from '@canopy/app-state/shared-artifacts';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  parseSharedArtifactSiteBundle,
  type SharedArtifactSiteBundleParseResult,
} from '@canopy/protocol/shared-artifacts';

/**
 * A site artifact's bundle, parsed once per fetched revision (CAN-8079) for
 * both the page the frame shows and the header's page switcher (CAN-8229).
 * Null for any other kind, and until the content is ready.
 */
export function useSharedArtifactSiteBundle(
  kind: SharedArtifact['kind'],
  content: SharedArtifactContentState,
): SharedArtifactSiteBundleParseResult | null {
  const bytes =
    kind === 'site' && content.status === 'ready' ? content.bytes : null;
  return useMemo(
    () =>
      bytes === null
        ? null
        : parseSharedArtifactSiteBundle(
            new TextDecoder('utf-8', { fatal: false }).decode(bytes),
          ),
    [bytes],
  );
}
