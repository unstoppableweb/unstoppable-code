'use client';

import { useEffect } from 'react';
import type { ProductAnalyticsIdentity } from '@/lib/hosted-ports/client';
import { productAnalytics } from '@/hosted/registry.client';
import { useWorkspaceContextOrganizations } from './workspace-context-organizations-context';

export function ProductAnalyticsIdentity({
  visitorId,
  guest,
}: {
  visitorId: string;
  guest: boolean;
}): null {
  const {
    loaded,
    organizations,
    personalOrganizationId,
    settledScopeKey,
    workspaceContext,
  } = useWorkspaceContextOrganizations();
  const settled = !loaded || (settledScopeKey ?? null) !== null;

  useEffect(() => {
    if (!settled) return;
    let organization: ProductAnalyticsIdentity['organization'] = null;
    if (loaded && workspaceContext.kind === 'organization') {
      const selected = organizations.find(
        (candidate) => candidate.id === workspaceContext.organizationId,
      );
      organization = selected
        ? {
            id: selected.id,
            personal: false,
            name: selected.name,
            role: selected.role,
          }
        : null;
    } else if (workspaceContext.kind === 'personal' && personalOrganizationId) {
      organization = { id: personalOrganizationId, personal: true };
    }
    productAnalytics.identify({ visitorId, guest, organization });
  }, [
    guest,
    loaded,
    organizations,
    personalOrganizationId,
    settled,
    visitorId,
    workspaceContext,
  ]);

  return null;
}
