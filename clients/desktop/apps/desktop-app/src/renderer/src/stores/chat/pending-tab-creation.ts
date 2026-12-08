import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { noteChatCreationOutcomeInSession } from './created-in-session';
import type { ChatCommandDisposition } from './revisioned-commands';

export interface PendingTabCreationDetails {
  promise: Promise<ChatCommandDisposition>;
  getRevision: () => number | undefined;
  getSubmittedCommand: () => ChatCommandRequest | undefined;
  acceptRecoveredResult?: (result: ChatCommandResult) => void;
}

const pendingTabCreations = new Map<string, PendingTabCreationDetails>();

function pendingTabCreationKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

export function registerPendingTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
  creation: Promise<ChatCommandDisposition>,
  getRevision: () => number | undefined = () => undefined,
  getSubmittedCommand: () => ChatCommandRequest | undefined = () => undefined,
  acceptRecoveredResult?: PendingTabCreationDetails['acceptRecoveredResult'],
): void {
  noteChatCreationOutcomeInSession({
    projectId,
    worktreeId,
    chatId,
    confirmation: creation.then(
      (disposition) => disposition === 'accepted',
      () => false,
    ),
  });
  const key = pendingTabCreationKey(projectId, worktreeId, chatId);
  const details = {
    promise: creation,
    getRevision,
    getSubmittedCommand,
    acceptRecoveredResult,
  };
  pendingTabCreations.set(key, details);
  void creation.finally(() => {
    if (pendingTabCreations.get(key) === details) {
      pendingTabCreations.delete(key);
    }
  });
}

export function pendingTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<ChatCommandDisposition> | undefined {
  return pendingTabCreationDetails(projectId, worktreeId, chatId)?.promise;
}

export function pendingTabCreationDetails(
  projectId: string,
  worktreeId: string,
  chatId: string,
): PendingTabCreationDetails | undefined {
  return pendingTabCreations.get(
    pendingTabCreationKey(projectId, worktreeId, chatId),
  );
}
