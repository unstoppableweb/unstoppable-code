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
const unlistedCreations = new Map<string, Map<string, number>>();

interface OwedTabCreation {
  retry: () => void;
  refused: boolean;
  neverSaved?: boolean;
}

const owedTabCreations = new Map<string, OwedTabCreation>();

const REFUSED_TAB_CREATION: PendingTabCreationDetails = {
  promise: Promise.resolve('rejected'),
  getRevision: () => undefined,
  getSubmittedCommand: () => undefined,
};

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
  void creation.then(
    (disposition) => {
      const revision = getRevision();
      if (disposition !== 'accepted' || revision === undefined) return;
      const scope = `${projectId}/${worktreeId}`;
      const revisions =
        unlistedCreations.get(scope) ?? new Map<string, number>();
      unlistedCreations.set(scope, revisions.set(chatId, revision));
    },
    () => undefined,
  );
  void creation.finally(() => {
    if (pendingTabCreations.get(key) === details) {
      pendingTabCreations.delete(key);
    }
  });
}

export function knownChatRevision(
  scope: string,
  chatId: string,
  listRevision: number | null | undefined,
): number | undefined {
  const created = unlistedCreations.get(scope)?.get(chatId);
  if (created === undefined) return listRevision ?? undefined;
  return Math.max(created, listRevision ?? created);
}

export function noteOwnSave(scope: string, revision: number): void {
  const revisions = unlistedCreations.get(scope);
  if (!revisions) return;
  for (const [chatId, known] of revisions)
    if (known + 1 === revision) revisions.set(chatId, revision);
}

export function forgetListedCreations(
  scope: string,
  listRevision: number,
): void {
  const revisions = unlistedCreations.get(scope);
  if (!revisions) return;
  for (const [chatId, revision] of revisions)
    if (revision <= listRevision) revisions.delete(chatId);
  if (revisions.size === 0) unlistedCreations.delete(scope);
}

export function inFlightTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<ChatCommandDisposition> | undefined {
  return pendingTabCreations.get(
    pendingTabCreationKey(projectId, worktreeId, chatId),
  )?.promise;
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
  const key = pendingTabCreationKey(projectId, worktreeId, chatId);
  const registered = pendingTabCreations.get(key);
  if (registered) return registered;
  const owed = owedTabCreations.get(key);
  if (!owed) return undefined;
  if (owed.refused) return REFUSED_TAB_CREATION;
  owed.retry();
  return pendingTabCreations.get(key);
}

export function oweTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
  retry: () => void,
): void {
  owedTabCreations.set(pendingTabCreationKey(projectId, worktreeId, chatId), {
    retry,
    refused: false,
  });
}

export function refuseOwedTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
  neverSaved = false,
): void {
  const owed = owedTabCreations.get(
    pendingTabCreationKey(projectId, worktreeId, chatId),
  );
  if (!owed) return;
  owed.refused = true;
  owed.neverSaved = neverSaved;
}

export function isNewChatNeverSaved(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    owedTabCreations.get(pendingTabCreationKey(projectId, worktreeId, chatId))
      ?.neverSaved === true
  );
}

export function settleOwedTabCreation(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  owedTabCreations.delete(pendingTabCreationKey(projectId, worktreeId, chatId));
}

export function owedTabCreationState(
  projectId: string,
  worktreeId: string,
  chatId: string,
): 'owed' | 'refused' | undefined {
  const owed = owedTabCreations.get(
    pendingTabCreationKey(projectId, worktreeId, chatId),
  );
  if (!owed) return undefined;
  return owed.refused ? 'refused' : 'owed';
}
