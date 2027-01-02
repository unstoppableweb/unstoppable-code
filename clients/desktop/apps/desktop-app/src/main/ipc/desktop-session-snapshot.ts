import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopSessionSnapshotArgs } from '@canopy/desktop-shared/types';
import {
  listBackgroundWorkTargets,
  subscribeBackgroundWork,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { subscribePipelineLifecycleTransitions } from '../pipelines/pipeline-execution-event-broadcaster';
import { subscribeToActiveCountChange } from '../pipelines/pipeline-execution-registry';
import { buildDesktopSessionSnapshot } from '../services/desktop-session-snapshot-service';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import {
  cancelDesktopSessionSnapshotRetry,
  requestDesktopSessionSnapshotInvalidation,
  staleSnapshotOnRunningTurnChange,
  subscribeDesktopSessionSnapshotInvalidation,
} from '../services/desktop-session-snapshot-invalidation';
import { registerIpcHandler } from './register';
import { invalidateSessionSnapshotOnDaemon } from '../canopy-runtime/daemon-session-snapshot';
import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  listActiveHookRunTargets,
  subscribeActiveHookRunsChanged,
} from '../lib/hook-runner';
import {
  listTrackedShellScripts,
  subscribeTrackedScriptsChanged,
} from '../lib/script-runner';
import { sendToWindow } from '../lib/window-send';
import { workerTerminal } from '../terminal/worker-terminal';

let unsubscribeDesktopSessionSnapshotInvalidation: (() => void) | null = null;
let unsubscribeChatSessionActivity: (() => void) | null = null;
let unsubscribeRunningTurn: (() => void) | null = null;
let unsubscribePipelineLifecycle: (() => void) | null = null;
let unsubscribePipelineActiveCount: (() => void) | null = null;
let unsubscribeWorktreeActivity: (() => void) | null = null;

function worktreeActivityKey(): string {
  const scopes = (
    targets: readonly { projectId: string; worktreeId: string }[],
  ): string[] =>
    Array.from(
      new Set(
        targets.map(
          ({ projectId, worktreeId }) => `${projectId}/${worktreeId}`,
        ),
      ),
    ).sort();
  return JSON.stringify([
    scopes(workerTerminal.runningWorktrees()),
    scopes(listTrackedShellScripts()),
    scopes(listActiveHookRunTargets()),
    listBackgroundWorkTargets()
      .filter((target) => target.hasBackgroundWork)
      .map((target) => `${target.sessionKey}:${target.backgroundTasks}`)
      .sort(),
  ]);
}

function staleSnapshotOnWorktreeActivityChange(): () => void {
  let previous: string | null = null;
  const refresh = (): void => {
    const next = worktreeActivityKey();
    if (next === previous) return;
    previous = next;
    requestDesktopSessionSnapshotInvalidation('runtime-status.session-refresh');
  };
  const unsubscribers = [
    workerTerminal.addEventListener(({ type }) => {
      if (type === 'runningChanged' || type === 'exit') refresh();
    }),
    subscribeTrackedScriptsChanged(refresh),
    subscribeActiveHookRunsChanged(refresh),
    subscribeBackgroundWork(refresh),
  ];
  return (): void => {
    unsubscribers.forEach((unsubscribe) => unsubscribe());
  };
}

export function disposeDesktopSessionSnapshotHandlers(): void {
  unsubscribeDesktopSessionSnapshotInvalidation?.();
  unsubscribeDesktopSessionSnapshotInvalidation = null;
  unsubscribeChatSessionActivity?.();
  unsubscribeChatSessionActivity = null;
  unsubscribeRunningTurn?.();
  unsubscribeRunningTurn = null;
  unsubscribePipelineLifecycle?.();
  unsubscribePipelineLifecycle = null;
  unsubscribePipelineActiveCount?.();
  unsubscribePipelineActiveCount = null;
  unsubscribeWorktreeActivity?.();
  unsubscribeWorktreeActivity = null;
}

export function registerDesktopSessionSnapshotHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  registerIpcHandler(
    IPC_CHANNELS.desktopSessionSnapshot,
    (_event, args?: DesktopSessionSnapshotArgs) =>
      buildDesktopSessionSnapshot(args),
  );
  registerIpcHandler(
    IPC_CHANNELS.desktopSessionSnapshotInvalidate,
    (): void => {
      requestDesktopSessionSnapshotInvalidation('renderer.invalidate');
    },
  );
  unsubscribeDesktopSessionSnapshotInvalidation?.();
  let disposed = false;
  let sending = false;
  let pending = false;
  let missed = false;
  let retryMs = 250;
  const forward = async (): Promise<void> => {
    pending = true;
    if (sending || disposed) return;
    sending = true;
    cancelDesktopSessionSnapshotRetry();
    try {
      while (pending && !disposed) {
        pending = false;
        missed = false;
        let stale = false;
        try {
          const event = await invalidateSessionSnapshotOnDaemon();
          stale = event.type === 'stale';
          retryMs = 250;
        } catch {
          missed = true;
          stale = getElectronDaemonHealth().getStatus().state === 'unavailable';
          if (!stale && !disposed && !pending) {
            requestDesktopSessionSnapshotInvalidation('daemon.retry', retryMs);
            retryMs = Math.min(30000, retryMs * 2);
          }
        }
        if (stale && !disposed)
          sendToWindow(getWindow(), IPC_CHANNELS.desktopSessionSnapshotStale);
      }
    } finally {
      sending = false;
    }
  };
  const unsubscribe = subscribeDesktopSessionSnapshotInvalidation(() => {
    void forward();
  });
  const stopRecovery = onElectronDaemonLeaseActive(() => {
    if (missed) void forward();
  });
  unsubscribeDesktopSessionSnapshotInvalidation = (): void => {
    disposed = true;
    cancelDesktopSessionSnapshotRetry();
    stopRecovery();
    unsubscribe();
  };
  unsubscribeChatSessionActivity?.();
  unsubscribeChatSessionActivity = subscribeChatSessionActivity((): void => {
    requestDesktopSessionSnapshotInvalidation('chat.session-activity');
  });
  unsubscribeRunningTurn?.();
  const chatState = getAdmittedChatStateService();
  unsubscribeRunningTurn = chatState
    ? staleSnapshotOnRunningTurnChange(chatState)
    : null;
  unsubscribePipelineLifecycle?.();
  unsubscribePipelineLifecycle = subscribePipelineLifecycleTransitions(
    (): void => {
      requestDesktopSessionSnapshotInvalidation('pipeline.lifecycle');
    },
  );
  unsubscribePipelineActiveCount?.();
  unsubscribePipelineActiveCount = subscribeToActiveCountChange((): void => {
    requestDesktopSessionSnapshotInvalidation('pipeline.lifecycle');
  });
  unsubscribeWorktreeActivity?.();
  unsubscribeWorktreeActivity = staleSnapshotOnWorktreeActivityChange();
}
