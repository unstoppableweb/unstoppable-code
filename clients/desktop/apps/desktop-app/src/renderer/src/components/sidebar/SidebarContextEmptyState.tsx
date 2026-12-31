import type { JSX } from 'react';
import { OrgContextEmptyState } from '@canopy/ui-app';

export function SidebarContextEmptyState({
  catalogUnavailable = false,
}: {
  readonly catalogUnavailable?: boolean;
} = {}): JSX.Element {
  return <OrgContextEmptyState unavailable={catalogUnavailable} />;
}
