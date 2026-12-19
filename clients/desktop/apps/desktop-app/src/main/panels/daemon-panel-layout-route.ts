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
const OP_WORKTREE_GET = 'core.panelLayout.worktree.get' as const;
const OP_WORKTREE_SAVE = 'core.panelLayout.worktree.save' as const;
const OP_WORKTREE_DELETE = 'core.panelLayout.worktree.delete' as const;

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

class WorktreeLayoutSaveCancelled extends Error {}

function cancelledSaveError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message:
      'Panel layout save was cancelled because the worktree is being removed.',
    retry: { kind: 'never' },
  });
}

function shutdownQuiescedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.panelLayout.daemonUnavailable',
    message: 'Panel layout saves are closed during shutdown.',
    retry: { kind: 'never' },
  });
}

// Created on first use, so importing the route opens nothing. Health reports
// panel layouts under the worktree settings consumer.
let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [OP_DEFAULT_GET, OP_MODE_GET, OP_WORKTREE_GET],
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
const worktreeLayoutQueues = new Map<string, Promise<void>>();
const worktreeLayoutCancelGeneration = new Map<string, number>();
const pendingDaemonSaves = new Set<Promise<unknown>>();
let savesQuiesced = false;

function assertSaveAdmissionOpen(): void {
  if (savesQuiesced) {
    throw shutdownQuiescedError();
  }
}

function trackDaemonSave<T>(pending: Promise<T>): Promise<T> {
  pendingDaemonSaves.add(pending);
  const forget = (): void => {
    pendingDaemonSaves.delete(pending);
  };
  void pending.then(forget, forget);
  return pending;
}

/**
 * Quiesces new panel-layout save admission (during shutdown drain) and waits
 * for all accepted daemon saves in flight or queued to reach daemon
 * acknowledgement or their own per-RPC deadline before main disposes daemon
 * sessions. An explicit `timeoutMs` bounds the wait without permanently
 * quiescing admission (used by tests).
 */
export async function settleDaemonPanelLayoutSaves(
  timeoutMs?: number,
): Promise<void> {
  if (timeoutMs === undefined) {
    savesQuiesced = true;
    while (pendingDaemonSaves.size > 0) {
      await Promise.allSettled([...pendingDaemonSaves]);
    }
    return;
  }
  if (pendingDaemonSaves.size === 0) return;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (pendingDaemonSaves.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remaining);
    });
    try {
      const outcome = await Promise.race([
        Promise.allSettled([...pendingDaemonSaves]).then(
          () => 'settled' as const,
        ),
        timeout,
      ]);
      if (outcome === 'timeout') return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function worktreeLayoutKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}/${worktreeId}`;
}

async function withWorktreeLayoutQueue<T>(
  workspaceId: string,
  worktreeId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = worktreeLayoutKey(workspaceId, worktreeId);
  const previous = worktreeLayoutQueues.get(key) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  worktreeLayoutQueues.set(key, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (worktreeLayoutQueues.get(key) === queued) {
      worktreeLayoutQueues.delete(key);
    }
  }
}

/**
 * Cancels any pre-RPC worktree layout saves still waiting in the route queue
 * for a worktree whose data directory is about to be removed.
 */
export function cancelPendingWorktreePanelLayoutWrites(
  workspaceId: string,
  worktreeId: string,
): void {
  const key = worktreeLayoutKey(workspaceId, worktreeId);
  worktreeLayoutCancelGeneration.set(
    key,
    (worktreeLayoutCancelGeneration.get(key) ?? 0) + 1,
  );
}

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
  assertSaveAdmissionOpen();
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
  await trackDaemonSave(
    withDefaultSurfaceQueue(surface, async () => {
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
    }),
  );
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
  assertSaveAdmissionOpen();
  return (
    await trackDaemonSave(
      sessions().run(OP_MODE_INITIALIZE, (session, options) =>
        session.instruction(
          OP_MODE_INITIALIZE,
          { workspaceId, worktreeId, mode },
          options,
        ),
      ),
    )
  ).mode;
}

export async function saveWorktreeModeInDaemon(
  workspaceId: string,
  worktreeId: string,
  mode: WorkspaceLayoutMode,
): Promise<void> {
  assertSaveAdmissionOpen();
  await trackDaemonSave(
    sessions().run(OP_MODE_SAVE, (session, options) =>
      session.instruction(
        OP_MODE_SAVE,
        { workspaceId, worktreeId, mode },
        options,
      ),
    ),
  );
}

export interface DaemonWorktreePanelLayoutRead {
  readonly layout: unknown;
  readonly fileState?: 'absent' | 'present' | 'corrupt';
}

export async function loadWorktreePanelLayoutWithStateInDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<DaemonWorktreePanelLayoutRead> {
  return withWorktreeLayoutQueue(workspaceId, worktreeId, async () => {
    const result = await sessions().run(OP_WORKTREE_GET, (session, options) =>
      session.query(OP_WORKTREE_GET, { workspaceId, worktreeId }, options),
    );
    return {
      layout: result.layout,
      ...(result.fileState !== undefined
        ? { fileState: result.fileState }
        : {}),
    };
  });
}

export async function loadWorktreePanelLayoutInDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<unknown> {
  return (
    await loadWorktreePanelLayoutWithStateInDaemon(workspaceId, worktreeId)
  ).layout;
}

export async function saveWorktreePanelLayoutInDaemon(
  workspaceId: string,
  worktreeId: string,
  layout: SerializablePanelLayoutFile,
  hasUserChanges = true,
): Promise<{ readonly saved: true }> {
  assertSaveAdmissionOpen();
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
  const key = worktreeLayoutKey(workspaceId, worktreeId);
  const cancelGen = worktreeLayoutCancelGeneration.get(key) ?? 0;
  return trackDaemonSave(
    withWorktreeLayoutQueue(workspaceId, worktreeId, async () => {
      if ((worktreeLayoutCancelGeneration.get(key) ?? 0) !== cancelGen) {
        throw cancelledSaveError();
      }
      let result: { readonly saved: boolean };
      try {
        result = await sessions().run(OP_WORKTREE_SAVE, (session, options) => {
          if ((worktreeLayoutCancelGeneration.get(key) ?? 0) !== cancelGen) {
            // Throw a route-local sentinel so the shared daemon connection
            // wrapper does not rewrite a local cancellation to `unavailable`.
            throw new WorktreeLayoutSaveCancelled();
          }
          return session.instruction(
            OP_WORKTREE_SAVE,
            { workspaceId, worktreeId, layout: normalized, hasUserChanges },
            options,
          );
        });
      } catch (error) {
        if (error instanceof WorktreeLayoutSaveCancelled) {
          throw cancelledSaveError();
        }
        throw error;
      }
      if (!result.saved) {
        throw invalidLayoutError(
          'The background service rejected the panel layout.',
        );
      }
      return { saved: true as const };
    }),
  );
}

export async function deleteWorktreePanelLayoutInDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  await withWorktreeLayoutQueue(workspaceId, worktreeId, async () => {
    await sessions().run(OP_WORKTREE_DELETE, (session, options) =>
      session.instruction(
        OP_WORKTREE_DELETE,
        { workspaceId, worktreeId },
        options,
      ),
    );
  });
}

/**
 * Daemon-owned cleanup unlink of a deleted worktree's `panel-layout.json`
 * under an active `dataCleanup` fence hold and captured `storageKey`.
 */
export async function cleanupWorktreePanelLayoutInDaemon(
  workspaceId: string,
  worktreeId: string,
  cleanupStorageKey: string,
): Promise<void> {
  await withWorktreeLayoutQueue(workspaceId, worktreeId, async () => {
    await sessions().run(OP_WORKTREE_DELETE, (session, options) =>
      session.instruction(
        OP_WORKTREE_DELETE,
        { workspaceId, worktreeId, cleanupStorageKey },
        options,
      ),
    );
  });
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
  worktreeLayoutQueues.clear();
  worktreeLayoutCancelGeneration.clear();
  pendingDaemonSaves.clear();
  savesQuiesced = false;
  sessions().resetForTests();
}
