import { recordedActiveInput } from '@canopy/core-runtime/node/chat/reply-wait';
import {
  readChatWatcherSnapshot,
  consumeChatWatcherTranscript,
} from './chat-state-service';
import {
  type ActiveChatInputProvider,
  type CanonicalChatAddress,
  type ChatWatcherEvidence,
  type ChatTerminalDisposition,
  type WatcherDeliveryIngressCheck,
  type ChatWatcherHeldOutcome,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  STANDALONE_CHAT_PROJECT_ID,
  isTerminalBackedInterfaceMode,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { isInputLedger } from '@canopy/desktop-shared/chat-input-delivery';
import {
  ensureBotRegistryLoaded,
  requireBotWorkspace,
} from '../project-discovery/bots/registry';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  isBotPrimaryScopeTask,
  NO_PRIMARY_CHAT_MESSAGE,
  resolveBotPrimaryAddress,
} from '../bots/primary-chat';
import { DiscoveryError } from '../project-discovery/errors';
import type { BotChatAddress } from '@canopy/desktop-shared/lib/bot-discovery';
import {
  getActiveChatIds,
  getSession,
} from '@canopy/core-runtime/node/agent/session';

async function resolveBotInputAddress(
  address: BotChatAddress,
): Promise<BotChatAddress> {
  await ensureBotRegistryLoaded();
  requireBotWorkspace(address.botId);
  const resolved = resolveBotPrimaryAddress(address);
  if (resolved.kind === 'no_primary')
    throw new DiscoveryError('not_found', NO_PRIMARY_CHAT_MESSAGE);
  return resolved.address;
}

export interface ChatLifecycleTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export async function resolveCanonicalChatAddress(
  target: ChatLifecycleTarget,
): Promise<CanonicalChatAddress | null> {
  const { resolveAuthorizedChatTarget } =
    await import('../project-discovery/chat-target');
  const { readBotEntries } = await import('../project-discovery/bots/target');
  const projectId = resolveCoworkWorkspaceId(
    target.projectId === STANDALONE_CHAT_PROJECT_ID
      ? target.worktreeId
      : target.projectId,
  );
  let taskId = target.worktreeId;
  if (target.projectId === STANDALONE_CHAT_PROJECT_ID) {
    const { resolveWorkEntryForChat } =
      await import('../lib/cowork-work-entries');
    const { entryId } = await resolveWorkEntryForChat(projectId, target.chatId);
    if (!entryId) return null;
    taskId = entryId;
  }
  const botId = botIdForProjectId(projectId);
  if (botId) {
    const address = await resolveBotInputAddress({
      botId,
      taskId: target.worktreeId,
      chatId: target.chatId,
    });
    if (
      !isBotPrimaryScopeTask(botId, address.taskId) &&
      !(await readBotEntries(botId)).some(
        (entry) => entry.id === address.taskId,
      )
    )
      return null;
    if (isBotPrimaryScopeTask(botId, address.taskId)) {
      const home = { projectId, worktreeId: address.taskId };
      const { readDaemonTurnSnapshot } =
        await import('./daemon-chat-turn-outcome');
      const snapshot = await readDaemonTurnSnapshot(home);
      if (
        !snapshot.tabsFile.tabs.some(
          (tab) => tab.id === address.chatId && tab.kind !== 'file',
        )
      )
        return null;
    }
    requireBotWorkspace(botId);
    return address;
  }
  const context = await resolveAuthorizedChatTarget(
    { projectId, taskId, chatId: target.chatId },
    { kind: 'app_advisor', chatId: target.chatId },
  );
  return context.address;
}

export async function captureChatWatcherEvidence(
  address: CanonicalChatAddress,
): Promise<ChatWatcherEvidence> {
  if ('botId' in address) {
    address = await resolveBotInputAddress(address);
  } else {
    const botId = botIdForProjectId(address.projectId);
    if (botId) {
      const resolved = await resolveBotInputAddress({
        botId,
        taskId: address.taskId,
        chatId: address.chatId,
      });
      if (botId !== APP_ADVISOR_BOT_ID) address = resolved;
    }
  }
  const { requireAuthorizedProject } =
    await import('../project-discovery/owner-policy');
  const { requireBotAccess } = await import('../project-discovery/bots/target');
  if ('botId' in address) {
    await requireBotAccess({
      kind: 'app_advisor',
      chatId: address.chatId,
    });
    return { sourceOwner: null };
  }
  const project = await requireAuthorizedProject(address.projectId, {
    kind: 'app_advisor',
    chatId: address.chatId,
  });
  return {
    sourceOwner: project.owner,
    resourceIncarnation: project.incarnation,
  };
}

export function getCanonicalChatTerminalDisposition(
  data: unknown,
  status: string,
): ChatTerminalDisposition {
  if (status === 'interrupted' || status === 'cancelled') return 'interrupted';
  if (
    status === 'failure' ||
    status === 'failed' ||
    status === 'error' ||
    (typeof data === 'object' &&
      data !== null &&
      (('type' in data && data.type === 'error') ||
        ('is_error' in data && data.is_error === true)))
  )
    return 'error';
  return 'completed';
}

export async function checkWatcherDeliveryIngress(
  request: ChatLifecycleTarget & {
    watcherFired?: unknown;
    watcherDeliveryId?: string;
  },
): Promise<Awaited<ReturnType<WatcherDeliveryIngressCheck>>> {
  if (!request.watcherFired || !request.watcherDeliveryId)
    return { allowed: true };
  try {
    const address = await resolveCanonicalChatAddress(request).catch(
      () => null,
    );
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    return await getAppAdvisorWatcherService().checkDeliveryIngress(
      request.watcherDeliveryId,
      address,
    );
  } catch {
    return { allowed: false, outcome: 'held', reason: 'runtime_unavailable' };
  }
}

export class WatcherDeliveryHeldError extends Error {
  public readonly outcome = 'held';
  public constructor(public readonly reason: ChatWatcherHeldOutcome['reason']) {
    super('Watcher delivery is held.');
    this.name = 'WatcherDeliveryHeldError';
  }
}

async function activeInputTarget(
  address: CanonicalChatAddress,
): Promise<ChatLifecycleTarget> {
  let projectId: string;
  if ('projectId' in address) {
    projectId = address.projectId;
    const botId = botIdForProjectId(projectId);
    if (botId) {
      address = await resolveBotInputAddress({
        botId,
        taskId: address.taskId,
        chatId: address.chatId,
      });
    }
  } else {
    address = await resolveBotInputAddress(address);
    projectId = requireBotWorkspace(address.botId).projectId;
  }
  return { projectId, worktreeId: address.taskId, chatId: address.chatId };
}

const daemonActiveChatInputProvider: ActiveChatInputProvider = {
  getActiveChatInput: async (address) => {
    try {
      const { isDaemonChatWatcherSourceRunning } =
        await import('./daemon-chat-watcher-source');
      if (!isDaemonChatWatcherSourceRunning()) return { state: 'unknown' };
      const target = await activeInputTarget(address);
      const { daemonActiveChatInput, readDaemonTurnSnapshot } =
        await import('./daemon-chat-turn-outcome');
      return await daemonActiveChatInput(target, () =>
        getActiveChatInputProvider({
          readSnapshot: ({ projectId, worktreeId }) =>
            readDaemonTurnSnapshot({ projectId, worktreeId }),
        }).getActiveChatInput(address),
      );
    } catch {
      return { state: 'unknown' };
    }
  },
};

export function getActiveChatInputProvider(
  options: {
    readonly readSnapshot?: typeof readChatWatcherSnapshot;
  } = {},
): ActiveChatInputProvider {
  const { readSnapshot } = options;
  if (!readSnapshot) return daemonActiveChatInputProvider;
  return {
    getActiveChatInput: async (
      address,
    ): Promise<
      Awaited<ReturnType<ActiveChatInputProvider['getActiveChatInput']>>
    > => {
      try {
        const target = await activeInputTarget(address);
        const { runtimeStateFromEvidence } =
          await import('../project-discovery/runtime-state');
        const state = await readSnapshot(target);
        const tab = state.tabsFile.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
        if (!tab) return { state: 'unknown' };
        if (isTerminalBackedInterfaceMode(tab.interfaceMode)) {
          const { getClaudeTerminalSessionService } =
            await import('../integration/claude-terminal-session-service');
          const activity =
            await getClaudeTerminalSessionService().getActiveChatInput(target);
          if (activity.state === 'active' || activity.state === 'pending')
            return activity;
          if (isInputLedger(tab.inputDelivery)) {
            const pending = tab.inputDelivery.rows.find((row) =>
              ['sending', 'pending', 'queued', 'editing'].includes(row.state),
            );
            if (pending) return { state: 'pending', inputId: pending.id };
            if (
              tab.inputDelivery.rows.some(
                (row) =>
                  row.state === 'uncertain' || row.state === 'cancelling',
              )
            )
              return { state: 'unknown' };
          }
          const pending =
            state.runtimeByChatId[target.chatId]?.queuedMessages?.[0];
          return pending
            ? { state: 'pending', inputId: pending.request.userMessageId }
            : activity;
        }
        const runtime = state.runtimeByChatId[target.chatId];
        const observed = runtimeStateFromEvidence(runtime);
        const recorded = recordedActiveInput(tab, runtime);
        if (recorded) return recorded;
        if (
          getActiveChatIds(target.projectId, target.worktreeId).includes(
            target.chatId,
          ) ||
          getSession(
            target.projectId,
            target.worktreeId,
            target.chatId,
          )?.hasPendingSteeringInput?.() === true
        )
          return { state: 'unknown' };
        return {
          state:
            observed === 'idle' ||
            observed === 'error' ||
            observed === 'interrupted'
              ? 'idle'
              : 'unknown',
        };
      } catch {
        return { state: 'unknown' };
      }
    },
  };
}

type CanonicalChatProducerContext = {
  address: CanonicalChatAddress;
  evidence: ChatWatcherEvidence;
};

export async function captureCanonicalChatProducerContext(
  target: ChatLifecycleTarget,
): Promise<CanonicalChatProducerContext | null> {
  try {
    const address = await resolveCanonicalChatAddress(target);
    return address
      ? { address, evidence: await captureChatWatcherEvidence(address) }
      : null;
  } catch {
    return null;
  }
}

export async function notifyCanonicalChatStarted(
  target: ChatLifecycleTarget,
  sourceInputId: string,
  occurredAt: string,
  context = captureCanonicalChatProducerContext(target),
): Promise<boolean> {
  const captured = await context;
  if (!captured) return false;
  occurredAt =
    (await getCanonicalInputAcceptedAt(target, sourceInputId)) ?? occurredAt;
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  await getAppAdvisorWatcherService().handleCanonicalChatStartedEvent({
    kind: 'started',
    eventId: JSON.stringify(['started', captured.address, sourceInputId]),
    ...captured,
    sourceInputId,
    occurredAt,
    observedAt: new Date().toISOString(),
  });
  return true;
}

async function getCanonicalInputAcceptedAt(
  target: ChatLifecycleTarget,
  sourceInputId: string,
): Promise<string | undefined> {
  try {
    const snapshot = await readChatWatcherSnapshot(target);
    const tab = snapshot.tabsFile.tabs.find(
      (candidate) => candidate.id === target.chatId,
    );
    if (isInputLedger(tab?.inputDelivery)) {
      const row = tab.inputDelivery.rows.find(
        (candidate) => candidate.id === sourceInputId,
      );
      if (row) return new Date(row.createdAt).toISOString();
    }
    return await consumeChatWatcherTranscript(target, async (messages) => {
      for await (const message of messages) {
        if (message.id === sourceInputId && message.role === 'user')
          return new Date(message.timestamp).toISOString();
      }
      return undefined;
    });
  } catch {
    return undefined;
  }
}
