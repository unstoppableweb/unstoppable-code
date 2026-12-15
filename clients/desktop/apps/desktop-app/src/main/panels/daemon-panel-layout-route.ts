import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  PanelLayoutSurface,
  WorkspaceLayoutMode,
} from '@canopy/desktop-shared/types';
import {
  CORE_PANEL_LAYOUT_GRANTS,
  isWithinPanelLayoutTreeBounds,
  normalizePanelLayoutForWire,
} from '@canopy/protocol/canopy-core';
import {
  migratePanelLayout,
  type SerializablePanelLayoutFile,
} from '@canopy/protocol/panels';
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
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's daemon route for default panel layout templates and
 * per-worktree layout mode persistence (CAN-9905). core-daemon owns the
 * stores (`@canopy/core-runtime/node/panels/daemon-panel-layout`); this route
 * only forwards `core.panelLayout.*` on main's shared session.
 *
 * Selected on macOS, Linux, and Windows (`win32: true`). Fails closed with
 * `unavailable` (or `capability_unavailable` when the daemon does not offer the
 * operation) with zero in-process fallback so core-daemon remains the sole
 * desktop writer.
 */
export const DAEMON_PANEL_LAYOUT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_DEFAULT_GET = 'core.panelLayout.default.get' as const;
const OP_DEFAULT_SAVE = 'core.panelLayout.default.save' as const;
const OP_MODE_GET = 'core.panelLayout.mode.get' as const;
const OP_MODE_INITIALIZE = 'core.panelLayout.mode.initialize' as const;
const OP_MODE_SAVE = 'core.panelLayout.mode.save' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPanelLayout(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_PANEL_LAYOUT_PLATFORMS[platform] === true;
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.panelLayout.daemonUnavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function notOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service does not support panel layout storage.",
    retry: { kind: 'never' },
  });
}

function invalidLayoutError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.panelLayout.invalidLayout',
    message,
    retry: { kind: 'never' },
  });
}

// Created on first use, so importing the route opens nothing. Health reports
// panel layouts under the worktree settings consumer.
let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [OP_DEFAULT_GET, OP_MODE_GET],
    clientInstanceId: 'electron-main:panel-layout',
    grants: [CORE_PANEL_LAYOUT_GRANTS.read, CORE_PANEL_LAYOUT_GRANTS.write],
    selected: selectDaemonPanelLayout,
    unavailable: unavailableError,
    notOffered: notOfferedError,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('worktree_settings', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('worktree_settings', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));

/** Monotonic generation incremented on each late owner-credential adoption or lease recovery. */
export function getDaemonPanelLayoutOwnerAdoptedGeneration(): number {
  return sessions().ownerAdoptedGeneration();
}

/**
 * Subscribe to panel-layout recovery notifications: late owner-credential
 * adoption, late-settling offered sessions, or same-connection lease
 * reacquisition on a session advertising panel-layout operations.
 */
export function onDaemonPanelLayoutOwnerAdopted(
  listener: () => void,
): () => void {
  return sessions().onOwnerAdopted(listener);
}

const defaultSurfaceQueues = new Map<PanelLayoutSurface, Promise<void>>();

async function withDefaultSurfaceQueue<T>(
  surface: PanelLayoutSurface,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = defaultSurfaceQueues.get(surface) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  defaultSurfaceQueues.set(surface, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (defaultSurfaceQueues.get(surface) === queued) {
      defaultSurfaceQueues.delete(surface);
    }
  }
}

export async function loadDefaultPanelLayoutInDaemon(
  surface: PanelLayoutSurface,
): Promise<SerializablePanelLayoutFile | null> {
  // Share the per-surface queue with saves so a load cannot overtake an
  // earlier save while that save is awaiting data-root or session checks.
  return withDefaultSurfaceQueue(surface, async () => {
    const result = await sessions().run(OP_DEFAULT_GET, (session, options) =>
      session.query(OP_DEFAULT_GET, { surface }, options),
    );
    return result.layout;
  });
}

export async function saveDefaultPanelLayoutInDaemon(
  surface: PanelLayoutSurface,
  layout: SerializablePanelLayoutFile,
): Promise<void> {
  if (!isWithinPanelLayoutTreeBounds(layout)) {
    throw invalidLayoutError(
      'Panel layout exceeds maximum nesting depth or node limit.',
    );
  }
  const validated = migratePanelLayout(layout);
  if (validated === null) {
    throw invalidLayoutError('Invalid panel layout.');
  }
  const normalized = normalizePanelLayoutForWire(validated);
  // Queue per surface before async data-root and session checks so concurrent
  // saves and loads reach core-daemon in strict arrival order.
  await withDefaultSurfaceQueue(surface, async () => {
    const result = await sessions().run(OP_DEFAULT_SAVE, (session, options) =>
      session.instruction(
        OP_DEFAULT_SAVE,
        { surface, layout: normalized },
        options,
      ),
    );
    if (!result.saved) {
      throw invalidLayoutError(
        'The background service rejected the panel layout.',
      );
    }
  });
}

export async function loadWorktreeModeInDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<WorkspaceLayoutMode | null> {
  return (
    await sessions().run(OP_MODE_GET, (session, options) =>
      session.query(OP_MODE_GET, { workspaceId, worktreeId }, options),
    )
  ).mode;
}

export async function initializeWorktreeModeInDaemon(
  workspaceId: string,
  worktreeId: string,
  mode: WorkspaceLayoutMode,
): Promise<WorkspaceLayoutMode> {
  return (
    await sessions().run(OP_MODE_INITIALIZE, (session, options) =>
      session.instruction(
        OP_MODE_INITIALIZE,
        { workspaceId, worktreeId, mode },
        options,
      ),
    )
  ).mode;
}

export async function saveWorktreeModeInDaemon(
  workspaceId: string,
  worktreeId: string,
  mode: WorkspaceLayoutMode,
): Promise<void> {
  await sessions().run(OP_MODE_SAVE, (session, options) =>
    session.instruction(
      OP_MODE_SAVE,
      { workspaceId, worktreeId, mode },
      options,
    ),
  );
}

/** Tests only: override the bounded wait for owner credential handover. */
export function setDaemonPanelLayoutHandoverBoundMsForTests(ms: number): void {
  sessions().setHandoverBoundMsForTests(ms);
}

/** Tests only: override the per-RPC deadline for panel layout daemon calls. */
export function setDaemonPanelLayoutRpcTimeoutMsForTests(ms: number): void {
  sessions().setRpcTimeoutMsForTests(ms);
}

/** Tests only: abort and reset the shared main-process panel layout session. */
export function resetDaemonPanelLayoutSessionForTests(): void {
  defaultSurfaceQueues.clear();
  sessions().resetForTests();
}
