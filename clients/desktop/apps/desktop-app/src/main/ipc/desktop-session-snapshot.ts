import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopSessionSnapshotArgs } from '@canopy/desktop-shared/types';
import { subscribeChatSessionActivity } from '@canopy/core-runtime/node/agent/session';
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
import { sendToWindow } from '../lib/window-send';

let unsubscribeDesktopSessionSnapshotInvalidation: (() => void) | null = null;
let unsubscribeChatSessionActivity: (() => void) | null = null;
let unsubscribeRunningTurn: (() => void) | null = null;
let unsubscribePipelineLifecycle: (() => void) | null = null;
let unsubscribePipelineActiveCount: (() => void) | null = null;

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
  // The timer upstream merges a burst. Keep at most one RPC in flight
  // and one trailing request even during a slow reconnect.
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
          // A stopped daemon cannot announce its own outage. The health
          // change on recovery will request a fresh daemon invalidation.
          stale = getElectronDaemonHealth().getStatus().state === 'unavailable';
          // A timed-out operation can leave its lease healthy. Keep the final
          // change pending until acknowledgement even without another writer.
          if (!stale && !disposed && !pending) {
            requestDesktopSessionSnapshotInvalidation('daemon.retry', retryMs);
            retryMs = Math.min(30000, retryMs * 2);
          }
        }
        // Paired sessions still need invalidations with no local window.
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
  // A brief reconnect can happen without a visible health transition.
  const stopRecovery = onElectronDaemonLeaseActive(() => {
    if (missed) void forward();
  });
  unsubscribeDesktopSessionSnapshotInvalidation = (): void => {
    disposed = true;
    cancelDesktopSessionSnapshotRetry();
    stopRecovery();
    unsubscribe();
  };
  // The snapshot projects each worktree's `isStreaming` from live chat
  // sessions, and the shared sidebar gates Archive and Delete on it. The
  // runtime-status service stales the snapshot on session activity only while
  // a portal session runs, so without one a snapshot rebuilt mid-turn by an
  // unrelated write kept the row working, and those actions disabled, after
  // the turn ended. Session lifecycle changes (register, turn start/end,
  // queue, unregister) are discrete and the invalidation is throttled.
  unsubscribeChatSessionActivity?.();
  unsubscribeChatSessionActivity = subscribeChatSessionActivity((): void => {
    requestDesktopSessionSnapshotInvalidation('chat.session-activity');
  });
  // A Cowork chat's summary names its running turn (CAN-10289); the turn
  // state can name it after the session activity above was published.
  // Main's turn state only: a full agent host flip builds no service here
  // (CAN-9909 G3), and its session activity above still stales the snapshot.
  unsubscribeRunningTurn?.();
  const chatState = getAdmittedChatStateService();
  unsubscribeRunningTurn = chatState
    ? staleSnapshotOnRunningTurnChange(chatState)
    : null;
  // Mark the snapshot stale when workflows start, pause, resume, or finish so
  // paired computers refresh each task's live pipelineStatus badge.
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
}
