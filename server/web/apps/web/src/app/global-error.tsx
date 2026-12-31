'use client';

import { useEffect, type JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { captureWebAppError } from '@/lib/web-app-error';

export default function GlobalError({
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
    <html lang="en">
      <body
        style={{
          fontFamily: 'system-ui, sans-serif',
          maxWidth: '32rem',
          margin: '4rem auto',
          padding: '0 1rem',
        }}
      >
        <p>Couldn&apos;t load this page.</p>
        <Button variant="secondary" size="sm" onClick={retry}>
          Try again
        </Button>
      </body>
    </html>
  );
}
