import type { ReactNode } from 'react';
import { ShareAudienceLabel } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { SharedResourceProvenance } from './sharedResourceProvenance';

export interface SharedResourceProvenanceMetaOptions {
  readonly audienceListedBelow?: boolean;
}

export function sharedResourceProvenanceMeta(
  provenance: SharedResourceProvenance,
  audienceTestId: string,
  options: SharedResourceProvenanceMetaOptions = {},
): ReactNode[] {
  const { author, organizationName } = provenance;
  const audience = options.audienceListedBelow ? null : provenance.audience;
  return [
    author ? (
      <span
        key="author"
        className="min-w-0 wrap-anywhere"
        data-testid={`${audienceTestId}-author`}
      >
        By <span className={REPLAY_BLOCK_CLASS}>{author}</span>
      </span>
    ) : null,
    organizationName ? (
      <span
        key="organization"
        className="min-w-0 wrap-anywhere"
        data-testid={`${audienceTestId}-organization`}
      >
        {organizationName}
      </span>
    ) : null,
    audience ? (
      <ShareAudienceLabel
        key="audience"
        audience={audience.audience}
        teamName={audience.teamName}
        personal={audience.personal}
        className="min-w-0 shrink! whitespace-normal! wrap-anywhere"
        dataTestId={audienceTestId}
      />
    ) : null,
  ];
}
