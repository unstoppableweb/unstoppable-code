'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ViewerDataSharingStatus } from '@canopy/protocol';
import { useSettingsClient } from '../host';
import { fetchViewerDataSharing } from './team-api';

export type ViewerDataSharingLoadState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'ready'; status: ViewerDataSharingStatus };

type LoadIdentity = { orgId: string; viewerIdentity: string };
type SettledLoad =
  | { identity: LoadIdentity; state: 'error' }
  | { identity: LoadIdentity; state: 'ready'; status: ViewerDataSharingStatus };

export function useViewerDataSharing(
  orgId: string | null,
  viewerIdentity = '',
): ViewerDataSharingLoadState {
  const client = useSettingsClient();
  const [settled, setSettled] = useState<SettledLoad | null>(null);

  const identity = useMemo(
    (): LoadIdentity | null =>
      orgId === null ? null : { orgId, viewerIdentity },
    [orgId, viewerIdentity],
  );
  useEffect(() => {
    if (identity === null) {
      return;
    }
    let current = true;
    const load = async (): Promise<void> => {
      try {
        const status = await fetchViewerDataSharing(client, identity.orgId);
        if (current) {
          setSettled({ identity, state: 'ready', status });
        }
      } catch {
        if (current) {
          setSettled({ identity, state: 'error' });
        }
      }
    };
    void load();
    return (): void => {
      current = false;
    };
  }, [client, identity]);

  if (orgId === null) {
    return { state: 'idle' };
  }
  if (settled === null || settled.identity !== identity) {
    return { state: 'loading' };
  }
  if (settled.state === 'error') {
    return { state: 'error' };
  }
  return { state: 'ready', status: settled.status };
}
