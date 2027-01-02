import type { JSX } from 'react';
import { Badge } from '@canopy/ui-shared/primitives';
import { LIVE_ARTIFACT_COPY } from './shared-artifact-copy';

export function LiveArtifactMark({
  connected,
}: {
  readonly connected: boolean;
}): JSX.Element {
  return (
    <Badge
      tone={connected ? 'success' : 'neutral'}
      size="compact"
      data-testid="live-artifact-mark"
      data-live-connected={connected ? 'true' : 'false'}
    >
      {connected ? LIVE_ARTIFACT_COPY.online : LIVE_ARTIFACT_COPY.offline}
    </Badge>
  );
}
