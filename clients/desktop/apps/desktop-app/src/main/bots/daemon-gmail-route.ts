import type { GmailTriggerStatus } from '@canopy/protocol/bots/gmail-trigger-status';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  BOT_GMAIL_GRANT,
  type BotGmailCommand,
  type BotGmailResult,
} from '@canopy/protocol/canopy-core';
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
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';

import { getDataDir, isSameDataRoot } from '../lib/paths';

export const DAEMON_GMAIL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
const CHECK = 'core.bots.gmail.check';
const STATUS = 'core.bots.gmail.status';
let sessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | undefined;

function route(): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  sessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [CHECK, STATUS],
    grants: [BOT_GMAIL_GRANT],
    clientInstanceId: 'electron-main:bots-gmail',
    rpcTimeoutMs: 1800000,
    selected: () => {
      const os = resolveReadRoutePlatform();
      return os !== null && DAEMON_GMAIL_PLATFORMS[os];
    },
    unavailable: () =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Gmail status unavailable.',
        retry: { kind: 'never' },
      }),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Gmail status unavailable.',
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
  });

  return sessions;
}
export function readStatus(): Promise<GmailTriggerStatus> {
  return route().run(STATUS, (client, options) =>
    client.query(STATUS, {}, options),
  );
}
export function advanceCheck(
  command: BotGmailCommand,
): Promise<BotGmailResult> {
  return route().run(CHECK, (client, options) =>
    client.instruction(CHECK, { command }, options),
  );
}
