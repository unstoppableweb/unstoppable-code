'use client';

import type { JSX, ReactNode } from 'react';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';

export function OrganizationListHeader({
  actions,
}: {
  readonly actions?: ReactNode;
}): JSX.Element {
  return (
    <PageHeader
      inset="none"
      reserveActions
      title="Organizations"
      description="Open an organization, answer an invitation, or start a new one."
      actions={actions}
    />
  );
}
