import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import type { ChatRuntimeState } from '@canopy/desktop-shared/types';
import type { CommittedChatScope } from '../lib/committed-chat-scope';
import { deriveWorktreeChatBadgesSummary } from '../lib/chat-badge-sync';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import {
  sessionChatBackgroundTasks,
  sessionChatTurnFromState,
} from './session-chat-scope-reads';

const TURN_IN_PROGRESS: ReadonlySet<ChatRuntimeState['status']> = new Set<
  ChatRuntimeState['status']
>(['queued', 'starting', 'streaming', 'awaiting_input', 'completing']);

function turnOf(runtime: ChatRuntimeState): string | undefined {
  const active = runtime.activeTurn;
  return active && `${active.userMessageId}@${active.startedAt}`;
}

export interface DaemonChatWork {
  readonly isStreaming: boolean;
  readonly backgroundTasks: number;
  readonly turn?: string;
  readonly steering?: string;
}

export interface DaemonChatScopeStatus {
  readonly hasUnread: boolean;
  readonly awaitingApproval: boolean;
  readonly lastActivityAt?: number;
  readonly work: ReadonlyMap<string, DaemonChatWork>;
}

const statuses = new Map<string, DaemonChatScopeStatus>();

const turnFacts = new Map<string, string>();

function turnFactsOf({ tabsFile }: CommittedChatScope): string {
  const chats = tabsFile.tabs
    .map((tab) => [
      tab.id,
      tab.lastAcceptedUserMessageId ?? '',
      Object.entries(tab.unacceptedTurnEnds ?? {}).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
      Object.entries(tab.turnEnds ?? {})
        .map(([messageId, { endedAt }]) => `${messageId}@${endedAt}`)
        .sort(),
    ])
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
  const questions = (tabsFile.pendingQuestions ?? [])
    .filter(
      ({ answeredAt, dismissedAt }) =>
        answeredAt === undefined && dismissedAt === undefined,
    )
    .map(({ chatId, requestId }) => `${chatId}\0${requestId}`)
    .sort();
  return JSON.stringify([chats, questions]);
}

function scopeKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

function sameWork(
  left: ReadonlyMap<string, DaemonChatWork> | undefined,
  right: ReadonlyMap<string, DaemonChatWork>,
): boolean {
  if ((left?.size ?? 0) !== right.size) return false;
  return Array.from(right).every(([chatId, next]) => {
    const before = left?.get(chatId);
    return (
      before?.isStreaming === next.isStreaming &&
      before.backgroundTasks === next.backgroundTasks &&
      before.turn === next.turn &&
      before.steering === next.steering
    );
  });
}

export function recordDaemonChatScopeStatus(
  workspaceId: string,
  worktreeId: string,
  state: CommittedChatScope,
): void {
  const { tabsFile, runtimeByChatId } = state;
  const summary = deriveWorktreeChatBadgesSummary(tabsFile);
  const work = new Map<string, DaemonChatWork>();
  let lastActivityAt: number | undefined;
  for (const tab of tabsFile.tabs) {
    const runtime = runtimeByChatId[tab.id];
    if (!runtime) continue;
    if (runtime.lastActivityAt !== undefined)
      lastActivityAt = Math.max(lastActivityAt ?? 0, runtime.lastActivityAt);
    const isStreaming = TURN_IN_PROGRESS.has(runtime.status);
    const turn = sessionChatTurnFromState(runtime.turn);
    const backgroundTasks = turn ? sessionChatBackgroundTasks(turn) : 0;
    const active = isStreaming ? turnOf(runtime) : undefined;
    if (isStreaming || backgroundTasks > 0)
      work.set(tab.id, {
        isStreaming,
        backgroundTasks,
        ...(active && { turn: active }),
        ...(active &&
          runtime.steeringCapabilities && {
            steering: JSON.stringify(runtime.steeringCapabilities),
          }),
      });
  }
  const key = scopeKey(workspaceId, worktreeId);
  const previous = statuses.get(key);
  const next: DaemonChatScopeStatus = {
    hasUnread: summary.unreadChats.length > 0,
    awaitingApproval: summary.approvalChats.length > 0,
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    work,
  };
  statuses.set(key, next);
  if (
    previous?.hasUnread !== next.hasUnread ||
    previous.awaitingApproval !== next.awaitingApproval
  )
    requestDesktopSessionSnapshotInvalidation('runtime-status.chat-badges');
  const facts = turnFactsOf(state);
  const factsBefore = turnFacts.get(key);
  turnFacts.set(key, facts);
  if (
    !sameWork(previous?.work, work) ||
    (factsBefore !== undefined && factsBefore !== facts)
  )
    requestDesktopSessionSnapshotInvalidation('runtime-status.session-refresh');
}

export function recordDaemonChatActivity(
  workspaceId: string,
  worktreeId: string,
  lastActivityAt: number,
): void {
  const key = scopeKey(workspaceId, worktreeId);
  const status = statuses.get(key);
  if (status && lastActivityAt > (status.lastActivityAt ?? 0))
    statuses.set(key, { ...status, lastActivityAt });
}

export function daemonChatScopeStatus(
  workspaceId: string,
  worktreeId: string,
): DaemonChatScopeStatus | undefined {
  return statuses.get(scopeKey(workspaceId, worktreeId));
}

export function getActiveChatIdsOfAnyHost(
  workspaceId: string,
  worktreeId: string,
): string[] {
  const active = new Set(getActiveChatIds(workspaceId, worktreeId));
  const work = daemonChatScopeStatus(workspaceId, worktreeId)?.work;
  for (const [chatId, { isStreaming }] of Array.from(work ?? []))
    if (isStreaming) active.add(chatId);
  return Array.from(active);
}

export function resetDaemonChatScopeStatusForTests(): void {
  statuses.clear();
  turnFacts.clear();
}
