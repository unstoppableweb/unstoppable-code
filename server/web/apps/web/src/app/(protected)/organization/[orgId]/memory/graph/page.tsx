import type { JSX } from 'react';
import { OrganizationMemoryGraphPage } from '@canopy/ui-app/settings/memory/OrganizationMemoryGraphPage';
import { loadMemoryExplorerPageAccess } from '@/lib/memory-explorer/page-data';
import { loadMemoryTeam } from '../memory-team';

interface MemoryGraphPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function MemoryGraphPage({
  params,
}: MemoryGraphPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [{ enabled }, team] = await Promise.all([
    loadMemoryExplorerPageAccess(orgId),
    loadMemoryTeam(orgId),
  ]);
  return (
    <OrganizationMemoryGraphPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'memory',
        memoryView: 'graph',
      }}
      page={{ kind: 'organization.memory.graph', data: { team, enabled } }}
    />
  );
}
