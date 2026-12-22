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
import { getAttentionTracker } from '../services/attention-tracker';
import { sendUsageLimitedChatsCall } from '../canopy-runtime/daemon-usage-limited-chats-route';

/*
 * The usage-limited chats registry (CAN-9909). Core-daemon is the single
 * writer of `<data>/usage-limited-chats.json` and its resume authorization
 * side files on macOS, Linux and Windows; this module keeps the registry's
 * API for Electron main's callers and sends every read and write to the
 * daemon (`core.agent.usageLimit.*`), never touching the files. While the
 * daemon is down a call fails closed: a strict read or a claim rejects, and
 * the fire-and-forget record and clear log the failure and save nothing.
 * The attention marker and the usage-limit listeners stay here, in main.
 */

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

/**
 * Human-readable reset time for the `usage_limit` push body.
 *
 * The server composes the notification from the category and drops this text in
 * verbatim (`<branch> · resets <time>`), so whatever is sent here is what the
 * user reads on their phone. An ISO timestamp is a machine value, not copy, and
 * `new Date(NaN).toISOString()` throws outright — which would surface as a
 * rejected `recordUsageLimitedChat` on a path whose only job is to record a
 * limit. Mirrors the renderer's `formatUsageLimitTimeLabel`; that helper lives
 * under `renderer/src/lib/` and main must not import it.
 */
function formatUsageLimitResetDetail(resetsAt: number): string | undefined {
  // `0` is "no reset time" from the producing stores, not the epoch.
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

/** The entry's stored fields, display labels cut to the wire bound. */
function wireEntry(entry: UsageLimitedChatEntry): CoreAgentUsageLimitEntry {
  return {
    projectId: entry.projectId,
    worktreeId: entry.worktreeId,
    chatId: entry.chatId,
    provider: entry.provider,
    // Empty is no ID, as the stored entry reads it.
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
    // Empty is no ID, as the stored entry reads it.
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

/**
 * Return live IDs for callers while leaving the saved owner ID untouched. A
 * strict read rejects when the registry can't be read; otherwise an
 * unreadable registry, or a daemon that is down, reads as empty.
 */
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

// Every write, claim and grant call starts only after the one before it has
// answered, in call order, as the in-process write chain kept them before
// CAN-9909: a clear issued after a record never reaches the daemon first,
// and a revoke never overtakes the grant it cancels. Reads go on their own.
let mutationTail: Promise<unknown> = Promise.resolve();
function inOrder<T>(send: () => Promise<T>): Promise<T> {
  const pending = mutationTail.then(send, send);
  mutationTail = pending.catch(() => undefined);
  return pending;
}

const usageLimitRecordedListeners = new Set<
  (target: UsageLimitedChatTarget) => void
>();

/**
 * CAN-10174: told after each usage-limit record's write settles. A listener
 * runs synchronously and must not await, so it never holds the record back.
 * Every record goes through this module, so main tells its listeners once
 * core-daemon has answered the record.
 */
export function subscribeUsageLimitRecorded(
  listener: (target: UsageLimitedChatTarget) => void,
): () => void {
  usageLimitRecordedListeners.add(listener);
  return () => {
    usageLimitRecordedListeners.delete(listener);
  };
}

/**
 * CAN-10174 rule B: claims this exact interruption for its Bot's setting,
 * decided by core-daemon from the stored file inside its write chain. True
 * only for the one claim that stamped it; a stamped, newer or missing
 * interruption is false. Rejects when the claim could not be saved.
 */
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

/**
 * CAN-10174 R2: undoes the claim of this exact interruption, after the
 * Bot's setting was turned off and its check deleted, so turning it on
 * again arms the stop again. A newer interruption keeps its own claim.
 * Rejects when the release could not be saved.
 */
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
  // Callers record fire-and-forget (`void ...`): a failed save is logged,
  // never a rejection.
  try {
    OPERATIONS['core.agent.usageLimit.record'].result.parse(
      await inOrder(() =>
        sendUsageLimitedChatsCall({
          operation: 'core.agent.usageLimit.record',
          params: { entry: wireEntry(currentEntry) },
        }),
      ),
    );
  } catch (error) {
    logFailure(error);
  }
  if (!currentEntry.resumeReason || currentEntry.resumeReason === 'usage_limit')
    for (const listener of usageLimitRecordedListeners) {
      try {
        listener(currentEntry);
      } catch {
        // A listener never fails the record.
      }
    }
  // A usage limit is the purest form of "you are the blocker": the agent cannot
  // make progress until a human switches accounts or waits out the reset.
  // `app_shutdown` is excluded — that is the app stopping, not the user being
  // asked for anything, and `recordInterruptedChats` is its own path anyway.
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

/**
 * A record of an interrupted chat. `turnStartedAt`, when known, is when the
 * interrupted turn started. It is never stored.
 */
export type InterruptedChatRecord = UsageLimitedChatEntry & {
  turnStartedAt?: number;
};

/**
 * Shutdown must await durable recovery writes; preserve existing usage/auth
 * reasons. A later shutdown record whose turn is known to have started after
 * a stored shutdown entry belongs to a later interruption: the entry gives way
 * to it, even when the entry has its own turn. Otherwise a stored shutdown
 * entry without its turn takes the record's turn, and one with a turn keeps
 * it. Other reasons never take another record's turn: it could belong to a
 * later interruption. Core-daemon decides it inside its write chain.
 */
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

/**
 * Whether a quit recorded this chat's turn as still running (CAN-7612): an
 * `app_shutdown` entry for the chat that names the turn, or names no turn.
 * Restart cleanup treats it as evidence the turn was cut off, whatever its
 * transcript suggests. An unreadable registry is reported as a record, since
 * absence cannot be established. Matching on the chat alone is deliberate:
 * migration knows only the chat, and a false match keeps the safe default.
 */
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

/** Dismissing queue history must not revive an explicitly stopped auto-resume. */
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
  /**
   * Epoch ms captured before the send/resume that this clear completes. Only an
   * entry detected strictly before that instant is removed.
   *
   * Resuming clears the registry entry *after* dispatching the resume prompt,
   * so a turn that immediately re-hits the usage limit records a NEW entry
   * before the clear runs. Without this guard that clear deletes the fresh
   * record, and the chat vanishes from "Resume interrupted sessions" with no
   * way back to it. Omit the option for callers that are not finishing a
   * dispatch (an already-accepted turn has no in-flight record to protect).
   */
  readonly onlyIfDetectedBefore?: number;
  /** Remove only this exact interruption, preserving a newer replacement. */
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
  // Like the record, a failed clear is logged, never a rejection.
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
  // A preserved record means the chat is usage-limited again right now, so its
  // attention marker belongs to that new block, not to the one we just
  // finished resuming — dropping it here would leave a blocked chat unbadged.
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

/** Serialized after any in-flight grant write so cancellation cannot leave it behind. */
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
      // Real branch/worktree name is resolved by the list IPC handler; default
      // to the id so the field is always populated.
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
        // Recorded kind (falls back to single-repo only for legacy entries
        // predating the field); the list IPC prefers the live index type.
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
