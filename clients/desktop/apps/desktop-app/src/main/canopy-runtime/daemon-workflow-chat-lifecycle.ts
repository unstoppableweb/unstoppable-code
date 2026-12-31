import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  isDaemonServedWorkflowChatScope,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowScopeVisibleNow,
  selectedWorkflowSelectionRevisionNow,
  withWorkflowScopeSelectionLock,
  WorkflowChatScopeAccessError,
  workflowRequestSelectionRevision,
} from '../pipeline-editor/workflow-scope-access';
import {
  WorkflowSettingsPublicationConflictError,
  workflowSettingsPublishGuard,
} from '../pipeline-editor/workflow-settings-commit';
import type { LifecycleResult } from './daemon-chat-lifecycle-route';
import type { ChatScopeGuard } from './daemon-chat-route';

type WriteOnDaemon = (beforeDispatch?: () => void) => Promise<LifecycleResult>;

function closedChatIds(target: DaemonRoutedLifecycle): string[] {
  if (
    target.operation !== 'core.chat.archive' &&
    target.operation !== 'core.chat.delete'
  )
    return [];
  const { action } = target.params;
  switch (action.type) {
    case 'chat.archive_tab':
    case 'chat.close_tab':
      return [action.tabId];
    case 'chat.close_tabs':
      return action.targets.map(({ tabId }) => tabId);
    default:
      return [];
  }
}

function restoredChatIds(target: DaemonRoutedLifecycle): string[] {
  if (
    target.operation !== 'core.chat.archive' ||
    target.params.action.type !== 'chat.restore_archive'
  )
    return [];
  const { archiveEntryId, targetTabId } = target.params.action;
  return [archiveEntryId, ...(targetTabId ? [targetTabId] : [])];
}

export function createWorkflowChatLifecycle(): (
  guard: ChatScopeGuard,
  write: WriteOnDaemon,
  target: DaemonRoutedLifecycle,
) => Promise<LifecycleResult> {
  const closing = new Map<string, Set<Promise<void>>>();
  const keyOf = (target: DaemonRoutedLifecycle, chatId: string): string =>
    JSON.stringify([target.params.worktreeId, chatId]);

  const close = async (
    target: DaemonRoutedLifecycle,
    chatIds: readonly string[],
    write: WriteOnDaemon,
  ): Promise<LifecycleResult> => {
    const running = write();
    const settled = running.then(
      () => undefined,
      () => undefined,
    );
    for (const chatId of chatIds) {
      const key = keyOf(target, chatId);
      const pending = closing.get(key) ?? new Set();
      pending.add(settled);
      closing.set(key, pending);
      void settled.then(() => {
        pending.delete(settled);
        if (pending.size === 0 && closing.get(key) === pending)
          closing.delete(key);
      });
    }
    return running;
  };

  const restore = async (
    target: DaemonRoutedLifecycle,
    chatIds: readonly string[],
    write: WriteOnDaemon,
  ): Promise<LifecycleResult> => {
    const { projectId, worktreeId, commandId } = target.params;
    const started = workflowRequestSelectionRevision();
    const pendingCloses = (): Promise<void>[] =>
      chatIds.flatMap((chatId) => [
        ...(closing.get(keyOf(target, chatId)) ?? []),
      ]);
    try {
      for (;;) {
        await Promise.all(pendingCloses());
        await assertWorkflowChatScopeAccess(projectId, worktreeId);
        const committed = await withWorkflowScopeSelectionLock(async () => {
          if (
            started === undefined ||
            selectedWorkflowSelectionRevisionNow() !== started ||
            !isWorkflowScopeVisibleNow(projectId, worktreeId)
          )
            throw new WorkflowChatScopeAccessError();
          if (pendingCloses().length > 0) return null;
          return { result: await write() };
        });
        if (committed) return committed.result;
      }
    } catch (error) {
      if (!(error instanceof WorkflowChatScopeAccessError)) throw error;
      return {
        commandId,
        revision: 0,
        outcome: 'rejected',
        reason: error.message,
      };
    }
  };

  const guardedSettings = async (
    target: DaemonRoutedLifecycle,
    write: WriteOnDaemon,
  ): Promise<LifecycleResult> => {
    const { preparePublish, beforePublish } = workflowSettingsPublishGuard(
      target.params,
      {},
    );
    const refused: { conflict?: WorkflowSettingsPublicationConflictError } = {};
    try {
      await preparePublish?.();
      return await write(
        beforePublish &&
          ((): void => {
            try {
              beforePublish();
            } catch (error) {
              if (error instanceof WorkflowSettingsPublicationConflictError)
                refused.conflict = error;
              throw error;
            }
          }),
      );
    } catch (error) {
      if (error instanceof CanopyOutcomeUnknownError) throw error;
      const conflict =
        error instanceof WorkflowSettingsPublicationConflictError
          ? error
          : refused.conflict;
      if (!conflict) throw error;
      return {
        commandId: target.params.commandId,
        revision: 0,
        outcome: 'conflict',
        reason: conflict.message,
      };
    }
  };

  const apply = (
    target: DaemonRoutedLifecycle,
    write: WriteOnDaemon,
  ): Promise<LifecycleResult> => {
    if (target.operation === 'core.chat.update')
      return guardedSettings(target, write);
    const { projectId, worktreeId } = target.params;
    if (!isDaemonServedWorkflowChatScope(projectId, worktreeId)) return write();
    const closed = closedChatIds(target);
    if (closed.length > 0) return close(target, closed, write);
    const restored = restoredChatIds(target);
    return restored.length > 0 ? restore(target, restored, write) : write();
  };
  return (guard, write, target) => {
    const { projectId, worktreeId } = target.params;
    return guard({ projectId, worktreeId }, () => apply(target, write));
  };
}
