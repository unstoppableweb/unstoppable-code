import { create } from 'zustand';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import type { WorkspaceLayoutMode } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { webCorePanelLayouts } from '@/lib/panels/panel-layout-storage';
import {
  dropWorktreeLayoutReadAhead,
  worktreeModeReadAhead,
} from '@/lib/panels/layout-read-ahead';
import {
  setPanelLayoutFixedTopology,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { whenExperimentalFeaturesHydrated } from '@/stores/experimentalFeaturesStore';

export type WorkspaceLayoutModeStatus =
  | 'unloaded'
  | 'loading'
  | 'ready'
  | 'error';
export interface WorkspaceLayoutModeEntry {
  mode: WorkspaceLayoutMode;
  status: WorkspaceLayoutModeStatus;
  error?: string;
  nonRetryable?: boolean;
  requestId: number;
  /** True while reloading a previously errored entry before committing mode. */
  recovering?: boolean;
}
interface WorkspaceLayoutModeState {
  entries: Record<string, WorkspaceLayoutModeEntry>;
  /**
   * The mode each worktree last loaded or saved here. It outlives the
   * worktree's entry, which is dropped whenever its panel grid leaves the
   * screen, so coming back to the worktree shows its grid at once.
   */
  lastKnownModes: Record<string, WorkspaceLayoutMode>;
  load(worktreeKey: string): Promise<WorkspaceLayoutMode>;
  /** Persists a mode change as the worktree's own mode. */
  save(worktreeKey: string, mode: WorkspaceLayoutMode): Promise<void>;
  dispose(worktreeKey: string): void;
}

let failNextSaveForE2e = false;

// One counter for every worktree: an entry dropped and created again never
// reuses the id of a read that is still out.
let lastRequestId = 0;

// Background-service recovery tracking: retries mounted local entries stuck in
// `status === 'error'` once the local daemon returns to `state === 'ok'`,
// deferring while an explicit `save()` is in flight so a stale read can never
// supersede an active user save.
let backgroundServiceOkGeneration = 0;
let stopBackgroundServiceStatusListener: (() => void) | null = null;
const inFlightSaves = new Map<string, number>();
const latestSaveRequestIds = new Map<string, number>();
interface SettledLatestSaveOutcome {
  readonly requestId: number;
  readonly succeeded: boolean;
  readonly uncertainLocal: boolean;
  readonly okGenAtStart: number;
}
const settledLatestSaveOutcomes = new Map<string, SettledLatestSaveOutcome>();
const supersededSucceededSaveKeys = new Set<string>();
const deferredRecoveryKeys = new Set<string>();
const deferredReadsAfterSave = new Set<string>();
// Keys whose last local save failed with an unknown outcome (for example, the
// daemon committed the mode change and its response was lost). Tracked so
// background-service recovery and subsequent loads re-read the committed mode
// instead of staying pinned to the pre-save `ready` value.
const uncertainSaveOutcomeKeys = new Set<string>();
// Bounded retry schedule for transient local mode-read errors (for example, an
// atomic registry replacement causing a retryable daemon read failure while the
// daemon connection itself stays healthy so no status-change event fires).
const TRANSIENT_MODE_READ_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;
const transientReadRetryTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
const transientReadRetryAttempts = new Map<string, number>();

function clearTransientReadRetry(
  worktreeKey: string,
  resetAttempts: boolean,
): void {
  const timer = transientReadRetryTimers.get(worktreeKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    transientReadRetryTimers.delete(worktreeKey);
  }
  if (resetAttempts) {
    transientReadRetryAttempts.delete(worktreeKey);
  }
}

function scheduleTransientReadRetry(
  worktreeKey: string,
  failedRequestId: number,
): void {
  if (!isLocalBackgroundServiceKey(worktreeKey)) return;
  clearTransientReadRetry(worktreeKey, false);
  const attempt = transientReadRetryAttempts.get(worktreeKey) ?? 0;
  if (attempt >= TRANSIENT_MODE_READ_RETRY_DELAYS_MS.length) {
    return;
  }
  transientReadRetryAttempts.set(worktreeKey, attempt + 1);
  const delayMs = TRANSIENT_MODE_READ_RETRY_DELAYS_MS[attempt];
  const timer = setTimeout(() => {
    if (transientReadRetryTimers.get(worktreeKey) === timer) {
      transientReadRetryTimers.delete(worktreeKey);
    }
    if ((inFlightSaves.get(worktreeKey) ?? 0) > 0) {
      deferredRecoveryKeys.add(worktreeKey);
      return;
    }
    const state = useWorkspaceLayoutModeStore.getState();
    const entry = state.entries[worktreeKey];
    if (
      entry?.status === 'error' &&
      entry.nonRetryable !== true &&
      entry.requestId === failedRequestId
    ) {
      void state.load(worktreeKey);
    }
  }, delayMs);
  transientReadRetryTimers.set(worktreeKey, timer);
}

function scheduleUncertainSaveReadback(
  worktreeKey: string,
  expectedRequestId: number,
): void {
  if (!isLocalBackgroundServiceKey(worktreeKey)) return;
  clearTransientReadRetry(worktreeKey, false);
  const attempt = transientReadRetryAttempts.get(worktreeKey) ?? 0;
  if (attempt >= TRANSIENT_MODE_READ_RETRY_DELAYS_MS.length) {
    return;
  }
  transientReadRetryAttempts.set(worktreeKey, attempt + 1);
  const delayMs = TRANSIENT_MODE_READ_RETRY_DELAYS_MS[attempt];
  const timer = setTimeout(() => {
    if (transientReadRetryTimers.get(worktreeKey) === timer) {
      transientReadRetryTimers.delete(worktreeKey);
    }
    if ((inFlightSaves.get(worktreeKey) ?? 0) > 0) {
      deferredReadsAfterSave.add(worktreeKey);
      return;
    }
    const state = useWorkspaceLayoutModeStore.getState();
    const entry = state.entries[worktreeKey];
    if (
      entry !== undefined &&
      entry.requestId === expectedRequestId &&
      uncertainSaveOutcomeKeys.has(worktreeKey)
    ) {
      schedulePostSaveRefresh(worktreeKey);
    }
  }, delayMs);
  transientReadRetryTimers.set(worktreeKey, timer);
}

function schedulePostSaveRefresh(worktreeKey: string): void {
  const state = useWorkspaceLayoutModeStore.getState();
  const current = state.entries[worktreeKey];
  if (current === undefined) return;
  useWorkspaceLayoutModeStore.setState((prev) => {
    const entry = prev.entries[worktreeKey];
    if (entry === undefined) return prev;
    return {
      entries: {
        ...prev.entries,
        [worktreeKey]: {
          mode: entry.mode,
          status: 'loading',
          recovering: true,
          requestId: entry.requestId,
        },
      },
    };
  });
  void useWorkspaceLayoutModeStore.getState().load(worktreeKey);
}

function isLocalBackgroundServiceKey(worktreeKey: string): boolean {
  const { projectId } = splitKey(worktreeKey);
  return !isWebCoreScope(projectId) && !isPairedComputerId(projectId);
}

function isNonRetryableModeLoadError(error: unknown): boolean {
  if (
    typeof window !== 'undefined' &&
    typeof window.appErrors?.resolveOperationFailure === 'function'
  ) {
    const failure = resolveIpcOperationFailure(error);
    return !(
      failure !== undefined &&
      failure.retry.kind !== 'never' &&
      (failure.status === 'unavailable' ||
        failure.status === 'deadline_exceeded')
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('does not support panel layout storage');
}

function scheduleRecoveryLoad(worktreeKey: string): void {
  if (!isLocalBackgroundServiceKey(worktreeKey)) return;
  clearTransientReadRetry(worktreeKey, true);
  if ((inFlightSaves.get(worktreeKey) ?? 0) > 0) {
    deferredRecoveryKeys.add(worktreeKey);
    return;
  }
  const state = useWorkspaceLayoutModeStore.getState();
  const entry = state.entries[worktreeKey];
  if (entry?.status === 'error' && entry.nonRetryable !== true) {
    void state.load(worktreeKey);
  }
}

function ensureBackgroundServiceRecoveryListener(): void {
  if (stopBackgroundServiceStatusListener !== null) return;
  if (
    typeof window === 'undefined' ||
    typeof window.api?.backgroundService?.onStatusChanged !== 'function'
  ) {
    return;
  }
  stopBackgroundServiceStatusListener =
    window.api.backgroundService.onStatusChanged((status) => {
      if (status.state !== 'ok') return;
      backgroundServiceOkGeneration += 1;
      const state = useWorkspaceLayoutModeStore.getState();
      for (const [worktreeKey, entry] of Object.entries(state.entries)) {
        if (entry.status === 'error') {
          scheduleRecoveryLoad(worktreeKey);
        } else if (uncertainSaveOutcomeKeys.has(worktreeKey)) {
          if ((inFlightSaves.get(worktreeKey) ?? 0) > 0) {
            deferredReadsAfterSave.add(worktreeKey);
          } else {
            schedulePostSaveRefresh(worktreeKey);
          }
        }
      }
    });
}

/**
 * Whether a worktree can be shown in the mode it had on its last visit while
 * the saved mode is read again. Only a worktree whose layout is still in
 * memory qualifies: its mode can only have changed through `save`, which
 * updates the remembered mode. One whose layout was dropped (deleted, reset,
 * a shared copy reopened) hydrates from disk, and must know the saved mode
 * before it does.
 */
function canShowRememberedMode(worktreeKey: string): boolean {
  return usePanelLayoutStore.getState().layouts[worktreeKey] !== undefined;
}

export function failNextWorkspaceLayoutModeSaveForE2e(): void {
  if (__CANOPY_E2E__) failNextSaveForE2e = true;
}

function splitKey(worktreeKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = worktreeKey.indexOf('/');
  return {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
}

// A code worktree or Bot keeps its saved grid, including previously folded panes.
// Its tab strip can now arrange that grid directly without a mode switch.
function layoutPolicy(worktreeKey: string, mode: unknown): WorkspaceLayoutMode {
  const { projectId } = splitKey(worktreeKey);
  if (isBotProjectId(projectId)) return 'advanced';
  if (
    !isCoworkChatTarget(projectId) &&
    !isPairedComputerId(projectId) &&
    !isWebCoreScope(projectId)
  )
    return 'advanced';
  return mode === 'minimal' ? 'minimal' : 'advanced';
}

/** Reads the worktree's own saved mode; a missing file means Advanced. */
export async function loadOwnWorktreeLayoutMode(
  worktreeKey: string,
): Promise<WorkspaceLayoutMode> {
  const scope = splitKey(worktreeKey);
  const response =
    isWebCoreScope(scope.projectId) || isPairedComputerId(scope.projectId)
      ? webCorePanelLayouts.loadMode(scope)
      : await window.api.panelLayout.loadWorktreeMode(scope);
  return layoutPolicy(worktreeKey, response.mode);
}

async function saveOwnWorktreeLayoutMode(
  worktreeKey: string,
  mode: WorkspaceLayoutMode,
): Promise<void> {
  const { projectId, worktreeId } = splitKey(worktreeKey);
  const request = { projectId, worktreeId, mode };
  // A mode read ahead before this save no longer says what is saved. Dropped
  // again once the save lands, for a read that went out while it was under
  // way.
  dropWorktreeLayoutReadAhead(worktreeKey);
  try {
    if (isWebCoreScope(projectId) || isPairedComputerId(projectId))
      webCorePanelLayouts.saveMode(request);
    else await window.api.panelLayout.saveWorktreeMode(request);
  } finally {
    dropWorktreeLayoutReadAhead(worktreeKey);
  }
  useStandaloneChatStore
    .getState()
    .markWorkEntryCustomized(projectId, worktreeId);
}

export const useWorkspaceLayoutModeStore = create<WorkspaceLayoutModeState>(
  (set, get) => ({
    entries: {},
    lastKnownModes: {},
    load: async (worktreeKey): Promise<WorkspaceLayoutMode> => {
      const existing = get().entries[worktreeKey];
      const hasUncertainSave = uncertainSaveOutcomeKeys.has(worktreeKey);
      if (existing?.status === 'ready' && !hasUncertainSave) {
        return existing.mode;
      }
      lastRequestId += 1;
      const requestId = lastRequestId;
      const recoveringFromError =
        existing?.status === 'error' ||
        existing?.recovering === true ||
        hasUncertainSave;
      clearTransientReadRetry(worktreeKey, !recoveringFromError);
      const layoutInMemory = canShowRememberedMode(worktreeKey);
      const remembered = get().lastKnownModes[worktreeKey];
      const shownFromMemory =
        !recoveringFromError && remembered !== undefined && layoutInMemory;
      if (shownFromMemory) {
        // A worktree the user comes back to: its grid shows in the mode it
        // had, without waiting on the read below. Waiting cost every switch
        // a frame with the grid taken down and a round trip to main before
        // it was built again.
        setPanelLayoutFixedTopology(worktreeKey, remembered === 'minimal');
      }
      if (recoveringFromError) {
        dropWorktreeLayoutReadAhead(worktreeKey);
      }
      // A first visit whose row the user pointed at or pressed: the saved
      // mode was read then, and is used while it is still current (see
      // `layout-read-ahead.ts`). The entry is ready before this returns, so
      // the grid's host never renders a wait for it. Skip read-ahead when
      // recovering from an error or when a layout is already in memory with
      // no trusted remembered mode, so mounted Minimal repair always runs.
      const readAhead =
        shownFromMemory || recoveringFromError || layoutInMemory
          ? undefined
          : worktreeModeReadAhead(worktreeKey);
      if (readAhead !== undefined) {
        const mode: WorkspaceLayoutMode = layoutPolicy(
          worktreeKey,
          readAhead.mode,
        );
        setPanelLayoutFixedTopology(worktreeKey, mode === 'minimal');
        set((state) => ({
          entries: {
            ...state.entries,
            [worktreeKey]: { mode, status: 'ready', requestId },
          },
          lastKnownModes: { ...state.lastKnownModes, [worktreeKey]: mode },
        }));
        return mode;
      }
      set((state) => ({
        entries: {
          ...state.entries,
          [worktreeKey]: shownFromMemory
            ? { mode: remembered, status: 'ready', requestId }
            : recoveringFromError
              ? {
                  mode: existing?.mode ?? 'advanced',
                  status: 'loading',
                  recovering: true,
                  requestId,
                }
              : { mode: 'advanced', status: 'loading', requestId },
        },
      }));
      const read = (async (): Promise<WorkspaceLayoutMode> => {
        ensureBackgroundServiceRecoveryListener();
        const okGenAtStart = backgroundServiceOkGeneration;
        const canCommit = (): boolean =>
          get().entries[worktreeKey]?.requestId === requestId &&
          (inFlightSaves.get(worktreeKey) ?? 0) === 0;
        const noteDeferredReadIfSaveInFlight = (): void => {
          if (
            get().entries[worktreeKey]?.requestId === requestId &&
            (inFlightSaves.get(worktreeKey) ?? 0) > 0
          ) {
            deferredReadsAfterSave.add(worktreeKey);
          }
        };
        try {
          // Each worktree opens in its own saved mode. Early access never
          // picks one for it, but the Minimal layout repair reads the setting,
          // so it has to be known before the layout loads.
          await whenExperimentalFeaturesHydrated();
          const mode = await loadOwnWorktreeLayoutMode(worktreeKey);
          if (!canCommit()) {
            noteDeferredReadIfSaveInFlight();
            return get().entries[worktreeKey]?.mode ?? mode;
          }
          const current = get().entries[worktreeKey];
          const needsMountedMinimalRepair =
            mode === 'minimal' &&
            (recoveringFromError || current?.mode !== 'minimal') &&
            canShowRememberedMode(worktreeKey);
          if (needsMountedMinimalRepair) {
            const { prepareAndRepairMountedMinimalLayout } =
              await import('@/lib/panels/persistence-bridge');
            const repairOutcome = await prepareAndRepairMountedMinimalLayout(
              worktreeKey,
              canCommit,
            );
            if (repairOutcome === 'aborted') {
              noteDeferredReadIfSaveInFlight();
              return get().entries[worktreeKey]?.mode ?? mode;
            }
            if (repairOutcome === 'failed') {
              if (canCommit()) {
                setPanelLayoutFixedTopology(worktreeKey, false);
                set((state) => {
                  const lastKnownModes = { ...state.lastKnownModes };
                  delete lastKnownModes[worktreeKey];
                  return {
                    entries: {
                      ...state.entries,
                      [worktreeKey]: {
                        mode: 'advanced',
                        status: 'error',
                        requestId,
                        error: 'Failed to repair Minimal layout after recovery',
                      },
                    },
                    lastKnownModes,
                  };
                });
                if (isLocalBackgroundServiceKey(worktreeKey)) {
                  if (backgroundServiceOkGeneration !== okGenAtStart) {
                    scheduleRecoveryLoad(worktreeKey);
                  } else {
                    scheduleTransientReadRetry(worktreeKey, requestId);
                  }
                }
              } else {
                noteDeferredReadIfSaveInFlight();
              }
              return 'advanced';
            }
            if (repairOutcome === 'not-mounted') {
              if (!canCommit()) {
                noteDeferredReadIfSaveInFlight();
                return get().entries[worktreeKey]?.mode ?? mode;
              }
              setPanelLayoutFixedTopology(worktreeKey, true);
            }
          } else {
            setPanelLayoutFixedTopology(worktreeKey, mode === 'minimal');
          }
          const latest = get().entries[worktreeKey];
          if (canCommit() && latest !== undefined) {
            clearTransientReadRetry(worktreeKey, true);
            uncertainSaveOutcomeKeys.delete(worktreeKey);
            // A remembered mode the read confirms changes nothing: writing
            // it again would only wake every subscriber of this store.
            if (latest.status !== 'ready' || latest.mode !== mode) {
              set((state) => ({
                entries: {
                  ...state.entries,
                  [worktreeKey]: { mode, status: 'ready', requestId },
                },
                lastKnownModes: {
                  ...state.lastKnownModes,
                  [worktreeKey]: mode,
                },
              }));
            }
          } else {
            noteDeferredReadIfSaveInFlight();
          }
          return mode;
        } catch (error) {
          let fallbackMode: WorkspaceLayoutMode = 'advanced';
          if (canCommit()) {
            const nonRetryable = isNonRetryableModeLoadError(error);
            const retryableReadback =
              !nonRetryable && isLocalBackgroundServiceKey(worktreeKey);
            const retainedMode = retryableReadback
              ? get().lastKnownModes[worktreeKey]
              : undefined;
            fallbackMode = retainedMode ?? 'advanced';
            setPanelLayoutFixedTopology(
              worktreeKey,
              fallbackMode === 'minimal',
            );
            set((state) => {
              const lastKnownModes = { ...state.lastKnownModes };
              if (retainedMode === undefined) {
                delete lastKnownModes[worktreeKey];
              }
              return {
                entries: {
                  ...state.entries,
                  [worktreeKey]: {
                    mode: fallbackMode,
                    status: 'error',
                    requestId,
                    ...(nonRetryable ? { nonRetryable: true } : {}),
                    error:
                      error instanceof Error ? error.message : String(error),
                  },
                },
                lastKnownModes,
              };
            });
            if (retryableReadback) {
              if (backgroundServiceOkGeneration !== okGenAtStart) {
                scheduleRecoveryLoad(worktreeKey);
              } else {
                scheduleTransientReadRetry(worktreeKey, requestId);
              }
            } else {
              clearTransientReadRetry(worktreeKey, true);
            }
          } else {
            noteDeferredReadIfSaveInFlight();
          }
          return fallbackMode;
        }
      })();
      if (shownFromMemory) {
        // Callers get the shown mode at once, as they do for a loaded entry.
        // The read still runs: a saved mode that differs replaces it.
        void read;
        return remembered;
      }
      return read;
    },
    save: async (worktreeKey, mode): Promise<void> => {
      const existing = get().entries[worktreeKey];
      clearTransientReadRetry(worktreeKey, true);
      lastRequestId += 1;
      const requestId = lastRequestId;
      ensureBackgroundServiceRecoveryListener();
      const okGenAtSaveStart = backgroundServiceOkGeneration;
      inFlightSaves.set(worktreeKey, (inFlightSaves.get(worktreeKey) ?? 0) + 1);
      latestSaveRequestIds.set(worktreeKey, requestId);
      settledLatestSaveOutcomes.delete(worktreeKey);
      if (existing?.recovering === true) {
        deferredRecoveryKeys.add(worktreeKey);
      }
      let succeeded = false;
      let forcedE2eFailure = false;
      let nonRetryableSaveFailure = false;
      try {
        set((state) => ({
          entries: {
            ...state.entries,
            [worktreeKey]: {
              mode: existing?.mode ?? 'advanced',
              status:
                existing?.recovering === true
                  ? 'error'
                  : (existing?.status ?? 'loading'),
              requestId,
            },
          },
        }));
        if (__CANOPY_E2E__ && failNextSaveForE2e) {
          failNextSaveForE2e = false;
          forcedE2eFailure = true;
          throw new Error('E2E forced project layout mode save failure');
        }
        await saveOwnWorktreeLayoutMode(worktreeKey, mode);
        succeeded = true;
        deferredRecoveryKeys.delete(worktreeKey);
        uncertainSaveOutcomeKeys.delete(worktreeKey);
        if (latestSaveRequestIds.get(worktreeKey) !== requestId) {
          // Record that an older save committed while a newer save superseded
          // it, so if the newer save fails we reconcile against the daemon.
          supersededSucceededSaveKeys.add(worktreeKey);
          set((state) => ({
            lastKnownModes: { ...state.lastKnownModes, [worktreeKey]: mode },
          }));
          return;
        }
        const currentEntry = get().entries[worktreeKey];
        if (currentEntry?.requestId === requestId) {
          setPanelLayoutFixedTopology(worktreeKey, mode === 'minimal');
          set((state) => ({
            entries: {
              ...state.entries,
              [worktreeKey]: { mode, status: 'ready', requestId },
            },
            lastKnownModes: { ...state.lastKnownModes, [worktreeKey]: mode },
          }));
        } else {
          // Entry was unmounted or remounted while this save was in flight:
          // record the committed mode so subsequent visits see it, and if the
          // entry is mounted under a newer requestId, reconcile it once
          // inFlightSaves drains.
          set((state) => ({
            lastKnownModes: { ...state.lastKnownModes, [worktreeKey]: mode },
          }));
          if (currentEntry !== undefined) {
            deferredReadsAfterSave.add(worktreeKey);
          }
        }
      } catch (error) {
        nonRetryableSaveFailure = isNonRetryableModeLoadError(error);
        throw error;
      } finally {
        const remaining = (inFlightSaves.get(worktreeKey) ?? 1) - 1;
        const wasLatestSave =
          latestSaveRequestIds.get(worktreeKey) === requestId;
        const thisSaveUncertainLocal =
          !succeeded &&
          !forcedE2eFailure &&
          !nonRetryableSaveFailure &&
          isLocalBackgroundServiceKey(worktreeKey);
        if (wasLatestSave) {
          settledLatestSaveOutcomes.set(worktreeKey, {
            requestId,
            succeeded,
            uncertainLocal: thisSaveUncertainLocal,
            okGenAtStart: okGenAtSaveStart,
          });
        }
        if (remaining <= 0) {
          inFlightSaves.delete(worktreeKey);
          const latestOutcome = settledLatestSaveOutcomes.get(worktreeKey);
          settledLatestSaveOutcomes.delete(worktreeKey);
          latestSaveRequestIds.delete(worktreeKey);
          const hadSupersededSuccess =
            supersededSucceededSaveKeys.delete(worktreeKey);
          const latestSucceeded = latestOutcome
            ? latestOutcome.succeeded
            : succeeded;
          const isUncertainLocalSave = latestOutcome
            ? latestOutcome.uncertainLocal
            : thisSaveUncertainLocal;
          const latestOkGenAtStart = latestOutcome
            ? latestOutcome.okGenAtStart
            : okGenAtSaveStart;
          if (isUncertainLocalSave) {
            uncertainSaveOutcomeKeys.add(worktreeKey);
          }
          const needsPostSaveRefresh =
            deferredReadsAfterSave.delete(worktreeKey) ||
            (hadSupersededSuccess && !latestSucceeded);
          const needsRecovery =
            !latestSucceeded && deferredRecoveryKeys.delete(worktreeKey);
          const recoveredDuringFailedSave =
            isUncertainLocalSave &&
            backgroundServiceOkGeneration !== latestOkGenAtStart;
          if (needsPostSaveRefresh || recoveredDuringFailedSave) {
            const current = get().entries[worktreeKey];
            if (current !== undefined) {
              if (
                latestSucceeded &&
                wasLatestSave &&
                mode === 'advanced' &&
                !recoveredDuringFailedSave
              ) {
                lastRequestId += 1;
                const appliedRequestId = lastRequestId;
                setPanelLayoutFixedTopology(worktreeKey, false);
                set((state) => ({
                  entries: {
                    ...state.entries,
                    [worktreeKey]: {
                      mode: 'advanced',
                      status: 'ready',
                      requestId: appliedRequestId,
                    },
                  },
                  lastKnownModes: {
                    ...state.lastKnownModes,
                    [worktreeKey]: 'advanced',
                  },
                }));
              } else {
                schedulePostSaveRefresh(worktreeKey);
              }
            }
          } else if (needsRecovery) {
            scheduleRecoveryLoad(worktreeKey);
          } else if (isUncertainLocalSave) {
            const current = get().entries[worktreeKey];
            if (current !== undefined) {
              scheduleUncertainSaveReadback(worktreeKey, current.requestId);
            }
          }
        } else {
          inFlightSaves.set(worktreeKey, remaining);
        }
      }
    },
    dispose: (worktreeKey): void => {
      clearTransientReadRetry(worktreeKey, true);
      deferredRecoveryKeys.delete(worktreeKey);
      deferredReadsAfterSave.delete(worktreeKey);
      setPanelLayoutFixedTopology(worktreeKey, false);
      set((state) => {
        const entries = { ...state.entries };
        delete entries[worktreeKey];
        return { entries };
      });
    },
  }),
);

/**
 * The mode a worktree's panel grid renders in, or `null` while its first
 * read is out. A worktree shown before, whose layout is still in memory,
 * answers with the mode it had from its first render, before `load` runs.
 *
 * One selector on purpose: `load` then fills the entry with that same mode,
 * the answer does not change, and the grid it gates is not rendered twice.
 */
export function useShownWorkspaceLayoutMode(
  worktreeKey: string,
): WorkspaceLayoutMode | null {
  const layoutInMemory = usePanelLayoutStore(
    (state) => state.layouts[worktreeKey] !== undefined,
  );
  return useWorkspaceLayoutModeStore((state): WorkspaceLayoutMode | null => {
    const entry = state.entries[worktreeKey];
    if (
      entry?.status === 'ready' ||
      entry?.status === 'error' ||
      entry?.recovering === true
    ) {
      return entry.mode;
    }
    return layoutInMemory ? (state.lastKnownModes[worktreeKey] ?? null) : null;
  });
}

export function getWorkspaceLayoutMode(
  worktreeKey: string,
): WorkspaceLayoutMode {
  return (
    useWorkspaceLayoutModeStore.getState().entries[worktreeKey]?.mode ??
    'advanced'
  );
}
