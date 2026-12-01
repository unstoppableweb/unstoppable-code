'use client';

// ---------------------------------------------------------------------------
// How a server redirect lands on `/chat` with an organization preselected
// (CAN-8240). The invite accept route sends a new member to
// `/chat?organization=<id>` (see `@/lib/chat-organization-handoff`). This
// removes only that parameter, always, so it never lingers in the address
// bar, and with organization contexts on it asks the provider to select the
// organization once the viewer's own membership list contains it. A forged
// or foreign id selects nothing. With contexts off there is no switcher, so
// the parameter is stripped and nothing is selected.
//
// The effect has no cleanup that cancels the selection: under Strict Mode the
// second run finds no parameter and returns, so the first run's selection
// stands. It reads the live `window.location.href`, never the
// `useSearchParams` snapshot, because the repository-settings entry strips
// its own parameter in the same commit and rebuilding from a stale snapshot
// would restore it.
// ---------------------------------------------------------------------------

import { useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { consumeOrganizationHandoffParam } from '@/lib/chat-organization-handoff';

export interface UseOrganizationHandoffEntryOptions {
  /** Whether organization contexts (the workspace switcher) are on. */
  readonly enabled: boolean;
  /** Selects the organization once the viewer's membership list holds it. */
  readonly selectOrganizationWhenListed: (organizationId: string) => void;
}

export function useOrganizationHandoffEntry({
  enabled,
  selectOrganizationWhenListed,
}: UseOrganizationHandoffEntryOptions): void {
  // `searchParams` re-runs this for a client-side navigation to such an
  // address, like the repository-settings entry.
  const searchParams = useSearchParams();
  useEffect(() => {
    const consumed = consumeOrganizationHandoffParam(window.location.href);
    if (consumed === null) return;
    window.history.replaceState(window.history.state, '', consumed.cleanedUrl);
    // Stripping before checking `enabled` is safe: the protected layout
    // resolves it on the server, so it never turns on after first render.
    if (enabled && consumed.organizationId !== null) {
      selectOrganizationWhenListed(consumed.organizationId);
    }
  }, [enabled, selectOrganizationWhenListed, searchParams]);
}
