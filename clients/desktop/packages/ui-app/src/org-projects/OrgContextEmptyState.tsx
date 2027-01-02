'use client';

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';

export function OrgContextEmptyState({
  unavailable = false,
}: {
  readonly unavailable?: boolean;
} = {}): JSX.Element | null {
  if (!unavailable) return null;
  return (
    <div className="px-2" data-testid="sidebar-context-catalog-unavailable">
      <Notice>Couldn&apos;t load projects. Check your connection.</Notice>
    </div>
  );
}
