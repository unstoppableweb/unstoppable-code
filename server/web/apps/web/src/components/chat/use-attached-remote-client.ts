'use client';

import { useEffect, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteAuthority,
  WorkspacesCanopyClient,
} from '@/lib/canopy-client/workspaces-canopy-client';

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
      composite.setRemoteClient(null);
      setAttached(null);
    };
  }, [composite, client, authorityId]);
  return attached;
}
