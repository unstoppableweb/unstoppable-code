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

/**
 * The directly controlled computer whose Personal projects a web team flow
 * can bring (CAN-7440). `client` is the composite, which routes the three
 * conversion operations to that computer's remote leg; `computerId` is its
 * stable authority id, the same across reconnects and desktop restarts.
 */
export interface ComputerProjectSource {
  readonly client: CanopyClient;
  readonly computerId: string;
  /**
   * True while the computer's link is active. The source stays set while the
   * link drops and returns, so this is what marks a reconnect.
   */
  readonly live: boolean;
}

// Never rendered: a list or status rejection leaves only the error state, and
// a convert failure's copy comes from its code alone, so the dialog shows its
// own "Couldn't load your projects" or project failure text instead.
const COMPUTER_UNAVAILABLE =
  'The computer these projects belong to is not connected.';

/**
 * The browser's team authority: promotion and invitations over the signed-in
 * session. With a directly controlled computer that supports Personal project
 * conversion, the dialog also lists, converts and tracks that computer's
 * Personal projects through its client (CAN-7440); otherwise it shows the
 * desktop note. A computer on a build from before CAN-7440 refuses the list
 * with `remote_channel_unavailable`; the port classifies that refusal as an
 * outdated host, so the project step asks to update the desktop app instead
 * of offering a retry that cannot succeed (CAN-7469).
 *
 * Mount the caller with the dialog: the decision to bring projects is taken
 * once, when the dialog opens. For the share dialog's inline team flow that
 * is when the share dialog opens, so a computer that connects later keeps the
 * desktop note until the share dialog is reopened. The shared dialog copies the port into its
 * store on mount but renders `canBringProjects` from the live port, so a port
 * that changed mid-dialog would show a project step its store never loads.
 * The client is not latched: the composite can be rebuilt after the promotion
 * refreshes the router, so each call resolves the latest source, and a source
 * for another computer, or none, refuses. With `personalOrganizationId`, the
 * computer the port talks to, and with it `canBringProjects`, follows
 * `bindRun` (CAN-6590): the store binds it when its run starts and again from
 * the very record it restores, since another tab may save, replace or clear
 * that record between this mount and an inline team flow's. A restored run
 * with projects is bound to its computer even when another computer or none
 * is selected, so that computer's return resumes it. Without
 * `personalOrganizationId`, as for an existing team's invitations, no saved
 * run is considered.
 */
export function useBrowserUpgradePort(
  accountKey: string,
  computer?: ComputerProjectSource | null,
  personalOrganizationId?: string,
): PersonalOrganizationUpgradePort {
  const currentAccount = useRef(accountKey);
  const latestComputer = useRef(computer ?? null);
  const reconnectListeners = useRef(new Set<() => void>());
  // Taken once at mount: whether a saved run can bind the port, the computer
  // a new run takes, and the computer bound until the store binds its run.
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
  // The computer the run belongs to, as the store last bound it.
  const bound = useRef<string | null>(mounted.initial);
  useLayoutEffect(() => {
    const previous = latestComputer.current;
    const computerId = bound.current;
    currentAccount.current = accountKey;
    latestComputer.current = computer ?? null;
    // The bound computer's link coming back, whether its source was dropped
    // or stayed attached, is a reconnect: the store reads its run again.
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
      // Read when used: a run bound to a computer brings its projects.
      get canBringProjects(): boolean {
        return bound.current !== null;
      },
      // Client-side only, never sent: a saved run's computer, or this
      // dialog's for a new run or one that moves no projects. The store
      // compares the answer with the run so it resumes only on its computer.
      bindRun: (desktopSessionId) => {
        bound.current = desktopSessionId ?? mounted.selected;
        return bound.current ?? undefined;
      },
      // Identity stays bound; liveness is the attached link right now.
      isLive: () => {
        const latest = latestComputer.current;
        return latest?.computerId === bound.current && latest.live;
      },
      listProjects: async () => projects().listProjects(),
      // Only this computer's list refusal: an older build lacks the channel.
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
