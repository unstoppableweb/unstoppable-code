import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WORKER_TERMINAL_GRANTS,
  type WorkerTerminalProfile,
  type WorkerTerminalProfileListResult,
} from '@canopy/protocol/canopy-core';
import type { TerminalShellProfile } from '@canopy/protocol/terminal';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's daemon route for `terminal:list-profiles` (CAN-9905).
 *
 * core-daemon serves `worker.terminal.profile.list` on macOS, Linux, and
 * Windows (`win32: true`) independently of PTY hosting. This route sends the
 * query on main's shared session and fails closed with `unavailable` or
 * `capability_unavailable` with zero in-process fallback.
 */
export const DAEMON_TERMINAL_PROFILE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_LIST_PROFILES = 'worker.terminal.profile.list' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonTerminalProfiles(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_TERMINAL_PROFILE_PLATFORMS[platform] === true
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function notOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service does not support listing terminal profiles.",
    retry: { kind: 'never' },
  });
}

function fromWireProfile(profile: WorkerTerminalProfile): TerminalShellProfile {
  return {
    id: profile.profileId,
    label: profile.label,
    isDefault: profile.isDefault,
  };
}

export type DaemonTerminalProfileClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_LIST_PROFILES,
    params: { readonly scope: Record<string, never> },
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<WorkerTerminalProfileListResult>;
};

export interface DaemonTerminalProfileRoute {
  listProfiles(): Promise<TerminalShellProfile[]>;
  resetForTests(): void;
}

export function createDaemonTerminalProfileRoute<
  C extends DaemonTerminalProfileClient,
>(options: ElectronDaemonRouteSessionOptions<C>): DaemonTerminalProfileRoute {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    async listProfiles(): Promise<TerminalShellProfile[]> {
      const result = await sessions().run(
        OP_LIST_PROFILES,
        (session, callOptions) =>
          session.query(OP_LIST_PROFILES, { scope: {} }, callOptions),
      );
      return result.profiles.map(fromWireProfile);
    },
    resetForTests(): void {
      routeSessions?.resetForTests();
      routeSessions = null;
    },
  };
}

function createDefaultDaemonTerminalProfileRouteOptions(): ElectronDaemonRouteSessionOptions<ElectronDaemonClient> {
  return {
    operations: [OP_LIST_PROFILES],
    clientInstanceId: 'electron-main:terminal-profiles',
    grants: [WORKER_TERMINAL_GRANTS.read],
    selected: () => selectDaemonTerminalProfiles(),
    unavailable: unavailableError,
    notOffered: notOfferedError,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('terminals', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('terminals', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  };
}

const defaultRoute = createDaemonTerminalProfileRoute(
  createDefaultDaemonTerminalProfileRouteOptions(),
);

export async function listDaemonTerminalProfiles(): Promise<
  TerminalShellProfile[]
> {
  return defaultRoute.listProfiles();
}
