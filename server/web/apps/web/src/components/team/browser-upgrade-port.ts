'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  createBrowserUpgradeRecovery,
  isRestorableUpgradeRecord,
  personalOrganizationUpgradePortFromClient,
  type PersonalOrganizationUpgradePort,
} from '@canopy/app-state/personal-organization-upgrade';
import { createWebSessionUpgradePort } from '@/lib/canopy-client/organization-operations';
import { isRemoteChannelUnavailable } from '@/lib/canopy-client/remote-channel-unavailable';

export interface ComputerProjectSource {
  readonly client: CanopyClient;
  readonly computerId: string;
  readonly live: boolean;
}

const COMPUTER_UNAVAILABLE =
  'The computer these projects belong to is not connected.';

export function useBrowserUpgradePort(
  accountKey: string,
  computer?: ComputerProjectSource | null,
  personalOrganizationId?: string,
): PersonalOrganizationUpgradePort {
  const currentAccount = useRef(accountKey);
  const latestComputer = useRef(computer ?? null);
  const reconnectListeners = useRef(new Set<() => void>());
  const [mounted] = useState(() => {
    const selected =
      computer?.client.capabilities.personalProjectConversion === true
        ? computer.computerId
        : null;
    const saved =
      personalOrganizationId === undefined
        ? null
        : createBrowserUpgradeRecovery(accountKey).read();
    const resumable =
      saved?.desktopSessionId !== undefined &&
      saved.selection.length > 0 &&
      personalOrganizationId !== undefined &&
      isRestorableUpgradeRecord(saved, accountKey, personalOrganizationId);
    return {
      selected,
      bindsRuns: selected !== null || personalOrganizationId !== undefined,
      initial: resumable ? saved.desktopSessionId : selected,
    };
  });
  const bound = useRef<string | null>(mounted.initial);
  useLayoutEffect(() => {
    const previous = latestComputer.current;
    const computerId = bound.current;
    currentAccount.current = accountKey;
    latestComputer.current = computer ?? null;
    if (
      computerId !== null &&
      computer?.computerId === computerId &&
      computer.live &&
      !(previous?.computerId === computerId && previous.live)
    )
      for (const listener of [...reconnectListeners.current]) listener();
  }, [accountKey, computer]);
  return useMemo(() => {
    const session: PersonalOrganizationUpgradePort = {
      ...createWebSessionUpgradePort(),
      isCurrent: () => currentAccount.current === accountKey,
    };
    if (!mounted.bindsRuns) return session;
    const projects = (): PersonalOrganizationUpgradePort => {
      const latest = latestComputer.current;
      if (latest === null || latest.computerId !== bound.current)
        throw new Error(COMPUTER_UNAVAILABLE);
      return personalOrganizationUpgradePortFromClient(latest.client);
    };
    return {
      ...session,
      get canBringProjects(): boolean {
        return bound.current !== null;
      },
      bindRun: (desktopSessionId) => {
        bound.current = desktopSessionId ?? mounted.selected;
        return bound.current ?? undefined;
      },
      isLive: () => {
        const latest = latestComputer.current;
        return latest?.computerId === bound.current && latest.live;
      },
      listProjects: async () => projects().listProjects(),
      isHostOutdated: isRemoteChannelUnavailable,
      convert: async (request) => projects().convert(request),
      status: async (operationId, acknowledgeTerminal) =>
        projects().status(operationId, acknowledgeTerminal),
      onReconnect: (listener) => {
        const listeners = reconnectListeners.current;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }, [accountKey, mounted]);
}
