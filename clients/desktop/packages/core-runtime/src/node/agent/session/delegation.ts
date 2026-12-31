import type { ChatQueueTarget } from '@canopy/agent-transcript/chat-state/types';
import {
  backgroundTaskCount,
  blocksClose as selectBlocksClose,
  hasBackgroundWork as selectHasBackgroundWork,
} from '@canopy/agent-transcript/lib/background-work';
import {
  getLiveBackgroundTasksForChat,
  listLiveBackgroundTaskOwners,
  subscribeLiveBackgroundTasks,
} from './runtime-port';
import { buildChatSessionKey } from './session-key';
import {
  BACKGROUND_WORK_CHAT_REFUSAL,
  BACKGROUND_WORK_REMOVAL_REFUSAL,
  LIVE_DELEGATES_CHAT_REFUSAL,
  LIVE_DELEGATES_REMOVAL_REFUSAL,
  LiveDelegationsError,
  type ActivityLiveBgTask,
  type AgentSessionBackgroundWorkTarget,
  type CloseBlockReason,
  type DelegationActivityEntry,
  type DelegationLifecycle,
} from './types';

/**
 * Separate from root-turn state: children keep resources alive without
 * blocking the chat queue. `count` is slot holders only (running or starting
 * work); `queued` is work waiting for a slot, which holds no resources.
 */
const counts = new Map<
  string,
  { sessionKey: string; count: number; queued: number }
>();

type DelegationActivityListener = (entry: DelegationActivityEntry) => void;

const listeners = new Set<DelegationActivityListener>();

function aggregate(sessionKey: string): DelegationActivityEntry {
  let live = 0;
  let queued = 0;
  for (const entry of Array.from(counts.values()))
    if (entry.sessionKey === sessionKey) {
      live += entry.count;
      queued += entry.queued;
    }
  return { sessionKey, live, queued };
}

function notify(entry: DelegationActivityEntry): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(entry);
    } catch {
      // A failing observer must not break the broker's activity callback.
    }
  }
}

export function setDelegationActivity(
  owner: string,
  sessionKey: string,
  count: number,
  queued = 0,
): void {
  const previousKey = counts.get(owner)?.sessionKey;
  const affected =
    previousKey !== undefined && previousKey !== sessionKey
      ? [previousKey, sessionKey]
      : [sessionKey];
  const before = new Map(
    affected.map((key): [string, DelegationActivityEntry] => [
      key,
      aggregate(key),
    ]),
  );
  if (count > 0 || queued > 0) counts.set(owner, { sessionKey, count, queued });
  else counts.delete(owner);
  for (const key of affected) {
    const after = aggregate(key);
    const prior = before.get(key);
    if (
      prior === undefined ||
      prior.live !== after.live ||
      prior.queued !== after.queued
    )
      notify(after);
  }
}

/** Slot holders only: wake lock, resource guard and client retention. */
export function activeDelegationCount(sessionKey?: string): number {
  let total = 0;
  for (const entry of Array.from(counts.values()))
    if (!sessionKey || entry.sessionKey === sessionKey) total += entry.count;
  return total;
}

/** Work waiting for a slot. */
export function queuedDelegationCount(sessionKey?: string): number {
  let total = 0;
  for (const entry of Array.from(counts.values()))
    if (!sessionKey || entry.sessionKey === sessionKey) total += entry.queued;
  return total;
}

/** Any running, starting or queued delegated work, e.g. to keep it live. */
export function hasLiveDelegations(sessionKey?: string): boolean {
  for (const entry of Array.from(counts.values()))
    if (
      (!sessionKey || entry.sessionKey === sessionKey) &&
      entry.count + entry.queued > 0
    )
      return true;
  return false;
}

/** Every root chat with live or queued delegates, aggregated across owners. */
export function listDelegationActivity(): DelegationActivityEntry[] {
  const sessionKeys = new Set<string>();
  for (const entry of Array.from(counts.values()))
    if (entry.count + entry.queued > 0) sessionKeys.add(entry.sessionKey);
  return Array.from(sessionKeys, aggregate);
}

/** Fires when a chat's aggregate changes, including the change to 0/0. */
export function subscribeDelegationActivity(
  listener: (entry: DelegationActivityEntry) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** The chat a delegation session key names, or null for another key shape. */
export function parseDelegationSessionKey(
  sessionKey: string,
): { projectId: string; worktreeId: string; chatId: string } | null {
  const parts = sessionKey.split('/');
  if (parts.length !== 3) return null;
  const [projectId, worktreeId, chatId] = parts;
  if (!projectId || !worktreeId || !chatId) return null;
  return { projectId, worktreeId, chatId };
}

function hasLiveDelegationsWithPrefix(prefix: string): boolean {
  for (const entry of Array.from(counts.values()))
    if (entry.sessionKey.startsWith(prefix) && entry.count + entry.queued > 0)
      return true;
  return false;
}

/** Live delegates in one chat. */
export function chatHasLiveDelegations(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return hasLiveDelegations(buildChatSessionKey(projectId, worktreeId, chatId));
}

/** Live delegates in any chat of a worktree or Work Entry. */
export function worktreeHasLiveDelegations(
  projectId: string,
  worktreeId: string,
): boolean {
  return hasLiveDelegationsWithPrefix(`${projectId}/${worktreeId}/`);
}

/** Live delegates in any chat of a workspace. */
export function workspaceHasLiveDelegations(projectId: string): boolean {
  return hasLiveDelegationsWithPrefix(`${projectId}/`);
}

/** Refuses in-app removal of a worktree or Work Entry with live delegates. */
export function assertNoLiveDelegationsInWorktree(
  projectId: string,
  worktreeId: string,
): void {
  if (worktreeHasLiveDelegations(projectId, worktreeId))
    throw new LiveDelegationsError(LIVE_DELEGATES_REMOVAL_REFUSAL);
}

/** Refuses in-app removal of a workspace with live delegates. */
export function assertNoLiveDelegationsInWorkspace(projectId: string): void {
  if (workspaceHasLiveDelegations(projectId))
    throw new LiveDelegationsError(LIVE_DELEGATES_REMOVAL_REFUSAL);
}

let installedLifecycle: DelegationLifecycle | undefined;

/** The disabled developer feature does not load its runtime on normal app paths. */
export function installDelegationLifecycle(
  lifecycle: DelegationLifecycle,
): void {
  installedLifecycle = lifecycle;
}

export function hasDelegationLifecycle(): boolean {
  if (!installedLifecycle) return false;
  return installedLifecycle.isInstalled?.() ?? true;
}

/** Whether teardown of this scope must close delegation state. */
export function needsDelegationScopeClose(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  if (!installedLifecycle) return false;
  return installedLifecycle.needsScopeClose?.(scope) ?? true;
}

export function claimDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installedLifecycle?.claimDelivery(target, deliveryId) ?? false;
}

export function releaseDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installedLifecycle?.releaseDelivery(target, deliveryId);
}

/** Permanently prevents an ambiguous or abandoned delivery from being replayed. */
export function retireDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installedLifecycle?.retireDelivery(target, deliveryId);
}

export function shutdownDelegationLifecycle(): Promise<void> {
  return installedLifecycle?.shutdown() ?? Promise.resolve();
}

export function revokeDelegationLifecycle(
  harnessId?: string,
  options?: { readonly retainOnFailure?: boolean },
): Promise<void> {
  return installedLifecycle?.revoke?.(harnessId, options) ?? Promise.resolve();
}

export function closeDelegationScope(
  target: Omit<ChatQueueTarget, 'chatId'> & { chatId?: string },
): Promise<void> {
  return installedLifecycle?.closeScope?.(target) ?? Promise.resolve();
}

export function isDelegationDeliveryActive(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installedLifecycle?.isDeliveryActive(target, deliveryId) ?? false;
}

// --- Background work ---

interface BackgroundWorkTargetScope {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  liveTasks: ActivityLiveBgTask[];
}

function getDelegationCounts(sessionKey: string): {
  live: number;
  queued: number;
} {
  return {
    live: activeDelegationCount(sessionKey),
    queued: queuedDelegationCount(sessionKey),
  };
}

function getChatBackgroundWork(
  projectId: string,
  worktreeId: string,
  chatId: string,
): { hasBackgroundWork: boolean; blocksClose: boolean } {
  const sessionKey = buildChatSessionKey(projectId, worktreeId, chatId);
  const delegations = getDelegationCounts(sessionKey);
  const liveTasks =
    getLiveBackgroundTasksForChat(projectId, worktreeId, chatId) ?? [];
  return {
    hasBackgroundWork: selectHasBackgroundWork(delegations, liveTasks),
    blocksClose: selectBlocksClose(delegations, liveTasks),
  };
}

function scopeHasBackgroundWork(
  prefix: string,
  blockingOnly: boolean,
): boolean {
  return listBackgroundWorkTargets().some(
    (target) =>
      target.sessionKey.startsWith(prefix) &&
      (blockingOnly ? target.blocksClose : target.hasBackgroundWork),
  );
}

/** Whether any chat in this worktree blocks close. */
export function worktreeBlocksClose(
  projectId: string,
  worktreeId: string,
): boolean {
  return scopeHasBackgroundWork(`${projectId}/${worktreeId}/`, true);
}

/** The reason a chat cannot close, or null; delegates keep priority and their copy. */
export function chatCloseBlockReason(
  projectId: string,
  worktreeId: string,
  chatId: string,
): CloseBlockReason | null {
  if (chatHasLiveDelegations(projectId, worktreeId, chatId)) return 'delegates';
  return getChatBackgroundWork(projectId, worktreeId, chatId).blocksClose
    ? 'background'
    : null;
}

/** Refuses closing or archiving a chat while close-blocking work is live. */
export function assertChatCanClose(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  const reason = chatCloseBlockReason(projectId, worktreeId, chatId);
  if (reason === 'delegates')
    throw new LiveDelegationsError(LIVE_DELEGATES_CHAT_REFUSAL);
  if (reason === 'background')
    throw new LiveDelegationsError(BACKGROUND_WORK_CHAT_REFUSAL);
}

/** Refuses removing a worktree or Work Entry while close-blocking work is live. */
export function assertWorktreeCanBeRemoved(
  projectId: string,
  worktreeId: string,
): void {
  if (worktreeHasLiveDelegations(projectId, worktreeId))
    throw new LiveDelegationsError(LIVE_DELEGATES_REMOVAL_REFUSAL);
  if (worktreeBlocksClose(projectId, worktreeId))
    throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
}

/** Refuses removing a workspace or project while close-blocking work is live. */
export function assertWorkspaceCanBeRemoved(projectId: string): void {
  if (workspaceHasLiveDelegations(projectId))
    throw new LiveDelegationsError(LIVE_DELEGATES_REMOVAL_REFUSAL);
  if (scopeHasBackgroundWork(`${projectId}/`, true))
    throw new LiveDelegationsError(BACKGROUND_WORK_REMOVAL_REFUSAL);
}

/** Current background-work answer for each live-task or delegation owner. */
export function listBackgroundWorkTargets(): AgentSessionBackgroundWorkTarget[] {
  const targets = new Map<string, BackgroundWorkTargetScope>();

  for (const owner of listLiveBackgroundTaskOwners()) {
    targets.set(owner.sessionKey, {
      ...owner,
      liveTasks: owner.liveTasks,
    });
  }

  for (const entry of listDelegationActivity()) {
    if (targets.has(entry.sessionKey)) continue;
    const target = parseDelegationSessionKey(entry.sessionKey);
    if (!target) continue;
    targets.set(entry.sessionKey, {
      sessionKey: entry.sessionKey,
      ...target,
      liveTasks:
        getLiveBackgroundTasksForChat(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ) ?? [],
    });
  }

  return Array.from(targets.values(), (target) => {
    const delegations = getDelegationCounts(target.sessionKey);
    return {
      sessionKey: target.sessionKey,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      hasBackgroundWork: selectHasBackgroundWork(delegations, target.liveTasks),
      blocksClose: selectBlocksClose(delegations, target.liveTasks),
      backgroundTasks: backgroundTaskCount(delegations, target.liveTasks),
    };
  });
}

/** Observe task and delegation changes for one or more session keys. */
export function subscribeBackgroundWork(
  listener: (sessionKey: string) => void,
): () => void {
  const unsubscribeLiveTasks = subscribeLiveBackgroundTasks(listener);
  const unsubscribeDelegations = subscribeDelegationActivity((entry) => {
    listener(entry.sessionKey);
  });
  return (): void => {
    unsubscribeLiveTasks();
    unsubscribeDelegations();
  };
}
