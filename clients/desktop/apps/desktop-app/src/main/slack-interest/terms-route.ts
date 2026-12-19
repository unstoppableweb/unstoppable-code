// ---------------------------------------------------------------------------
// Electron main's client for `core.slack.interestTerms.*` (CAN-9910):
// lists an agent's Slack interest terms, removes a listed term through
// core-daemon's single block-list writer and profile sync, and reads the
// current terms snapshot for Slack relevance triage.
//
// - Served by core-daemon on every platform (darwin, linux, win32) to the
//   launching desktop's leased proven peer only.
// - No in-process fallback. While the daemon can't answer, `list` answers
//   `unreadable`, `remove` answers `refused`, and `current` answers
//   `{ listening: false, terms: null }`.
// ---------------------------------------------------------------------------

import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_SLACK_INTEREST_TERMS_GRANTS,
  type CoreSlackInterestTermsCurrentResult,
} from '@canopy/protocol/canopy-core';
import type {
  SlackInterestAgent,
  SlackInterestTermRemoveReply,
  SlackInterestTermsListReply,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/** The daemon serves Slack interest terms and profile sync on every platform. */
export const DAEMON_SLACK_INTEREST_TERMS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const LIST = 'core.slack.interestTerms.list' as const;
const REMOVE = 'core.slack.interestTerms.remove' as const;
const CURRENT = 'core.slack.interestTerms.current' as const;

function selected(): boolean {
  try {
    return (
      DAEMON_SLACK_INTEREST_TERMS_PLATFORMS[hostPlatformOperatingSystem()] ===
      true
    );
  } catch {
    return false;
  }
}

let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [LIST, REMOVE, CURRENT],
    clientInstanceId: 'electron-main:slack-interest-terms',
    grants: [
      CORE_SLACK_INTEREST_TERMS_GRANTS.read,
      CORE_SLACK_INTEREST_TERMS_GRANTS.write,
    ],
    selected,
    unavailable: () =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Slack interest terms are unavailable.',
        retry: { kind: 'same_request' },
      }),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "The app's background service does not serve Slack interest terms.",
        retry: { kind: 'never' },
      }),
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('bots', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('bots', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));

export async function listSlackInterestTermsOnDaemon(
  agent: SlackInterestAgent,
): Promise<SlackInterestTermsListReply> {
  try {
    return await sessions().run(LIST, (session, options) =>
      session.query(LIST, { agent }, options),
    );
  } catch {
    logMainProcessWarn('Slack interest terms list unavailable');
    return { state: 'unreadable' };
  }
}

export async function removeSlackInterestTermOnDaemon(
  agent: SlackInterestAgent,
  text: string,
): Promise<SlackInterestTermRemoveReply> {
  try {
    return await sessions().run(REMOVE, (session, options) =>
      session.instruction(REMOVE, { agent, text }, options),
    );
  } catch {
    logMainProcessWarn('Slack interest term removal unavailable');
    return { outcome: 'refused' };
  }
}

export async function readCurrentSlackInterestTermsOnDaemon(): Promise<CoreSlackInterestTermsCurrentResult> {
  try {
    return await sessions().run(CURRENT, (session, options) =>
      session.query(CURRENT, {}, options),
    );
  } catch {
    logMainProcessWarn('Slack interest terms current snapshot unavailable');
    return { listening: false, terms: null };
  }
}
