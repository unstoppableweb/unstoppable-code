'use client';

import type { JSX, ReactNode } from 'react';
import { DetailPageActions } from '@canopy/ui-shared/components/DetailActionBar';

/**
 * Declares a public detail's primary action (CAN-4266) into the frame's item
 * header. The client boundary lets server-rendered detail bodies use the
 * shell's action slots without importing the client component barrel.
 */
export function PublicDetailPrimaryAction({
  children,
}: {
  children: ReactNode;
}): JSX.Element | null {
  return <DetailPageActions primary={children} />;
}
