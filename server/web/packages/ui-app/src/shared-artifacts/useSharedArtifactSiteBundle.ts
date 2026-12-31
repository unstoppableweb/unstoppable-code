import { useMemo } from 'react';
import type { SharedArtifactContentState } from '@canopy/app-state/shared-artifacts';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  parseSharedArtifactSiteBundle,
  type SharedArtifactSiteBundleParseResult,
} from '@canopy/protocol/shared-artifacts';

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
