'use client';

import { Suspense, type JSX } from 'react';
import { TwoFactorLoginPanel } from '@/components/two-factor-login-panel';

export default function TwoFactorPage(): JSX.Element {
  // `useSearchParams` (read inside the panel) requires a Suspense boundary so
  // static prerendering does not de-opt the whole route to client rendering.
  return (
    <Suspense fallback={null}>
      <TwoFactorLoginPanel />
    </Suspense>
  );
}
