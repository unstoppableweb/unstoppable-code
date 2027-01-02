import { AsyncLocalStorage } from 'node:async_hooks';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { WorkspaceTargetAutoArchiveExcludedError } from '../lib/workspace-target-exclusion';
import { daemonHostsChatTurns } from './daemon-chat-live-turns-route';
import {
  daemonChatRefusal,
  refusalCanPass,
  refusalHasReason,
} from './daemon-chat-refusal';
import {
  chatCommitHold,
  chatStorageHold,
  hasDaemonChatWork,
  readChatCommitTime,
} from './daemon-chat-work';

interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface ChatCommitPin {
  readonly scope: ChatScope;
  readonly committedAt: number | null;
}

const unattended = new AsyncLocalStorage<true>();
const pinned = new AsyncLocalStorage<ChatCommitPin>();
const underway = new AsyncLocalStorage<string>();

export class WorkspaceChatInUseError extends WorkspaceTargetAutoArchiveExcludedError {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceChatInUseError';
  }
}

export class RemovalFenceUnavailableError extends WorkspaceTargetAutoArchiveExcludedError {
  constructor(
    message = 'The chats in this workspace target could not be closed',
  ) {
    super(message);
    this.name = 'RemovalFenceUnavailableError';
  }
}

const loggedWaits = new Set<string>();
const reportedRefusals = new Map<string, string>();
const lastingRefusals = new WeakSet<Error>();
const repeatedRefusals = new WeakSet<Error>();

const keyOf = ({ projectId, worktreeId }: ChatScope): string =>
  JSON.stringify([projectId, worktreeId]);

function logWait(scope: ChatScope, what: string, error: unknown): void {
  const key = keyOf(scope);
  if (loggedWaits.has(key)) return;
  loggedWaits.add(key);
  logMainProcessWarn(
    `Auto Delete waits: the chats could not be ${what} in ${key}`,
    error,
  );
}

export function isLastingFenceRefusal(error: unknown): boolean {
  return error instanceof Error && lastingRefusals.has(error);
}

export function isRepeatedFenceRefusal(error: unknown): boolean {
  return error instanceof Error && repeatedRefusals.has(error);
}

export async function pinChatCommits({
  projectId,
  worktreeId,
  recoveryOnly,
}: ChatScope & { readonly recoveryOnly?: boolean }): Promise<
  ChatCommitPin | undefined
> {
  if (recoveryOnly || !daemonHostsChatTurns()) return undefined;
  const scope = { projectId, worktreeId };
  const pin = { scope, committedAt: await committedAtOrExcluded(scope) };
  await assertChatsFree(scope);
  return pin;
}

async function assertChatsFree(scope: ChatScope): Promise<void> {
  let inUse: boolean;
  try {
    inUse = await hasDaemonChatWork(scope);
  } catch (error) {
    logWait(scope, 'read', error);
    throw new RemovalFenceUnavailableError(
      'The chats in this workspace target could not be read',
    );
  }
  const hold = inUse ? 'recent chat change' : await chatCommitHold(scope);
  if (hold === 'recent chat change')
    throw new WorkspaceChatInUseError(
      'A chat in this workspace target is in use',
    );
  if (hold !== undefined) throw unreadableCommitTime();
  if (await chatStorageHold(scope))
    throw new RemovalFenceUnavailableError(
      'The chat storage in this workspace target could not be checked',
    );
}

const unreadableCommitTime = (): RemovalFenceUnavailableError =>
  new RemovalFenceUnavailableError(
    'The last chat activity in this workspace target could not be read',
  );

async function committedAtOrExcluded(scope: ChatScope): Promise<number | null> {
  try {
    return await readChatCommitTime(scope);
  } catch {
    throw unreadableCommitTime();
  }
}

export function runWithChatCommitPin<T>(
  pin: ChatCommitPin | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return pin ? pinned.run(pin, operation) : operation();
}

async function assertUnusedSincePin(scope: ChatScope): Promise<void> {
  const pin = pinned.getStore();
  if (
    pin?.scope.projectId !== scope.projectId ||
    pin.scope.worktreeId !== scope.worktreeId
  )
    return;
  const { worktreeHasMainHostedTurn } =
    await import('./daemon-chat-provider-event-route');
  if (worktreeHasMainHostedTurn(scope.projectId, scope.worktreeId))
    throw new WorkspaceChatInUseError(
      'A message in this workspace target waits for its turn',
    );
  if ((await committedAtOrExcluded(scope)) !== pin.committedAt)
    throw new WorkspaceChatInUseError(
      'A chat in this workspace target was used',
    );
}

export function runAsUnattendedRemoval<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return unattended.run(true, operation);
}

export async function withRemovalFence<T>(
  scope: ChatScope,
  operation: () => Promise<T>,
  begin: (fenced: () => Promise<T>, teardownLiveTurns: boolean) => Promise<T>,
): Promise<T> {
  if (!unattended.getStore()) return begin(operation, true);
  const key = keyOf(scope);
  let closed = false;
  try {
    return await begin(async () => {
      closed = true;
      loggedWaits.delete(key);
      reportedRefusals.delete(key);
      await assertUnusedSincePin(scope);
      return underway.run(key, operation);
    }, false);
  } catch (error) {
    const refusal = daemonChatRefusal(error);
    if (refusal && refusalHasReason(refusal, 'turn_live'))
      throw new WorkspaceChatInUseError(
        'A chat turn is running in this workspace target',
      );
    const outer = underway.getStore();
    if (!closed && (outer === undefined || outer === key)) {
      if (refusal && refusalCanPass(refusal)) {
        logWait(scope, 'closed', error);
        throw new RemovalFenceUnavailableError();
      }
      if (error instanceof Error) {
        lastingRefusals.add(error);
        if (reportedRefusals.get(key) === error.message)
          repeatedRefusals.add(error);
        reportedRefusals.set(key, error.message);
      }
    }
    throw error;
  }
}
