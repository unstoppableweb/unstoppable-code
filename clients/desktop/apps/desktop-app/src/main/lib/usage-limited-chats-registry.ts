import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type AgentProviderType,
  type ChatActiveSessions,
  type UsageLimitedChatEntry,
  type ResumeQueueEntry,
  type UsageLimitedChatGroup,
  type UsageLimitedChatItem,
  type UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import {
  CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS as OPERATIONS,
  CORE_AGENT_USAGE_LIMIT_MAX_LABEL,
  type CoreAgentUsageLimitEntry,
} from '@canopy/protocol/canopy-core';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getAttentionTracker } from '../services/attention-tracker';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { sendUsageLimitedChatsCall } from '../canopy-runtime/daemon-usage-limited-chats-route';

const NON_WORKTREE_CHAT_PROJECT_IDS = new Set<string>([
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function hasWorktreeChatIdentity(target: UsageLimitedChatTarget): boolean {
  return (
    !NON_WORKTREE_CHAT_PROJECT_IDS.has(target.projectId) &&
    target.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

function currentWorktreeId(target: UsageLimitedChatTarget): string {
  return !hasWorktreeChatIdentity(target)
    ? target.worktreeId
    : worktreeIdForSavedReference(target.projectId, target.worktreeId);
}

function formatUsageLimitResetDetail(resetsAt: number): string | undefined {
  if (resetsAt === 0) {
    return undefined;
  }
  const when = new Date(resetsAt);
  if (!Number.isFinite(when.getTime())) {
    return undefined;
  }
  const sameDay = when.toDateString() === new Date().toDateString();
  const label = sameDay
    ? when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : when.toLocaleString([], {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      });
  return `resets ${label}`;
}

function currentTargetKey(target: UsageLimitedChatTarget): string {
  return `${target.projectId}/${currentWorktreeId(target)}/${target.chatId}`;
}

function displayWorkspaceId(entry: UsageLimitedChatEntry): string {
  return entry.projectId === STANDALONE_CHAT_PROJECT_ID
    ? entry.worktreeId
    : entry.projectId;
}

function displayWorkspaceType(
  entry: UsageLimitedChatEntry,
): UsageLimitedChatGroup['workspaceType'] {
  return entry.projectId === STANDALONE_CHAT_PROJECT_ID
    ? 'cowork'
    : (entry.workspaceType ?? 'single-repo');
}

function wireTarget(target: UsageLimitedChatTarget): UsageLimitedChatTarget {
  return {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  };
}

function movedFlatChatKey(
  target: UsageLimitedChatTarget,
): UsageLimitedChatTarget | undefined {
  if (
    target.worktreeId === COWORK_HOME_WORKTREE_ID ||
    target.projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(target.projectId) ||
    isChatStateConstructionAdmitted()
  )
    return undefined;
  return {
    projectId: target.projectId,
    worktreeId: COWORK_HOME_WORKTREE_ID,
    chatId: target.chatId,
  };
}

function wireEntry(entry: UsageLimitedChatEntry): CoreAgentUsageLimitEntry {
  return {
    projectId: entry.projectId,
    worktreeId: entry.worktreeId,
    chatId: entry.chatId,
    provider: entry.provider,
    ...(entry.interruptedUserMessageId && {
      interruptedUserMessageId: entry.interruptedUserMessageId,
    }),
    detectedAt: entry.detectedAt,
    ...(entry.usageResumeAccountEmail !== undefined && {
      usageResumeAccountEmail: entry.usageResumeAccountEmail,
    }),
    ...(entry.resetsAt !== undefined && { resetsAt: entry.resetsAt }),
    ...(entry.resumeReason !== undefined && {
      resumeReason: entry.resumeReason,
    }),
    ...(entry.accountProxyAutoResumeSuppressed === true && {
      accountProxyAutoResumeSuppressed: true,
    }),
    ...(entry.usageResumeAutoArmedAt !== undefined && {
      usageResumeAutoArmedAt: entry.usageResumeAutoArmedAt,
    }),
    ...(entry.accountProxyConnectionId && {
      accountProxyConnectionId: entry.accountProxyConnectionId,
    }),
    ...(entry.authenticationAttemptId !== undefined && {
      authenticationAttemptId: entry.authenticationAttemptId,
    }),
    workspaceName: entry.workspaceName.slice(
      0,
      CORE_AGENT_USAGE_LIMIT_MAX_LABEL,
    ),
    chatTitle: entry.chatTitle.slice(0, CORE_AGENT_USAGE_LIMIT_MAX_LABEL),
    ...(entry.workspaceType !== undefined && {
      workspaceType: entry.workspaceType,
    }),
  };
}

function logFailure(error: unknown): void {
  // eslint-disable-next-line no-console
  console.error('Failed to persist usage-limited chats registry:', error);
}

export async function readUsageLimitedChats(
  strict = false,
): Promise<UsageLimitedChatEntry[]> {
  try {
    const { entries } = OPERATIONS['core.agent.usageLimit.list'].result.parse(
      await sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.list',
        params: {},
      }),
    );
    return entries;
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

let mutationTail: Promise<unknown> = Promise.resolve();
function inOrder<T>(send: () => Promise<T>): Promise<T> {
  const pending = mutationTail.then(send, send);
  mutationTail = pending.catch(() => undefined);
  return pending;
}

const usageLimitRecordedListeners = new Set<
  (target: UsageLimitedChatTarget) => void
>();

export function subscribeUsageLimitRecorded(
  listener: (target: UsageLimitedChatTarget) => void,
): () => void {
  usageLimitRecordedListeners.add(listener);
  return () => {
    usageLimitRecordedListeners.delete(listener);
  };
}

export async function claimUsageResumeAutoArm(
  target: UsageLimitedChatTarget,
  interruption: { detectedAt: number; userMessageId: string },
  armedAt: number,
): Promise<boolean> {
  const { claimed } = OPERATIONS[
    'core.agent.usageLimit.claimAutoArm'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.claimAutoArm',
        params: {
          target: wireTarget(target),
          interruption: {
            detectedAt: interruption.detectedAt,
            userMessageId: interruption.userMessageId,
          },
          armedAt,
        },
      }),
    ),
  );
  return claimed;
}

export async function releaseUsageResumeAutoArm(
  target: UsageLimitedChatTarget,
  interruption: { detectedAt: number; userMessageId: string },
): Promise<void> {
  OPERATIONS['core.agent.usageLimit.releaseAutoArm'].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.releaseAutoArm',
        params: {
          target: wireTarget(target),
          interruption: {
            detectedAt: interruption.detectedAt,
            userMessageId: interruption.userMessageId,
          },
        },
      }),
    ),
  );
}

export async function recordUsageLimitedChat(
  entry: UsageLimitedChatEntry,
): Promise<void> {
  const currentEntry = {
    ...entry,
    worktreeId: currentWorktreeId(entry),
  };
  let recorded = false;
  try {
    OPERATIONS['core.agent.usageLimit.record'].result.parse(
      await inOrder(() =>
        sendUsageLimitedChatsCall({
          operation: 'core.agent.usageLimit.record',
          params: { entry: wireEntry(currentEntry) },
        }),
      ),
    );
    recorded = true;
  } catch (error) {
    logFailure(error);
  }
  const moved = movedFlatChatKey(currentEntry);
  if (recorded && moved)
    await clearUsageLimitedChat(moved, {
      onlyIfDetectedBefore: currentEntry.detectedAt,
    });
  if (!currentEntry.resumeReason || currentEntry.resumeReason === 'usage_limit')
    for (const listener of usageLimitRecordedListeners) {
      try {
        listener(currentEntry);
      } catch {}
    }
  if (currentEntry.resumeReason === 'app_shutdown') {
    return;
  }
  const resetDetail =
    currentEntry.resetsAt !== undefined
      ? formatUsageLimitResetDetail(currentEntry.resetsAt)
      : undefined;
  getAttentionTracker().mark({
    projectId: currentEntry.projectId,
    worktreeId: currentEntry.worktreeId,
    chatId: currentEntry.chatId,
    state: 'blocked',
    sourceId: 'usage-limit',
    reason:
      currentEntry.resumeReason === 'authentication'
        ? 'auth_required'
        : 'usage_limit',
    ...(resetDetail !== undefined ? { detail: resetDetail } : {}),
  });
}

export type InterruptedChatRecord = UsageLimitedChatEntry & {
  turnStartedAt?: number;
};

export async function recordInterruptedChats(
  entries: readonly InterruptedChatRecord[],
): Promise<void> {
  OPERATIONS['core.agent.usageLimit.recordInterrupted'].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.recordInterrupted',
        params: {
          entries: entries.map((entry) => ({
            ...wireEntry(entry),
            ...(entry.turnStartedAt !== undefined && {
              turnStartedAt: entry.turnStartedAt,
            }),
          })),
        },
      }),
    ),
  );
}

export async function hasShutdownRecordForTurn(
  chatId: string,
  userMessageId: string,
): Promise<boolean> {
  let entries: UsageLimitedChatEntry[];
  try {
    entries = await readUsageLimitedChats(true);
  } catch {
    return true;
  }
  return entries.some(
    (entry) =>
      entry.resumeReason === 'app_shutdown' &&
      entry.chatId === chatId &&
      (entry.interruptedUserMessageId === undefined ||
        entry.interruptedUserMessageId === userMessageId),
  );
}

export async function suppressDismissedAccountProxyRecovery(
  attempts: ResumeQueueEntry[],
): Promise<void> {
  const interruptions: {
    target: UsageLimitedChatTarget;
    interruptionId: string;
  }[] = [];
  for (const entry of attempts) {
    if (
      !entry.accountProxyConnectionId ||
      entry.target.kind !== 'chat' ||
      (entry.status !== 'stopped' &&
        entry.status !== 'failed' &&
        entry.status !== 'skipped')
    )
      continue;
    interruptions.push({
      target: wireTarget(entry.target),
      interruptionId: entry.interruptionId,
    });
  }
  if (!interruptions.length) return;
  OPERATIONS['core.agent.usageLimit.suppressAccountProxyRecovery'].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.suppressAccountProxyRecovery',
        params: { interruptions },
      }),
    ),
  );
}

export interface ClearUsageLimitedChatOptions {
  readonly onlyIfDetectedBefore?: number;
  readonly onlyIfDetectedAt?: number;
}

export async function clearAuthenticationInterruptedChat(
  target: UsageLimitedChatTarget,
  attemptId: string,
): Promise<void> {
  OPERATIONS['core.agent.usageLimit.clearAuthentication'].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.clearAuthentication',
        params: { target: wireTarget(target), attemptId },
      }),
    ),
  );
}

export async function clearUsageLimitedChat(
  target: UsageLimitedChatTarget,
  options?: ClearUsageLimitedChatOptions,
): Promise<void> {
  let preservedNewerRecord = false;
  try {
    ({ preservedNewerRecord } = OPERATIONS[
      'core.agent.usageLimit.clear'
    ].result.parse(
      await inOrder(() =>
        sendUsageLimitedChatsCall({
          operation: 'core.agent.usageLimit.clear',
          params: {
            target: wireTarget(target),
            ...(options?.onlyIfDetectedBefore !== undefined && {
              onlyIfDetectedBefore: options.onlyIfDetectedBefore,
            }),
            ...(options?.onlyIfDetectedAt !== undefined && {
              onlyIfDetectedAt: options.onlyIfDetectedAt,
            }),
          },
        }),
      ),
    ));
  } catch (error) {
    logFailure(error);
  }
  const moved = movedFlatChatKey(target);
  if (moved) await clearUsageLimitedChat(moved, options);
  if (preservedNewerRecord) return;
  getAttentionTracker().clear(
    target.projectId,
    target.worktreeId,
    target.chatId,
    'usage-limit',
  );
}

export async function recordCodexAuthenticationGrant(
  attemptId: string,
  authFingerprint: string,
): Promise<void> {
  OPERATIONS[
    'core.agent.usageLimit.recordCodexAuthenticationGrant'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.recordCodexAuthenticationGrant',
        params: { attemptId, authFingerprint },
      }),
    ),
  );
}

export async function revokeCodexAuthenticationGrant(
  attemptId: string,
): Promise<void> {
  OPERATIONS[
    'core.agent.usageLimit.revokeCodexAuthenticationGrant'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.revokeCodexAuthenticationGrant',
        params: { attemptId },
      }),
    ),
  );
}

export async function hasCodexAuthenticationGrant(
  attemptId: string,
  authFingerprint: string,
): Promise<boolean> {
  const { granted } = OPERATIONS[
    'core.agent.usageLimit.hasCodexAuthenticationGrant'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.hasCodexAuthenticationGrant',
        params: { attemptId, authFingerprint },
      }),
    ),
  );
  return granted;
}

export async function claimCodexAuthenticationResume(
  key: string,
  equivalentKeys: readonly string[] = [key],
): Promise<boolean> {
  const { claimed } = OPERATIONS[
    'core.agent.usageLimit.claimCodexAuthenticationResume'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.claimCodexAuthenticationResume',
        params: { key, equivalentKeys: [...equivalentKeys] },
      }),
    ),
  );
  return claimed;
}

export async function clearCodexAuthenticationResumeClaim(
  key: string | readonly string[],
): Promise<void> {
  const keys = typeof key === 'string' ? [key] : [...key];
  if (!keys.length) return;
  OPERATIONS[
    'core.agent.usageLimit.clearCodexAuthenticationResumeClaim'
  ].result.parse(
    await inOrder(() =>
      sendUsageLimitedChatsCall({
        operation: 'core.agent.usageLimit.clearCodexAuthenticationResumeClaim',
        params: { keys },
      }),
    ),
  );
}

export function buildUsageLimitedChatGroups(
  entries: UsageLimitedChatEntry[],
  provider: AgentProviderType,
  activeSessions: ChatActiveSessions,
  isRealWorkspaceTarget: (target: UsageLimitedChatTarget) => boolean,
): UsageLimitedChatGroup[] {
  const activeTurnTargets = new Set(
    (activeSessions.sessions ?? [])
      .filter((s) => s.turnActive)
      .map((s) =>
        currentTargetKey({
          projectId: s.projectId,
          worktreeId: s.worktreeId,
          chatId: s.chatId,
        }),
      ),
  );
  const groups = new Map<string, UsageLimitedChatGroup>();
  for (const entry of entries) {
    if (entry.provider !== provider) continue;
    if (!isRealWorkspaceTarget(entry)) continue;
    if (activeTurnTargets.has(currentTargetKey(entry))) continue;
    const item: UsageLimitedChatItem = {
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
      chatId: entry.chatId,
      provider: entry.provider,
      ...(entry.accountProxyConnectionId
        ? { accountProxyConnectionId: entry.accountProxyConnectionId }
        : {}),
      chatTitle: entry.chatTitle,
      detectedAt: entry.detectedAt,
      worktreeName: entry.worktreeId,
      ...(typeof entry.resetsAt === 'number'
        ? { resetsAt: entry.resetsAt }
        : {}),
      authenticationAttemptId: entry.authenticationAttemptId,
      resumeReason: entry.resumeReason ?? 'usage_limit',
    };
    const workspaceId = displayWorkspaceId(entry);
    const existing = groups.get(workspaceId);
    if (existing) {
      existing.chats.push(item);
    } else {
      groups.set(workspaceId, {
        workspaceId,
        workspaceName: entry.workspaceName,
        workspaceType: displayWorkspaceType(entry),
        chats: [item],
      });
    }
  }
  for (const group of Array.from(groups.values())) {
    group.chats.sort((a, b) => a.detectedAt - b.detectedAt);
  }
  return Array.from(groups.values()).sort((a, b) =>
    a.workspaceName.localeCompare(b.workspaceName),
  );
}
