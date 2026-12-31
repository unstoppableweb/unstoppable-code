'use client';

import { useEffect, type JSX } from 'react';
import { ErrorState } from '@canopy/ui-shared/primitives/StatusBlocks';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { captureWebAppError } from '@/lib/web-app-error';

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
