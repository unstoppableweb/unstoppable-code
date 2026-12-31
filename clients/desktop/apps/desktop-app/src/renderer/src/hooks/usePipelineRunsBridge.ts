import { useEffect } from 'react';
import type {
  ExecutionEvent,
  PipelineAdvisorEvent,
  PipelineQueueEvent,
  StepOutputEvent,
} from '@canopy/execution-engine/types/pipeline';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import {
  hasStepLogInterestForExecution,
  routeStepOutputEvents,
} from '@/stores/pipelineStepLogStore';

export interface PipelineRunsBridgeOptions {
  trackGlobalStatus: boolean;
}

interface InstalledBridge {
  refs: number;
  dispose: () => void;
}

let installedBridge: InstalledBridge | null = null;

const STEP_OUTPUT_FLUSH_FALLBACK_MS = 250;

function shouldRefreshTrackedPlans(event: ExecutionEvent): boolean {
  const isTerminalEvent =
    event.type === 'execution.completed' ||
    event.type === 'execution.failed' ||
    event.type === 'execution.cancelled';
  if (!isTerminalEvent) {
    return false;
  }

  return (
    event.state.planId !== undefined ||
    event.state.plan_hash_after !== undefined
  );
}

const finishedRunsTracked = new Set<string>();

function trackWorkflowRunFinished(event: ExecutionEvent): void {
  if (event.type !== 'execution.completed' && event.type !== 'execution.failed')
    return;
  if (finishedRunsTracked.has(event.executionId)) return;
  finishedRunsTracked.add(event.executionId);
  const { state } = event;
  const startedAt = Date.parse(state.started_at);
  const completedAt =
    state.completed_at === undefined
      ? Number.NaN
      : Date.parse(state.completed_at);
  trackProductEvent('Workflow run finished', {
    outcome: event.type === 'execution.completed' ? 'completed' : 'failed',
    trigger: state.event_name ?? 'unknown',
    job_count: Object.keys(state.job_groups).length,
    scope: state.worktree_id === undefined ? 'global' : 'task',
    ...(Number.isFinite(startedAt) && Number.isFinite(completedAt)
      ? {
          duration_seconds: Math.max(
            0,
            Math.round(
              (completedAt - startedAt - (state.paused_ms ?? 0)) / 1000,
            ),
          ),
        }
      : {}),
  });
}

function selectionKey(selection: WorktreeSelection | null): string | null {
  return selection ? `${selection.projectId}/${selection.worktreeId}` : null;
}

function createBridge(options: PipelineRunsBridgeOptions): () => void {
  let disposed = false;
  let pendingStepOutput: StepOutputEvent[] = [];
  let stepOutputFrame: number | null = null;
  let stepOutputTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelScheduledFlush = (): void => {
    if (stepOutputFrame !== null) {
      window.cancelAnimationFrame(stepOutputFrame);
      stepOutputFrame = null;
    }
    if (stepOutputTimer !== null) {
      clearTimeout(stepOutputTimer);
      stepOutputTimer = null;
    }
  };

  const flushStepOutput = (): void => {
    cancelScheduledFlush();
    if (pendingStepOutput.length === 0) return;
    const events = pendingStepOutput;
    pendingStepOutput = [];
    routeStepOutputEvents(events);
  };

  const queueStepOutput = (event: StepOutputEvent): void => {
    if (!hasStepLogInterestForExecution(event.executionId)) return;
    pendingStepOutput.push(event);
    if (stepOutputFrame === null) {
      stepOutputFrame = window.requestAnimationFrame(flushStepOutput);
    }
    if (stepOutputTimer === null) {
      stepOutputTimer = setTimeout(
        flushStepOutput,
        STEP_OUTPUT_FLUSH_FALLBACK_MS,
      );
    }
  };

  let loadedSelectionKey: string | null | undefined;
  let selectionGeneration = 0;
  const syncSelection = (selection: WorktreeSelection | null): void => {
    const key = selectionKey(selection);
    if (key === loadedSelectionKey) return;
    loadedSelectionKey = key;
    selectionGeneration += 1;
    const generation = selectionGeneration;
    if (!selection) {
      usePipelineRunsStore.getState().clear();
      return;
    }
    const { projectId, worktreeId } = selection;
    void (async (): Promise<void> => {
      try {
        const cwd = await window.api.getWorktreePath({
          projectId,
          worktreeId,
        });
        if (disposed || generation !== selectionGeneration) return;
        await usePipelineRunsStore
          .getState()
          .loadExecutions({ cwd, projectId, worktreeId });
      } catch {}
    })();
  };
  syncSelection(useChatStore.getState().selectedWorktree);
  const unsubscribeSelection = useChatStore.subscribe((state, previous) => {
    if (state.selectedWorktree !== previous.selectedWorktree) {
      syncSelection(state.selectedWorktree);
    }
  });

  const unsubscribeExecution = window.pipelines.onExecutionEvent(
    (event: ExecutionEvent) => {
      flushStepOutput();
      const store = usePipelineRunsStore.getState();
      if (options.trackGlobalStatus) {
        trackWorkflowRunFinished(event);
        store.trackGlobalExecutionEvent(event);
      } else {
        store.handleExecutionEvent(event);
      }
      const selection = useChatStore.getState().selectedWorktree;
      if (
        selection &&
        shouldRefreshTrackedPlans(event) &&
        event.state.project_id === selection.projectId &&
        event.state.worktree_id === selection.worktreeId
      ) {
        void useActivityStore
          .getState()
          .loadTrackedPlans(selection.projectId, selection.worktreeId);
      }
    },
  );
  const unsubscribeStepOutput = window.pipelines.onStepOutput(
    (event: StepOutputEvent) => {
      queueStepOutput(event);
    },
  );
  const unsubscribeQueueEvent = window.pipelines.onQueueEvent(
    (event: PipelineQueueEvent) => {
      usePipelineRunsStore.getState().handleQueueEvent(event);
    },
  );
  const unsubscribeAdvisorEvent =
    typeof window.pipelines.onAdvisorEvent === 'function'
      ? window.pipelines.onAdvisorEvent((event: PipelineAdvisorEvent) => {
          usePipelineRunsStore.getState().handleAdvisorEvent(event);
        })
      : (): void => {};

  return (): void => {
    flushStepOutput();
    disposed = true;
    unsubscribeSelection();
    unsubscribeExecution();
    unsubscribeStepOutput();
    unsubscribeQueueEvent();
    unsubscribeAdvisorEvent();
  };
}

export function installPipelineRunsBridge(
  options: PipelineRunsBridgeOptions,
): () => void {
  if (!installedBridge) {
    installedBridge = { refs: 0, dispose: createBridge(options) };
  }
  const bridge = installedBridge;
  bridge.refs += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    bridge.refs -= 1;
    if (bridge.refs === 0 && installedBridge === bridge) {
      installedBridge = null;
      bridge.dispose();
    }
  };
}

export function usePipelineRunsBridge(
  options: PipelineRunsBridgeOptions,
): void {
  const { trackGlobalStatus } = options;
  useEffect(
    () => installPipelineRunsBridge({ trackGlobalStatus }),
    [trackGlobalStatus],
  );
}
