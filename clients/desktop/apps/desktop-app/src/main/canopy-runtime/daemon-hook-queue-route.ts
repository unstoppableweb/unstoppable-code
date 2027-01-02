import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  HookChatClaim,
  HookChatClaimRequest,
  HookQueueAdmission,
  HookQueueEnqueueRequest,
  HookQueueEntryRef,
  HookQueueHost,
  HookQueueKind,
  HookQueueLookup,
  HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import {
  fromPortableHookQueuePayload,
  toPortableHookQueuePayload,
} from '@canopy/core-runtime/node/initiated-work/hook-queue-portable';
import {
  OperationCancelRefusedError,
  OperationRecoveryUnavailableError,
  type OperationService,
} from '@canopy/core-runtime/node/operations/service';
import type { HookShellVariables } from '@canopy/core-runtime/node/agent/host-requests';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CORE_HOOK_QUEUE_CHAT_BINDING_REVISION as BINDING,
  CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION as CHAT_CONTROLS,
  CORE_HOOK_QUEUE_HOOK_ACTION_REVISION as ACTIONS,
  CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION as HOOK_ENVIRONMENT,
  CORE_HOOK_QUEUE_HOOK_STARTS_REVISION as HOOK_STARTS,
  CORE_HOOK_QUEUE_HOOK_VARIABLES_REVISION as HOOK_VARIABLES,
  CORE_HOOK_QUEUE_PLAN_REVISION as PLAN,
  CORE_HOOK_QUEUE_TERMINAL_BATCH as BATCH,
  CORE_HOOK_QUEUE_TERMINAL_REVISION as TERMINAL,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookQueuePayload,
  type InitiatedWorkQueuedHookOutcome,
  isTerminalOperationStatus,
  OPERATION_LIMITS,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import type { SavedHookChat } from './daemon-chat-work';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';

export const DAEMON_HOOK_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DesktopHookQueue {
  readonly recoverySignal?: AbortSignal;
  stopRecovery?(): void;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  registerHost(kind: HookQueueKind, host: HookQueueHost): void;
  lookup(
    kind: HookQueueKind,
    queueId: string,
    runOperationId: string,
    actionIndex: number,
  ): Promise<HookQueueLookup>;
  enqueue(request: HookQueueEnqueueRequest): Promise<HookQueueAdmission>;
  saveEdit(
    entry: HookQueueSavedEntry,
    options?: {
      canSave?: () => boolean;
      onNotSent?: (expired: boolean) => void;
      limitToSavedApprovalMode?: boolean;
    },
  ): Promise<void | false>;
  markStarting(
    operationId: string,
    forceRequestId?: string,
  ): Promise<'started' | 'ended' | 'forceExpired'>;
  finishStarted(
    operationId: string,
    queueId: string,
    outcome: InitiatedWorkQueuedHookOutcome,
  ): Promise<void>;
  finishCancelled(operationId: string, queueId: string): Promise<void>;
  finishFailed(
    operationId: string,
    queueId: string,
    code: 'core.initiatedWork.hookQueue.startFailed',
    message: string,
  ): Promise<void>;
  pausedPipelineOperationId?(queueId: string): Promise<string | undefined>;
  cancelQueuedPipeline(operationId: string, queueId: string): Promise<boolean>;
  reconcileCancelledPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean>;
  removeCancelledPipelinePayload(queueId: string): Promise<void>;
  attachedOwnerClient?(): Promise<ElectronDaemonOwnerClient>;
}

type ClaimIds = { chatId: string; userMessageId: string };
export interface DesktopHookChatClaims {
  claim(request: HookChatClaimRequest): Promise<HookChatClaim>;
  lookup(
    request: HookChatClaimRequest,
  ): Promise<Extract<HookChatClaim, { status: 'already_claimed' }> | null>;
  recordAccepted(claimOperationId: string, ids: ClaimIds): Promise<void>;
  recordNotAccepted(
    claimOperationId: string,
    ids: ClaimIds,
    reason: 'returned' | 'removed' | 'cancelled',
  ): Promise<void>;
  recordFailed(claimOperationId: string, message: string): Promise<void>;
}

export interface DaemonHookQueueRouteOptions {
  readonly client: () => Promise<ElectronDaemonOwnerClient>;
  readonly base: (projectId: string, worktreeId: string) => Promise<string>;
  readonly getOperation: (
    operationId: string,
  ) => Promise<OperationRecord | null>;
  readonly cancelQueuedPipeline: (
    operationId: string,
    queueId: string,
  ) => Promise<boolean>;
  readonly onError: (error: unknown, context: string) => void;
  readonly hookAction?: (
    request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  ) => Promise<CoreHookQueueHostAnswer>;
  readonly terminal?: (
    request: HookAction,
    signal: AbortSignal,
    onLines: (lines: readonly string[]) => void,
  ) => Promise<CoreHookQueueHostAnswer>;
  readonly hookRunStarted?: (run: HookRunStarted) => Promise<void>;
  readonly hookVariables?: (all: boolean) => Promise<HookShellVariables>;
}

export async function listOpenHookChats(
  operations: Pick<OperationService, 'list'>,
): Promise<readonly SavedHookChat[]> {
  const found: SavedHookChat[] = [];
  let after: Awaited<ReturnType<OperationService['list']>>['next'] = null;
  do {
    const page: Awaited<ReturnType<OperationService['list']>> =
      await operations.list({
        kinds: [CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND],
        statuses: ['queued', 'running', 'paused'],
        limit: OPERATION_LIMITS.listPageMax,
        ...(after && { after }),
      });
    for (const { operationId, scope } of page.items)
      if (scope.workspaceId && scope.worktreeId)
        found.push({
          operationId,
          projectId: scope.workspaceId,
          worktreeId: worktreeIdForSavedReference(
            scope.workspaceId,
            scope.worktreeId,
          ),
        });
    after = page.next;
  } while (after !== null);
  return found;
}

type HookAction = Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>;
type HookRunStarted = Extract<
  CoreHookQueueHostRequest,
  { step: 'hookRunStarted' }
>;
type HookVariables = Extract<
  CoreHookQueueHostRequest,
  { step: 'hookVariables' }
>;

type Correlated = Extract<
  CoreHookQueueHostRequest,
  { step: 'resume' | 'reconcile' | 'cancel' | 'forceStart' | 'syncChatEdit' }
>;
type EntryStep = Exclude<
  CoreHookQueueHostRequest,
  { step: 'hookAction' | 'hookRunStarted' | 'hookVariables' }
>;
type Subscription = {
  readonly recovery: AbortController;
  readonly reads: Map<string, string>;
  readonly client: ElectronDaemonOwnerClient;
  handle?: CanopyClientStreamHandle<CoreHookQueueHostRequest, object>;
  revision?: number;
  allHookVariables?: boolean;
};

const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
const RETRY_MAX_MS = 30_000;
const EDIT_DEADLINE_MS = 15_000;
const UNDELIVERED = 'Terminal output was lost, so the terminal was stopped.';
const text = (message: string, fallback: string): string =>
  message.slice(0, 1_024) || fallback;

export function createDaemonHookQueueRoute(
  options: DaemonHookQueueRouteOptions,
): {
  readonly queue: DesktopHookQueue;
  readonly claims: DesktopHookChatClaims;
  close(): void;
} {
  const ownerRun = randomUUID();
  const hosts = new Map<HookQueueKind, HookQueueHost>();
  const early: EntryStep[] = [];
  const answers = new Map<string, Promise<CoreHookQueueHostAnswer>>();
  const releases = new Map<string, () => void>();
  const cancelling = new Map<string, string>();
  const cancelledWorkflows = new Set<string>();
  const workflowReads = new Map<string, () => void>();
  const recoveryReplies = new Map<
    string,
    {
      requestId: string;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  const retireReply = (operationId: string): void => {
    const reply = recoveryReplies.get(operationId);
    if (!reply) return;
    clearTimeout(reply.timer);
    answers.delete(reply.requestId);
    recoveryReplies.delete(operationId);
  };
  const entries = new Map<string, { kind: HookQueueKind; queueId: string }>();
  const claimChats = new Map<string, string>();
  const terminals = new Map<
    string,
    [Subscription, (cancel?: true) => void, number]
  >();
  let subscription: Subscription | null = null;
  let opening: Promise<ElectronDaemonOwnerClient> | undefined;
  let retryMs = 1_000;
  let closed = false;
  const recoveryStop = new AbortController();
  const stopRecovery = (): void =>
    recoveryStop.abort(
      new OperationRecoveryUnavailableError('Hook recovery stopped.'),
    );

  const remember = (
    operationId: string,
    kind: HookQueueKind,
    queueId: string,
  ): void => {
    entries.set(operationId, { kind, queueId });
  };
  const entryOf = async (
    operationId: string,
  ): Promise<{ kind: HookQueueKind; queueId: string }> => {
    const known = entries.get(operationId);
    if (known) return known;
    const operation = await options.getOperation(operationId);
    if (
      operation?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND &&
      operation?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND
    )
      throw new Error('The queued hook work is not recorded.');
    const kind =
      operation.kind === CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND
        ? 'chat'
        : 'pipeline';
    const queueId = operation.receipt.idempotencyKey;
    if (!queueId) throw new Error('The queued hook work has no queue id.');
    remember(operationId, kind, queueId);
    return { kind, queueId };
  };

  const savedOf = async (
    item: Extract<Correlated, { saved: unknown }>,
  ): Promise<HookQueueSavedEntry | null> => {
    const { saved } = item;
    const { workspaceId, worktreeId } = item.operation.scope;
    if (!workspaceId || !worktreeId) return null;
    const base = await options.base(workspaceId, worktreeId);
    const payload = base && fromPortableHookQueuePayload(saved.payload, base);
    return payload
      ? {
          version: 1,
          kind: item.kind,
          queueId: item.queueId,
          runOperationId: saved.runOperationId,
          actionIndex: saved.actionIndex,
          revision: saved.revision,
          savedAt: saved.savedAt,
          payload,
        }
      : null;
  };

  const answer = async (
    host: HookQueueHost,
    ref: HookQueueEntryRef,
    item: Correlated,
    saved: HookQueueSavedEntry | null,
  ): Promise<CoreHookQueueHostAnswer> => {
    if (item.step === 'cancel') {
      try {
        await host.cancel(ref);
        if (ref.kind === 'chat') {
          cancelling.set(ref.operationId, ref.queueId);
          subscription?.reads.delete(ref.operationId);
          retireReply(ref.operationId);
        }
        return { status: 'cancelled' };
      } catch (error) {
        return {
          status: 'cancel_refused',
          message: text(
            error instanceof OperationCancelRefusedError ? error.message : '',
            'This queued hook work could not be cancelled.',
          ),
        };
      }
    }
    if (item.step === 'forceStart') {
      if (!host.forceStart) return { status: 'forced', forced: false };
      try {
        const result = await host.forceStart(ref, item.requestId);
        return { status: 'forced', forced: result.forced };
      } catch (error) {
        return {
          status: 'force_failed',
          message: text(
            error instanceof Error ? error.message : '',
            'The queued hook chat could not start.',
          ),
        };
      }
    }
    if (item.step === 'syncChatEdit') {
      const applied =
        host.syncChatEdit?.(ref, {
          revision: item.revision,
          ...(item.interfaceMode !== undefined
            ? { interfaceMode: item.interfaceMode }
            : {}),
        }) ?? false;
      return { status: 'synced', applied };
    }
    ref.recoverySignal?.throwIfAborted();
    if (item.step === 'reconcile')
      return saved ? host.reconcile(ref, saved) : { status: 'lost' };
    if (!saved) return { status: 'invalidated', message: UNREADABLE };
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resumed = await host.resume(ref, saved, released);
    if (
      resumed.status === 'queued' &&
      recoveryReplies.get(ref.operationId)?.requestId === item.requestId
    )
      releases.set(ref.operationId, release);
    return resumed.status === 'invalidated'
      ? { status: 'invalidated', message: text(resumed.message, UNREADABLE) }
      : resumed;
  };

  const reply = (
    item: Correlated | HookAction | HookVariables,
    result: CoreHookQueueHostAnswer,
    retryMs = 1_000,
  ): void => {
    const from = subscription;
    if (!from) return;
    const recovery =
      item.step === 'resume' || item.step === 'reconcile'
        ? recoveryReplies.get(item.operationId)
        : undefined;
    from.client
      .instruction('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: result,
      })
      .then(
        (acked) => {
          if (item.step === 'resume' || item.step === 'reconcile') {
            if (
              subscription === from &&
              recoveryReplies.get(item.operationId)?.requestId ===
                item.requestId
            )
              retireReply(item.operationId);
          } else if (acked.status === 'ack') answers.delete(item.requestId);
        },
        (error: unknown) => {
          options.onError(error, 'hook-queue-answer');
          if (
            !recovery ||
            subscription !== from ||
            !answers.has(item.requestId)
          )
            return;
          clearTimeout(recovery.timer);
          recovery.timer = setTimeout(() => {
            if (subscription === from && answers.has(item.requestId))
              reply(item, result, Math.min(2 * retryMs, RETRY_MAX_MS));
          }, retryMs);
          recovery.timer.unref?.();
        },
      );
  };

  const dispatch = (
    host: HookQueueHost,
    item: EntryStep,
    delay = 1_000,
  ): void => {
    const from = subscription;
    const recovery = item.step === 'reconcile' || item.step === 'resume';
    const ref: HookQueueEntryRef = {
      ...(recovery && item.kind === 'chat' && from
        ? { recoverySignal: from.recovery.signal }
        : {}),
      kind: item.kind,
      operationId: item.operationId,
      queueId: item.queueId,
      operation: item.operation,
    };
    if (
      item.kind === 'chat' &&
      cancelling.get(item.operationId) === item.queueId
    ) {
      if (item.step === 'cancelled') cancelling.delete(item.operationId);
      else if (
        item.step === 'reserve' ||
        recovery ||
        item.step === 'released' ||
        item.step === 'release'
      )
        return;
    }
    remember(item.operationId, item.kind, item.queueId);
    if (item.kind === 'pipeline' && item.step === 'cancelled') {
      cancelledWorkflows.add(item.operationId);
      workflowReads.get(item.operationId)?.();
    }
    if (
      item.step === 'released' ||
      (item.kind === 'chat' &&
        (item.step === 'release' || item.step === 'cancelled'))
    ) {
      from?.reads.delete(item.operationId);
      retireReply(item.operationId);
      if (item.step === 'released') releases.get(item.operationId)?.();
      releases.delete(item.operationId);
    }
    if (item.step === 'reserve') host.reserve(ref);
    else if (item.step === 'release') host.release(ref);
    else if (item.step === 'cancelled') host.cancelled?.(ref);
    else if (item.step !== 'released') {
      if (recovery) {
        if (
          recoveryReplies.get(item.operationId)?.requestId !== item.requestId
        ) {
          retireReply(item.operationId);
          recoveryReplies.set(item.operationId, { requestId: item.requestId });
        }
        from?.reads.set(item.operationId, item.requestId);
      }
      const cached = answers.get(item.requestId);
      let work = cached;
      if (!work) {
        const ask = (
          saved: HookQueueSavedEntry | null,
        ): Promise<CoreHookQueueHostAnswer> =>
          answer(host, ref, item, saved).catch((error: unknown) => {
            if (
              recovery &&
              (item.kind === 'chat' ||
                (error instanceof Error &&
                  error.name === 'OperationRecoveryUnavailableError'))
            )
              throw error;
            options.onError(error, `hook-queue-${item.step}`);
            if (item.step === 'reconcile') return { status: 'lost' as const };
            if (item.step === 'resume')
              return { status: 'invalidated' as const, message: UNREADABLE };
            if (item.step === 'forceStart')
              return {
                status: 'force_failed' as const,
                message: 'The queued hook chat could not start.',
              };
            if (item.step === 'syncChatEdit')
              return { status: 'synced' as const, applied: false };
            return {
              status: 'cancel_refused' as const,
              message: 'This queued hook work could not be cancelled.',
            };
          });
        work =
          recovery && !cancelledWorkflows.has(item.operationId)
            ? savedOf(item).then(ask)
            : ask(null);
        answers.set(item.requestId, work);
      }
      void work.then(
        (result) => {
          if (recovery) {
            from?.reads.delete(item.operationId);
            if (recoveryStop.signal.aborted) return;
          }
          if (subscription === from && answers.get(item.requestId) === work)
            reply(item, result);
        },
        (error: unknown) => {
          if (answers.get(item.requestId) === work)
            answers.delete(item.requestId);
          if (
            recoveryStop.signal.aborted ||
            !from ||
            subscription !== from ||
            from.reads.get(item.operationId) !== item.requestId
          )
            return;
          if (cached) return dispatch(host, item);
          options.onError(error, `hook-queue-${item.step}`);
          const again = (): void => {
            clearTimeout(timer);
            workflowReads.delete(item.operationId);
            if (
              !recoveryStop.signal.aborted &&
              subscription === from &&
              from.reads.get(item.operationId) === item.requestId
            )
              dispatch(host, item, Math.min(2 * delay, RETRY_MAX_MS));
          };
          const timer = setTimeout(again, delay);
          timer.unref?.();
          if (item.kind !== 'pipeline') return;
          workflowReads.set(item.operationId, again);
          if (cancelledWorkflows.has(item.operationId)) again();
        },
      );
    }
  };

  const runTerminal = (
    from: Subscription,
    item: HookAction,
    launch: NonNullable<DaemonHookQueueRouteOptions['terminal']>,
  ): void => {
    const stop = new AbortController();
    const buffer: string[] = [];
    let [queued, sequence, broken, done, due] = [0, 0, false, false, false];
    let sent = Promise.resolve();
    const halt = (cancel?: true): void => {
      broken ||= !cancel;
      stop.abort();
    };
    terminals.set(item.requestId, [from, halt, item.generation]);
    const resume = (
      answer: CoreHookQueueHostAnswer,
    ): Promise<{ status: 'ack' | 'stale' }> =>
      from.client.instruction('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer,
      });
    const flushTerminalOutput = async (): Promise<void> => {
      while (buffer.length > 0 && !broken) {
        let [count, chars] = [0, 0];
        while (
          count < Math.min(buffer.length, BATCH.lines) &&
          chars + buffer[count].length <= BATCH.chars
        )
          chars += buffer[count++].length;
        const lines = buffer.splice(0, count);
        const answer = { status: 'terminalOutput', sequence, lines } as const;
        sequence += 1;
        if ((await resume(answer)).status !== 'ack') throw new Error('Stale.');
        queued -= chars + count;
      }
    };
    const onLines = (lines: readonly string[]): void => {
      if (broken || done) return;
      for (const line of lines)
        for (let at = 0; at === 0 || at < line.length; at += BATCH.chars) {
          queued += Math.min(line.length - at, BATCH.chars) + 1;
          buffer.push(line.slice(at, at + BATCH.chars));
        }
      if (queued > 4 * BATCH.chars) return halt();
      if (due) return;
      due = true;
      sent = sent
        .then(() => ((due = false), flushTerminalOutput()))
        .catch((error: unknown) => {
          options.onError(error, 'hook-queue-terminal-output');
          halt();
        });
    };
    void Promise.resolve()
      .then(() => launch(item, stop.signal, onLines))
      .catch((error: unknown): CoreHookQueueHostAnswer => {
        options.onError(error, 'hook-queue-terminal');
        return { status: 'invalidated', message: 'The hook terminal failed.' };
      })
      .then(async (result) => {
        done = true;
        if (!broken) await sent;
        if (subscription !== from) return;
        await resume(
          broken && result.status === 'finished'
            ? {
                ...result,
                result: { ...result.result, success: false },
                lines: [...result.lines.slice(0, 31), UNDELIVERED],
              }
            : result,
        ).catch((error: unknown) => {
          options.onError(error, 'hook-queue-terminal-answer');
          ended(from);
        });
      });
  };

  const readHookVariables = async (
    all: boolean,
  ): Promise<CoreHookQueueHostAnswer> => {
    try {
      const read = await options.hookVariables?.(all);
      if (read)
        return {
          status: 'hookVariables',
          variables: { ...read.variables },
          ...(all && { leftOut: [...read.leftOut] }),
        };
    } catch (error) {
      options.onError(error, 'hook-queue-hookVariables');
    }
    return {
      status: 'invalidated',
      message: "This app could not read its shell's settings.",
    };
  };

  const receive = (item: CoreHookQueueHostRequest): void => {
    if (item.step === 'hookVariables') {
      void readHookVariables(subscription?.allHookVariables === true).then(
        (result) => reply(item, result),
      );
      return;
    }
    if (item.step === 'hookRunStarted') {
      options.hookRunStarted?.(item).catch((error: unknown) => {
        options.onError(error, 'hook-queue-hookRunStarted');
      });
      return;
    }
    if (
      item.step === 'hookAction' &&
      !item.cancel &&
      !item.action &&
      (subscription?.revision ?? 0) >= PLAN
    )
      return reply(item, {
        status: 'invalidated',
        message: 'This hook action was not planned.',
      });
    if (
      item.step === 'hookAction' &&
      (item.cancel || item.kind === 'terminal')
    ) {
      const from = subscription;
      const terminal = terminals.get(item.requestId);
      if (
        item.cancel &&
        terminal?.[0] === from &&
        terminal[2] === item.generation
      )
        terminal[1](true);
      if (item.cancel || !from || terminal) return;
      if (options.terminal && (from.revision ?? 0) >= TERMINAL)
        return runTerminal(from, item, options.terminal);
      return reply(item, {
        status: 'invalidated',
        message: 'This app does not run hook terminals.',
      });
    }
    if (item.step === 'hookAction') {
      let work = answers.get(item.requestId);
      if (!work) {
        work = (
          options.hookAction?.(item) ??
          Promise.resolve({
            status: 'invalidated' as const,
            message: 'This app does not launch hook actions.',
          })
        ).catch((error: unknown) => {
          options.onError(error, 'hook-queue-hookAction');
          return {
            status: 'invalidated' as const,
            message: 'The hook action could not be launched.',
          };
        });
        answers.set(item.requestId, work);
      }
      void work.then((result) => reply(item, result));
      return;
    }
    const host = hosts.get(item.kind);
    if (host) dispatch(host, item);
    else early.push(item);
  };

  const ended = (ended: Subscription, retry = true): void => {
    ended.recovery.abort();
    for (const [id, [from, halt]] of terminals)
      if (from === ended) {
        halt();
        terminals.delete(id);
      }
    if (subscription !== ended) return;
    for (const reply of recoveryReplies.values()) clearTimeout(reply.timer);
    for (let index = early.length - 1; index >= 0; index--)
      if ('requestId' in early[index]) early.splice(index, 1);
    subscription = null;
    ended.handle?.close();
    if (retry) retryLater();
  };
  const retryLater = (): void => {
    if (closed || hosts.size === 0) return;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    setTimeout(() => {
      if (closed || subscription) return;
      attached().catch(() => retryLater());
    }, delay).unref?.();
  };
  const reconcileCancel = async (
    opened: Subscription,
    operationId: string,
    queueId: string,
    delay = 1_000,
  ): Promise<void> => {
    const pending = (): boolean =>
      subscription === opened && cancelling.get(operationId) === queueId;
    if (!pending()) return;
    try {
      const operation = await options.getOperation(operationId);
      if (
        !pending() ||
        operation?.operationId !== operationId ||
        operation.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND ||
        operation.receipt.idempotencyKey !== queueId
      )
        return;
      if (operation.status === 'cancelled') {
        receive({
          kind: 'chat',
          step: 'cancelled',
          operationId,
          queueId,
          operation,
        });
        return;
      }
      if (
        !operation.cancellation ||
        isTerminalOperationStatus(operation.status)
      )
        return;
      await opened.client.instruction('core.initiatedWork.queue.chat.cancel', {
        queueId,
      });
    } catch (error) {
      options.onError(error, 'hook-queue-cancel');
    }
    if (pending())
      setTimeout(() => {
        void reconcileCancel(
          opened,
          operationId,
          queueId,
          Math.min(delay * 2, RETRY_MAX_MS),
        );
      }, delay).unref?.();
  };
  const open = async (): Promise<ElectronDaemonOwnerClient> => {
    const client = await options.client();
    if (closed) throw new Error('The hook queue is closed.');
    const opened: Subscription = {
      client,
      recovery: new AbortController(),
      reads: new Map(),
    };
    subscription = opened;
    try {
      const pendingReleases = Array.from(releases);
      const pendingCancels = Array.from(cancelling);
      const revisions = client.manifest?.schemaRevisions;
      const served = (name: string): number =>
        revisions?.get(`core.initiatedWork.queue.${name}`) ?? 0;
      const enqueue = served('enqueue');
      const requests = served('hostRequests');
      const resumes = served('resume');
      const chatControlsServed = Math.min(requests, resumes) >= CHAT_CONTROLS;
      opened.revision = !options.hookAction
        ? 0
        : options.terminal && Math.min(requests, resumes) >= TERMINAL
          ? Math.min(requests, chatControlsServed ? CHAT_CONTROLS : PLAN)
          : requests >= ACTIONS
            ? ACTIONS
            : 0;
      const chatControlsOptIn =
        chatControlsServed && opened.revision < CHAT_CONTROLS;
      opened.allHookVariables = requests >= HOOK_ENVIRONMENT;
      opened.handle = await client.openStream(
        'core.initiatedWork.queue.hostRequests',
        {
          ownerRun,
          ...(opened.revision ? { revision: opened.revision } : {}),
          ...(enqueue >= BINDING
            ? { chatRecovery: 'definitionSource' as const }
            : enqueue === 3
              ? { chatRecovery: 'uniqueSource' as const }
              : enqueue === 2
                ? { chatRecovery: true as const }
                : {}),
          ...(chatControlsOptIn ? { chatControls: true as const } : {}),
          ...(options.hookRunStarted &&
          requests >= HOOK_STARTS &&
          opened.revision >= PLAN
            ? { hookStarts: true as const }
            : {}),
          ...(options.hookVariables && requests >= HOOK_VARIABLES
            ? {
                hookVariables: opened.allHookVariables
                  ? ('all' as const)
                  : (true as const),
              }
            : {}),
        },
        {
          onFrame: (frame) => {
            if (subscription !== opened) return;
            if (frame.kind === 'end') {
              if (frame.outcome === 'completed') closed = true;
              ended(opened);
            } else receive(frame.item);
          },
        },
      );
      for (const [operationId, queueId] of pendingCancels)
        await reconcileCancel(opened, operationId, queueId);
      for (const [operationId, release] of pendingReleases) {
        const entry = entries.get(operationId);
        if (
          !entry ||
          cancelling.has(operationId) ||
          releases.get(operationId) !== release
        )
          continue;
        const operation = await options.getOperation(operationId);
        if (
          subscription !== opened ||
          releases.get(operationId) !== release ||
          operation?.operationId !== operationId ||
          operation.kind !==
            (entry.kind === 'chat'
              ? CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND
              : CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND) ||
          operation.receipt.idempotencyKey !== entry.queueId
        )
          continue;
        if (
          operation.status === 'queued' &&
          operation.restart?.disposition === 'resumed'
        )
          receive({
            kind: entry.kind,
            step: 'released',
            operationId,
            queueId: entry.queueId,
            operation,
          });
        else if (operation.status === 'cancelled')
          receive({
            kind: entry.kind,
            step: 'cancelled',
            operationId,
            queueId: entry.queueId,
            operation,
          });
      }
    } catch (error) {
      ended(opened, false);
      throw error;
    }
    retryMs = 1_000;
    client.signal.addEventListener('abort', () => ended(opened), {
      once: true,
    });
    if (client.signal.aborted) ended(opened);
    return client;
  };
  const attached = (): Promise<ElectronDaemonOwnerClient> => {
    if (subscription?.handle) return Promise.resolve(subscription.client);
    opening ??= open().finally(() => {
      opening = undefined;
    });
    return opening;
  };

  const finish = async (
    kind: HookQueueKind,
    operationId: string,
    queueId: string,
    result:
      | { kind: 'started'; outcome: InitiatedWorkQueuedHookOutcome }
      | { kind: 'cancelled' }
      | { kind: 'failed'; message: string },
  ): Promise<void> => {
    await (
      await attached()
    ).instruction('core.initiatedWork.queue.finish', {
      kind,
      operationId,
      queueId,
      result,
    });
  };
  const portable = async (
    kind: HookQueueKind,
    payload: unknown,
    projectId: unknown,
    worktreeId: unknown,
  ): Promise<CoreHookQueuePayload> => {
    if (typeof projectId !== 'string' || typeof worktreeId !== 'string')
      throw new Error('The queued hook work names no worktree.');
    const wire = toPortableHookQueuePayload(
      kind,
      payload,
      await options.base(projectId, worktreeId),
    );
    if (!wire)
      throw new Error(
        'The queued hook work names a location outside its worktree.',
      );
    return wire;
  };
  const pipelineOperationId = (queueId: string): string | undefined => {
    for (const [id, entry] of entries)
      if (entry.kind === 'pipeline' && entry.queueId === queueId) return id;
    return undefined;
  };
  const reconcileCancelledPipeline = async (
    operationId: string,
    queueId: string,
  ): Promise<boolean> => {
    const operation = await options.getOperation(operationId);
    return (
      operation?.kind === CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND &&
      operation.receipt.idempotencyKey === queueId &&
      operation.status === 'cancelled'
    );
  };

  const queue: DesktopHookQueue = {
    getOperation: options.getOperation,
    recoverySignal: recoveryStop.signal,
    stopRecovery,
    registerHost(kind, host): void {
      hosts.set(kind, host);
      const waiting = early.splice(0);
      for (const item of waiting)
        if (item.kind === kind) dispatch(host, item);
        else early.push(item);
      attached().catch((error: unknown) => {
        options.onError(error, 'hook-queue-attach');
        retryLater();
      });
    },
    async lookup(kind, queueId, runOperationId, actionIndex) {
      const { lookup } = await (
        await attached()
      ).query('core.initiatedWork.queue.lookup', {
        kind,
        queueId,
        runOperationId,
        actionIndex,
      });
      if (lookup.status === 'waiting')
        remember(lookup.operationId, kind, queueId);
      return lookup;
    },
    async enqueue(request) {
      const { workspaceId, worktreeId, executionId } = request.scope;
      const payload = await portable(
        request.kind,
        request.payload,
        workspaceId,
        worktreeId,
      );
      const client = await attached();
      const revision =
        client.manifest?.schemaRevisions?.get(
          'core.initiatedWork.queue.enqueue',
        ) ?? 0;
      const { admission } = await client.instruction(
        'core.initiatedWork.queue.enqueue',
        {
          ...(revision >= BINDING && request.chatBinding
            ? { chatBinding: request.chatBinding }
            : {}),
          kind: request.kind,
          queueId: request.queueId,
          runOperationId: request.runOperationId,
          actionIndex: request.actionIndex,
          scope: {
            workspaceId: workspaceId as string,
            worktreeId: worktreeId as string,
            ...(executionId !== undefined ? { executionId } : {}),
          },
          payload,
        },
      );
      remember(
        admission.status === 'queued'
          ? admission.operationId
          : admission.operation.operationId,
        request.kind,
        request.queueId,
      );
      return admission;
    },
    async saveEdit(entry, edit) {
      const saved = entry.payload as Record<string, unknown>;
      const started = performance.now();
      const deadline = Date.now() + EDIT_DEADLINE_MS;
      const remaining = (): number =>
        Math.floor(EDIT_DEADLINE_MS - (performance.now() - started));
      const controller = new AbortController();
      let dispatched = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = (): Error =>
        dispatched
          ? new CanopyClientError({
              kind: 'deadline_exceeded',
              message: 'The request deadline passed.',
              retry: { kind: 'same_request' },
            })
          : new Error('The queued edit timed out before it was sent.');
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(expired());
          controller.abort();
        }, EDIT_DEADLINE_MS);
      });
      try {
        const [payload, client] = await Promise.race([
          Promise.all([
            portable('chat', saved, saved.projectId, saved.worktreeId),
            attached(),
          ]),
          timeout,
        ]);
        if (Date.now() >= deadline || remaining() <= 0) throw expired();
        if (payload.kind !== 'chat')
          throw new Error('Only a queued hook chat can be edited.');
        if (edit?.canSave && !edit.canSave()) return false;
        const reply = client.instruction(
          'core.initiatedWork.queue.edit',
          {
            ...(edit?.limitToSavedApprovalMode
              ? { limitToSavedApprovalMode: true }
              : {}),
            queueId: entry.queueId,
            runOperationId: entry.runOperationId,
            actionIndex: entry.actionIndex,
            revision: entry.revision,
            payload: payload.chat,
          },
          {
            signal: controller.signal,
            markDispatched: () => {
              if (
                controller.signal.aborted ||
                remaining() <= 0 ||
                Date.now() >= deadline
              )
                throw expired();
              dispatched = true;
            },
            metadata: {
              deadlineAt: new Date(
                Math.min(deadline, Date.now() + remaining()),
              ).toISOString(),
            },
          },
        );
        await Promise.race([reply, timeout]);
        if (Date.now() >= deadline || remaining() <= 0) throw expired();
      } catch (error) {
        if (!dispatched)
          edit?.onNotSent?.(
            controller.signal.aborted ||
              Date.now() >= deadline ||
              remaining() <= 0,
          );
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    async markStarting(operationId, forceRequestId) {
      const { kind, queueId } = await entryOf(operationId);
      const client = await attached();
      const method = 'core.initiatedWork.queue.markStarting';
      const guarded = (client.manifest?.schemaRevisions?.get(method) ?? 0) >= 2;
      const { status } = await client.instruction(method, {
        ...(guarded && forceRequestId && { forceRequestId }),
        kind,
        operationId,
        queueId,
      });
      if (status === 'forceExpired' && !(guarded && forceRequestId))
        throw new Error('Unexpected Force response to an ordinary start.');
      return status;
    },
    finishStarted: (operationId, queueId, outcome) =>
      finish(outcome.kind, operationId, queueId, { kind: 'started', outcome }),
    async finishCancelled(operationId, queueId) {
      const { kind } = await entryOf(operationId);
      await finish(kind, operationId, queueId, { kind: 'cancelled' });
    },
    async finishFailed(operationId, queueId, _code, message) {
      const { kind } = await entryOf(operationId);
      await finish(kind, operationId, queueId, {
        kind: 'failed',
        message: text(message, 'The queued hook work could not start.'),
      });
    },
    async pausedPipelineOperationId(queueId) {
      const id = pipelineOperationId(queueId);
      if (!id) return undefined;
      const operation = await options.getOperation(id);
      return operation?.status === 'paused' &&
        operation.kind === CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND &&
        operation.receipt.idempotencyKey === queueId
        ? id
        : undefined;
    },
    async cancelQueuedPipeline(operationId, queueId) {
      try {
        return await options.cancelQueuedPipeline(operationId, queueId);
      } catch (error) {
        if (await reconcileCancelledPipeline(operationId, queueId)) return true;
        throw error;
      }
    },
    reconcileCancelledPipeline,
    async removeCancelledPipelinePayload(queueId) {
      const found = pipelineOperationId(queueId);
      if (!found) throw new Error('The queued workflow is not recorded.');
      await finish('pipeline', found, queueId, { kind: 'cancelled' });
    },
    attachedOwnerClient: attached,
  };

  const finishClaim = async (
    claimOperationId: string,
    chatId: string,
    result:
      | { kind: 'accepted'; userMessageId: string }
      | {
          kind: 'not_accepted';
          userMessageId: string;
          reason: 'returned' | 'removed' | 'cancelled';
        }
      | { kind: 'failed'; message: string },
  ): Promise<void> => {
    await (
      await attached()
    ).instruction('core.initiatedWork.chatClaim.finish', {
      claimOperationId,
      chatId,
      result,
    });
    claimChats.delete(claimOperationId);
  };
  const claims: DesktopHookChatClaims = {
    async claim(request) {
      const { claim } = await (
        await attached()
      ).instruction('core.initiatedWork.chatClaim.claim', request);
      claimChats.set(claim.claimOperationId, request.chatId);
      return claim;
    },
    async lookup(request) {
      const { claim } = await (
        await attached()
      ).query('core.initiatedWork.chatClaim.lookup', request);
      if (claim) claimChats.set(claim.claimOperationId, request.chatId);
      return claim;
    },
    recordAccepted: (claimOperationId, ids) =>
      finishClaim(claimOperationId, ids.chatId, {
        kind: 'accepted',
        userMessageId: ids.userMessageId,
      }),
    recordNotAccepted: (claimOperationId, ids, reason) =>
      finishClaim(claimOperationId, ids.chatId, {
        kind: 'not_accepted',
        userMessageId: ids.userMessageId,
        reason,
      }),
    async recordFailed(claimOperationId, message) {
      const chatId =
        claimChats.get(claimOperationId) ??
        (await options.getOperation(claimOperationId))?.scope.chatId;
      if (!chatId) throw new Error('The hook chat claim is not recorded.');
      await finishClaim(claimOperationId, chatId, {
        kind: 'failed',
        message: text(message, 'The hook chat could not start.'),
      });
    },
  };

  return {
    queue,
    claims,
    close(): void {
      closed = true;
      const current = subscription;
      current?.recovery.abort();
      for (const id of recoveryReplies.keys()) retireReply(id);
      releases.clear();
      cancelling.clear();
      subscription = null;
      for (const [, halt] of terminals.values()) halt();
      terminals.clear();
      stopRecovery();
      current?.handle?.close();
    },
  };
}
