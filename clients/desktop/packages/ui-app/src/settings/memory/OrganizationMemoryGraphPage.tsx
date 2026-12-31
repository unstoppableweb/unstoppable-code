'use client';

import type { JSX } from 'react';
import type { SettingsPageProps } from '../pages/page-props';
import { EntityGraphView } from './EntityGraphView';
import { memoryOrganizationId } from './memory-route';
import { OrganizationMemoryLayout } from './OrganizationMemoryLayout';

export function OrganizationMemoryGraphPage({
  route,
  page,
}: SettingsPageProps<'organization.memory.graph'>): JSX.Element {
  const orgId = memoryOrganizationId(route);
  const { data } = page;
  return (
    <OrganizationMemoryLayout
      orgId={orgId}
      team={data.team}
      view="graph"
      enabled={data.enabled}
    >
      {data.enabled && <EntityGraphView orgId={orgId} />}
    </OrganizationMemoryLayout>
  );
}
