import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatArchiveTarget } from '@canopy/core-runtime/node/chat/archive-effects';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonChatArchivePorts,
  DaemonChatCloseBlockReason,
} from './chat-host-archive';

/*
 * CAN-9908: core-daemon's chat close hooks over its owner channel
 * (`worker.pipeline.hostRequests`, scope `core:chat-close`).
 *
 * Agent secrets (Electron main's safeStorage vault), delegation and
 * background-work state, and provider sessions live in Electron main. A
 * close the daemon commits, for any client, therefore:
 * - refuses before any I/O while no subscribed owner serves all close hooks
 *   (`closeHooksAvailable`);
 * - checks live work and fences manual delegation scopes before the commit
 *   (`owner.chat.close.prepare`); a failed request commits nothing;
 * - tears down each closed chat's session after an applied commit
 *   (`owner.chat.close.teardown`), best effort as desktop's own teardown;
 * - hands an archive back to the Ledger through main after confirming the
 *   archive still matches the receipt (`owner.chat.close.handback`);
 * - revokes each closed chat's secrets (`owner.chat.close.revokeSecrets`).
 *   A revocation that can't complete (the owner left after the commit, or
 *   the vault refused) is journaled durably under the data root and retried
 *   whenever an owner subscribes, until it succeeds or the chat is open
 *   again (a restored chat may hold new secrets).
 */

const CHAT_CLOSE_OWNER_SCOPE = 'core:chat-close';

export const CHAT_CLOSE_OWNER_ACTIONS = [
  'owner.chat.close.prepare',
  'owner.chat.close.revokeSecrets',
  'owner.chat.close.teardown',
  'owner.chat.close.handback',
] as const;
type ChatCloseOwnerAction = (typeof CHAT_CLOSE_OWNER_ACTIONS)[number];

/** Default owner-request deadlines (milliseconds). */
export const CHAT_CLOSE_PREPARE_DEADLINE_MS = 15_000;
export const CHAT_CLOSE_REVOKE_DEADLINE_MS = 30_000;
export const CHAT_CLOSE_TEARDOWN_DEADLINE_MS = 60_000;

/** The most revocations the journal keeps; older entries fall to main's TTL sweep. */
export const CHAT_CLOSE_PENDING_REVOCATIONS_MAX = 10_000;

/** The journal, relative to the daemon's data root. */
export const CHAT_CLOSE_PENDING_REVOCATIONS_FILE = join(
  'chat-close',
  'pending-secret-revocations.json',
);

export type ChatCloseOwner = Pick<
  PipelineOwnerChannel,
  'broker' | 'ownerSubscribed' | 'onOwnerChange'
>;

export interface DaemonChatCloseHooksOptions {
  /** The daemon's owner channel; absent, every close refuses. */
  readonly owner: ChatCloseOwner | undefined;
  /** The canonical data root the revocation journal lives under. */
  readonly dataRoot: string;
  readonly onError?: (message: string, error: unknown) => void;
  readonly prepareDeadlineMs?: number;
  readonly revokeDeadlineMs?: number;
  readonly teardownDeadlineMs?: number;
}

export interface DaemonChatCloseHooks {
  readonly ports: DaemonChatArchivePorts;
  /**
   * Binds the chat host's open-chat check the journal retry asks before it
   * revokes; until bound, nothing is retried.
   */
  bindChatOpen(isOpen: (target: ChatArchiveTarget) => Promise<boolean>): void;
  /** Retries every journaled revocation now; resolves when the pass ends. */
  retryPending(): Promise<void>;
  /** Stops listening for owner subscriptions. */
  close(): void;
}

function closeHooksUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'close_hooks_unavailable' },
    retry: { kind: 'never' },
  });
}

function canRaise(
  owner: ChatCloseOwner | undefined,
  action: ChatCloseOwnerAction,
): owner is ChatCloseOwner {
  return (
    owner !== undefined &&
    owner.ownerSubscribed() &&
    owner.broker.servesOwner(
      action,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
    )
  );
}

async function raise(
  owner: ChatCloseOwner,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
): Promise<WorkerPipelineOwnerResult | null> {
  try {
    const settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: CHAT_CLOSE_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request,
      },
      AbortSignal.timeout(deadlineMs),
    );
    return settlement.result.status === 'owner'
      ? settlement.result.value
      : null;
  } catch (error) {
    if (error instanceof PipelineHostUnavailableError) return null;
    return null;
  }
}

function targetKey(target: ChatArchiveTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

function isTarget(value: unknown): value is ChatArchiveTarget {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.projectId === 'string' &&
    typeof record.worktreeId === 'string' &&
    typeof record.chatId === 'string' &&
    record.projectId.length > 0 &&
    record.worktreeId.length > 0 &&
    record.chatId.length > 0
  );
}

/** Composes the close hooks over the owner channel (CAN-9908). */
export function createDaemonChatCloseHooks(
  options: DaemonChatCloseHooksOptions,
): DaemonChatCloseHooks {
  const { owner } = options;
  const logError = (message: string, error: unknown): void =>
    options.onError?.(message, error);
  const prepareDeadlineMs =
    options.prepareDeadlineMs ?? CHAT_CLOSE_PREPARE_DEADLINE_MS;
  const revokeDeadlineMs =
    options.revokeDeadlineMs ?? CHAT_CLOSE_REVOKE_DEADLINE_MS;
  const teardownDeadlineMs =
    options.teardownDeadlineMs ?? CHAT_CLOSE_TEARDOWN_DEADLINE_MS;
  const journalPath = join(
    options.dataRoot,
    CHAT_CLOSE_PENDING_REVOCATIONS_FILE,
  );
  let isChatOpen: ((target: ChatArchiveTarget) => Promise<boolean>) | undefined;

  // The journal: every read and write runs on this chain, in order.
  let chain: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };
  const readJournal = async (): Promise<ChatArchiveTarget[]> => {
    let text: string;
    try {
      text = await readFile(journalPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    const entries =
      typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray((parsed as { pending?: unknown }).pending)
        ? (parsed as { pending: unknown[] }).pending
        : [];
    return entries.filter(isTarget);
  };
  const writeJournal = async (
    entries: readonly ChatArchiveTarget[],
  ): Promise<void> => {
    if (entries.length === 0) {
      await rm(journalPath, { force: true });
      return;
    }
    await mkdir(dirname(journalPath), { recursive: true });
    const temporary = `${journalPath}.${randomUUID()}.tmp`;
    await writeFile(
      temporary,
      `${JSON.stringify({ version: 1, pending: entries })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    await rename(temporary, journalPath);
  };
  const updateJournal = (
    change: (entries: ChatArchiveTarget[]) => ChatArchiveTarget[],
  ): Promise<void> =>
    serialized(async () => {
      const current = await readJournal().catch((error: unknown) => {
        logError(
          "[core.chat.archive] Couldn't read the pending secret revocations; starting a new list",
          error,
        );
        return [];
      });
      await writeJournal(change(current));
    });

  const journal = (target: ChatArchiveTarget): Promise<void> =>
    updateJournal((entries) => {
      const key = targetKey(target);
      const kept = entries.filter((entry) => targetKey(entry) !== key);
      kept.push(target);
      return kept.slice(-CHAT_CLOSE_PENDING_REVOCATIONS_MAX);
    });

  /** One revocation over the owner; true when main revoked it. */
  const revokeOnce = async (target: ChatArchiveTarget): Promise<boolean> => {
    if (!canRaise(owner, 'owner.chat.close.revokeSecrets')) return false;
    const answer = await raise(
      owner,
      { action: 'owner.chat.close.revokeSecrets', ...target },
      revokeDeadlineMs,
    );
    return answer?.kind === 'chat.close.revokeSecrets' && answer.revoked;
  };

  let retrying: Promise<void> | undefined;
  const retryPending = (): Promise<void> => {
    if (retrying) return retrying;
    const open = isChatOpen;
    // Binding usually precedes subscription. A synchronous early return inside
    // the initializer would store the completed promise after its finally ran.
    if (!open || !canRaise(owner, 'owner.chat.close.revokeSecrets'))
      return Promise.resolve();
    retrying = (async (): Promise<void> => {
      try {
        const pending = await serialized(readJournal);
        const settled = new Set<string>();
        for (const target of pending) {
          if (!canRaise(owner, 'owner.chat.close.revokeSecrets')) break;
          let reopened: boolean;
          try {
            reopened = await open(target);
          } catch (error) {
            logError(
              "[core.chat.archive] Couldn't check whether a closed chat is open again",
              error,
            );
            continue;
          }
          // A restored chat keeps the secrets it was given since.
          if (reopened || (await revokeOnce(target)))
            settled.add(targetKey(target));
        }
        if (settled.size > 0)
          await updateJournal((entries) =>
            entries.filter((entry) => !settled.has(targetKey(entry))),
          );
      } catch (error) {
        logError(
          "[core.chat.archive] Couldn't retry pending secret revocations",
          error,
        );
      } finally {
        retrying = undefined;
      }
    })();
    return retrying;
  };

  const stopListening = owner?.onOwnerChange((subscribed) => {
    if (subscribed) void retryPending();
  });

  const bindChatOpen = (
    isOpen: (target: ChatArchiveTarget) => Promise<boolean>,
  ): void => {
    isChatOpen = isOpen;
    void retryPending();
  };

  const ports: DaemonChatArchivePorts = {
    bindChatOpen,
    closeHooksAvailable: (): boolean =>
      CHAT_CLOSE_OWNER_ACTIONS.every((action) => canRaise(owner, action)),
    prepareClose: async (
      scope,
      chatIds,
      keepSession = false,
    ): Promise<ReadonlyMap<string, DaemonChatCloseBlockReason>> => {
      if (!canRaise(owner, 'owner.chat.close.prepare'))
        throw closeHooksUnavailable(
          "The daemon can't check this chat's background work while the desktop app isn't connected.",
        );
      const answer = await raise(
        owner,
        {
          action: 'owner.chat.close.prepare',
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatIds: [...chatIds],
          keepSession,
        },
        prepareDeadlineMs,
      );
      if (answer?.kind !== 'chat.close.prepare')
        throw closeHooksUnavailable(
          "The daemon couldn't check this chat's background work.",
        );
      const named = new Set(chatIds);
      const blocked = new Map<string, DaemonChatCloseBlockReason>();
      for (const { chatId, reason } of answer.blocked)
        if (named.has(chatId) && !blocked.has(chatId))
          blocked.set(chatId, reason);
      return blocked;
    },
    revokeClosedChatSecrets: async (target): Promise<void> => {
      if (await revokeOnce(target)) {
        void retryPending();
        return;
      }
      // The close is durable: keep the revocation until an owner completes it.
      await journal(target);
      throw new Error('secret_revocation_pending');
    },
    recordChatArchived: async (target, archivedAt): Promise<void> => {
      const action = 'owner.chat.close.handback';
      const answer = canRaise(owner, action)
        ? await raise(
            owner,
            { action, ...target, archivedAt },
            teardownDeadlineMs,
          )
        : null;
      // The archive effects wrapper isolates and logs each failed step.
      if (answer?.kind !== 'chat.close.handback' || !answer.recorded)
        throw new Error('ledger_handback_unsettled');
    },
    teardownClosedChat: async (target, teardown): Promise<void> => {
      try {
        if (!canRaise(owner, 'owner.chat.close.teardown')) {
          logError(
            `[core.chat.archive] No owner tore down the closed chat ${target.worktreeId}/${target.chatId}`,
            new Error('close_hooks_unavailable'),
          );
          return;
        }
        const answer = await raise(
          owner,
          {
            action: 'owner.chat.close.teardown',
            ...target,
            keepSession: teardown.keepSession,
            archived: teardown.archived,
          },
          teardownDeadlineMs,
        );
        if (answer?.kind !== 'chat.close.teardown' || !answer.settled)
          logError(
            `[core.chat.archive] The owner did not tear down the closed chat ${target.worktreeId}/${target.chatId}`,
            new Error('teardown_unsettled'),
          );
      } catch (error) {
        logError(
          `[core.chat.archive] Teardown failed for ${target.worktreeId}/${target.chatId}`,
          error,
        );
      }
    },
  };

  return {
    ports,
    bindChatOpen,
    retryPending,
    close: (): void => {
      stopListening?.();
    },
  };
}
