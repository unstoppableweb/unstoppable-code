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
  // The page only gates access; the graph payload itself is fetched by the
  // client from the authz-checked graph API route and cached per org, so tab
  // switches don't recompute the full graph server-side.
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
