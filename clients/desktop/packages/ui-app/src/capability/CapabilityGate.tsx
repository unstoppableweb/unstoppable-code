'use client';

import type { JSX, ReactNode } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { useCapabilities } from '@canopy/app-state';

export interface CapabilityGateProps {
  readonly when: (capabilities: CanopyCapabilities) => boolean;
  readonly children: ReactNode;
  readonly fallback?: ReactNode;
}

export function CapabilityGate({
  when,
  children,
  fallback = null,
}: CapabilityGateProps): JSX.Element {
  const capabilities = useCapabilities();
  return <>{when(capabilities) ? children : fallback}</>;
}
