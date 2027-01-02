import { sameJsonValue } from '@canopy/app-state';
import { create } from 'zustand';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type {
  ScriptCompleteEvent,
  ScriptDescriptor,
  ScriptOutputEvent,
  ScriptRunResponse,
  ScriptRunSnapshot,
  ScriptStartedEvent,
} from '@canopy/desktop-shared/types';
import type {
  ProjectLifecycleScriptName,
  ScriptDevServerPattern,
  ScriptLifecyclePhase,
} from '@canopy/desktop-shared/scripts';
import {
  extractDevServerHits,
  type DevServerHit,
} from '@/lib/scriptDevServerDetection';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  applyBatchToRunsMap,
  createIdleOutputBuffer,
  type IdleOutputBuffer,
} from './idleOutputBuffer';

const MAX_OUTPUT_LINES = 1000;
const RETAINED_TAIL_LINES = 50;
const RETAINED_RUN_START_SKEW_MS = 10_000;
const loadedWorktreeKeys = new Set<string>();

interface PendingOutput {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
  lines: string[];
  script: ScriptDescriptor;
  runId?: string;
}

interface ScriptRunIdentity {
  token: symbol;
  runId?: string;
  awaitingStart: boolean;
  completionReceived: boolean;
  failureNotified: boolean;
}

let outputBuffer: IdleOutputBuffer<PendingOutput> | null = null;

export interface ScriptRunState {
  label: string;
  scriptName: string;
  lifecycle: ScriptLifecyclePhase | 'custom';
  command: string;
  target: ScriptDescriptor['target'];
  repoId?: string;
  repoName?: string;
  status: 'running' | 'stopping' | 'success' | 'failed';
  outputLines: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: number;
  devServerPattern?: ScriptDevServerPattern;
  devServerHits: DevServerHit[];
  outputIsRetainedTail?: boolean;
  executionId?: string;
  orphan?: ScriptRunSnapshot['orphan'];
  lostFrom?: 'unrecorded';
}

function isWorkspaceLifecycleRun(
  run: ScriptRunState,
  lifecycle: ProjectLifecycleScriptName,
): boolean {
  if (run.lifecycle !== lifecycle) {
    return false;
  }

  if (run.target === 'workspace-repo') {
    return true;
  }

  if (run.target !== 'workspace-root') {
    return false;
  }

  const beforeScriptName = `before-${lifecycle}`;
  const afterScriptName = `after-${lifecycle}`;
  return (
    run.scriptName === lifecycle ||
    run.scriptName === beforeScriptName ||
    run.scriptName === afterScriptName
  );
}
export function hasActiveWorkspaceLifecycleRun(
  runs: Record<string, ScriptRunState> | undefined,
  lifecycle: ProjectLifecycleScriptName,
): boolean {
  if (!runs) {
    return false;
  }

  return Object.values(runs).some(
    (run) =>
      isWorkspaceLifecycleRun(run, lifecycle) && isScriptRunActive(run.status),
  );
}

export function isWorkspaceLaunchRun(run: ScriptRunState): boolean {
  return isWorkspaceLifecycleRun(run, 'launch');
}

export function hasActiveWorkspaceLaunchRun(
  runs: Record<string, ScriptRunState> | undefined,
): boolean {
  return hasActiveWorkspaceLifecycleRun(runs, 'launch');
}
interface ScriptsState {
  runs: Record<string, Record<string, ScriptRunState>>;
  historyErrors: Record<string, InlineFailure>;
  loadingHistory: Record<string, boolean>;
  startRun: (
    projectId: string,
    worktreeId: string,
    script: ScriptDescriptor,
  ) => symbol;
  startRunFromEvent: (event: ScriptStartedEvent) => void;
  appendOutput: (event: ScriptOutputEvent) => void;
  markStopping: (
    projectId: string,
    worktreeId: string,
    scriptKey: string,
  ) => symbol | false;
  completeRun: (
    projectId: string,
    worktreeId: string,
    scriptKey: string,
    response: ScriptRunResponse,
    token?: symbol,
  ) => void;
  completeStaleRun: (
    projectId: string,
    worktreeId: string,
    scriptKey: string,
    token?: symbol,
  ) => void;
  completeRunFromEvent: (event: ScriptCompleteEvent) => boolean;
  claimFailureNotification: (event: ScriptCompleteEvent) => boolean;
  loadWorktreeRuns: (projectId: string, worktreeId: string) => Promise<void>;
  settlePersistedRun: (
    projectId: string,
    worktreeId: string,
    scriptKey: string,
    executionId: string,
    outcome: 'lost' | 'cleared',
  ) => void;
  unloadWorktreeRuns: (projectId: string, worktreeId: string) => void;
  cleanupWorktree: (projectId: string, worktreeId: string) => void;
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function createRunState(script: ScriptDescriptor): ScriptRunState {
  const run: ScriptRunState = {
    label: script.label,
    scriptName: script.scriptName,
    lifecycle: script.lifecycle,
    command: script.command,
    target: script.target,
    repoId: script.repoId,
    repoName: script.repoName,
    status: 'running',
    outputLines: [],
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    startedAt: Date.now(),
    devServerHits: [],
  };
  if (script.devServerPattern !== undefined) {
    run.devServerPattern = script.devServerPattern;
  }
  return run;
}

function runStateFromSnapshot(snapshot: ScriptRunSnapshot): ScriptRunState {
  const run = createRunState(snapshot.script);
  const parsedStartedAt = Date.parse(snapshot.startedAt);
  return {
    ...run,
    status:
      snapshot.status === 'running'
        ? 'running'
        : snapshot.status === 'success'
          ? 'success'
          : 'failed',
    outputLines:
      snapshot.outputLines.length > MAX_OUTPUT_LINES
        ? snapshot.outputLines.slice(-MAX_OUTPUT_LINES)
        : snapshot.outputLines,
    exitCode: snapshot.exitCode,
    timedOut: snapshot.timedOut,
    durationMs: snapshot.durationMs,
    startedAt: Number.isNaN(parsedStartedAt) ? Date.now() : parsedStartedAt,
    devServerHits: extractDevServerHits({
      devServerPattern: snapshot.script.devServerPattern,
      lines: snapshot.outputLines,
      existingHits: [],
    }),
    ...(snapshot.runId !== undefined && { executionId: snapshot.runId }),
    ...(snapshot.orphan !== undefined && { orphan: snapshot.orphan }),
    ...(snapshot.lostFrom !== undefined && { lostFrom: snapshot.lostFrom }),
  };
}

function mergeLoadedRunState(
  existing: ScriptRunState | undefined,
  loaded: ScriptRunState,
): ScriptRunState {
  if (!existing) {
    return loaded;
  }

  const loadedStartedAfterExisting = loaded.startedAt >= existing.startedAt;
  const loadedActiveWithinMainRendererSkew =
    isScriptRunActive(loaded.status) &&
    loaded.startedAt + RETAINED_RUN_START_SKEW_MS >= existing.startedAt;
  const canHydrateRetainedActiveRun =
    isScriptRunActive(existing.status) &&
    (existing.outputLines.length === 0 ||
      existing.outputIsRetainedTail === true) &&
    (loadedStartedAfterExisting || loadedActiveWithinMainRendererSkew);
  const canHydrateRetainedCompletedRun =
    !isScriptRunActive(existing.status) &&
    (existing.outputLines.length === 0 ||
      existing.outputIsRetainedTail === true) &&
    loaded.outputLines.length > 0 &&
    existing.status === loaded.status &&
    (loadedStartedAfterExisting ||
      loaded.startedAt + RETAINED_RUN_START_SKEW_MS >= existing.startedAt);

  if (!canHydrateRetainedActiveRun && !canHydrateRetainedCompletedRun) {
    return existing;
  }

  const devServerHits = extractDevServerHits({
    devServerPattern: loaded.devServerPattern,
    lines: loaded.outputLines,
    existingHits: existing.devServerHits,
  });

  return {
    ...loaded,
    status:
      canHydrateRetainedActiveRun && isScriptRunActive(loaded.status)
        ? existing.status
        : loaded.status,
    devServerHits,
  };
}

export function isScriptRunActive(status: ScriptRunState['status']): boolean {
  return status === 'running' || status === 'stopping';
}

export function hasActiveSetupRun(
  runs: Record<string, ScriptRunState> | undefined,
): boolean {
  return Object.values(runs ?? {}).some(
    (run) => run.lifecycle === 'setup' && isScriptRunActive(run.status),
  );
}

function retainActiveRunsWithTail(
  worktreeRuns: Record<string, ScriptRunState>,
): Record<string, ScriptRunState> | null {
  const retained: Record<string, ScriptRunState> = {};
  for (const [scriptKey, run] of Object.entries(worktreeRuns)) {
    if (isScriptRunActive(run.status)) {
      retained[scriptKey] = {
        ...run,
        outputLines: run.outputLines.slice(-RETAINED_TAIL_LINES),
        outputIsRetainedTail: true,
      };
    }
  }
  return Object.keys(retained).length > 0 ? retained : null;
}

function applyBatchToRuns(
  runs: Record<string, Record<string, ScriptRunState>>,
  batch: PendingOutput[],
): Record<string, Record<string, ScriptRunState>> {
  return applyBatchToRunsMap(runs, batch, {
    getKey: (item) => ({
      worktreeKey: worktreeKey(item.projectId, item.worktreeId),
      runKey: item.scriptKey,
      lines: item.lines,
    }),
    createRun: (item, outputLines, newLines) => {
      const base = createRunState(item.script);
      const devServerHits = extractDevServerHits({
        devServerPattern: item.script.devServerPattern,
        lines: newLines,
        existingHits: base.devServerHits,
      });
      return {
        ...base,
        outputLines,
        devServerHits,
      };
    },
    updateRun: (run, outputLines, newLines) => {
      const devServerHits = extractDevServerHits({
        devServerPattern: run.devServerPattern,
        lines: newLines,
        existingHits: run.devServerHits,
      });
      return {
        ...run,
        outputLines,
        devServerHits,
      };
    },
    maxOutputLines: MAX_OUTPUT_LINES,
  });
}

export const useScriptsStore = create<ScriptsState>((set, get) => {
  const identities = new Map<string, Map<string, ScriptRunIdentity>>();
  const loadGenerations = new Map<string, number>();
  const bumpLoadGeneration = (wk: string): number => {
    const next = (loadGenerations.get(wk) ?? 0) + 1;
    loadGenerations.set(wk, next);
    return next;
  };
  const identityFor = (
    wk: string,
    scriptKey: string,
  ): ScriptRunIdentity | undefined => identities.get(wk)?.get(scriptKey);
  const setIdentity = (
    wk: string,
    scriptKey: string,
    runId?: string,
    awaitingStart = false,
  ): ScriptRunIdentity => {
    const identity: ScriptRunIdentity = {
      token: Symbol(),
      runId,
      awaitingStart,
      completionReceived: false,
      failureNotified: false,
    };
    const worktree: Map<string, ScriptRunIdentity> =
      identities.get(wk) ?? new Map<string, ScriptRunIdentity>();
    worktree.set(scriptKey, identity);
    identities.set(wk, worktree);
    return identity;
  };
  const acceptsEvent = (
    wk: string,
    scriptKey: string,
    runId: string | undefined,
  ): boolean => {
    if (runId === undefined) return true;
    const current = identityFor(wk, scriptKey);
    return (
      current === undefined ||
      (!current.awaitingStart && current.runId === undefined) ||
      current.runId === runId
    );
  };
  const buffer = createIdleOutputBuffer<PendingOutput>({
    getWorktreeKey: (item) => worktreeKey(item.projectId, item.worktreeId),
    flushBatch: (batch) => {
      const current = batch.filter((item) =>
        acceptsEvent(
          worktreeKey(item.projectId, item.worktreeId),
          item.scriptKey,
          item.runId,
        ),
      );
      if (current.length > 0) {
        set((state) => ({ runs: applyBatchToRuns(state.runs, current) }));
      }
    },
    minFlushIntervalMs: 250,
  });
  outputBuffer = buffer;

  return {
    runs: {},
    historyErrors: {},
    loadingHistory: {},

    startRun: (
      projectId: string,
      worktreeId: string,
      script: ScriptDescriptor,
    ): symbol => {
      const wk = worktreeKey(projectId, worktreeId);
      const identity = setIdentity(wk, script.scriptKey, undefined, true);
      loadedWorktreeKeys.add(wk);
      set((state) => {
        const nextRun: ScriptRunState = createRunState(script);

        return {
          runs: {
            ...state.runs,
            [wk]: {
              ...state.runs[wk],
              [script.scriptKey]: nextRun,
            },
          },
        };
      });
      return identity.token;
    },

    startRunFromEvent: (event: ScriptStartedEvent): void => {
      const wk = worktreeKey(event.projectId, event.worktreeId);
      const current = identityFor(wk, event.script.scriptKey);
      if (event.runId !== undefined && current?.runId === event.runId) return;
      if (current?.awaitingStart) {
        current.runId = event.runId;
        current.awaitingStart = false;
      } else {
        setIdentity(wk, event.script.scriptKey, event.runId);
      }
      if (!loadedWorktreeKeys.has(wk)) return;
      set((state) => ({
        runs: {
          ...state.runs,
          [wk]: {
            ...state.runs[wk],
            [event.script.scriptKey]: createRunState(event.script),
          },
        },
      }));
    },

    appendOutput: (event: ScriptOutputEvent): void => {
      const wk = worktreeKey(event.projectId, event.worktreeId);
      if (!loadedWorktreeKeys.has(wk)) {
        return;
      }
      buffer.push({
        projectId: event.projectId,
        worktreeId: event.worktreeId,
        scriptKey: event.script.scriptKey,
        lines: event.lines,
        script: event.script,
        runId: event.runId,
      });
    },

    markStopping: (
      projectId: string,
      worktreeId: string,
      scriptKey: string,
    ): symbol | false => {
      const wk = worktreeKey(projectId, worktreeId);
      const worktreeRuns = get().runs[wk];
      if (!worktreeRuns) return false;

      const existing = worktreeRuns[scriptKey];
      if (!existing || existing.status !== 'running') return false;

      set((state) => ({
        runs: {
          ...state.runs,
          [wk]: {
            ...state.runs[wk],
            [scriptKey]: {
              ...existing,
              status: 'stopping',
            },
          },
        },
      }));

      return (identityFor(wk, scriptKey) ?? setIdentity(wk, scriptKey)).token;
    },

    completeRun: (
      projectId: string,
      worktreeId: string,
      scriptKey: string,
      response: ScriptRunResponse,
      token?: symbol,
    ): void => {
      const wk = worktreeKey(projectId, worktreeId);
      const identity = identityFor(wk, scriptKey);
      if (
        token !== undefined &&
        (identity?.token !== token || identity.completionReceived)
      ) {
        return;
      }
      set((state) => {
        const worktreeRuns = state.runs[wk];
        if (!worktreeRuns) return state;
        const existing = worktreeRuns[scriptKey];
        if (!existing) return state;

        return {
          runs: {
            ...state.runs,
            [wk]: {
              ...worktreeRuns,
              [scriptKey]: {
                ...existing,
                status: response.success ? 'success' : 'failed',
                exitCode: response.exitCode,
                timedOut: response.timedOut,
                durationMs: response.durationMs,
              },
            },
          },
        };
      });
    },

    completeStaleRun: (
      projectId: string,
      worktreeId: string,
      scriptKey: string,
      token?: symbol,
    ): void => {
      const wk = worktreeKey(projectId, worktreeId);
      if (token !== undefined && identityFor(wk, scriptKey)?.token !== token) {
        return;
      }
      set((state) => {
        const worktreeRuns = state.runs[wk];
        if (!worktreeRuns) return state;
        const existing = worktreeRuns[scriptKey];
        if (!existing || !isScriptRunActive(existing.status)) return state;

        return {
          runs: {
            ...state.runs,
            [wk]: {
              ...worktreeRuns,
              [scriptKey]: {
                ...existing,
                status: 'failed',
                exitCode: null,
                timedOut: false,
                durationMs: Math.max(0, Date.now() - existing.startedAt),
              },
            },
          },
        };
      });
    },

    completeRunFromEvent: (event: ScriptCompleteEvent): boolean => {
      const wk = worktreeKey(event.projectId, event.worktreeId);
      if (!acceptsEvent(wk, event.script.scriptKey, event.runId)) return false;
      const identity =
        identityFor(wk, event.script.scriptKey) ??
        setIdentity(wk, event.script.scriptKey, event.runId);
      identity.runId = event.runId ?? identity.runId;
      identity.completionReceived = true;
      buffer.flush();
      set((state) => {
        const worktreeRuns = state.runs[wk] ?? {};
        if (!loadedWorktreeKeys.has(wk) && state.runs[wk] === undefined) {
          return state;
        }
        const existing =
          worktreeRuns[event.script.scriptKey] ?? createRunState(event.script);

        return {
          runs: {
            ...state.runs,
            [wk]: {
              ...worktreeRuns,
              [event.script.scriptKey]: {
                ...existing,
                status: event.result.success ? 'success' : 'failed',
                exitCode: event.result.exitCode,
                timedOut: event.result.timedOut,
                durationMs: event.result.durationMs,
              },
            },
          },
        };
      });
      return true;
    },

    claimFailureNotification: (event: ScriptCompleteEvent): boolean => {
      if (event.runId === undefined) return true;
      const identity = identityFor(
        worktreeKey(event.projectId, event.worktreeId),
        event.script.scriptKey,
      );
      if (identity?.runId !== event.runId || identity.failureNotified) {
        return false;
      }
      identity.failureNotified = true;
      return true;
    },

    loadWorktreeRuns: async (
      projectId: string,
      worktreeId: string,
    ): Promise<void> => {
      const wk = worktreeKey(projectId, worktreeId);
      loadedWorktreeKeys.add(wk);
      if (typeof window.api.loadWorktreeScriptRuns !== 'function') {
        return;
      }
      const generation = bumpLoadGeneration(wk);
      set((state) => ({
        loadingHistory: { ...state.loadingHistory, [wk]: true },
      }));
      let snapshots: ScriptRunSnapshot[];
      try {
        snapshots = await window.api.loadWorktreeScriptRuns({
          projectId,
          worktreeId,
          maxLines: MAX_OUTPUT_LINES,
        });
      } catch (error: unknown) {
        if (loadGenerations.get(wk) === generation) {
          const appError = toAppError(resolveClientAppError(error));
          const failure = appError
            ? inlineFailure(appError, "Couldn't load script history.")
            : null;
          set((state) => {
            const nextLoading = { ...state.loadingHistory };
            delete nextLoading[wk];
            if (!loadedWorktreeKeys.has(wk) || failure === null) {
              return { loadingHistory: nextLoading };
            }
            return {
              loadingHistory: nextLoading,
              historyErrors: { ...state.historyErrors, [wk]: failure },
            };
          });
        }
        throw error;
      }
      set((state) => {
        if (loadGenerations.get(wk) !== generation) {
          return state;
        }
        const nextLoading = { ...state.loadingHistory };
        delete nextLoading[wk];
        if (!loadedWorktreeKeys.has(wk)) {
          return { loadingHistory: nextLoading };
        }
        const loadedRuns: Record<string, ScriptRunState> = {};
        for (const snapshot of snapshots) {
          loadedRuns[snapshot.script.scriptKey] =
            runStateFromSnapshot(snapshot);
        }
        const existing = state.runs[wk] ?? {};
        const mergedRuns: Record<string, ScriptRunState> = { ...existing };
        for (const [scriptKey, loadedRun] of Object.entries(loadedRuns)) {
          mergedRuns[scriptKey] = mergeLoadedRunState(
            existing[scriptKey],
            loadedRun,
          );
        }
        let historyErrors = state.historyErrors;
        if (wk in historyErrors) {
          historyErrors = { ...historyErrors };
          delete historyErrors[wk];
        }
        return {
          runs: sameJsonValue(state.runs[wk], mergedRuns)
            ? state.runs
            : { ...state.runs, [wk]: mergedRuns },
          historyErrors,
          loadingHistory: nextLoading,
        };
      });
    },

    settlePersistedRun: (
      projectId,
      worktreeId,
      scriptKey,
      executionId,
      outcome,
    ): void => {
      const wk = worktreeKey(projectId, worktreeId);
      set((state) => {
        const worktreeRuns = state.runs[wk];
        const run = worktreeRuns?.[scriptKey];
        if (!worktreeRuns || run?.executionId !== executionId) return state;
        const next = { ...worktreeRuns };
        if (outcome === 'cleared') {
          delete next[scriptKey];
        } else {
          const lost: ScriptRunState = {
            ...run,
            status: 'failed',
            exitCode: null,
          };
          delete lost.orphan;
          next[scriptKey] = lost;
        }
        return { runs: { ...state.runs, [wk]: next } };
      });
    },

    unloadWorktreeRuns: (projectId: string, worktreeId: string): void => {
      const wk = worktreeKey(projectId, worktreeId);
      bumpLoadGeneration(wk);
      loadedWorktreeKeys.delete(wk);
      buffer.removeWorktree(wk);
      set((state) => {
        const nextErrors = { ...state.historyErrors };
        delete nextErrors[wk];
        const nextLoading = { ...state.loadingHistory };
        delete nextLoading[wk];
        const worktreeRuns = state.runs[wk];
        if (!worktreeRuns) {
          return {
            historyErrors: nextErrors,
            loadingHistory: nextLoading,
          };
        }
        const retainedRuns = retainActiveRunsWithTail(worktreeRuns);
        if (retainedRuns) {
          return {
            runs: {
              ...state.runs,
              [wk]: retainedRuns,
            },
            historyErrors: nextErrors,
            loadingHistory: nextLoading,
          };
        }
        const next = { ...state.runs };
        delete next[wk];
        return {
          runs: next,
          historyErrors: nextErrors,
          loadingHistory: nextLoading,
        };
      });
    },

    cleanupWorktree: (projectId: string, worktreeId: string): void => {
      const wk = worktreeKey(projectId, worktreeId);
      bumpLoadGeneration(wk);
      identities.delete(wk);
      loadedWorktreeKeys.delete(wk);
      buffer.removeWorktree(wk);
      set((state) => {
        const nextErrors = { ...state.historyErrors };
        delete nextErrors[wk];
        const nextLoading = { ...state.loadingHistory };
        delete nextLoading[wk];
        if (!state.runs[wk]) {
          return {
            historyErrors: nextErrors,
            loadingHistory: nextLoading,
          };
        }
        const next = { ...state.runs };
        delete next[wk];
        return {
          runs: next,
          historyErrors: nextErrors,
          loadingHistory: nextLoading,
        };
      });
    },
  };
});

export function flushPendingScriptOutputs(): void {
  outputBuffer?.flush();
}
