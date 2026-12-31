import {
  AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  IPC_CHANNELS,
  type AiCreditsUsageLimitEventData,
  type CanopyUserPromptAcceptedEventData,
  type ChatStateChangedEvent,
  type PersistedChatTab,
  type UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import type { CoreChatUsageLimit } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';

export interface DaemonUsageLimit extends UsageLimitedChatTarget {
  readonly provider: 'claude' | 'codex';
  readonly detectedAt: number;
  readonly resetsAt?: number;
  readonly turnId?: string;
}

const PROVIDER_LABEL = { claude: 'Claude', codex: 'Codex' } as const;

export function savedUsageLimitNotice(
  limit: CoreChatUsageLimit | undefined,
): Pick<
  PersistedChatTab,
  'llmProviderUsageLimitBanner' | 'dismissedLlmProviderUsageLimitBannerKey'
> {
  if (!limit) return {};
  const { provider, detectedAt, resetsAt, dismissed } = limit;
  const dismissKey = `usage-limit:${provider}:${detectedAt}`;
  return {
    llmProviderUsageLimitBanner: {
      provider,
      message: `${PROVIDER_LABEL[provider]} usage limit reached.`,
      detectedAt,
      dismissKey,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    },
    ...(dismissed
      ? { dismissedLlmProviderUsageLimitBannerKey: dismissKey }
      : {}),
  };
}

const keyOf = ({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const noticed = new Map<string, string | undefined>();
interface AcceptedTurn {
  readonly id: string;
  readonly eventId: string;
}
const acceptedTurns = new Map<
  string,
  { readonly turns: readonly AcceptedTurn[]; readonly at: number }
>();
const latestOf = (turns: readonly AcceptedTurn[]): string | undefined =>
  turns[turns.length - 1]?.id;
const REMEMBERED_TURNS = 8;
const limitedTurns = new Map<string, string>();
const resumePrompts = new Map<string, string>();
const checking = new Set<string>();

export function noteReportedUsageLimit(limit: DaemonUsageLimit): void {
  if (limit.turnId !== undefined) limitedTurns.set(keyOf(limit), limit.turnId);
}

export function limitedTurnStanding(
  limit: DaemonUsageLimit,
): 'latest' | 'replaced' | 'ahead' | 'unseen' {
  const { turnId } = limit;
  const turns = acceptedTurns.get(keyOf(limit));
  if (!turns) return 'unseen';
  if (latestOf(turns.turns) === turnId) return 'latest';
  return turns.at > limit.detectedAt ||
    (turnId !== undefined && turns.turns.some(({ id }) => id === turnId))
    ? 'replaced'
    : 'ahead';
}

export function noteSavedUsageLimitNotice(
  target: UsageLimitedChatTarget,
): void {
  const key = keyOf(target);
  if (!noticed.has(key)) noticed.set(key, undefined);
}

export function showUsageLimitNotice(limit: DaemonUsageLimit): void {
  const { projectId, worktreeId, chatId, turnId } = limit;
  const key = keyOf(limit);
  if (turnId !== undefined && noticed.get(key) === turnId) return;
  noticed.set(key, turnId);
  const data: AiCreditsUsageLimitEventData & {
    canopy_turn_user_message_id?: string;
  } = {
    type: AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
    provider: limit.provider,
    detectedAt: limit.detectedAt,
    ...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt }),
    ...(turnId === undefined ? {} : { canopy_turn_user_message_id: turnId }),
  };
  sendToAllWindows(IPC_CHANNELS.chatEvent, {
    projectId,
    worktreeId,
    chatId,
    data,
  });
}

export interface FailedDaemonTurn {
  readonly target: UsageLimitedChatTarget;
  readonly turnId: string | undefined;
  readonly current: () => boolean;
}

const settleFailedTurn = async (turn: FailedDaemonTurn): Promise<void> =>
  (await import('./daemon-usage-limit-record')).settleFailedDaemonTurn(turn);

export interface AcceptedDaemonTurn {
  readonly target: UsageLimitedChatTarget;
  readonly turnId: string;
  readonly acceptedAt: number;
  readonly again: boolean;
}

const clearOlderLimit = async (turn: AcceptedDaemonTurn): Promise<void> =>
  (await import('./daemon-usage-limit-record')).clearOlderUsageLimit(turn);

function noteResumePrompts(
  scope: { readonly projectId: string; readonly worktreeId: string },
  changes: ChatStateChangedEvent['changes'],
): void {
  for (const change of changes) {
    if (
      change.type !== 'message.upserted' &&
      change.type !== 'messages.replaced'
    )
      continue;
    const messages =
      change.type === 'message.upserted' ? [change.message] : change.messages;
    for (const { id, autoResume } of messages)
      if (autoResume)
        resumePrompts.set(keyOf({ ...scope, chatId: change.chatId }), id);
  }
}

export function relayUsageLimitNotices({
  eventId,
  projectId,
  worktreeId,
  occurredAt,
  changes,
}: ChatStateChangedEvent): void {
  noteResumePrompts({ projectId, worktreeId }, changes);
  for (const change of changes) {
    if (change.type === 'tab.removed') {
      const key = keyOf({ projectId, worktreeId, chatId: change.tabId });
      noticed.delete(key);
      acceptedTurns.delete(key);
      limitedTurns.delete(key);
      resumePrompts.delete(key);
    } else if (change.type === 'tab.metadata_patched') {
      const accepted = change.patch.lastAcceptedUserMessageId;
      if (typeof accepted !== 'string') continue;
      const target = { projectId, worktreeId, chatId: change.tabId };
      const key = keyOf(target);
      const acceptedAt = Date.parse(occurredAt);
      const remembered = acceptedTurns.get(key)?.turns ?? [];
      const before = remembered.find(({ id }) => id === accepted);
      const again = before !== undefined && before.eventId !== eventId;
      acceptedTurns.set(key, {
        turns: [
          ...remembered.filter(({ id }) => id !== accepted),
          { id: accepted, eventId },
        ].slice(-REMEMBERED_TURNS),
        at: acceptedAt,
      });
      if (
        (again || limitedTurns.get(key) !== accepted) &&
        resumePrompts.get(key) !== accepted
      )
        void clearOlderLimit({
          target,
          turnId: accepted,
          acceptedAt,
          again,
        }).catch((error: unknown) =>
          logMainProcessWarn(
            '[usage-limit] Could not take a chat off the Resume list',
            error,
          ),
        );
      if (!noticed.has(key) || noticed.get(key) === accepted) continue;
      noticed.delete(key);
      const data: CanopyUserPromptAcceptedEventData = {
        type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
        canopy_turn_user_message_id: accepted,
      };
      sendToAllWindows(IPC_CHANNELS.chatEvent, { ...target, data });
    } else if (
      change.type === 'runtime.patched' &&
      change.runtime.status === 'failed'
    ) {
      const target = { projectId, worktreeId, chatId: change.chatId };
      const key = keyOf(target);
      const latest = (): string | undefined =>
        latestOf(acceptedTurns.get(key)?.turns ?? []);
      const turnId = latest() ?? limitedTurns.get(key);
      if (turnId !== undefined && noticed.get(key) === turnId) continue;
      const turnKey = JSON.stringify([key, turnId ?? null]);
      if (checking.has(turnKey)) continue;
      checking.add(turnKey);
      void settleFailedTurn({
        target,
        turnId,
        current: () => (latest() ?? turnId) === turnId,
      })
        .catch((error: unknown) =>
          logMainProcessWarn(
            '[usage-limit] Could not check a failed turn for a usage limit',
            error,
          ),
        )
        .finally(() => checking.delete(turnKey));
    }
  }
}
