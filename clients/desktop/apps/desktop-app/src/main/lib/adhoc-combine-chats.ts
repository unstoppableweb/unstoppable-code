import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { newWorktreeId } from '@canopy/core-runtime/node/w5/worktree-identity';
import type { CapturedWorktreeKeys } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isPathInside } from '@canopy/core-runtime/node/path-safety';
import type {
  AdhocMultiRepoRepoMapping,
  ChatAdhocMigrateTabsRequest,
  SidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyOperationCode,
} from '@canopy/protocol/canopy-core';
import { dropCodexForksOfMove } from '../canopy-runtime/daemon-chat-adhoc-migrate-forks';
import {
  adhocMigrateTabsOnDaemon,
  checkDaemonChatMoveSupport,
  undoAdhocMigrateTabsOnDaemon,
} from '../canopy-runtime/daemon-chat-adhoc-migrate-route';
import { worktreeHasMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { getChatScopeSplitRoute } from '../canopy-runtime/daemon-chat-scope-split-route';
import { daemonOnly } from '../canopy-runtime/daemon-chat-session';
import { readDaemonChatActiveSessions } from '../canopy-runtime/daemon-chat-sessions-route';
import { isChatCountedEmpty } from '../canopy-runtime/daemon-chat-tab-fields';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  assertNoActiveWorktreeWork,
  discardLedgerIntentOfWorktreeMove,
  LEDGER_JOIN_NOT_SAVED_MESSAGE,
  notifyLedgerOfWorktreeMove,
  recordLedgerIntentOfWorktreeMove,
  worktreeLedgerReference,
  type LedgerWorktreeMove,
} from './adhoc-combine-core';
import { settleSetAsides } from './combine-set-aside-recovery';
import { readSessionChatScope } from '../services/session-chat-scope-reads';
import { getArchivedContainerDir, getWorkspaceWorktreeDir } from './paths';
import { isErrnoException, isRecord } from './type-guards';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import { isRestoredWorktreeStorageClean } from './restored-worktree-storage';
import { liveClaudeTerminalTurnChatIds } from './terminal-driven-chat';
import type { W5CommitOptions } from './w5-commit-log-file-store';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';
import { removeCompositionWorktree } from './workspace-composition-records';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';

const COMBINE_CHAT_WRITER: Readonly<CanopyCallerDescriptor> = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main:worktree-combine',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

export interface ConsumedWorktree {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly filePathRewrites: ChatAdhocMigrateTabsRequest['filePathRewrites'];
  readonly selectedRepoIdRewrites: Record<string, string>;
  readonly sourceRootRepoIdRewrite?: string;
}

interface CombineDestination {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

function migrationRequest(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
): ChatAdhocMigrateTabsRequest {
  return {
    sourceWorkspaceId: consumed.workspaceId,
    sourceWorktreeId: consumed.worktreeId,
    destinationWorkspaceId: destination.workspaceId,
    destinationWorktreeId: destination.worktreeId,
    filePathRewrites: consumed.filePathRewrites,
    selectedRepoIdRewrites: consumed.selectedRepoIdRewrites,
    ...(consumed.sourceRootRepoIdRewrite === undefined
      ? {}
      : { sourceRootRepoIdRewrite: consumed.sourceRootRepoIdRewrite }),
  };
}

export class CombineUnfinishedError extends Error {}

export function withCause<E extends Error>(error: E, cause: unknown): E {
  return Object.assign(error, { cause });
}

export const CHAT_MESSAGE_QUEUED_MESSAGE =
  'A chat in this worktree has a queued message. Send or remove it, then try again.';

export const COMBINE_CHATS_UNCHECKED_MESSAGE =
  "Couldn't check whether chats are still running in this worktree. Try again.";

export function chatsUncheckedError(cause: unknown): Error {
  return withCause(
    new Error(COMBINE_CHATS_UNCHECKED_MESSAGE),
    withCause(
      new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.workspace.worktree.chatsUnchecked',
        message: COMBINE_CHATS_UNCHECKED_MESSAGE,
        retry: { kind: 'never' },
      }),
      cause,
    ),
  );
}

async function assertNoClaudeTerminalTurn(
  workspaceId: string,
  worktreeId: string,
  activeChats: string,
): Promise<void> {
  let running: readonly string[];
  try {
    running = await liveClaudeTerminalTurnChatIds({
      projectId: workspaceId,
      worktreeId,
    });
  } catch (cause) {
    throw chatsUncheckedError(cause);
  }
  if (running.length > 0) throw new Error(activeChats);
}

export async function assertNoDaemonChatTurn(
  workspaceId: string,
  worktreeId: string,
  activeChats: string,
): Promise<void> {
  const active = await readDaemonChatActiveSessions({
    projectId: workspaceId,
    worktreeId,
  }).catch((cause: unknown) => {
    throw chatsUncheckedError(cause);
  });
  if (!active)
    throw chatsUncheckedError(daemonOnly('core.chat.sessions.active.list'));
  if (
    active.activeChatIds.length > 0 ||
    getActiveChatIds(workspaceId, worktreeId).length > 0 ||
    worktreeHasMainHostedTurn(workspaceId, worktreeId)
  )
    throw new Error(activeChats);
  await assertNoClaudeTerminalTurn(workspaceId, worktreeId, activeChats);
}

export async function assertCombineChatSupport(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await checkDaemonChatMoveSupport(
      { workspaceId, worktreeId },
      { caller: COMBINE_CHAT_WRITER },
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'invalid_argument' ||
        error.payload.kind === 'capability_unavailable')
    )
      throw withCause(
        new Error(
          "Couldn't combine these projects with the current background service. Restart the background service and try again.",
        ),
        error,
      );
    throw error;
  }
}

async function askAgainAfterLostReply<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
    return ask();
  }
}

const ADMISSION_TRIES = 4;

export interface CopyRollback {
  readonly moveIds: string[];
}

async function copyChats(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
  requireIdleSource: boolean,
  rollback?: CopyRollback,
): Promise<string[]> {
  const request = migrationRequest(consumed, destination);
  const moveId = randomUUID();
  rollback?.moveIds.push(moveId);
  const ask = (): Promise<string[]> =>
    askAgainAfterLostReply(async () => {
      const moved = await adhocMigrateTabsOnDaemon(request, {
        caller: COMBINE_CHAT_WRITER,
        requireIdleSource,
        moveId,
      });
      if (!moved) throw daemonOnly('core.chat.tabs.adhocMigrate');
      return moved.migratedTabIds;
    });
  try {
    for (let lapsed = 1; lapsed < ADMISSION_TRIES; lapsed += 1)
      try {
        return await ask();
      } catch (error) {
        if (!isRefusedFor(error, 'admission_lapsed')) throw error;
      }
    return await ask();
  } finally {
    dropCodexForksOfMove(moveId);
  }
}

export function isRefusedFor(error: unknown, reason: string): boolean {
  return (
    error instanceof CanopyOperationError &&
    isRecord(error.payload.details) &&
    error.payload.details.reason === reason
  );
}

const COMBINE_MESSAGE_QUEUED_CODE = 'core.workspace.combine.messageQueued';

export function codeMessageQueuedRefusal(
  error: unknown,
  code: CanopyOperationCode,
): unknown {
  return error instanceof CanopyOperationError &&
    isRefusedFor(error, 'source_message_queued')
    ? new CanopyOperationError({ ...error.payload, code }, error)
    : error;
}

function throwCombineRefusal(caught: unknown, activeChats: string): never {
  const error = codeMessageQueuedRefusal(caught, COMBINE_MESSAGE_QUEUED_CODE);
  if (isRefusedFor(error, 'source_message_queued'))
    throw withCause(new Error(CHAT_MESSAGE_QUEUED_MESSAGE), error);
  if (!isRefusedFor(error, 'source_chat_running')) throw error;
  throw withCause(new Error(activeChats), error);
}

export async function requireIdleChats(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await getChatScopeSplitRoute().split({
      source: { projectId, worktreeId },
      targets: [],
      requireIdleSource: true,
    });
  } catch (error) {
    if (
      isRefusedFor(error, 'source_chat_running') ||
      isRefusedFor(error, 'source_message_queued')
    )
      throw error;
    throw chatsUncheckedError(error);
  }
}

interface ConsumedChats {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly activeChats: string;
}

export async function assertConsumedChatsIdle(
  consumed: readonly ConsumedChats[],
): Promise<void> {
  for (const { workspaceId, worktreeId, activeChats } of consumed)
    try {
      await requireIdleChats(workspaceId, worktreeId);
    } catch (error) {
      throwCombineRefusal(error, activeChats);
    }
  assertNoTurnAsRowsGo(
    consumed.map((side) => ({ consumed: side, activeChats: side.activeChats })),
  );
}

export function beforeFirstRemoval(
  ask: () => Promise<void>,
): () => Promise<void> {
  let asked = false;
  return async () => {
    if (asked) return;
    await ask();
    asked = true;
  };
}

export async function moveConsumedWorktreeChats(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
  activeChats: string,
  rollback?: CopyRollback,
): Promise<string[]> {
  try {
    return await copyChats(consumed, destination, true, rollback);
  } catch (error) {
    throwCombineRefusal(error, activeChats);
  }
}

const BEFORE_REMOVAL_PASSES = 4;

export async function moveChatsBeforeRemoval(
  sides: readonly {
    readonly consumed: ConsumedWorktree;
    readonly activeChats: string;
  }[],
  destination: CombineDestination,
  rollback?: CopyRollback,
): Promise<void> {
  let unsettled: string | undefined;
  for (let pass = 0; pass < BEFORE_REMOVAL_PASSES; pass += 1) {
    unsettled = undefined;
    for (const { consumed, activeChats } of sides)
      await assertNoDaemonChatTurn(
        consumed.workspaceId,
        consumed.worktreeId,
        activeChats,
      );
    for (const { consumed, activeChats } of sides) {
      const added = await moveConsumedWorktreeChats(
        consumed,
        destination,
        activeChats,
        rollback,
      );
      if (added.length > 0) unsettled = activeChats;
    }
    if (unsettled === undefined) {
      for (const { consumed, activeChats } of sides)
        await assertNoClaudeTerminalTurn(
          consumed.workspaceId,
          consumed.worktreeId,
          activeChats,
        );
      return;
    }
  }
  throw new Error(unsettled);
}

export function assertNoTurnAsRowsGo(
  sides: readonly {
    readonly consumed: Pick<ConsumedWorktree, 'workspaceId' | 'worktreeId'>;
    readonly activeChats: string;
  }[],
): void {
  for (const { consumed, activeChats } of sides)
    if (worktreeHasMainHostedTurn(consumed.workspaceId, consumed.worktreeId))
      throw new Error(activeChats);
}

export async function moveMessagesSentSince(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
): Promise<void> {
  try {
    await copyChats(consumed, destination, false);
  } catch (error) {
    logMainProcessWarn(
      'Messages sent while a worktree was combined may have stayed behind',
      {
        workspaceId: consumed.workspaceId,
        worktreeId: consumed.worktreeId,
        error,
      },
    );
  }
}

async function removeUnusedCopies(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
  { moveIds }: CopyRollback = { moveIds: [] },
): Promise<readonly string[]> {
  const request = migrationRequest(consumed, destination);
  return askAgainAfterLostReply(async () => {
    const kept = await undoAdhocMigrateTabsOnDaemon(request, [], {
      caller: COMBINE_CHAT_WRITER,
      ...(moveIds.length > 0 && { undoMoveIds: moveIds }),
    });
    if (!kept) throw daemonOnly('core.chat.tabs.adhocMigrate');
    return kept;
  });
}

export async function takeBackConsumedWorktreeChats(
  consumed: ConsumedWorktree,
  destination: CombineDestination,
  rollback: CopyRollback,
): Promise<void> {
  const kept = await removeUnusedCopies(consumed, destination, rollback);
  if (kept.length > 0)
    throw new Error(
      `${kept.length} copied chats got new messages and stay in this worktree`,
    );
}

async function holdsOwnChat({
  workspaceId,
  worktreeId,
}: CombineDestination): Promise<boolean> {
  const { tabsFile, daemon } = await readSessionChatScope(
    workspaceId,
    worktreeId,
    undefined,
    { askOnce: true },
  );
  if (!daemon) throw daemonOnly('core.chat.snapshot.get');
  if (daemon.archivedChatIds.size > 0) return true;
  return tabsFile.tabs.some((tab) => {
    if (tab.kind === 'file') return false;
    return (
      !isChatCountedEmpty(tab) ||
      (daemon.runtimeByChatId[tab.id]?.queuedMessageIds.length ?? 0) > 0 ||
      (daemon.queuedInputsByChatId?.[tab.id]?.length ?? 0) > 0
    );
  });
}

async function mayHoldChatsOnDisk({
  workspaceId,
  worktreeId,
}: CombineDestination): Promise<boolean> {
  try {
    const { hasUsedSplitDestinationChats } =
      await import('./split-temporary-workspace-items');
    return await hasUsedSplitDestinationChats(workspaceId, worktreeId);
  } catch {
    return true;
  }
}

export async function takeBackDestinationChats(
  consumed: readonly ConsumedWorktree[],
  destination: CombineDestination,
  copiesMade: boolean,
): Promise<boolean> {
  const hasTurn = (): boolean =>
    worktreeHasMainHostedTurn(destination.workspaceId, destination.worktreeId);
  let inUse = hasTurn();
  try {
    if (!inUse) {
      let kept = 0;
      for (const side of consumed)
        kept += (await removeUnusedCopies(side, destination)).length;
      inUse = kept > 0 || (await holdsOwnChat(destination)) || hasTurn();
    }
  } catch (error) {
    logMainProcessWarn('A failed Combine could not check its copied chats', {
      workspaceId: destination.workspaceId,
      worktreeId: destination.worktreeId,
      error,
    });
    if (!copiesMade && !(await mayHoldChatsOnDisk(destination)) && !hasTurn())
      return false;
    throw withCause(
      new CombineUnfinishedError(
        "The Combine didn't finish, and the app couldn't check the chats in the combined worktree, so nothing was taken back. Press Combine again or restart the app to finish.",
      ),
      error,
    );
  }
  if (inUse)
    throw new CombineUnfinishedError(
      'A chat in the combined worktree already has new messages, so nothing was taken back. Press Combine again or restart the app to finish.',
    );
  return true;
}

export async function discardDestinationChats(
  destination: CapturedWorktreeKeys,
): Promise<'kept' | undefined> {
  let outcome: 'kept' | undefined = 'kept';
  try {
    const { cleanupPersistedWorktreeData } =
      await import('./worktree-data-cleanup');
    await cleanupPersistedWorktreeData(
      destination.workspaceId,
      destination.worktreeId,
      {
        captured: destination,
        failWhileChatsStay: true,
        onChatsRemoved: () => {
          outcome = undefined;
        },
      },
    );
  } catch (error) {
    logMainProcessWarn('A failed Combine left copied chats behind', {
      workspaceId: destination.workspaceId,
      worktreeId: destination.worktreeId,
      error,
    });
  }
  return outcome;
}

export async function combinedWorktreeId(
  destination: { readonly id: string; readonly worktrees: WorktreeData[] },
  sourceWorktreeId: string,
): Promise<string> {
  return destination.worktrees.some(({ uuid }) => uuid === sourceWorktreeId) ||
    isWorkspaceWorktreeRecentlyRemoved(destination.id, sourceWorktreeId) ||
    (await mayHaveArchive(destination.id, sourceWorktreeId)) ||
    !(await isRestoredWorktreeStorageClean(destination.id, sourceWorktreeId))
    ? newWorktreeId()
    : sourceWorktreeId;
}

function mayHaveArchive(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  return lstat(getArchivedContainerDir(workspaceId, worktreeId)).then(
    () => true,
    (error: unknown) => !isMissingFileError(error),
  );
}

export async function settleFailedRemoval(
  consumed: readonly {
    readonly workspaceId: string;
    readonly worktree: Pick<WorktreeData, 'uuid' | 'createdAt'>;
  }[],
  error: unknown,
): Promise<void> {
  let listed = 0;
  try {
    for (const { workspaceId, worktree } of consumed) {
      const list = await readWorkspaceWorktreesDetailed(workspaceId, {
        includeRecentlyRemoved: true,
      });
      if (list.authority !== 'ok')
        throw new Error(`The worktree list is ${list.authority}`);
      if (
        list.worktrees.some(
          ({ uuid, createdAt }) =>
            uuid === worktree.uuid && createdAt === worktree.createdAt,
        )
      )
        listed += 1;
    }
  } catch (cause) {
    logMainProcessWarn('A Combine could not read whether its removal worked', {
      error,
      cause,
    });
    throw withCause(
      new CombineUnfinishedError(
        "Everything was moved, but the app couldn't confirm that the old worktree was removed. Press Combine again or restart the app to finish.",
      ),
      error,
    );
  }
  if (listed === consumed.length) throw error;
  logMainProcessWarn('A Combine removed a worktree but got an error back', {
    error,
    stillListed: listed,
  });
  if (listed > 0)
    throw withCause(
      new CombineUnfinishedError(
        'Everything was moved, but one of the old worktrees is still listed. Press Combine again or restart the app to finish.',
      ),
      error,
    );
}

let runningCombines = 0;

export async function whileCombining<T>(combine: () => Promise<T>): Promise<T> {
  runningCombines += 1;
  try {
    return await combine();
  } finally {
    runningCombines -= 1;
  }
}

async function isConsumed(
  repoMappings: readonly AdhocMultiRepoRepoMapping[],
  destinationRoot: string,
): Promise<boolean> {
  let consumed = false;
  for (const { oldWorktreePath, newWorktreePath } of repoMappings) {
    if (oldWorktreePath === undefined) continue;
    const absent = (error: unknown): null => {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    };
    try {
      const destination = await realpath(newWorktreePath);
      const own = await realpath(oldWorktreePath).catch(absent);
      if (
        own !== null &&
        own !== destination &&
        !isPathInside(await realpath(destinationRoot), own)
      )
        return false;
    } catch {
      return false;
    }
    consumed = true;
  }
  return consumed;
}

export async function finishRecordedCombine(
  destination: {
    readonly workspaceId: string;
    readonly worktree: WorktreeData;
  },
  commit: W5CommitOptions,
): Promise<string[]> {
  const { workspaceId, worktree } = destination;
  const transition = worktree.adhocTransitionSource;
  if (!transition) return [];
  const joined = transition.joinedWorktreeMigration;
  const { repoMappings, selectedRepoIdRewrites, filePathRewrites } = transition;
  const sides: (ConsumedWorktree & {
    readonly repoMappings: AdhocMultiRepoRepoMapping[];
  })[] = [];
  const isOwnSource =
    transition.sourceWorkspaceId === workspaceId &&
    transition.sourceWorktreeId === worktree.uuid;
  if (
    !isOwnSource &&
    repoMappings &&
    selectedRepoIdRewrites &&
    filePathRewrites
  )
    sides.push({
      workspaceId: transition.sourceWorkspaceId,
      worktreeId: transition.sourceWorktreeId,
      repoMappings,
      selectedRepoIdRewrites,
      filePathRewrites,
      sourceRootRepoIdRewrite: transition.sourceRootRepoIdRewrite,
    });
  if (joined) sides.push(joined);

  const changed: string[] = [];
  for (const side of sides) {
    const row = (
      await readWorkspaceWorktrees(side.workspaceId, {
        persistRemovalCleanup: false,
      }).catch((): WorktreeData[] => [])
    ).find(({ uuid }) => uuid === side.worktreeId);
    if (!row) continue;
    if (
      row.createdAt > transition.createdAt ||
      !(await isConsumed(
        side.repoMappings,
        getWorkspaceWorktreeDir(workspaceId, worktree.uuid),
      ))
    ) {
      logMainProcessWarn(
        'A combined worktree is still listed and was left alone',
        {
          workspaceId: side.workspaceId,
          worktreeId: side.worktreeId,
          destinationWorkspaceId: workspaceId,
          destinationWorktreeId: worktree.uuid,
        },
      );
      continue;
    }
    const activeChats =
      'Stop active chats in the combined worktree before finishing.';
    await assertNoActiveWorktreeWork(side.workspaceId, side.worktreeId, {
      activeChats,
      runningScripts:
        'Wait for the combined worktree’s running scripts to finish.',
      runningPipelines:
        'Wait for the combined worktree’s running workflow executions to finish.',
    });
    await assertNoDaemonChatTurn(
      side.workspaceId,
      side.worktreeId,
      activeChats,
    );
    await assertConsumedChatsIdle([
      {
        workspaceId: side.workspaceId,
        worktreeId: side.worktreeId,
        activeChats,
      },
    ]);
    const combined = { workspaceId, worktreeId: worktree.uuid };
    await assertCombineChatSupport(side.workspaceId, side.worktreeId);
    await moveConsumedWorktreeChats(side, combined, activeChats);
    const ledgerMove: LedgerWorktreeMove = {
      from: {
        workspaceId: side.workspaceId,
        worktree: worktreeLedgerReference(row),
      },
      to: { workspaceId, worktree: worktreeLedgerReference(worktree) },
    };
    try {
      if (!(await recordLedgerIntentOfWorktreeMove(ledgerMove)))
        throw new Error(LEDGER_JOIN_NOT_SAVED_MESSAGE);
      await moveChatsBeforeRemoval([{ consumed: side, activeChats }], combined);
      await commitW5BoundaryStep(
        commit,
        w5CompositionLocks({ lists: [side.workspaceId] }),
        async () => {
          assertNoTurnAsRowsGo([{ consumed: side, activeChats }]);
          return removeCompositionWorktree({
            source: joined ? 'existing_worktree_join' : 'workspace_combine',
            workspaceId: side.workspaceId,
            worktree: row,
          });
        },
      ).catch((error: unknown) =>
        settleFailedRemoval(
          [{ workspaceId: side.workspaceId, worktree: row }],
          error,
        ),
      );
    } catch (error) {
      if (!(error instanceof CombineUnfinishedError))
        discardLedgerIntentOfWorktreeMove(ledgerMove);
      throw error;
    }
    await moveMessagesSentSince(side, combined);
    notifyLedgerOfWorktreeMove(ledgerMove);
    changed.push(side.workspaceId);
  }
  if (changed.length > 0)
    await settleSetAsides({ workspaceId, worktreeId: worktree.uuid });
  return changed;
}

export async function finishInterruptedCombines(
  items: readonly SidebarItem[],
): Promise<string[]> {
  const changed = new Set<string>();
  for (const item of items) {
    if (item.type !== 'multi-repo') continue;
    for (const worktree of item.worktrees) {
      if (!worktree.adhocTransitionSource || runningCombines > 0) continue;
      try {
        const removedFrom = await finishRecordedCombine(
          { workspaceId: item.id, worktree },
          { operation: 'core.workspace.composition.combine' },
        );
        for (const workspaceId of removedFrom) changed.add(workspaceId);
      } catch (error) {
        logMainProcessWarn('An interrupted Combine could not be finished', {
          workspaceId: item.id,
          worktreeId: worktree.uuid,
          error,
        });
      }
    }
  }
  return [...changed];
}
