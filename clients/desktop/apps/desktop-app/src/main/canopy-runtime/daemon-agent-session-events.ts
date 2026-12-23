import { logMainProcessWarn } from '../lib/main-process-logging';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildChatSessionKey,
  getLiveBackgroundTasksForChat,
} from '@canopy/core-runtime/node/agent/session';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { WorkerAgentSessionEvent } from '@canopy/protocol/canopy-core';
import { TELEMETRY_ATTENTION_REASONS_BY_STATE } from '@canopy/protocol/telemetry';
import { resolveWorkspaceRecordingSnapshot } from '../lib/resolve-workspace-display-name';
import { emitSessionEndedBackgroundTaskNotification } from '../lib/session-ended-background-tasks';
import { recordUsageLimitedChat } from '../lib/usage-limited-chats-registry';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAttentionTracker } from '../services/attention-tracker';
import { getTelemetrySyncPort } from '../services/telemetry-sync-port';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';

export const DAEMON_AGENT_SESSION_EVENT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export async function writeDaemonSessionEvent(
  event: WorkerAgentSessionEvent,
): Promise<void> {
  if (!event.scope) return; // A turn-bound post always has the daemon's authoritative scope.
  const { workspaceId: projectId, worktreeId, chatId } = event.scope;
  const chat = { projectId, worktreeId, chatId };
  const readTab = async (): Promise<PersistedChatTab | undefined> => {
    const file = await readChatTabsFile(projectId, worktreeId, {
      chatIds: [chatId],
    });
    return file.tabs.find((tab) => tab.id === chatId);
  };
  switch (event.kind) {
    case 'usageLimited': {
      const workspace = await resolveWorkspaceRecordingSnapshot(projectId);
      const tab = await readTab().catch(() => undefined);
      return recordUsageLimitedChat({
        ...chat,
        provider: event.provider,
        detectedAt: Date.now(),
        resumeReason: 'usage_limit',
        resetsAt: event.resetAtMs ?? undefined,
        workspaceName: workspace.name,
        workspaceType: workspace.type,
        chatTitle: tab?.title ?? '',
      });
    }
    case 'attention':
      getAttentionTracker().mark({
        ...chat,
        reason: event.reason,
        state: TELEMETRY_ATTENTION_REASONS_BY_STATE.blocked.includes(
          event.reason,
        )
          ? 'blocked'
          : 'needs_input',
        sourceId:
          event.reason === 'error'
            ? 'terminal-error'
            : event.reason.replace(/_/g, '-'),
      });
      return;
    case 'diagnostic': {
      const record = {
        ...chat,
        version: 1 as const,
        timestamp: new Date().toISOString(),
        kind:
          event.code === 'claude_binding_limit'
            ? ('chat_event_dropped' as const)
            : event.code,
        sessionKey: buildChatSessionKey(projectId, worktreeId, chatId),
        providerType: 'claude' as const,
        eventType: event.code,
        count: event.count,
        severity: event.severity,
      };
      getExecutionObservabilityIngest().recordSessionDiagnostic(record);
      return;
    }
    case 'sessionEnded':
      for (const task of getLiveBackgroundTasksForChat(
        projectId,
        worktreeId,
        chatId,
      ) ?? [])
        emitSessionEndedBackgroundTaskNotification(chat, task);
      // Start the upload without holding later events and acknowledgements
      // behind the shared telemetry upload chain.
      if (event.flushTelemetry)
        void Promise.resolve(
          getTelemetrySyncPort().flushWorktreeNow(projectId, worktreeId),
        ).catch(() =>
          logMainProcessWarn('[agent-owner] Session telemetry flush failed'),
        );
      return;
    case 'transientRetry':
      // CAN-9908: the daemon's own retry scheduler ingests its turns'
      // transient-retry signals (chat-host-transient-retry.ts); feeding them
      // to main's scheduler too would schedule a second retry.
      return;
  }
}

// One reader per proven owner connection. Reattachment is driven by the
// existing owner-session hook. The next open confirms the preceding writes.
// The owner may be replaced during an asynchronous write. Serialize replay
// with that write and forget its watermark when the daemon epoch changes.
let delivery:
  | { epoch: string; ack?: number; writing?: Promise<void> }
  | undefined;
const readers = new WeakSet<ElectronDaemonOwnerClient>();
export async function subscribeDaemonSessionEvents(
  client: ElectronDaemonOwnerClient,
  lifetime: AbortSignal,
): Promise<void> {
  if (
    !DAEMON_AGENT_SESSION_EVENT_PLATFORMS[hostPlatformOperatingSystem()] ||
    readers.has(client)
  )
    return;
  readers.add(client);
  const epoch = client.identity.daemonEpoch;
  if (delivery?.epoch !== epoch) delivery = { epoch };
  const state = delivery;
  try {
    while (!client.signal.aborted && !lifetime.aborted) {
      const stream = await client.openStream('worker.agent.session.events', {
        ack: state.ack,
      });
      try {
        let complete = false;
        for await (const frame of stream.frames) {
          if (client.signal.aborted || lifetime.aborted) return;
          if (frame.kind === 'end') {
            complete = frame.outcome === 'completed';
            break;
          }
          const { seq, event } = frame.item;
          // A disconnected owner can leave a partly consumed batch. The hub
          // replays it from the start until the entire window is confirmed.
          state.writing = (state.writing ?? Promise.resolve()).then(
            async () => {
              if (seq <= (state.ack ?? 0)) return;
              try {
                await writeDaemonSessionEvent(event);
              } catch {
                // Delivery is an attempted write. Retrying a partial effect can
                // double-apply it and a poisoned event must not block admission.
                logMainProcessWarn(
                  '[agent-owner] Session event writer failed',
                  { kind: event.kind },
                );
              }
              state.ack = seq;
            },
          );
          await state.writing;
        }
        if (!complete) return;
      } finally {
        stream.close();
      }
    }
  } finally {
    readers.delete(client);
  }
}
