import { randomUUID } from 'node:crypto';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CHAT_CLOSE_PENDING_REVOCATIONS_FILE,
  DamagedRevocationJournal,
  type ChatArchiveTarget,
  type PendingRevocation,
  type PendingRevocationsJournal,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { createPendingSecretRevocations } from '@canopy/core-runtime/node/chat/pending-secret-revocations';
import {
  CHAT_TEARDOWN_SHUTDOWN,
  PipelineHostUnavailableError,
  PipelineOwnerScopeFullError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { closeOwnerUpdateRequired } from './chat-host-archive';
import type {
  ChatCloseReceiptKey,
  DaemonChatArchivePorts,
  DaemonChatCloseAttempt,
  DaemonChatCloseTeardown,
  DaemonChatCloseBlockReason,
} from './chat-host-archive';
import type { DaemonChatCloseLocalSteps } from './chat-host-close-no-app';

export const CHAT_CLOSE_OWNER_SCOPE = 'core:chat-close';

export const CHAT_CLOSE_OWNER_ACTIONS = [
  'owner.chat.close.prepare',
  'owner.chat.close.revokeSecrets',
  'owner.chat.close.teardown',
  'owner.chat.close.handback',
] as const;
type ChatCloseOwnerAction = (typeof CHAT_CLOSE_OWNER_ACTIONS)[number];

export const CHAT_CLOSE_PREPARE_DEADLINE_MS = 15_000;
export const CHAT_CLOSE_REVOKE_DEADLINE_MS = 30_000;
export const CHAT_CLOSE_TEARDOWN_DEADLINE_MS = 60_000;

export const CHAT_CLOSE_PENDING_REVOCATIONS_MAX = 10_000;
export { CHAT_CLOSE_PENDING_REVOCATIONS_FILE };

export type ChatCloseOwner = Pick<
  PipelineOwnerChannel,
  | 'broker'
  | 'ownerSubscribed'
  | 'onOwnerChange'
  | 'guardOwnerAdmission'
  | 'onOwnerEpochEnd'
>;

export interface DaemonChatCloseHooksOptions {
  readonly owner: ChatCloseOwner | undefined;
  readonly dataRoot: string;
  readonly local?: DaemonChatCloseLocalSteps;
  readonly onError?: (message: string, error: unknown) => void;
  readonly prepareDeadlineMs?: number;
  readonly revokeDeadlineMs?: number;
  readonly teardownDeadlineMs?: number;
}

export interface DaemonChatCloseHooks {
  readonly ports: DaemonChatArchivePorts;
  bindChatOpen: NonNullable<DaemonChatArchivePorts['bindChatOpen']>;
  retryPending(): Promise<void>;
  chatsStarted(): void;
  pendingVersionCount(): number;
  close(): void;
  release(): void;
  reportUnsaved(): void;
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

function ownerNeedsUpdate(owner: ChatCloseOwner | undefined): boolean {
  return (
    owner?.ownerSubscribed() === true &&
    !CHAT_CLOSE_OWNER_ACTIONS.every((action) => canRaise(owner, action))
  );
}

type RaiseCloseRequest = (
  owner: ChatCloseOwner,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
  withdrawal?: AbortSignal,
  delivered?: () => void,
) => Promise<WorkerPipelineOwnerResult | null>;

function closeDispatcher(): RaiseCloseRequest {
  const waiting = new Set<() => void>();
  let active = 0;
  const pump = (): void => {
    for (const start of waiting) {
      if (active >= WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX) break;
      waiting.delete(start);
      start();
    }
  };
  return (
    owner: ChatCloseOwner,
    request: WorkerPipelineOwnerRequest,
    deadlineMs: number,
    withdrawal?: AbortSignal,
    delivered?: () => void,
  ): Promise<WorkerPipelineOwnerResult | null> => {
    const timeout = AbortSignal.timeout(deadlineMs);
    const signal = withdrawal
      ? AbortSignal.any([withdrawal, timeout])
      : timeout;
    const deadline = Date.now() + deadlineMs;
    const send = async (): Promise<WorkerPipelineOwnerResult | null> => {
      const envelope = {
        requestId: randomUUID(),
        executionId: CHAT_CLOSE_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(deadline).toISOString(),
        request,
      };
      while (!signal.aborted && Date.now() < deadline) {
        if (
          request.action === 'owner.chat.close.prepare' &&
          ownerNeedsUpdate(owner)
        )
          throw closeOwnerUpdateRequired('close');
        try {
          const settlement = await owner.broker.raiseOwner(envelope, signal);
          delivered?.();
          return settlement.result.status === 'owner'
            ? settlement.result.value
            : null;
        } catch (error) {
          if (!(error instanceof PipelineHostUnavailableError)) delivered?.();
          if (!(error instanceof PipelineOwnerScopeFullError)) {
            if (
              request.action === 'owner.chat.close.teardown' &&
              error instanceof PipelineHostUnavailableError
            )
              throw error;
            return null;
          }
          await owner.broker.waitForOwnerCapacity(
            CHAT_CLOSE_OWNER_SCOPE,
            signal,
          );
        }
      }
      return null;
    };
    return new Promise((resolve, reject) => {
      const cancel = (): void => {
        waiting.delete(start);
        resolve(null);
      };
      const start = (): void => {
        signal.removeEventListener('abort', cancel);
        active++;
        void send()
          .finally(() => {
            active--;
            pump();
          })
          .then(resolve, reject);
      };
      if (signal.aborted) return resolve(null);
      signal.addEventListener('abort', cancel, { once: true });
      waiting.add(start);
      pump();
    });
  };
}

function targetKey(target: ChatArchiveTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

function entryKey(entry: PendingRevocation): string {
  return JSON.stringify([
    targetKey(entry),
    entry.receipt?.commandId,
    entry.receipt?.fingerprint,
    entry.closeId,
  ]);
}

export function createDaemonChatCloseHooks(
  options: DaemonChatCloseHooksOptions,
): DaemonChatCloseHooks {
  const { owner } = options;
  const raise = closeDispatcher();
  const logError = (message: string, error: unknown): void => {
    try {
      options.onError?.(message, error);
    } catch {}
  };
  const prepareDeadlineMs =
    options.prepareDeadlineMs ?? CHAT_CLOSE_PREPARE_DEADLINE_MS;
  const revokeDeadlineMs =
    options.revokeDeadlineMs ?? CHAT_CLOSE_REVOKE_DEADLINE_MS;
  const teardownDeadlineMs =
    options.teardownDeadlineMs ?? CHAT_CLOSE_TEARDOWN_DEADLINE_MS;
  const pendingRevocations = createPendingSecretRevocations({
    dataRoot: options.dataRoot,
    os: hostOperatingSystem(),
    flushDirectory: (directory) => flushDirectory(directory),
  });
  interface DesktopParticipation {
    asked: boolean;
  }

  let closed = false;
  let released = false;
  interface Publication {
    readonly targets: readonly ChatArchiveTarget[];
    readonly desktop: DesktopParticipation;
    reported: boolean;
  }
  const publications = new Set<Publication>();
  let connection = 0;
  const reconnected = (): void => {
    connection += 1;
  };
  const stopCounting = [
    owner?.onOwnerChange(reconnected),
    owner?.onOwnerEpochEnd?.(reconnected),
  ];
  const unattended = (): DaemonChatCloseLocalSteps | undefined =>
    owner?.ownerSubscribed() ? undefined : options.local;
  const closing = new Map<string, number>();
  interface Teardown {
    readonly controller: AbortController;
    readonly deadline: number;
    ownerDone?: Promise<void>;
  }
  const teardowns = new Map<string, Teardown>();
  const replyLimit = (deadline = Infinity): number => deadline - 1000;
  const stillClosing = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message: 'This chat is still closing. Try again in a moment.',
      details: { reason: 'chat_still_closing' },
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
    });
  const checkTeardown = (key: string): Teardown | undefined => {
    const current = teardowns.get(key);
    if (closed || current?.ownerDone) throw stillClosing();
    return current;
  };
  const waitForOwner = async (
    current: Teardown,
    callerDeadline = Infinity,
  ): Promise<void> => {
    const until = Math.min(current.deadline, replyLimit(callerDeadline));
    const remaining = until - Date.now();
    if (remaining <= 0) throw stillClosing();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        current.ownerDone,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(stillClosing()), remaining);
        }),
      ]);
      if (closed || Date.now() >= until) throw stillClosing();
    } finally {
      clearTimeout(timer);
    }
  };
  let pendingIds = new Set<string>();
  let appliedClose:
    | ((target: ChatArchiveTarget, id: string) => Promise<boolean>)
    | undefined;
  let isChatOpen: ((target: ChatArchiveTarget) => Promise<boolean>) | undefined;
  let applied:
    | ((
        target: ChatArchiveTarget,
        key: ChatCloseReceiptKey,
      ) => Promise<boolean | undefined>)
    | undefined;

  let chain: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };
  type Journal = PendingRevocationsJournal;
  const { read: readJournal, write: writeJournal } = pendingRevocations;
  let sequence = 0;
  const journaled = new Map<string, number>();
  const updateJournal = (
    change: (
      entries: PendingRevocation[],
      journal: Journal,
    ) => PendingRevocation[],
  ): Promise<void> =>
    serialized(async () => {
      const state = await readJournal();
      const { pending: current, damaged } = state;
      const next = change(current, state);
      await writeJournal([...next, ...damaged]);
      pendingIds = new Set(
        next.flatMap((entry) => (entry.closeId ? [entry.closeId] : [])),
      );
      for (const row of damaged)
        if (typeof row.closeId === 'string') pendingIds.add(row.closeId);
      const previous = new Set(current);
      const pending = new Set(next.map(entryKey));
      for (const key of journaled.keys())
        if (!pending.has(key)) journaled.delete(key);
      for (const entry of next)
        if (!previous.has(entry)) journaled.set(entryKey(entry), ++sequence);
    });

  const journal = (
    targets: readonly PendingRevocation[],
    capped = false,
  ): Promise<void> =>
    updateJournal((entries, { damaged, blocks }) => {
      if (targets.some(blocks)) throw new DamagedRevocationJournal();
      const keys = new Set(targets.map(entryKey));
      const kept = entries.filter((entry) => !keys.has(entryKey(entry)));
      kept.push(...targets);
      if (
        capped &&
        kept.length + damaged.length > CHAT_CLOSE_PENDING_REVOCATIONS_MAX &&
        kept.length > entries.length
      )
        throw new Error('secret_revocations_full');
      return kept;
    });

  const revokeOnce = async (
    { projectId, worktreeId, chatId }: ChatArchiveTarget,
    cutoffMs?: number,
    closeId?: string,
    delivered?: () => void,
  ): Promise<boolean> => {
    if (!canRaise(owner, 'owner.chat.close.revokeSecrets')) return false;
    const answer = await raise(
      owner,
      {
        action: 'owner.chat.close.revokeSecrets',
        projectId,
        worktreeId,
        chatId,
        ...(cutoffMs !== undefined && { cutoffMs }),
        ...(closeId && { closeId }),
      },
      revokeDeadlineMs,
      undefined,
      delivered,
    );
    return answer?.kind === 'chat.close.revokeSecrets' && answer.revoked;
  };

  const recover = async (
    select: (entry: PendingRevocation) => boolean,
  ): Promise<void> => {
    const check = appliedClose;
    if (closed || !check) return;
    const { pending: entries, blocks } = await serialized(() => readJournal());
    const decisions = new Map<string, boolean>();
    for (const entry of entries) {
      if (
        !entry.closeId ||
        entry.committed ||
        !select(entry) ||
        blocks(entry) ||
        closing.has(targetKey(entry))
      )
        continue;
      if (decisions.has(entry.closeId)) continue;
      try {
        decisions.set(entry.closeId, await check(entry, entry.closeId));
      } catch (error) {
        logError("[core.chat.archive] Couldn't read a close proof", error);
      }
    }
    if (!decisions.size) return;
    await updateJournal((current, state) =>
      current.flatMap((entry) => {
        if (
          !entry.closeId ||
          entry.committed ||
          state.blocks(entry) ||
          !decisions.has(entry.closeId) ||
          closing.has(targetKey(entry))
        )
          return [entry];
        return decisions.get(entry.closeId)
          ? [{ ...entry, committed: true }]
          : [];
      }),
    );
  };

  const drain = async (
    select: (entry: PendingRevocation) => boolean,
    asked?: Set<string>,
  ): Promise<void> => {
    const open = isChatOpen;
    if (closed || !open || !canRaise(owner, 'owner.chat.close.revokeSecrets'))
      return;
    try {
      await recover(select);
      const { pending, seen } = await serialized(async () => {
        const journal = await readJournal();
        const pending = journal.pending.filter(
          (entry) => select(entry) && !journal.blocks(entry),
        );
        const seen = new Map(
          pending.map((entry) => {
            const key = entryKey(entry);
            return [key, journaled.get(key)] as const;
          }),
        );
        return { pending, seen };
      });
      const settled = new Set<string>();
      for (const entry of pending) {
        if (closed || !canRaise(owner, 'owner.chat.close.revokeSecrets')) break;
        if (asked?.has(entry.chatId)) continue;
        try {
          const key = entryKey(entry);
          const cutoffMs = entry.closeId
            ? entry.cutoffMs
            : (entry.cutoffMs ?? Date.now());
          if (!entry.committed) {
            if (entry.closeId) continue;
            if (entry.receipt) {
              if (!applied) continue;
              const known = await applied(entry, entry.receipt);
              if (known === undefined) continue;
              if (!known) {
                settled.add(key);
                continue;
              }
            } else if (await open(entry)) {
              settled.add(key);
              continue;
            }
          }
          if (
            await revokeOnce(entry, cutoffMs, entry.closeId, () =>
              asked?.add(entry.chatId),
            )
          )
            settled.add(key);
        } catch (error) {
          logError(
            "[core.chat.archive] Couldn't reconcile a pending close",
            error,
          );
        }
      }
      if (settled.size > 0)
        await updateJournal((entries) =>
          entries.filter((entry) => {
            const key = entryKey(entry);
            return !settled.has(key) || journaled.get(key) !== seen.get(key);
          }),
        );
    } catch (error) {
      logError(
        "[core.chat.archive] Couldn't retry pending secret revocations",
        error,
      );
    }
  };

  let retrying: Promise<void> | undefined;
  let retryAgain = false;
  const retryPending = (): Promise<void> => {
    if (
      closed ||
      !isChatOpen ||
      !canRaise(owner, 'owner.chat.close.revokeSecrets')
    )
      return Promise.resolve();
    if (retrying) {
      retryAgain = true;
      return retrying;
    }
    retrying = (async (): Promise<void> => {
      try {
        do {
          retryAgain = false;
          await drain((target) => !closing.has(targetKey(target)));
        } while (retryAgain && !closed);
      } finally {
        retrying = undefined;
      }
    })();
    return retrying;
  };

  let followUp: ReturnType<typeof setTimeout> | undefined;
  const scheduleRetry = (): void => {
    if (
      closed ||
      followUp ||
      (!pendingIds.size && !journaled.size) ||
      !canRaise(owner, 'owner.chat.close.revokeSecrets')
    )
      return;
    followUp = setTimeout(() => {
      followUp = undefined;
      void retryPending();
    }, 500);
    followUp.unref?.();
  };

  let admissions: Promise<void> = Promise.resolve();
  const orderRestore = <T>(work: () => Promise<T>): Promise<T> => {
    const next = admissions.then(work);
    admissions = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const stopAdmission = owner?.guardOwnerAdmission?.(
    (candidate, install, obsolete) => {
      const action = 'owner.chat.close.revokeSecrets';
      if (
        candidate.serves?.some(
          ({ kind, revision }) =>
            kind === action &&
            revision >= WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
        )
      )
        return Promise.resolve(install());
      const stopping = (): void => {
        if (closed) throw closeOwnerUpdateRequired('connect');
      };
      return orderRestore(async () => {
        if (obsolete()) return install();
        stopping();
        try {
          const { pending, damaged } = await serialized(() =>
            readJournal(true),
          );
          const open = isChatOpen;
          for (const { projectId, worktreeId, chatId } of damaged) {
            if (obsolete()) break;
            if (
              !open ||
              typeof worktreeId !== 'string' ||
              !worktreeId ||
              typeof chatId !== 'string' ||
              !chatId ||
              (await open({ projectId, worktreeId, chatId }))
            )
              throw closeOwnerUpdateRequired('connect');
          }
          for (const row of pending) {
            if (obsolete()) break;
            if (!open) throw closeOwnerUpdateRequired('connect');
            if (!(await open(row))) continue;
            if (obsolete()) break;
            if (
              row.closeId &&
              !row.committed &&
              appliedClose &&
              !(await appliedClose(row, row.closeId))
            )
              continue;
            throw closeOwnerUpdateRequired('connect');
          }
        } catch (error) {
          if (obsolete()) return install();
          logError("[core.chat.archive] Couldn't admit an older owner", error);
          throw closeOwnerUpdateRequired('connect');
        }
        if (!obsolete()) stopping();
        return install();
      });
    },
  );

  const stopReplacement = owner?.onOwnerEpochEnd?.((replaced) => {
    if (replaced)
      queueMicrotask(() => {
        void retryPending();
      });
  });
  const stopListening = owner?.onOwnerChange((subscribed) => {
    if (subscribed) void retryPending();
  });

  const bindChatOpen: DaemonChatCloseHooks['bindChatOpen'] = (
    isOpen,
    checkReceipt,
    checkClose,
  ) => {
    appliedClose = checkClose;
    isChatOpen = isOpen;
    applied = checkReceipt;
    void retryPending();
  };

  const askPrepare = async (
    scope: Pick<ChatArchiveTarget, 'projectId' | 'worktreeId'>,
    chatIds: readonly string[],
    keepSession: boolean,
    desktop: DesktopParticipation,
  ): Promise<Map<string, DaemonChatCloseBlockReason> | null> => {
    if (!canRaise(owner, 'owner.chat.close.prepare')) {
      if (ownerNeedsUpdate(owner)) throw closeOwnerUpdateRequired('close');
      return null;
    }
    desktop.asked = true;
    const departure = new AbortController();
    const unsubscribe = owner.onOwnerChange((subscribed) => {
      if (!subscribed) departure.abort();
    });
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
      departure.signal,
    ).finally(unsubscribe);
    if (answer?.kind !== 'chat.close.prepare') return null;
    const named = new Set(chatIds);
    const blocked = new Map<string, DaemonChatCloseBlockReason>();
    for (const { chatId, reason } of answer.blocked)
      if (named.has(chatId) && !blocked.has(chatId))
        blocked.set(chatId, reason);
    return blocked;
  };

  const stoppingError = (
    action: 'close this chat' | 'save this change',
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message: `Couldn't ${action} because the background service is stopping. Try again in a moment.`,
      details: { reason: 'chat_close_stopping' },
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
    });

  const uncheckedByApp = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't close this chat because the desktop app connected before it was closed. Try again.",
      details: { reason: 'close_owner_changed' },
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
    });

  const saveIntent = async (
    targets: readonly PendingRevocation[],
    held: Set<string>,
  ): Promise<void> => {
    for (const target of targets) {
      const key = targetKey(target);
      if (held.has(key)) continue;
      held.add(key);
      closing.set(key, (closing.get(key) ?? 0) + 1);
    }
    try {
      await journal(targets, true);
    } catch (error) {
      if (closed) throw stoppingError('close this chat');
      logError(
        "[core.chat.archive] Couldn't save a secret revocation before a close",
        error,
      );
      const damaged = error instanceof DamagedRevocationJournal;
      const full =
        error instanceof Error && error.message === 'secret_revocations_full';
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: damaged
          ? "Couldn't close this chat because its secret cleanup record is damaged. Contact support before changing the data folder."
          : full
            ? "Couldn't close this chat because too many chats are waiting for secret cleanup. Reconnect the desktop app and contact support if cleanup still stalls."
            : "Couldn't close this chat because its secret cleanup record couldn't be read or saved. Check the data folder permissions and free space, then try again.",
        details: {
          reason: damaged
            ? 'secret_revocation_damaged'
            : full
              ? 'secret_revocation_full'
              : 'secret_revocation_unreadable',
        },
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      });
    }
  };

  const teardownChat = async (
    target: ChatArchiveTarget,
    teardown: DaemonChatCloseTeardown,
    cleared: boolean,
    desktop: DesktopParticipation,
    deadline: number,
    destroySession?: (target: ChatArchiveTarget) => Promise<unknown>,
    reported = false,
  ): Promise<void> => {
    const { local } = options;
    const key = targetKey(target);
    const label = `${target.worktreeId}/${target.chatId}`;
    const controller = new AbortController();
    const { signal } = controller;
    const remaining = (): number => Math.max(0, deadline - Date.now());
    const report = (error: unknown): void => {
      if (!signal.aborted)
        logError(`[core.chat.archive] Teardown failed for ${label}`, error);
    };
    const workers =
      local && !teardown.keepSession
        ? local.stopWorkers(target).catch(report)
        : Promise.resolve();
    let resolveOwner: () => void;
    const ownerDone = new Promise<void>((resolve) => {
      resolveOwner = resolve;
    });
    const current: Teardown = { controller, deadline, ownerDone };
    teardowns.set(key, current);
    const finishOwner = (): void => {
      delete current.ownerDone;
      resolveOwner();
    };
    let delegates: Promise<void> | undefined;
    const stopDelegates = (): Promise<void> => {
      if (!local || teardown.keepSession || signal.aborted)
        return Promise.resolve();
      delegates ??= local.stopDelegates(target, signal).catch(report);
      return delegates;
    };
    let wakeOwner: (() => void) | undefined;
    const askOwner = async (): Promise<void> => {
      const action = 'owner.chat.close.teardown';
      while (!signal.aborted) {
        if (unattended()) {
          void stopDelegates();
          if (!desktop.asked || !owner || !remaining()) return;
          await new Promise<void>((resolve) => {
            wakeOwner = resolve;
            if (owner.ownerSubscribed() || signal.aborted) resolve();
          });
          wakeOwner = undefined;
          continue;
        }
        if (!remaining()) return;
        if (!canRaise(owner, action)) {
          logError(
            `[core.chat.archive] No owner tore down the closed chat ${label}`,
            new Error('close_hooks_unavailable'),
          );
          return;
        }
        desktop.asked = true;
        try {
          const answer = await raise(
            owner,
            {
              action,
              ...target,
              keepSession: teardown.keepSession,
              archived: teardown.archived,
            },
            remaining(),
            signal,
          );
          if (answer?.kind === 'chat.close.teardown' && answer.settled) return;
        } catch (error) {
          if (local && error instanceof PipelineHostUnavailableError) continue;
        }
        if (unattended()) void stopDelegates();
        if (!signal.aborted && remaining() > 0)
          logError(
            `[core.chat.archive] The owner did not tear down the closed chat ${label}`,
            new Error('teardown_unsettled'),
          );
        return;
      }
    };
    const run = async (): Promise<void> => {
      if (signal.aborted) return;
      if (!local) {
        if (!teardown.keepSession) await destroySession?.(target).catch(report);
        if (!signal.aborted && remaining() > 0) await askOwner();
        return;
      }
      await Promise.all([
        workers,
        cleared ? stopDelegates() : undefined,
        askOwner()
          .catch(report)
          .finally(() => {
            if (!signal.aborted && remaining() > 0) finishOwner();
          }),
        !teardown.keepSession && destroySession?.(target).catch(report),
      ]);
      if (unattended()) await stopDelegates();
      else if (delegates) await delegates;
    };
    const unsubscribe = local
      ? owner?.onOwnerChange((subscribed) => {
          if (subscribed) wakeOwner?.();
          else void stopDelegates();
        })
      : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const incomplete = (): string =>
      current.ownerDone && desktop.asked ? ' (desktop cleanup incomplete)' : '';
    const late = new Promise<'late' | 'stopped'>((resolve) => {
      timer = setTimeout(() => resolve('late'), remaining());
      signal.addEventListener(
        'abort',
        () => {
          if (!closed) return;
          if (current.ownerDone && !reported)
            logError(
              `[core.chat.archive] Teardown stopped for ${label}${incomplete()}`,
              new Error('shutdown'),
            );
          resolve('stopped');
        },
        { once: true },
      );
    });
    try {
      if (closed) {
        controller.abort();
        return;
      }
      const first = await Promise.race([
        (local ? Promise.resolve().then(run) : run()).catch(report),
        late,
      ]);
      if (!closed && (first === 'late' || remaining() === 0)) {
        controller.abort();
        logError(
          `[core.chat.archive] teardown_timeout while stopping work for ${label}${incomplete()}`,
          new Error('teardown_timeout'),
        );
      }
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
      if (wakeOwner) {
        controller.abort();
        wakeOwner();
      }
      finishOwner();
      if (teardowns.get(key) === current) teardowns.delete(key);
    }
  };

  const beginClose = (
    callerDeadline?: number,
    destroySession?: (target: ChatArchiveTarget) => Promise<unknown>,
    receipt?: ChatCloseReceiptKey,
  ): DaemonChatCloseAttempt => {
    const closeId = receipt ? randomUUID() : undefined;
    const desktop: DesktopParticipation = { asked: false };
    const clearedHere = new Set<string>();
    const held = new Set<string>();
    let prepared: readonly ChatArchiveTarget[] = [];
    let publication: Publication | undefined;
    let confirmation: Promise<void> | undefined;
    let clearedBy: 'daemon' | number | undefined;
    const prepareSecrets = (
      targets: readonly ChatArchiveTarget[],
    ): Promise<void> => {
      prepared = targets;
      return saveIntent(
        receipt
          ? targets.map((target) => ({ ...target, receipt, closeId }))
          : targets,
        held,
      );
    };
    let deadline: number | undefined;
    return {
      ...(closeId && {
        secretClose: {
          id: closeId,
          pending: (id: string): boolean => pendingIds.has(id),
        },
      }),
      publishing: (targets) => {
        if (released) throw stoppingError('close this chat');
        if (owner?.ownerSubscribed() && clearedBy !== connection)
          throw uncheckedByApp();
        publication ??= { targets, desktop, reported: false };
        publications.add(publication);
      },
      chatCloseBlockReason: (projectId, worktreeId, chatId) => {
        const target = { projectId, worktreeId, chatId };
        if (options.local?.hasLiveWorker(target)) return 'delegates';
        return clearedHere.has(targetKey(target)) &&
          options.local?.turnHeld(target)
          ? 'turn'
          : null;
      },
      prepareClose: async (
        scope,
        chatIds,
        keepSession = false,
      ): Promise<ReadonlyMap<string, DaemonChatCloseBlockReason>> => {
        const targets = chatIds.map((chatId) => ({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
        }));
        const asked = canRaise(owner, 'owner.chat.close.prepare');
        const first = connection;
        const answered = await askPrepare(scope, chatIds, keepSession, desktop);
        if (answered) {
          for (const target of targets)
            if (
              !answered.has(target.chatId) &&
              options.local?.hasLiveWorker(target)
            )
              answered.set(target.chatId, 'delegates');
          if (!answered.size) clearedBy = first;
          if (receipt && !answered.size) await prepareSecrets(targets);
          return answered;
        }
        const local = unattended();
        if (!local)
          throw closeHooksUnavailable(
            asked
              ? "The daemon couldn't check this chat's background work."
              : "The daemon can't check this chat's background work while the desktop app isn't connected.",
          );
        const blocked = await local.blockReasons(scope, chatIds);
        if (!blocked.size) {
          clearedBy = 'daemon';
          for (const target of targets) clearedHere.add(targetKey(target));
          await prepareSecrets(targets);
        }
        if (blocked.size > 0 || unattended()) return blocked;
        const second = connection;
        const late = await askPrepare(scope, chatIds, keepSession, desktop);
        if (late) {
          if (!late.size) clearedBy = second;
          return late;
        }
        if (unattended()) return blocked;
        throw closeHooksUnavailable(
          "The daemon couldn't check this chat's background work.",
        );
      },
      teardownClosedChat: (target, teardown) => {
        if (publication) publications.delete(publication);
        if (receipt && !confirmation) {
          const cutoffMs = Date.now();

          confirmation = journal(
            prepared.map((entry) => ({
              ...entry,
              receipt,
              closeId,
              cutoffMs,
              committed: true,
            })),
          ).catch((error: unknown) => {
            if (!closed)
              logError(
                "[core.chat.archive] Couldn't confirm a pending close",
                error,
              );
          });
        }
        deadline ??= Math.min(
          Date.now() + teardownDeadlineMs,
          replyLimit(callerDeadline),
        );
        return teardownChat(
          target,
          teardown,
          clearedHere.has(targetKey(target)),
          desktop,
          deadline,
          destroySession,
          publication?.reported,
        );
      },
      finish: async () => {
        if (publication) publications.delete(publication);
        if (confirmation) await confirmation;
        for (const key of held) {
          const count = closing.get(key) ?? 0;
          if (count > 1) closing.set(key, count - 1);
          else closing.delete(key);
        }
        clearedHere.clear();
        if (closeId && !confirmation && prepared.length)
          await recover((entry) => held.has(targetKey(entry))).catch(
            (error: unknown) => {
              logError(
                "[core.chat.archive] Couldn't reconcile a close attempt",
                error,
              );
            },
          );
        held.clear();
      },
    };
  };

  const ports: DaemonChatArchivePorts = {
    bindChatOpen,
    closeHooksAvailable: (): boolean =>
      unattended() !== undefined ||
      CHAT_CLOSE_OWNER_ACTIONS.every((action) => canRaise(owner, action)),
    ...(!options.local && beginClose()),
    beginClose,
    ownerNeedsUpdate: () => ownerNeedsUpdate(owner),
    orderRestore,
    prepareTabCreation: (scope, chatId) => {
      if (closed) throw stoppingError('save this change');
      const current = checkTeardown(targetKey({ ...scope, chatId }));
      return current ? (): void => current.controller.abort() : undefined;
    },
    prepareRestore: async (target, callerDeadline) => {
      const key = targetKey(target);
      const current = teardowns.get(key);
      if (current?.ownerDone) await waitForOwner(current, callerDeadline);
      const matches = (entry: ChatArchiveTarget): boolean =>
        targetKey(entry) === targetKey(target);
      try {
        await recover(matches);
      } catch (error) {
        logError(
          "[core.chat.archive] Couldn't reconcile secrets before restore",
          error,
        );
      }
      return async (): Promise<void> => {
        checkTeardown(key);
        const incompatible = (): boolean =>
          owner?.ownerSubscribed() === true &&
          !canRaise(owner, 'owner.chat.close.revokeSecrets');
        if (!incompatible()) return;
        let pending = true;
        try {
          const journal = await serialized(() => readJournal(true));
          pending = journal.pending.some(matches) || journal.blocks(target);
        } catch (error) {
          logError(
            "[core.chat.archive] Couldn't check pending secrets before restore",
            error,
          );
        }
        if (pending && incompatible())
          throw closeOwnerUpdateRequired('restore');
      };
    },
    revokeCommitted: async (scope, commandId, asked) => {
      await drain(
        (entry) =>
          entry.projectId === scope.projectId &&
          entry.worktreeId === scope.worktreeId &&
          entry.receipt?.commandId === commandId,
        asked,
      );
      scheduleRetry();
    },
    revokeClosedChatSecrets: async (target, cutoffMs): Promise<void> => {
      if (await revokeOnce(target, cutoffMs)) {
        void retryPending();
        return;
      }
      await journal([
        cutoffMs === undefined
          ? target
          : { ...target, committed: true, cutoffMs },
      ]);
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
      if (answer?.kind === 'chat.close.handback' && answer.recorded) return;
      if (!(await unattended()?.recordArchived(target, archivedAt)))
        throw new Error('ledger_handback_unsettled');
    },
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    pendingRevocations.close();
    for (const { controller } of teardowns.values())
      controller.abort(CHAT_TEARDOWN_SHUTDOWN);
    clearTimeout(followUp);
    stopListening?.();
    stopReplacement?.();
  };

  const reportUnsaved = (): void => {
    for (const publication of publications) {
      if (publication.reported) continue;
      publication.reported = true;
      const cleanup = publication.desktop.asked
        ? ' (desktop cleanup incomplete)'
        : '';
      for (const { worktreeId, chatId } of publication.targets)
        logError(
          `[core.chat.archive] Teardown stopped for ${worktreeId}/${chatId}${cleanup} while its close was still being saved`,
          new Error('shutdown'),
        );
    }
  };

  return {
    ports,
    bindChatOpen,
    retryPending: () => retrying ?? retryPending(),
    chatsStarted: (): void => {
      void retryPending();
    },
    pendingVersionCount: () => journaled.size,
    close,
    release: (): void => {
      if (released) return;
      close();
      released = true;
      stopAdmission?.();
      for (const stop of stopCounting) stop?.();
      reportUnsaved();
    },
    reportUnsaved,
  };
}
