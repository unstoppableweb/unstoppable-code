'use client';

import type { JSX, ReactNode } from 'react';
import { DetailPageActions } from '@canopy/ui-shared/components/DetailActionBar';

export function PublicDetailPrimaryAction({
  children,
}: {
  children: ReactNode;
}): JSX.Element | null {
  return <DetailPageActions primary={children} />;
}
