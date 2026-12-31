'use client';

import { Suspense, type JSX } from 'react';
import { TwoFactorLoginPanel } from '@/components/two-factor-login-panel';

export default function TwoFactorPage(): JSX.Element {
  return (
    <Suspense fallback={null}>
      <TwoFactorLoginPanel />
    </Suspense>
  );
}
