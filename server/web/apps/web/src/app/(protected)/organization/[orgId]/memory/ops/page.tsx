import type { JSX } from 'react';
import { OrganizationMemoryOpsPage } from '@canopy/ui-app/settings/memory/OrganizationMemoryOpsPage';
import { loadMemoryExplorerPageAccess } from '@/lib/memory-explorer/page-data';
import { readMemoryOpsSnapshot } from '@/lib/settings/memory-page-data';
import { loadMemoryTeam } from '../memory-team';

interface MemoryOpsPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function MemoryOpsPage({
  params,
}: MemoryOpsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [{ access, enabled }, team] = await Promise.all([
    loadMemoryExplorerPageAccess(orgId),
    loadMemoryTeam(orgId),
  ]);
  return (
    <OrganizationMemoryOpsPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'memory',
        memoryView: 'ops',
      }}
      page={{
        kind: 'organization.memory.ops',
        data: enabled
          ? { team, enabled: true, ...(await readMemoryOpsSnapshot(access)) }
          : { team, enabled: false },
      }}
    />
  );
}
