import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ApprovalMode,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import {
  boundingApprovalMode,
  withApprovalModeOperation,
} from '../approvals/live-approval-modes';
import { logMainProcessWarn } from '../lib/main-process-logging';

const held = new AsyncLocalStorage<string>();

export function withSourceApprovalHeld<T>(
  projectId: string,
  worktreeId: string,
  chatId: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([projectId, worktreeId, chatId]);
  return held.getStore() === key
    ? run()
    : withApprovalModeOperation(projectId, worktreeId, chatId, () =>
        held.run(key, run),
      );
}

export const SOURCE_APPROVAL_NARROWER_MESSAGE =
  "This chat's approval mode is being changed, or its last change was not saved. Set it again, then continue the chat.";

export const SOURCE_APPROVAL_UNREAD_MESSAGE =
  "Could not read this chat's saved approval mode, so it was not continued. Try again.";

export interface LoweredApproval {
  readonly mode: ApprovalMode;
  readonly savedUnknown: boolean;
}

export function sourceApprovalReader(
  chatState: Pick<ChatStateCommandPort, 'getState'> | null | undefined,
  projectId: string,
  worktreeId: string,
  chatId: string,
): () => Promise<LoweredApproval | undefined> {
  const bound = (mode: ApprovalMode): ApprovalMode =>
    boundingApprovalMode(projectId, worktreeId, chatId, mode);
  let saved: ApprovalMode | undefined;
  return async () => {
    if (bound('full-access') === 'full-access') return undefined;
    try {
      if (saved === undefined) {
        const state = await chatState?.getState({ projectId, worktreeId });
        if (!state) throw new Error('Chat state is unavailable.');
        const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
        if (!tab) return undefined;
        const { resolvePersistedApprovalMode } =
          await import('../lib/approval-mode-resolution');
        saved = await resolvePersistedApprovalMode(
          projectId,
          worktreeId,
          tab.approvalMode,
        );
      }
    } catch (error) {
      logMainProcessWarn(
        "[chat-continue] Could not read the source chat's approval mode:",
        error,
      );
      return { mode: bound('full-access'), savedUnknown: true };
    }
    const mode = bound(saved);
    return mode === saved ? undefined : { mode, savedUnknown: false };
  };
}
