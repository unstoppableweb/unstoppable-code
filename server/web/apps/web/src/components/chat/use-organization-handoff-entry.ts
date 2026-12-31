'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { consumeOrganizationHandoffParam } from '@/lib/chat-organization-handoff';

export interface UseOrganizationHandoffEntryOptions {
  readonly enabled: boolean;
  readonly selectOrganizationWhenListed: (organizationId: string) => void;
}

export function useOrganizationHandoffEntry({
  enabled,
  selectOrganizationWhenListed,
}: UseOrganizationHandoffEntryOptions): void {
  const searchParams = useSearchParams();
  useEffect(() => {
    const consumed = consumeOrganizationHandoffParam(window.location.href);
    if (consumed === null) return;
    window.history.replaceState(window.history.state, '', consumed.cleanedUrl);
    if (enabled && consumed.organizationId !== null) {
      selectOrganizationWhenListed(consumed.organizationId);
    }
  }, [enabled, selectOrganizationWhenListed, searchParams]);
}
