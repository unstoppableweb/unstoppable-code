import { logMainProcessWarn } from '../lib/main-process-logging';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildChatSessionKey,
  getLiveBackgroundTasksForChat,
} from '@canopy/core-runtime/node/agent/session';
import {
  desktopChatReader,
  readChatSnapshot,
} from '../lib/chat-snapshot-reader';
import type { WorkerAgentSessionEvent } from '@canopy/protocol/canopy-core';
import { TELEMETRY_ATTENTION_REASONS_BY_STATE } from '@canopy/protocol/telemetry';
import {
  resolveWorkspaceRecordingSnapshot,
  type WorkspaceRecordingSnapshot,
} from '../lib/resolve-workspace-display-name';
import { emitSessionEndedBackgroundTaskNotification } from '../lib/session-ended-background-tasks';
import {
  clearUsageLimitedChat,
  recordUsageLimitedChat,
} from '../lib/usage-limited-chats-registry';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAttentionTracker } from '../services/attention-tracker';
import { getTelemetrySyncPort } from '../services/telemetry-sync-port';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';
import {
  limitedTurnStanding,
  noteReportedUsageLimit,
  showUsageLimitNotice,
  type DaemonUsageLimit,
} from './daemon-usage-limit-notice';

export const DAEMON_AGENT_SESSION_EVENT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const TITLE_READER = desktopChatReader('usage-limit-record');
const LABEL_READ_TIMEOUT_MS = 5_000;
const LIMIT_HOLD_MS = 2 * LABEL_READ_TIMEOUT_MS;

async function readUsageLimitLabels(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): Promise<{
  workspace: WorkspaceRecordingSnapshot;
  title?: string;
  limitStored?: boolean;
}> {
  const abandoned = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      abandoned.abort();
    }, LABEL_READ_TIMEOUT_MS);
  });
  const named = resolveWorkspaceRecordingSnapshot(scope.projectId).catch(
    () => undefined,
  );
  const read = async (): Promise<{ title?: string; limitStored: boolean }> => {
    const { tabs } = await readChatSnapshot(
      scope,
      TITLE_READER,
      chatId,
      abandoned.signal,
    );
    const row = tabs.items.find((item) => item.chatId === chatId);
    return {
      title: row?.storedTitle ?? row?.title,
      limitStored: row?.usageLimit?.dismissed === false,
    };
  };
  const titled = read().catch(() => undefined);
  try {
    const [workspace, row] = await Promise.all([
      Promise.race([named, timeout]),
      Promise.race([titled, timeout]),
    ]);
    return { workspace: workspace ?? { name: '' }, ...row };
  } finally {
    clearTimeout(timer);
  }
}

type OtherLogin = (
  provider: DaemonUsageLimit['provider'],
  workspaceId: string,
) => Promise<boolean>;

export async function signedInAccountEmail(
  provider: DaemonUsageLimit['provider'],
  projectId?: string,
  otherLogin?: OtherLogin,
): Promise<string | undefined> {
  try {
    if (projectId !== undefined && (await otherLogin?.(provider, projectId)))
      return undefined;
    const { peekProviderAccountIdentity } =
      await import('../auth/provider-auth-state');
    return peekProviderAccountIdentity(provider)?.accountEmail;
  } catch {
    return undefined;
  }
}

export async function recordAndShowUsageLimit(
  limit: DaemonUsageLimit,
  otherLogin?: OtherLogin,
): Promise<void> {
  const { projectId, worktreeId, chatId, provider, detectedAt } = limit;
  const [{ workspace, title, limitStored }, accountEmail] = await Promise.all([
    readUsageLimitLabels({ projectId, worktreeId }, chatId),
    signedInAccountEmail(provider, projectId, otherLogin),
  ]);
  if (limitedTurnStanding(limit) === 'replaced') return;
  await recordUsageLimitedChat({
    projectId,
    worktreeId,
    chatId,
    provider,
    detectedAt,
    ...(limit.turnId === undefined
      ? {}
      : { interruptedUserMessageId: limit.turnId }),
    ...(accountEmail === undefined
      ? {}
      : { usageResumeAccountEmail: accountEmail }),
    resumeReason: 'usage_limit',
    resetsAt: limit.resetsAt,
    workspaceName: workspace.name,
    workspaceType: workspace.type,
    chatTitle: title ?? '',
  });
  const standing = limitedTurnStanding(limit);
  if (standing === 'replaced') {
    await clearUsageLimitedChat(
      { projectId, worktreeId, chatId },
      { onlyIfDetectedAt: detectedAt },
    );
    return;
  }
  if (standing === 'latest' || (limitStored ?? standing === 'unseen'))
    showUsageLimitNotice(limit);
}

async function holdFor(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      resolve();
      void work.catch(() =>
        logMainProcessWarn('[agent-owner] Late usage limit record failed'),
      );
    }, ms);
  });
  try {
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const MAX_TURN_MESSAGE_IDS = 512;
const turnMessageIds = new Map<string, string>();

export async function writeDaemonSessionEvent(
  event: WorkerAgentSessionEvent,
  arrivedAt: number = Date.now(),
  otherLogin?: OtherLogin,
): Promise<void> {
  if (!event.scope) return;
  const { workspaceId: projectId, worktreeId, chatId, turnRunId } = event.scope;
  const chat = { projectId, worktreeId, chatId };
  switch (event.kind) {
    case 'usageLimited': {
      const turnId = turnMessageIds.get(turnRunId);
      const limit: DaemonUsageLimit = {
        ...chat,
        provider: event.provider,
        detectedAt: arrivedAt,
        ...(event.resetAtMs === null ? {} : { resetsAt: event.resetAtMs }),
        ...(turnId === undefined ? {} : { turnId }),
      };
      noteReportedUsageLimit(limit);
      await holdFor(recordAndShowUsageLimit(limit, otherLogin), LIMIT_HOLD_MS);
      return;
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
      turnMessageIds.delete(turnRunId);
      for (const task of getLiveBackgroundTasksForChat(
        projectId,
        worktreeId,
        chatId,
      ) ?? [])
        emitSessionEndedBackgroundTaskNotification(chat, task);
      if (event.flushTelemetry)
        void Promise.resolve(
          getTelemetrySyncPort().flushWorktreeNow(projectId, worktreeId),
        ).catch(() =>
          logMainProcessWarn('[agent-owner] Session telemetry flush failed'),
        );
      return;
    case 'transientRetry':
      turnMessageIds.delete(turnRunId);
      turnMessageIds.set(turnRunId, event.turnId);
      for (const oldest of turnMessageIds.keys())
        if (turnMessageIds.size > MAX_TURN_MESSAGE_IDS)
          turnMessageIds.delete(oldest);
      return;
  }
}

let delivery:
  | { epoch: string; ack?: number; writing?: Promise<void> }
  | undefined;
const readers = new WeakSet<ElectronDaemonOwnerClient>();
export async function subscribeDaemonSessionEvents(
  client: ElectronDaemonOwnerClient,
  lifetime: AbortSignal,
  otherLogin: OtherLogin,
): Promise<void> {
  if (
    !DAEMON_AGENT_SESSION_EVENT_PLATFORMS[hostPlatformOperatingSystem()] ||
    readers.has(client)
  )
    return;
  readers.add(client);
  const epoch = client.identity.daemonEpoch;
  if (delivery?.epoch !== epoch) {
    delivery = { epoch };
    turnMessageIds.clear();
  }
  const state = delivery;
  try {
    while (!client.signal.aborted && !lifetime.aborted) {
      const stream = await client.openStream('worker.agent.session.events', {
        ack: state.ack,
      });
      let written: Promise<void> | undefined;
      try {
        let complete = false;
        for await (const frame of stream.frames) {
          if (client.signal.aborted || lifetime.aborted) return;
          if (frame.kind === 'end') {
            complete = frame.outcome === 'completed';
            break;
          }
          const { seq, event } = frame.item;
          const arrivedAt = Date.now();
          written = (state.writing ?? Promise.resolve()).then(async () => {
            if (seq <= (state.ack ?? 0)) return;
            if (client.signal.aborted || lifetime.aborted) return;
            try {
              await writeDaemonSessionEvent(event, arrivedAt, otherLogin);
            } catch {
              logMainProcessWarn('[agent-owner] Session event writer failed', {
                kind: event.kind,
              });
            }
            state.ack = seq;
          });
          state.writing = written;
        }
        if (!complete) return;
      } finally {
        await written;
        stream.close();
      }
    }
  } finally {
    readers.delete(client);
  }
}
