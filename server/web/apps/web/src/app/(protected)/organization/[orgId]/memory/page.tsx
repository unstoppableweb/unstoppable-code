import type { JSX } from 'react';
import { OrganizationMemoryFactsPage } from '@canopy/ui-app/settings/memory/OrganizationMemoryFactsPage';
import { loadMemoryExplorerPageAccess } from '@/lib/memory-explorer/page-data';
import { readMemoryFactsFirstPage } from '@/lib/settings/memory-page-data';
import { loadMemoryTeam } from './memory-team';

interface MemoryPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function MemoryPage({
  params,
}: MemoryPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [{ access, enabled }, team] = await Promise.all([
    loadMemoryExplorerPageAccess(orgId),
    loadMemoryTeam(orgId),
  ]);
  return (
    <OrganizationMemoryFactsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'memory' }}
      page={{
        kind: 'organization.memory.facts',
        data: enabled
          ? {
              team,
              enabled: true,
              ...(await readMemoryFactsFirstPage(access)),
            }
          : { team, enabled: false },
      }}
    />
  );
}
