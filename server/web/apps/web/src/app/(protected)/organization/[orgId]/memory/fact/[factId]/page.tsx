import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationMemoryFactPage } from '@canopy/ui-app/settings/memory/OrganizationMemoryFactPage';
import { loadMemoryExplorerPageAccess } from '@/lib/memory-explorer/page-data';
import { readMemoryFactWithSource } from '@/lib/settings/memory-page-data';
import { loadMemoryTeam } from '../../memory-team';
import { WebMemorySettingsSlots } from '@/components/settings-host/WebMemorySettingsSlots';

interface MemoryFactPageProps {
  params: Promise<{ orgId: string; factId: string }>;
  searchParams: Promise<{ source?: string }>;
}

export default async function MemoryFactPage({
  params,
  searchParams,
}: MemoryFactPageProps): Promise<JSX.Element> {
  const { orgId, factId } = await params;
  const { source } = await searchParams;
  const [{ access, enabled }, team] = await Promise.all([
    loadMemoryExplorerPageAccess(orgId),
    loadMemoryTeam(orgId),
  ]);
  const route = {
    scope: 'organization',
    organizationId: orgId,
    page: 'memory',
    factId,
  } as const;
  if (!enabled) {
    return (
      <OrganizationMemoryFactPage
        route={route}
        page={{
          kind: 'organization.memory.fact',
          data: { team, enabled: false },
        }}
      />
    );
  }
  // The normal "View source" navigation carries the source id, so the two
  // reads run in parallel; otherwise the first source's transcript is shown.
  const result = await readMemoryFactWithSource(access, factId, source);
  if (result.status !== 'ok') {
    notFound();
  }
  return (
    <WebMemorySettingsSlots>
      <OrganizationMemoryFactPage
        route={route}
        page={{
          kind: 'organization.memory.fact',
          data: { team, enabled: true, ...result.data },
        }}
      />
    </WebMemorySettingsSlots>
  );
}
