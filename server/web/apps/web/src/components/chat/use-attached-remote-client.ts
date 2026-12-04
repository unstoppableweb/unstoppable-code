'use client';

import { useEffect, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteAuthority,
  WorkspacesCanopyClient,
} from '@/lib/canopy-client/workspaces-canopy-client';

/**
 * Attaches the directly controlled computer to the composite and returns the
 * authority it routes to, with that composite. The value changes only after the attach, so a
 * caller keyed on it, like the team flow's reconnect read (CAN-6590), never
 * reaches the composite before that computer does.
 */
export interface AttachedRemote extends RemoteAuthority {
  readonly composite: Pick<WorkspacesCanopyClient, 'setRemoteClient'>;
}

export function useAttachedRemoteClient(
  composite: Pick<WorkspacesCanopyClient, 'setRemoteClient'>,
  client: CanopyClient | null,
  authorityId: string | null,
): AttachedRemote | null {
  const [attached, setAttached] = useState<AttachedRemote | null>(null);
  useEffect(() => {
    const remote = client && authorityId ? { authorityId, client } : null;
    composite.setRemoteClient(remote);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the composite is the external system: this render reports its finished attach
    setAttached(remote && { ...remote, composite });
    return () => {
      // Detach (never dispose): each child is owned by the hook that built it,
      // and the cloud child's stream cursors must survive this rebuild.
      composite.setRemoteClient(null);
      setAttached(null);
    };
  }, [composite, client, authorityId]);
  return attached;
}
