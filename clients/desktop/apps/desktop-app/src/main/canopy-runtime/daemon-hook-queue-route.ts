import { randomUUID } from 'node:crypto';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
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
import { OperationCancelRefusedError } from '@canopy/core-runtime/node/operations/service';
import {
  CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION as CHAT_CONTROLS,
  CORE_HOOK_QUEUE_HOOK_ACTION_REVISION as ACTIONS,
  CORE_HOOK_QUEUE_PLAN_REVISION as PLAN,
  CORE_HOOK_QUEUE_TERMINAL_BATCH as BATCH,
  CORE_HOOK_QUEUE_TERMINAL_REVISION as TERMINAL,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookQueuePayload,
  type InitiatedWorkQueuedHookOutcome,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';

/*
 * The hook queue and hook chat claims on core-daemon (CAN-9909 H2 Part A).
 * Electron main writes no queue file and registers none of the three kinds:
 * every call goes to the daemon over the proven owner session, and the
 * daemon's host steps arrive on one ordered subscription that main answers
 * once per request id. A replayed step joins the answer already under way.
 * Absolute paths stay in main: details are sent relative to the worktree and
 * rebuilt below it. There is no in-process fallback. Where the daemon
 * advertises revision 2, main also launches the chat or workflow action of
 * a hook run the daemon asks for with a `hookAction` step (CAN-9913 H1).
 * With a terminal handler and revision 3 on both queue methods, main also
 * runs a hook's interactive terminal: its lines go back in order on the
 * subscription that asked, and that subscription ending stops it (H2a).
 * At revision 4 every ask carries the action the daemon planned, and an ask
 * without one launches nothing (H3a).
 */

/** Every platform: the owner session exists wherever main spawned the daemon. */
export const DAEMON_HOOK_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DesktopHookQueue {
  registerHost(kind: HookQueueKind, host: HookQueueHost): void;
  lookup(
    kind: HookQueueKind,
    queueId: string,
    runOperationId: string,
    actionIndex: number,
  ): Promise<HookQueueLookup>;
  enqueue(request: HookQueueEnqueueRequest): Promise<HookQueueAdmission>;
  saveEdit(entry: HookQueueSavedEntry): Promise<void>;
  markStarting(operationId: string): Promise<'started' | 'ended'>;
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
  cancelQueuedPipeline(operationId: string, queueId: string): Promise<boolean>;
  reconcileCancelledPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean>;
  removeCancelledPipelinePayload(queueId: string): Promise<void>;
  /** The proven daemon owner client with its `hostRequests` subscription attached. */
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
  /** The worktree folder queued paths are kept relative to. */
  readonly base: (projectId: string, worktreeId: string) => Promise<string>;
  readonly getOperation: (
    operationId: string,
  ) => Promise<OperationRecord | null>;
  readonly cancelQueuedPipeline: (
    operationId: string,
    queueId: string,
  ) => Promise<boolean>;
  readonly onError: (error: unknown, context: string) => void;
  /** Launches a daemon hook run's chat or workflow action (CAN-9913 H1). */
  readonly hookAction?: (
    request: Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  ) => Promise<CoreHookQueueHostAnswer>;
  /** Runs a hook's interactive terminal to its exit (CAN-9913 H2a); absent, none are run. */
  readonly terminal?: (
    request: HookAction,
    signal: AbortSignal,
    onLines: (lines: readonly string[]) => void,
  ) => Promise<CoreHookQueueHostAnswer>;
}

type HookAction = Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>;

type Correlated = Extract<
  CoreHookQueueHostRequest,
  { step: 'resume' | 'reconcile' | 'cancel' | 'forceStart' | 'syncChatEdit' }
>;
type EntryStep = Exclude<CoreHookQueueHostRequest, { step: 'hookAction' }>;
type Subscription = {
  readonly client: ElectronDaemonOwnerClient;
  handle?: CanopyClientStreamHandle<CoreHookQueueHostRequest, object>;
  /** The revision it was opened at; 0 when none was sent. */
  revision?: number;
};

const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
const RETRY_MAX_MS = 30_000;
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
  const entries = new Map<string, { kind: HookQueueKind; queueId: string }>();
  const claimChats = new Map<string, string>();
  /**
   * Terminals by ask, with their subscription, their stop (`true`: a cancel)
   * and generation; kept after exit so a replay never launches one again.
   */
  const terminals = new Map<
    string,
    [Subscription, (cancel?: true) => void, number]
  >();
  let subscription: Subscription | null = null;
  let opening: Promise<ElectronDaemonOwnerClient> | undefined;
  let retryMs = 1_000;
  let closed = false;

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
    const details =
      saved.payload.kind === 'chat'
        ? saved.payload.chat
        : saved.payload.pipeline;
    const base = await options
      .base(details.projectId, details.worktreeId)
      .catch(() => null);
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
  ): Promise<CoreHookQueueHostAnswer> => {
    if (item.step === 'cancel') {
      try {
        await host.cancel(ref);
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
        const result = await host.forceStart(ref);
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
    const saved = await savedOf(item);
    if (item.step === 'reconcile')
      return saved ? host.reconcile(ref, saved) : { status: 'lost' };
    if (!saved) return { status: 'invalidated', message: UNREADABLE };
    const released = new Promise<void>((resolve) => {
      releases.set(ref.operationId, resolve);
    });
    const resumed = await host.resume(ref, saved, released);
    return resumed.status === 'invalidated'
      ? { status: 'invalidated', message: text(resumed.message, UNREADABLE) }
      : resumed;
  };

  const reply = (
    item: Pick<Correlated, 'requestId' | 'generation'>,
    result: CoreHookQueueHostAnswer,
  ): void => {
    const client = subscription?.client;
    // Unsent answers are asked again on the next subscription.
    if (!client) return;
    client
      .instruction('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: result,
      })
      .then(
        (acked) => {
          if (acked.status === 'ack') answers.delete(item.requestId);
        },
        (error: unknown) => options.onError(error, 'hook-queue-answer'),
      );
  };

  const dispatch = (host: HookQueueHost, item: EntryStep): void => {
    const ref: HookQueueEntryRef = {
      kind: item.kind,
      operationId: item.operationId,
      queueId: item.queueId,
      operation: item.operation,
    };
    remember(item.operationId, item.kind, item.queueId);
    if (item.step === 'reserve') host.reserve(ref);
    else if (item.step === 'release') host.release(ref);
    else if (item.step === 'cancelled') host.cancelled?.(ref);
    else if (item.step === 'released') {
      releases.get(item.operationId)?.();
      releases.delete(item.operationId);
    } else {
      let work = answers.get(item.requestId);
      if (!work) {
        work = answer(host, ref, item).catch((error: unknown) => {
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
        answers.set(item.requestId, work);
      }
      void work.then((result) => reply(item, result));
    }
  };

  const runTerminal = (
    from: Subscription,
    item: HookAction,
    launch: NonNullable<DaemonHookQueueRouteOptions['terminal']>,
  ): void => {
    const stop = new AbortController();
    const buffer: string[] = [];
    // `done`: it exited; `due`: a flush is already scheduled.
    let [queued, sequence, broken, done, due] = [0, 0, false, false, false];
    let sent = Promise.resolve();
    /** A cancel only stops it; otherwise its output is no longer sent. */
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
    /** Sends what is buffered a batch at a time; a later call finds it sent. */
    const flush = async (): Promise<void> => {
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
          // Counted per piece, as sent: an empty one still costs one.
          queued += Math.min(line.length - at, BATCH.chars) + 1;
          buffer.push(line.slice(at, at + BATCH.chars));
        }
      // Output not yet acknowledged past four answers stops the terminal.
      if (queued > 4 * BATCH.chars) return halt();
      if (due) return;
      due = true;
      sent = sent
        .then(() => ((due = false), flush()))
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
        // A stopped terminal does not wait on output its daemon never acked.
        if (!broken) await sent;
        // Never sent late, nor on a later subscription.
        if (subscription !== from) return;
        await resume(
          broken && result.status === 'finished'
            ? {
                ...result,
                // Lost lines fail it, even when it exited 0 (H2b).
                result: { ...result.result, success: false },
                lines: [...result.lines.slice(0, 31), UNDELIVERED],
              }
            : result,
        ).catch((error: unknown) => {
          // The daemon must not wait on an answer that never comes.
          options.onError(error, 'hook-queue-terminal-answer');
          ended(from);
        });
      });
  };

  const receive = (item: CoreHookQueueHostRequest): void => {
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
      // A cancel stops only that terminal, on its subscription, and launches
      // nothing; a replay joins the terminal under way.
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
      // A replayed ask joins the launch already under way.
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

  const ended = (ended: Subscription): void => {
    for (const [id, [from, halt]] of terminals)
      if (from === ended) {
        halt();
        terminals.delete(id);
      }
    if (subscription !== ended) return;
    subscription = null;
    ended.handle?.close();
    retryLater();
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
  const open = async (): Promise<ElectronDaemonOwnerClient> => {
    const client = await options.client();
    if (closed) throw new Error('The hook queue is closed.');
    const opened: Subscription = { client };
    // Set first: frames can precede the open result.
    subscription = opened;
    try {
      const revisions = client.manifest?.schemaRevisions;
      const served = (name: string): number =>
        revisions?.get(`core.initiatedWork.queue.${name}`) ?? 0;
      const requests = served('hostRequests');
      const resumes = served('resume');
      const chatControlsServed = Math.min(requests, resumes) >= CHAT_CONTROLS;
      // 3 needs both handlers and both methods at 3; 4 also hostRequests at
      // 4 (H3a); 5 also both methods at 5 (CAN-9910 queued chat controls); 2 is as before.
      opened.revision = !options.hookAction
        ? 0
        : options.terminal && Math.min(requests, resumes) >= TERMINAL
          ? Math.min(requests, chatControlsServed ? CHAT_CONTROLS : PLAN)
          : requests >= ACTIONS
            ? ACTIONS
            : 0;
      const chatControlsOptIn =
        chatControlsServed && opened.revision < CHAT_CONTROLS;
      opened.handle = await client.openStream(
        'core.initiatedWork.queue.hostRequests',
        {
          ownerRun,
          ...(opened.revision ? { revision: opened.revision } : {}),
          ...(chatControlsOptIn ? { chatControls: true as const } : {}),
        },
        {
          onFrame: (frame) => {
            if (subscription !== opened) return;
            if (frame.kind === 'end') ended(opened);
            else receive(frame.item);
          },
        },
      );
    } catch (error) {
      if (subscription === opened) subscription = null;
      // Frames before a failed open must not leave a terminal running.
      ended(opened);
      throw error;
    }
    retryMs = 1_000;
    client.signal.addEventListener('abort', () => ended(opened), {
      once: true,
    });
    if (client.signal.aborted) ended(opened);
    return client;
  };
  /** The owner client once its host subscription is open; the daemon refuses calls before. */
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
      const { admission } = await (
        await attached()
      ).instruction('core.initiatedWork.queue.enqueue', {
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
      });
      remember(
        admission.status === 'queued'
          ? admission.operationId
          : admission.operation.operationId,
        request.kind,
        request.queueId,
      );
      return admission;
    },
    async saveEdit(entry) {
      const saved = entry.payload as Record<string, unknown>;
      const payload = await portable(
        'chat',
        saved,
        saved.projectId,
        saved.worktreeId,
      );
      if (payload.kind !== 'chat')
        throw new Error('Only a queued hook chat can be edited.');
      await (
        await attached()
      ).instruction('core.initiatedWork.queue.edit', {
        queueId: entry.queueId,
        runOperationId: entry.runOperationId,
        actionIndex: entry.actionIndex,
        revision: entry.revision,
        payload: payload.chat,
      });
    },
    async markStarting(operationId) {
      const { kind, queueId } = await entryOf(operationId);
      const { status } = await (
        await attached()
      ).instruction('core.initiatedWork.queue.markStarting', {
        kind,
        operationId,
        queueId,
      });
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
    async cancelQueuedPipeline(operationId, queueId) {
      try {
        return await options.cancelQueuedPipeline(operationId, queueId);
      } catch (error) {
        // The daemon may have committed before its reply was lost.
        if (await reconcileCancelledPipeline(operationId, queueId)) return true;
        throw error;
      }
    },
    reconcileCancelledPipeline,
    async removeCancelledPipelinePayload(queueId) {
      const found = [...entries].find(
        ([, entry]) => entry.kind === 'pipeline' && entry.queueId === queueId,
      );
      if (!found) throw new Error('The queued workflow is not recorded.');
      await finish('pipeline', found[0], queueId, { kind: 'cancelled' });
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
      subscription = null;
      for (const [, halt] of terminals.values()) halt();
      terminals.clear();
      current?.handle?.close();
    },
  };
}
