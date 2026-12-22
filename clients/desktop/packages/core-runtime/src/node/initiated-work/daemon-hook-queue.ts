import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION as CHAT_CONTROLS,
  CORE_HOOK_QUEUE_HOOK_ACTION_REVISION as ACTIONS,
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_QUEUE_PLAN_REVISION as PLAN,
  CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
  CORE_HOOK_QUEUE_SCHEMA_REVISIONS,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_QUEUE_TERMINAL_REVISION as TERMINAL,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  CORE_INITIATED_WORK_RUN_KIND,
  type CanopyJsonValue,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  type CoreHookQueuePayload,
  type InitiatedWorkRunRecord,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  damagedCopiesOf,
  damagedCopyPath,
  pruneDamagedCopies,
} from '../damaged-copies';
import {
  OperationLedgerRefusedError,
  type OperationAcceptRequest,
} from '../operations/ledger';
import {
  OperationCancelRefusedError,
  type OperationService,
  type OperationServicePort,
} from '../operations/service';
import { HookChatClaims, type HookChatClaimRequest } from './hook-chat-claims';
import {
  HookQueue,
  type HookQueueEntryRef,
  type HookQueueHost,
} from './hook-queue';
import {
  HookQueueChatControls,
  type HookQueueChatEditSync,
} from './hook-queue-chat-controls';
import {
  HookQueuePayloadStore,
  type HookQueueKind,
  type HookQueueSavedEntry,
} from './hook-queue-store';
import { savedHookQueuePayload } from './hook-queue-portable';

/*
 * CAN-9909 H2 Part A: core-daemon owns the hook queue files and registers the
 * hook chat claim and both queue kinds with its own operation ledger. The
 * launch of queued work stays in Electron main, the daemon's proven owner:
 * each host step reaches it in order over `core.initiatedWork.queue.hostRequests`
 * and its answer comes back on `core.initiatedWork.queue.resume`, correlated by
 * request id and the subscription generation. A step that was not answered is
 * delivered again to the next subscription; nothing is replayed after an
 * answer. A new desktop process claims the ledger as a new run, so the
 * ledger recovers the previous run's entries (started work is reconciled,
 * never resumed) and ends its pending claims as interrupted. Saved details cross the wire path-free: legacy files that
 * recorded absolute paths are accepted only below the worktree's checkout.
 */

const KINDS = {
  chat: CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  pipeline: CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
} as const;
const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
const OUTBOX_LIMIT = 10_000;

export interface DaemonHookQueueOptions {
  readonly dataRoot: string;
  readonly operations: OperationServicePort &
    Pick<OperationService, 'cancelQueuedPipeline'>;
  /** The worktree's checkout folder, for legacy saved paths; null when unknown. */
  readonly checkoutDir: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly onError?: (error: unknown, context: string) => void;
}

type Step =
  | 'resume'
  | 'reconcile'
  | 'cancel'
  | 'hookAction'
  | 'forceStart'
  | 'syncChatEdit';
type Build = (generation: number, cancel?: true) => CoreHookQueueHostRequest;
interface Pending {
  readonly step: Step;
  readonly build: Build;
  readonly resolve: (answer: CoreHookQueueHostAnswer) => void;
  /** An owner-scoped step (`hookAction`, `forceStart`, `syncChatEdit`) settles when its owner leaves; recovery steps wait for the next. */
  readonly reject?: (error: Error) => void;
  /** Emitted to some subscription; until then it waits in the outbox. */
  delivered: boolean;
  /** A terminal `hookAction`: its ordered output and the next sequence. */
  readonly terminal?: {
    readonly log?: (lines: readonly string[]) => Promise<void>;
    next: number;
    writes: Promise<unknown>;
  };
}
interface Owner {
  readonly run: string;
  readonly clientInstanceId: string;
  readonly generation: number;
  /** 2: launches `hookAction` steps; 3: terminals too; 4: gets the plan; 5: queued chat controls; 0: none. */
  readonly revision: number;
  /** Explicit opt-in to revision-5 queued chat controls when `revision < 5`. */
  readonly chatControls: boolean;
  readonly emit: (item: CoreHookQueueHostRequest) => boolean;
}

/** One chat, workflow or terminal action of a run the owner holds (CAN-9913 H1, H2a). */
export type DaemonHookActionRequest = Omit<
  Extract<CoreHookQueueHostRequest, { step: 'hookAction' }>,
  'step' | 'requestId' | 'generation'
>;

/** A manual run's `core.initiatedWork.run` operation (CAN-9913 H1b). */
export interface DaemonHookManualRun {
  readonly operationId: string;
  /** Completes it with its record, or ends it cancelled for `null`. */
  finish(record: InitiatedWorkRunRecord | null): Promise<void>;
}

/** How the daemon's hook runner asks the owner to launch an action. */
export interface DaemonHookHostActions {
  /** Whether an owner that launches this kind (default chat) is attached. */
  available(kind?: DaemonHookActionRequest['kind']): boolean;
  /**
   * Rejects `ownerUnavailable` when no such owner is attached or it leaves.
   * A delivered terminal is stopped on abort and still answers `finished`;
   * `onOutput` gets its lines in order, before that answer.
   */
  ask(
    request: DaemonHookActionRequest,
    signal: AbortSignal,
    onOutput?: (lines: readonly string[]) => Promise<void>,
  ): Promise<CoreHookQueueHostAnswer>;
  /** Records a manual run's operation; absent, manual runs stay refused. */
  readonly openRun?: (
    run: Pick<OperationAcceptRequest, 'origin' | 'owner' | 'scope'>,
  ) => Promise<DaemonHookManualRun>;
}

const ANSWERS: Record<Step, readonly CoreHookQueueHostAnswer['status'][]> = {
  resume: ['queued', 'model_unavailable', 'invalidated'],
  reconcile: ['started', 'not_started', 'lost'],
  cancel: ['cancelled', 'cancel_refused'],
  hookAction: ['finished', 'invalidated', 'terminalOutput'],
  forceStart: ['forced', 'force_failed'],
  syncChatEdit: ['synced'],
};
const revisionFor = (kind: string): number =>
  kind === 'terminal' ? TERMINAL : ACTIONS;
const supportsChatControls = (current: Owner | null): current is Owner =>
  current !== null &&
  (current.revision >= CHAT_CONTROLS || current.chatControls);

function ownerUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.initiatedWork.hookQueue.ownerUnavailable',
    message: 'The desktop is not attached to the hook queue.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.initiatedWork.hookQueue.refused',
    message,
    retry: { kind: 'never' },
  });
}

async function translated<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OperationLedgerRefusedError)
      throw refused(error.message.slice(0, 1_024) || 'Refused.');
    throw error;
  }
}

function claimRequest(params: HookChatClaimRequest): HookChatClaimRequest {
  return {
    runOperationId: params.runOperationId,
    chatId: params.chatId,
    userMessageId: params.userMessageId,
    scope: params.scope,
  };
}

async function writeFileAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function inner(payload: CoreHookQueuePayload): CanopyJsonValue {
  const value = payload.kind === 'chat' ? payload.chat : payload.pipeline;
  return JSON.parse(JSON.stringify(value)) as CanopyJsonValue;
}

export interface DaemonHookQueue {
  readonly module: RuntimeModule;
  readonly queue: HookQueue;
  readonly claims: HookChatClaims;
  readonly hostActions: DaemonHookHostActions;
}

export function createDaemonHookQueue(
  options: DaemonHookQueueOptions,
): DaemonHookQueue {
  const onError = options.onError ?? ((): void => {});
  const operations = options.operations;
  const payloads = new HookQueuePayloadStore({
    directory: (): string =>
      join(options.dataRoot, 'initiated-work', 'hook-queue'),
    writeFileAtomically,
    quarantine: async (path): Promise<void> => {
      try {
        await rename(path, damagedCopyPath(path));
      } catch (error) {
        onError(error, 'hook-queue-quarantine');
        return;
      }
      await pruneDamagedCopies(damagedCopiesOf(path));
    },
  });
  const queue = new HookQueue({
    operations,
    payloads,
    cancelPipeline: (operationId, queueId): Promise<boolean> =>
      operations.cancelQueuedPipeline(operationId, queueId),
    onError,
  });
  const claims = new HookChatClaims({ operations });

  let owner: Owner | null = null;
  let lastRun: string | undefined;
  let generation = 0;
  let swept = false;
  const outbox: { build: Build; waiting?: Pending }[] = [];
  const pending = new Map<string, Pending>();
  const reserved = new Map<string, Build>();

  /** In order: what cannot reach an owner now waits in the outbox. */
  const send = (build: Build, waiting?: Pending): void => {
    if (owner && owner.emit(build(owner.generation))) {
      if (waiting) waiting.delivered = true;
      return;
    }
    if (outbox.length >= OUTBOX_LIMIT && !outbox[0]?.waiting) outbox.shift();
    outbox.push({ build, ...(waiting && { waiting }) });
  };
  const entry = (
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
  ): {
    kind: HookQueueKind;
    operationId: string;
    queueId: string;
    operation: OperationRecord;
  } => ({
    kind,
    operationId: ref.operationId,
    queueId: ref.queueId,
    operation: ref.operation,
  });
  const ask = (
    step: 'resume' | 'reconcile' | 'cancel',
    kind: HookQueueKind,
    ref: HookQueueEntryRef,
    saved?: HookQueueSavedEntry & { wire: CoreHookQueuePayload },
  ): Promise<CoreHookQueueHostAnswer> =>
    new Promise((resolve) => {
      const requestId = randomUUID();
      const base = { ...entry(kind, ref), requestId };
      const savedOf = saved && {
        runOperationId: saved.runOperationId,
        actionIndex: saved.actionIndex,
        revision: saved.revision,
        savedAt: saved.savedAt,
        payload: saved.wire,
      };
      const build: Build = (g) =>
        step === 'cancel' || !savedOf
          ? { ...base, step: 'cancel', generation: g }
          : { ...base, step, generation: g, saved: savedOf };
      const waiting: Pending = { step, build, resolve, delivered: false };
      pending.set(requestId, waiting);
      send(build, waiting);
    });
  const wire = (
    kind: HookQueueKind,
    saved: HookQueueSavedEntry,
    operation: OperationRecord,
  ): Promise<CoreHookQueuePayload | null> =>
    savedHookQueuePayload(kind, saved.payload, async () => {
      const { workspaceId, worktreeId } = operation.scope;
      return workspaceId && worktreeId
        ? options.checkoutDir(workspaceId, worktreeId)
        : null;
    });
  const hostFor = (kind: HookQueueKind): HookQueueHost => ({
    reserve(ref): void {
      const build: Build = () => ({ ...entry(kind, ref), step: 'reserve' });
      reserved.set(ref.operationId, build);
      send(build);
    },
    release(ref): void {
      reserved.delete(ref.operationId);
      send(() => ({ ...entry(kind, ref), step: 'release' }));
    },
    async resume(ref, saved, released) {
      const payload = await wire(kind, saved, ref.operation);
      if (!payload) return { status: 'invalidated', message: UNREADABLE };
      const answer = await ask('resume', kind, ref, {
        ...saved,
        wire: payload,
      });
      if (answer.status === 'queued') {
        void released.then(() =>
          send(() => ({ ...entry(kind, ref), step: 'released' })),
        );
        return { status: 'queued' };
      }
      if (answer.status === 'invalidated')
        return { status: 'invalidated', message: answer.message };
      return { status: 'model_unavailable' };
    },
    async reconcile(ref, saved) {
      const payload = await wire(kind, saved, ref.operation);
      if (!payload) return { status: 'lost' };
      const answer = await ask('reconcile', kind, ref, {
        ...saved,
        wire: payload,
      });
      if (answer.status === 'started')
        return { status: 'started', outcome: answer.outcome };
      return answer.status === 'not_started'
        ? { status: 'not_started' }
        : { status: 'lost' };
    },
    async cancel(ref) {
      // Without an owner nothing can start it: markStarting finds it ended.
      if (!owner && ref.operation.status === 'queued') return;
      if (!owner)
        throw new OperationCancelRefusedError(
          'Nothing running here can cancel this queued hook work yet.',
        );
      const answer = await ask('cancel', kind, ref);
      if (answer.status === 'cancel_refused')
        throw new OperationCancelRefusedError(answer.message);
    },
    cancelled(ref): void {
      send(() => ({ ...entry(kind, ref), step: 'cancelled' }));
    },
  });
  queue.registerHost('chat', hostFor('chat'));
  queue.registerHost('pipeline', hostFor('pipeline'));

  /** The calling owner, refused when it holds no live host subscription. */
  const currentOwner = (context: CanopyHandlerContext): Owner => {
    if (owner?.clientInstanceId === context.caller.clientInstanceId)
      return owner;
    throw ownerUnavailable();
  };
  /** An owner change ends every `hookAction` its predecessor was asked. */
  const failHookActions = (): void => {
    for (const [requestId, waiting] of pending)
      if (waiting.reject) {
        // A replaced owner stops its terminals: they no longer belong to a run.
        if (waiting.terminal)
          owner?.emit(waiting.build(owner.generation, true));
        pending.delete(requestId);
        waiting.reject(ownerUnavailable());
      }
  };
  const hostActions: DaemonHookHostActions = {
    available: (kind = 'chat') => (owner?.revision ?? 0) >= revisionFor(kind),
    ask: (request, signal, onOutput) =>
      new Promise((resolve, reject) => {
        const current = owner;
        // Never sent to an owner below the kind's revision.
        if (!current || current.revision < revisionFor(request.kind))
          return reject(ownerUnavailable());
        const requestId = randomUUID();
        // The planned action goes only to an owner that reads it (H3a).
        const { action, actionDigest, ...asked } = request;
        const planned =
          current.revision >= PLAN ? { action, actionDigest } : {};
        const build: Build = (g, cancel) => ({
          ...asked,
          ...planned,
          step: 'hookAction',
          requestId,
          generation: g,
          ...(cancel && { cancel }),
        });
        const settle = (): void => {
          pending.delete(requestId);
          signal.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          // The owner stops the terminal; its `finished` answer still ends it.
          if (waiting.terminal) {
            if (!current.emit(build(current.generation, true)))
              waiting.reject?.(ownerUnavailable());
            return;
          }
          settle();
          reject(new Error('Hook run cancelled.'));
        };
        const waiting: Pending = {
          step: 'hookAction',
          build,
          resolve: (answer) => {
            settle();
            resolve(answer);
          },
          // A terminal fails only after the write under way lands (H2b).
          reject: (error) => {
            settle();
            void (waiting.terminal?.writes ?? Promise.resolve()).then(() =>
              reject(error),
            );
          },
          delivered: true,
          ...(request.kind === 'terminal' && {
            terminal: { log: onOutput, next: 0, writes: Promise.resolve() },
          }),
        };
        if (signal.aborted) return reject(new Error('Hook run cancelled.'));
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(requestId, waiting);
        // Never held in the outbox: the run fails instead of waiting.
        if (!current.emit(build(current.generation)))
          waiting.reject?.(ownerUnavailable());
      }),
    openRun: async (run) => {
      const { operationId } = (
        await operations.admit({
          kind: CORE_INITIATED_WORK_RUN_KIND,
          status: 'running',
          ...run,
        })
      ).operation;
      return {
        operationId,
        finish: async (record): Promise<void> => {
          if (record)
            await operations.finish(operationId, {
              status: 'completed',
              outcome: record,
            });
          else await operations.finishCancelled(operationId);
        },
      };
    },
  };
  const askForceStart = (
    ref: HookQueueEntryRef,
    signal?: AbortSignal,
  ): Promise<{ forced: boolean }> =>
    new Promise((resolve, reject) => {
      const current = owner;
      if (!supportsChatControls(current)) return reject(ownerUnavailable());
      if (signal?.aborted)
        return reject(new Error('Forced hook chat start was cancelled.'));
      const requestId = randomUUID();
      const build: Build = (g) => ({
        ...entry('chat', ref),
        step: 'forceStart',
        requestId,
        generation: g,
      });
      const settle = (): void => {
        pending.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        settle();
        reject(new Error('Forced hook chat start was cancelled.'));
      };
      const waiting: Pending = {
        step: 'forceStart',
        build,
        resolve: (answer) => {
          settle();
          if (answer.status === 'forced') {
            resolve({ forced: answer.forced });
            return;
          }
          if (answer.status === 'force_failed') {
            reject(
              new CanopyOperationError({
                kind: 'internal',
                message: answer.message,
                retry: { kind: 'never' },
              }),
            );
            return;
          }
          reject(
            new CanopyOperationError({
              kind: 'internal',
              message: 'Unexpected answer to forced hook chat start.',
              retry: { kind: 'never' },
            }),
          );
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        delivered: true,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(requestId, waiting);
      if (!current.emit(build(current.generation)))
        waiting.reject?.(ownerUnavailable());
    });

  const askSyncChatEdit = (
    ref: HookQueueEntryRef,
    update: HookQueueChatEditSync,
  ): Promise<{ applied: boolean }> =>
    new Promise((resolve) => {
      const current = owner;
      // Without a revision-5 / chatControls owner attached, main did not
      // receive the live launch projection update.
      if (!supportsChatControls(current)) return resolve({ applied: false });
      const requestId = randomUUID();
      const build: Build = (g) => ({
        ...entry('chat', ref),
        step: 'syncChatEdit',
        requestId,
        generation: g,
        revision: update.revision,
        ...(update.interfaceMode !== undefined
          ? { interfaceMode: update.interfaceMode }
          : {}),
      });
      const finish = (applied: boolean): void => {
        pending.delete(requestId);
        resolve({ applied });
      };
      const waiting: Pending = {
        step: 'syncChatEdit',
        build,
        resolve: (answer) =>
          finish(answer.status === 'synced' ? answer.applied : false),
        reject: () => finish(false),
        delivered: true,
      };
      pending.set(requestId, waiting);
      if (!current.emit(build(current.generation))) finish(false);
    });

  const chatControls = new HookQueueChatControls({
    operations,
    payloads,
    queue,
    checkoutDir: options.checkoutDir,
    host: {
      forceStart: askForceStart,
      syncChatEdit: askSyncChatEdit,
    },
  });

  const queueOperation = async (
    kind: HookQueueKind,
    operationId: string,
    queueId: string,
  ): Promise<OperationRecord> => {
    const operation = await operations.get(operationId);
    if (
      operation?.kind !== KINDS[kind] ||
      operation.receipt.idempotencyKey !== queueId
    )
      throw refused('This queued hook work is not recorded.');
    return operation;
  };
  const module = defineRuntimeModule({
    name: 'core.initiatedWork.hookQueue',
    plane: 'core',
    definitions: {
      queries: CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
      instructions: CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
      streams: CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
    },
    // CAN-9913 H1: the `hookAction` step and its `finished` answer.
    schemaRevisions: CORE_HOOK_QUEUE_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.initiatedWork.chatClaim.lookup': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return { claim: await claims.lookup(claimRequest(params)) };
          }),
        'core.initiatedWork.queue.lookup': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return {
              lookup: await queue.lookup(
                params.kind,
                params.queueId,
                params.runOperationId,
                params.actionIndex,
              ),
            };
          }),
      },
      instructions: {
        'core.initiatedWork.chatClaim.claim': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return { claim: await claims.claim(claimRequest(params)) };
          }),
        'core.initiatedWork.chatClaim.finish': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const claim = await operations.get(params.claimOperationId);
            if (
              claim?.kind !== CORE_INITIATED_WORK_HOOK_CHAT_KIND ||
              claim.scope.chatId !== params.chatId
            )
              throw refused('This hook chat claim is not recorded.');
            const { result } = params;
            if (result.kind === 'failed')
              await claims.recordFailed(
                params.claimOperationId,
                result.message,
              );
            else {
              const ids = {
                chatId: params.chatId,
                userMessageId: result.userMessageId,
              };
              if (result.kind === 'accepted')
                await claims.recordAccepted(params.claimOperationId, ids);
              else
                await claims.recordNotAccepted(
                  params.claimOperationId,
                  ids,
                  result.reason,
                );
            }
            return { status: 'recorded' as const };
          }),
        'core.initiatedWork.queue.enqueue': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const payload =
              params.payload.kind === 'chat'
                ? params.payload.chat
                : params.payload.pipeline;
            if (
              params.payload.kind !== params.kind ||
              payload.identity.operationId !== params.runOperationId ||
              payload.identity.actionIndex !== params.actionIndex ||
              payload.projectId !== params.scope.workspaceId ||
              payload.worktreeId !== params.scope.worktreeId
            )
              throw refused('The queued details do not match this entry.');
            const admission = await queue.enqueue({
              kind: params.kind,
              queueId: params.queueId,
              runOperationId: params.runOperationId,
              actionIndex: params.actionIndex,
              scope:
                params.payload.kind === 'chat'
                  ? { ...params.scope, chatId: params.payload.chat.chatId }
                  : params.scope,
              payload: inner(params.payload),
            });
            return { admission };
          }),
        'core.initiatedWork.queue.edit': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return queue.runSerialized(params.queueId, async () => {
              const found = await queue.lookup(
                'chat',
                params.queueId,
                params.runOperationId,
                params.actionIndex,
              );
              const read = await payloads.read(params.queueId);
              if (
                found.status !== 'waiting' ||
                read.status !== 'ok' ||
                read.entry.kind !== 'chat' ||
                params.revision < read.entry.revision ||
                params.payload.identity.operationId !== params.runOperationId
              )
                throw refused('This queued hook chat can no longer be edited.');
              await queue.saveEdit({
                ...read.entry,
                revision: params.revision,
                savedAt: new Date().toISOString(),
                payload: inner({ kind: 'chat', chat: params.payload }),
              });
              return { status: 'saved' as const };
            });
          }),
        'core.initiatedWork.queue.chat.cancel': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.cancel(
              params.queueId,
              context.caller.principalId,
            );
          }),
        'core.initiatedWork.queue.chat.force': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.force(params.queueId, context.signal);
          }),
        'core.initiatedWork.queue.chat.setInterfaceMode': (params, context) =>
          translated(async () => {
            currentOwner(context);
            return chatControls.setInterfaceMode({
              workspaceId: params.workspaceId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              interfaceMode: params.interfaceMode,
            });
          }),
        'core.initiatedWork.queue.markStarting': (params, context) =>
          translated(async () => {
            currentOwner(context);
            await queueOperation(
              params.kind,
              params.operationId,
              params.queueId,
            );
            return { status: await queue.markStarting(params.operationId) };
          }),
        'core.initiatedWork.queue.finish': (params, context) =>
          translated(async () => {
            currentOwner(context);
            const { kind, operationId, queueId, result } = params;
            await queueOperation(kind, operationId, queueId);
            if (result.kind === 'started')
              await queue.finishStarted(operationId, queueId, result.outcome);
            else if (result.kind === 'cancelled')
              await queue.finishCancelled(operationId, queueId);
            else
              await queue.finishFailed(
                operationId,
                queueId,
                'core.initiatedWork.hookQueue.startFailed',
                result.message,
              );
            return { status: 'finished' as const };
          }),
        'core.initiatedWork.queue.resume': async (params, context) => {
          const current = currentOwner(context);
          const waiting = pending.get(params.requestId);
          if (!waiting || current.generation !== params.generation)
            return { status: 'stale' as const };
          const { answer } = params;
          const terminal = waiting.terminal;
          // Terminal fields fit a terminal ask only, and its output has no gap.
          if (
            !ANSWERS[waiting.step].includes(answer.status) ||
            (answer.status === 'terminalOutput'
              ? !terminal || answer.sequence > terminal.next
              : !terminal &&
                answer.status === 'finished' &&
                answer.result.output !== undefined)
          )
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: `A ${waiting.step} step cannot be answered ${answer.status} here.`,
              retry: { kind: 'never' },
            });
          const live = (): boolean => pending.get(params.requestId) === waiting;
          if (terminal && answer.status === 'terminalOutput') {
            // Written once, in order (`next` moves only on a match); a repeat
            // waits for that write, and a failed write stops the terminal and
            // fails the ask (H3a).
            if (answer.sequence === terminal.next && ++terminal.next)
              terminal.writes = terminal.writes
                .then(() => (live() ? terminal.log?.(answer.lines) : undefined))
                .catch((error: unknown) => {
                  if (live())
                    current.emit(waiting.build(current.generation, true));
                  waiting.reject?.(error as Error);
                });
            await terminal.writes;
            return { status: live() ? 'ack' : 'stale' } as const;
          }
          // Every line is logged before the terminal's run moves on, and an
          // owner that left meanwhile no longer settles it.
          await terminal?.writes;
          if (!live()) return { status: 'stale' as const };
          pending.delete(params.requestId);
          waiting.resolve(answer);
          return { status: 'ack' as const };
        },
      },
      streams: {
        'core.initiatedWork.queue.hostRequests': (
          params,
          context,
          sink,
        ): Promise<() => void> => {
          const takeover = lastRun !== undefined && lastRun !== params.ownerRun;
          lastRun = params.ownerRun;
          let open = true;
          const me: Owner = {
            run: params.ownerRun,
            clientInstanceId: context.caller.clientInstanceId,
            generation: ++generation,
            revision: params.revision ?? 0,
            chatControls: params.chatControls === true,
            emit: (item) => open && sink.emit(item) !== null,
          };
          failHookActions();
          owner = me;
          // A new process first learns what is being recovered, then each
          // unanswered step, then what happened while nobody was attached.
          // The ledger itself hands it the entries of the previous run.
          if (takeover) for (const build of reserved.values()) send(build);
          for (const waiting of pending.values())
            if (waiting.delivered && !waiting.reject)
              send(waiting.build, waiting);
          for (const held of outbox.splice(0)) send(held.build, held.waiting);
          if (!swept) {
            swept = true;
            // Opening the ledger recovers the entries a restart left.
            void operations
              .ready()
              .then(() => queue.sweep())
              .catch((error: unknown) => onError(error, 'hook-queue-sweep'));
          }
          const detach = (): void => {
            open = false;
            if (owner !== me) return;
            owner = null;
            failHookActions();
          };
          context.signal.addEventListener(
            'abort',
            () => {
              detach();
              sink.end('cancelled');
            },
            { once: true },
          );
          return Promise.resolve(detach);
        },
      },
    },
  });
  return { module, queue, claims, hostActions };
}
