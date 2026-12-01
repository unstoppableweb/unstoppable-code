'use client';

import { useEffect, type JSX } from 'react';
import { ErrorState } from '@canopy/ui-shared/primitives/StatusBlocks';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { captureWebAppError } from '@/lib/web-app-error';

/**
 * Root route-segment error boundary: catches anything a page or nested layout
 * throws below the root layout (`global-error.tsx` covers the layout itself).
 * Reports through the shared web capture, which sends only the catalog summary
 * and code to Datadog, never the raw message. `retry` re-fetches the segment,
 * which a server-render failure needs; `reset` alone would only re-render the
 * same failed payload.
 */
export default function RootError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}): JSX.Element {
  useEffect(() => {
    captureWebAppError(error, 'window');
  }, [error]);

  return (
    <Surface as="main" variant="centered-page" padding="page-inline">
      <ErrorState message="Couldn't load this page." onRetry={retry} />
    </Surface>
  );
}
