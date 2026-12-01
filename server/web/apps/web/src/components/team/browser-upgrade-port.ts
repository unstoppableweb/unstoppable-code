'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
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
 * for another computer, or none, refuses.
 */
export function useBrowserUpgradePort(
  accountKey: string,
  computer?: ComputerProjectSource | null,
): PersonalOrganizationUpgradePort {
  const currentAccount = useRef(accountKey);
  const latestComputer = useRef(computer ?? null);
  useLayoutEffect(() => {
    currentAccount.current = accountKey;
    latestComputer.current = computer ?? null;
  }, [accountKey, computer]);
  const [computerId] = useState<string | null>(() =>
    computer?.client.capabilities.personalProjectConversion === true
      ? computer.computerId
      : null,
  );
  return useMemo(() => {
    const session: PersonalOrganizationUpgradePort = {
      ...createWebSessionUpgradePort(),
      isCurrent: () => currentAccount.current === accountKey,
    };
    if (computerId === null) return session;
    const projects = (): PersonalOrganizationUpgradePort => {
      const latest = latestComputer.current;
      if (latest === null || latest.computerId !== computerId)
        throw new Error(COMPUTER_UNAVAILABLE);
      return personalOrganizationUpgradePortFromClient(latest.client);
    };
    return {
      ...session,
      canBringProjects: true,
      // Client-side only: the store compares it with a saved run so a run
      // resumes only on the computer it started on. It is never sent.
      desktopSessionId: computerId,
      listProjects: async () => projects().listProjects(),
      // Only this computer's list refusal: an older build lacks the channel.
      isHostOutdated: isRemoteChannelUnavailable,
      convert: async (request) => projects().convert(request),
      status: async (operationId, acknowledgeTerminal) =>
        projects().status(operationId, acknowledgeTerminal),
    };
  }, [accountKey, computerId]);
}
