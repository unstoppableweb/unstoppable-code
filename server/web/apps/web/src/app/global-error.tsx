'use client';

import { useEffect, type JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { captureWebAppError } from '@/lib/web-app-error';

/**
 * Last-resort boundary for an error thrown by the root layout itself. It
 * replaces the whole document, so it renders its own `<html>` and `<body>` and
 * stays dependency-light: no providers, theme or global styles, which may be
 * exactly what failed. The shared `Button` is stateless and needs no provider;
 * without the global stylesheet it renders as a plain button.
 *
 * `captureWebAppError` queues the event until RUM is initialized, and only
 * `DatadogRumInit` in the root layout initializes it, with config from the
 * server-rendered layout. This boundary replaces that layout, so a root-layout
 * failure before RUM starts cannot be sent from here; initializing RUM here
 * would mean exposing its config outside the layout, which is out of scope for
 * CAN-7122. The server side of such a failure is still logged by
 * `onRequestError` in `instrumentation.ts`.
 */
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
