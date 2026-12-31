import { DigestRequestSurface } from '@canopy/ui-shared/components';
import type { JSX } from 'react';
import { Heading } from '@canopy/ui-shared/components';

interface DigestRequestUnavailableProps {
  testIdPrefix: string;
}

export function DigestRequestUnavailable({
  testIdPrefix,
}: DigestRequestUnavailableProps): JSX.Element {
  return (
    <DigestRequestSurface
      unavailable
      testId={`${testIdPrefix}-digest-request-unavailable`}
    >
      <Heading level={3} variant="title">
        Request a digest
      </Heading>
      <p className="text-xs fg-secondary">
        Digest requests are temporarily unavailable. Refresh in a moment to try
        again — your existing digests are unaffected.
      </p>
    </DigestRequestSurface>
  );
}
