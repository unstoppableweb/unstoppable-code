import { createHash } from 'node:crypto';
import {
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  isTerminalOperationStatus,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  type InitiatedWorkHookOriginContext,
  type InitiatedWorkQueuedHookOutcome,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { isApprovalMode } from '@canopy/protocol/approval-policy';
import { lessPermissiveApprovalMode } from '../agent/approvals/approvals-persistence';
import { validateId } from '../identifiers';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type { OperationReceiptInput } from '../operations/ledger/ledger';
import {
  OperationCancelRefusedError,
  OperationRecoveryUnavailableError,
  type OperationRecovery,
  type OperationService,
  type OperationServicePort,
} from '../operations/service';
import type { HookQueueChatEditSync } from './hook-queue-chat-controls';
import {
  type HookQueuePayloadStore,
  type HookQueueKind,
  type HookQueueSavedEntry,
} from './hook-queue-store';

export const HOOK_QUEUE_DOMAIN = 'core.initiatedWork.hookQueue';

export interface HookQueueEntryRef {
  readonly recoverySignal?: AbortSignal;
  kind: HookQueueKind;
  operationId: string;
  queueId: string;
  operation: OperationRecord;
}
export interface HookQueueEnqueueRequest {
  chatBinding?: InitiatedWorkHookOriginContext['chatBinding'];
  kind: HookQueueKind;
  queueId: string;
  runOperationId: string;
  actionIndex: number;
  scope: CanopyWorkspaceScope;
  payload: CanopyJsonValue;
}
export type HookQueueAdmission =
  | { status: 'queued'; operationId: string }
  | { status: 'existing'; operation: OperationRecord };
export type HookQueueLookup =
  | { status: 'none' }
  | { status: 'waiting'; operationId: string }
  | { status: 'ended'; operation: OperationRecord };
export type HookQueueResumption =
  | { status: 'queued' }
  | { status: 'model_unavailable' }
  | { status: 'invalidated'; message: string };
export type HookQueueReconciliation =
  | { status: 'started'; outcome: InitiatedWorkQueuedHookOutcome }
  | { status: 'not_started' }
  | { status: 'lost' };
export interface HookQueueHost {
  reserve(entry: HookQueueEntryRef): void;
  release(entry: HookQueueEntryRef): void;
  resume(
    entry: HookQueueEntryRef,
    saved: HookQueueSavedEntry,
    released: Promise<void>,
  ): Promise<HookQueueResumption>;
  reconcile(
    entry: HookQueueEntryRef,
    saved: HookQueueSavedEntry,
  ): Promise<HookQueueReconciliation>;
  cancel(entry: HookQueueEntryRef): Promise<void>;
  cancelled?(entry: HookQueueEntryRef): void;
  attached?(): boolean;
  forceStart?(
    entry: HookQueueEntryRef,
    requestId?: string,
  ): Promise<{ forced: boolean }>;
  syncChatEdit?(
    entry: HookQueueEntryRef,
    update: HookQueueChatEditSync,
  ): boolean;
}
interface PendingRecovery {
  operation: OperationRecord;
  shutdown?: AbortSignal;
  resolve: (recovery: OperationRecovery) => void;
  reject: (error: OperationRecoveryUnavailableError) => void;
}
const KINDS = {
  chat: CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  pipeline: CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
};
const UNREADABLE =
  "This queued hook work's saved details could not be read, so it was not run.";
function receipt(
  kind: HookQueueKind,
  queueId: string,
  runOperationId: string,
  actionIndex: number,
): OperationReceiptInput {
  validateId(queueId, 'queueId');
  validateId(runOperationId, 'runOperationId');
  return {
    caller: HOOK_QUEUE_DOMAIN,
    idempotencyKey: queueId,
    fingerprint: createHash('sha256')
      .update(kind)
      .update('\0')
      .update(runOperationId)
      .update('\0')
      .update(queueId)
      .update('\0')
      .update(String(actionIndex))
      .digest('hex'),
  };
}
export async function isQueuedHookPipelineWaiting(
  operations: Pick<OperationServicePort, 'lookupReceipt'> &
    Partial<Pick<OperationServicePort, 'statusBeforeRestart'>>,
  entry: {
    readonly queueId: string;
    readonly runOperationId: string;
    readonly actionIndex: number;
  },
): Promise<boolean> {
  let key: OperationReceiptInput;
  try {
    key = receipt(
      'pipeline',
      entry.queueId,
      entry.runOperationId,
      entry.actionIndex,
    );
  } catch {
    return false;
  }
  const found = await operations.lookupReceipt(KINDS.pipeline, key);
  if (found.status !== 'in-progress') return false;
  const { status, operationId } = found.operation;
  return (
    status === 'queued' ||
    (status === 'paused' &&
      (await operations.statusBeforeRestart?.(operationId)) === 'queued')
  );
}
function kindOf(operation: OperationRecord): HookQueueKind {
  return operation.kind === KINDS.chat ? 'chat' : 'pipeline';
}
function refOf(operation: OperationRecord): HookQueueEntryRef | null {
  const queueId = operation.receipt?.idempotencyKey;
  return queueId
    ? {
        kind: kindOf(operation),
        operationId: operation.operationId,
        queueId,
        operation,
      }
    : null;
}
function invalidated(message: string): CanopyErrorPayload {
  return {
    kind: 'failed_precondition',
    code: 'core.initiatedWork.hookQueue.invalidated',
    message,
    retry: { kind: 'never' },
  };
}
function finished(error: unknown): boolean {
  return (
    error instanceof OperationLedgerRefusedError &&
    error.refusal === 'invalid-state'
  );
}

export class HookQueue {
  private readonly hosts = new Map<HookQueueKind, HookQueueHost>();
  private readonly pending: Record<HookQueueKind, PendingRecovery[]> = {
    chat: [],
    pipeline: [],
  };
  private readonly releases = new Map<string, () => void>();
  private readonly enqueuing = new Set<string>();
  private readonly enqueueChains = new Map<string, Promise<unknown>>();
  private readonly recoveryCleanup = new Map<string, string>();
  private readonly recovering = new Map<string, Promise<OperationRecovery>>();
  private readonly waitingForHost = new Map<string, HookQueueEntryRef>();
  private readonly readRetries = new Map<
    string,
    {
      delay: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly operations: OperationServicePort &
    Pick<OperationService, 'recoverAgain'>;
  private readonly payloads: HookQueuePayloadStore;
  private readonly cancelPipeline: (
    operationId: string,
    queueId: string,
  ) => Promise<boolean>;
  private readonly onError: (error: unknown, context: string) => void;

  constructor(options: {
    operations: OperationServicePort & Pick<OperationService, 'recoverAgain'>;
    payloads: HookQueuePayloadStore;
    cancelPipeline: (operationId: string, queueId: string) => Promise<boolean>;
    onError?: (error: unknown, context: string) => void;
  }) {
    this.operations = options.operations;
    this.payloads = options.payloads;
    this.cancelPipeline = options.cancelPipeline;
    this.onError = options.onError ?? ((): void => {});
    this.operations.registerDomain({
      domain: HOOK_QUEUE_DOMAIN,
      kinds: Object.values(KINDS),
      restartClass: 'resumable',
      cancel: (operation) => this.cancelEntry(operation),
      recover: (operation, shutdown) => this.recover(operation, shutdown),
    });
    this.operations.subscribe(({ operation }) => {
      if (
        operation.status === 'cancelled' &&
        (operation.kind === KINDS.chat || operation.kind === KINDS.pipeline)
      ) {
        const ref = refOf(operation);
        if (ref) {
          if (this.releases.has(ref.operationId))
            this.recoveryCleanup.set(ref.operationId, ref.queueId);
          this.hosts.get(kindOf(operation))?.cancelled?.(ref);
        }
      }
      if (operation.status === 'paused') return;
      clearTimeout(this.readRetries.get(operation.operationId)?.timer);
      this.readRetries.delete(operation.operationId);
      this.endWaiting(operation);
      this.releases.get(operation.operationId)?.();
      this.releases.delete(operation.operationId);
      const queueId = this.recoveryCleanup.get(operation.operationId);
      if (queueId && isTerminalOperationStatus(operation.status)) {
        this.recoveryCleanup.delete(operation.operationId);
        void this.payloads.remove(queueId).catch((error: unknown) => {
          this.onError(error, 'hook-queue-recovery-cleanup');
        });
      }
    });
  }

  registerHost(kind: HookQueueKind, host: HookQueueHost): void {
    this.hosts.set(kind, host);
    const pending = this.pending[kind].splice(0);
    for (const recovery of pending) this.recoverWith(host, recovery);
  }

  recoverWaiting(): void {
    for (const operationId of Array.from(this.waitingForHost.keys()))
      this.recoverWaitingEntry(operationId);
  }

  private recoverWaitingEntry(operationId: string): void {
    void this.operations.recoverAgain(operationId).catch((error: unknown) => {
      this.onError(error, 'hook-queue-recover');
    });
  }

  private endWaiting(operation: OperationRecord): void {
    const ref = this.waitingForHost.get(operation.operationId);
    if (!ref) return;
    this.waitingForHost.delete(operation.operationId);
    if (!isTerminalOperationStatus(operation.status)) return;
    this.hosts.get(ref.kind)?.release(ref);
    void this.payloads.remove(ref.queueId).catch((error: unknown) => {
      this.onError(error, 'hook-queue-recovery-cleanup');
    });
  }

  private async waitForHost(
    host: HookQueueHost,
    ref: HookQueueEntryRef,
  ): Promise<void> {
    this.waitingForHost.set(ref.operationId, ref);
    if (host.attached?.()) this.recoverWaitingEntry(ref.operationId);
    const current = await this.operations.get(ref.operationId);
    if (current && current.status !== 'paused') this.endWaiting(current);
  }

  getOperation(operationId: string): Promise<OperationRecord | null> {
    return this.operations.get(operationId);
  }

  async lookup(
    kind: HookQueueKind,
    queueId: string,
    runOperationId: string,
    actionIndex: number,
  ): Promise<HookQueueLookup> {
    const result = await this.operations.lookupReceipt(
      KINDS[kind],
      receipt(kind, queueId, runOperationId, actionIndex),
    );
    if (result.status === 'none') return { status: 'none' };
    if (result.status === 'key-reused')
      throw new OperationLedgerRefusedError(
        'key-reused',
        'This request was already made with different details.',
      );
    if (result.status === 'in-progress')
      return { status: 'waiting', operationId: result.operation.operationId };
    return { status: 'ended', operation: result.operation };
  }

  enqueue(request: HookQueueEnqueueRequest): Promise<HookQueueAdmission> {
    return this.withQueueLock(request.queueId, () =>
      this.enqueueSerial(request),
    );
  }

  runSerialized<T>(queueId: string, work: () => Promise<T>): Promise<T> {
    return this.withQueueLock(queueId, work);
  }

  private withQueueLock<T>(
    queueId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.enqueueChains.get(queueId);
    const pending = previous
      ? previous.catch(() => undefined).then(work)
      : work();
    this.enqueueChains.set(queueId, pending);
    const clear = (): void => {
      if (this.enqueueChains.get(queueId) === pending)
        this.enqueueChains.delete(queueId);
    };
    void pending.then(clear, clear);
    return pending;
  }

  private async enqueueSerial(
    request: HookQueueEnqueueRequest,
  ): Promise<HookQueueAdmission> {
    const existing = await this.lookup(
      request.kind,
      request.queueId,
      request.runOperationId,
      request.actionIndex,
    );
    if (existing.status === 'ended')
      return { status: 'existing', operation: existing.operation };
    if (existing.status === 'waiting') {
      const operation = await this.operations.get(existing.operationId);
      if (!operation) throw new Error('The queued hook work is not recorded.');
      return { status: 'existing', operation };
    }
    const run = await this.operations.get(request.runOperationId);
    if (!run)
      throw new Error('The hook run for this queued work is not recorded.');
    let context = run.origin.context;
    if (request.kind === 'chat' && request.chatBinding) {
      if (!context || typeof context !== 'object' || Array.isArray(context))
        throw new Error('The hook run has no action context.');
      context = { ...context, chatBinding: request.chatBinding };
    }
    this.enqueuing.add(request.queueId);
    try {
      await this.payloads.write({
        version: 1,
        kind: request.kind,
        queueId: request.queueId,
        runOperationId: request.runOperationId,
        actionIndex: request.actionIndex,
        revision: 1,
        savedAt: new Date().toISOString(),
        payload: request.payload,
      });
      try {
        const admitted = await this.operations.admit({
          kind: KINDS[request.kind],
          status: 'queued',
          receipt: receipt(
            request.kind,
            request.queueId,
            request.runOperationId,
            request.actionIndex,
          ),
          origin: {
            kind: run.origin.kind,
            sourceId: run.origin.sourceId,
            ...(context !== undefined ? { context } : {}),
          },
          owner: run.owner,
          scope: request.scope,
        });
        return admitted.status === 'accepted'
          ? { status: 'queued', operationId: admitted.operation.operationId }
          : { status: 'existing', operation: admitted.operation };
      } catch (error) {
        await this.payloads.remove(request.queueId);
        throw error;
      }
    } finally {
      this.enqueuing.delete(request.queueId);
    }
  }

  async saveEdit(
    entry: HookQueueSavedEntry,
    options?: {
      limitToSavedApprovalMode?: boolean;
      current?: HookQueueSavedEntry;
    },
  ): Promise<void> {
    if (!options?.limitToSavedApprovalMode) return this.payloads.write(entry);
    let current = options.current;
    if (!current) {
      const read = await this.payloads.read(entry.queueId);
      if (read.status !== 'ok') throw new Error('Missing queued hook chat.');
      current = read.entry;
    }
    const saved = current.payload;
    const next = entry.payload;
    if (
      entry.kind !== 'chat' ||
      current.kind !== 'chat' ||
      !saved ||
      typeof saved !== 'object' ||
      Array.isArray(saved) ||
      !next ||
      typeof next !== 'object' ||
      Array.isArray(next) ||
      !isApprovalMode(saved.approvalMode) ||
      !isApprovalMode(next.approvalMode)
    )
      throw new Error('Cannot verify the queued approval mode.');
    return this.payloads.write({
      ...entry,
      payload: {
        ...next,
        approvalMode: lessPermissiveApprovalMode(
          saved.approvalMode,
          next.approvalMode,
        ),
      },
    });
  }

  async markStarting(operationId: string): Promise<'started' | 'ended'> {
    try {
      await this.operations.transition(operationId, 'running');
      return 'started';
    } catch (error) {
      if (finished(error)) return 'ended';
      throw error;
    }
  }

  async finishStarted(
    operationId: string,
    queueId: string,
    outcome: InitiatedWorkQueuedHookOutcome,
  ): Promise<void> {
    try {
      await this.operations.finish(operationId, {
        status: 'completed',
        outcome,
      });
    } catch (error) {
      if (!finished(error)) throw error;
    }
    await this.payloads.remove(queueId);
  }

  async cancelQueuedPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean> {
    try {
      return await this.cancelPipeline(operationId, queueId);
    } catch (error) {
      if (await this.reconcileCancelledPipeline(operationId, queueId))
        return true;
      throw error;
    }
  }

  async reconcileCancelledPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean> {
    const operation = await this.operations.get(operationId);
    return (
      operation?.kind === KINDS.pipeline &&
      operation.receipt.idempotencyKey === queueId &&
      operation.status === 'cancelled'
    );
  }

  removeCancelledPipelinePayload(queueId: string): Promise<void> {
    return this.payloads.remove(queueId);
  }

  async finishCancelled(operationId: string, queueId: string): Promise<void> {
    try {
      await this.operations.finish(operationId, { status: 'cancelled' });
    } catch (error) {
      if (!finished(error)) throw error;
    }
    await this.payloads.remove(queueId);
  }
  async finishFailed(
    operationId: string,
    queueId: string,
    code: 'core.initiatedWork.hookQueue.startFailed',
    message: string,
  ): Promise<void> {
    try {
      await this.operations.finish(operationId, {
        status: 'failed',
        error: {
          kind: 'internal',
          code,
          message: message.slice(0, 4096),
          retry: { kind: 'never' },
        },
      });
    } catch (error) {
      if (!finished(error)) throw error;
    }
    await this.payloads.remove(queueId);
  }

  private async cancelEntry(operation: OperationRecord): Promise<'cancelled'> {
    const kind = kindOf(operation);
    const index = this.pending[kind].findIndex(
      (item) => item.operation.operationId === operation.operationId,
    );
    if (index >= 0) {
      const [pending] = this.pending[kind].splice(index, 1);
      pending.resolve({ status: 'cancelled' });
      const ref = refOf(operation);
      if (ref) await this.payloads.remove(ref.queueId);
      return 'cancelled';
    }
    const host = this.hosts.get(kind);
    if (!host)
      throw new OperationCancelRefusedError(
        'Nothing running here can cancel this queued hook work yet.',
      );
    const ref = refOf(operation);
    if (ref) await host.cancel(ref);
    return 'cancelled';
  }

  private recover(
    operation: OperationRecord,
    shutdown?: AbortSignal,
  ): Promise<OperationRecovery> {
    const { operationId } = operation;
    const open = this.recovering.get(operationId);
    if (open) return open;
    const recovery = new Promise<OperationRecovery>((resolve, reject) => {
      const host = this.hosts.get(kindOf(operation));
      const pending = { operation, shutdown, resolve, reject };
      if (host) this.recoverWith(host, pending);
      else this.pending[kindOf(operation)].push(pending);
    });
    this.recovering.set(operationId, recovery);
    const clear = (): void => {
      if (this.recovering.get(operationId) === recovery)
        this.recovering.delete(operationId);
    };
    void recovery.then(clear, clear);
    return recovery;
  }

  private recoverWith(host: HookQueueHost, pending: PendingRecovery): void {
    const ref = refOf(pending.operation);
    if (!ref) {
      pending.resolve({ status: 'lost' });
      return;
    }
    this.waitingForHost.delete(ref.operationId);
    clearTimeout(this.readRetries.get(ref.operationId)?.timer);
    const stop = new AbortController();
    const signal = pending.shutdown
      ? AbortSignal.any([stop.signal, pending.shutdown])
      : stop.signal;
    const released = new Promise<void>((resolve) => {
      this.releases.set(ref.operationId, () => {
        stop.abort();
        resolve();
      });
    });
    host.reserve(ref);
    void (async (): Promise<void> => {
      const before = await this.operations.statusBeforeRestart(ref.operationId);
      const read = await this.payloads.read(ref.queueId, signal);
      signal.throwIfAborted();
      if (read.status === 'blocked') {
        host.release(ref);
        this.releases.delete(ref.operationId);
        const blocked = new OperationRecoveryUnavailableError(
          'Couldn’t read this queued hook’s saved file. Repair the file and restart the app, or cancel the queued work.',
        );
        this.onError(blocked, 'hook-queue-read-blocked-repair-or-cancel');
        pending.reject(blocked);
        return;
      }
      if (read.status !== 'ok') {
        host.release(ref);
        pending.resolve({
          status: 'failed',
          error: invalidated(
            read.status === 'newer'
              ? 'This queued hook work was saved by a newer version of the app, so it was not run.'
              : UNREADABLE,
          ),
        });
        return;
      }
      const saved = read.entry;
      const matched = await this.operations.lookupReceipt(
        KINDS[saved.kind],
        receipt(
          saved.kind,
          saved.queueId,
          saved.runOperationId,
          saved.actionIndex,
        ),
      );
      signal.throwIfAborted();
      if (
        saved.kind !== ref.kind ||
        !('operation' in matched) ||
        matched.operation.operationId !== ref.operationId
      ) {
        host.release(ref);
        pending.resolve({ status: 'failed', error: invalidated(UNREADABLE) });
        return;
      }
      if (before !== 'queued') {
        const result = await host.reconcile(ref, saved);
        signal.throwIfAborted();
        if (result.status !== 'not_started') {
          host.release(ref);
          this.recoveryCleanup.set(ref.operationId, ref.queueId);
          pending.resolve(
            result.status === 'started'
              ? { status: 'completed', outcome: result.outcome }
              : { status: 'lost' },
          );
          return;
        }
      }
      const resumed = await host.resume(ref, saved, released);
      signal.throwIfAborted();
      if (resumed.status !== 'queued') {
        host.release(ref);
        if (
          before === 'queued' &&
          (await this.operations.get(ref.operationId))?.cancellation
        ) {
          pending.resolve({ status: 'cancelled' });
          return;
        }
        this.recoveryCleanup.set(ref.operationId, ref.queueId);
        pending.resolve({
          status: 'failed',
          error:
            resumed.status === 'model_unavailable'
              ? {
                  kind: 'failed_precondition',
                  code: 'core.initiatedWork.hookQueue.modelUnavailable',
                  message:
                    "The queued hook chat's model is no longer available.",
                  retry: { kind: 'never' },
                }
              : invalidated(resumed.message),
        });
      } else pending.resolve({ status: 'queued' });
    })().catch((error: unknown) => {
      if (signal.aborted) {
        if (!pending.shutdown?.aborted && !this.releases.has(ref.operationId))
          host.release(ref);
        pending.reject(
          new OperationRecoveryUnavailableError('Hook queue recovery ended.'),
        );
        return;
      }
      if (error instanceof OperationRecoveryUnavailableError && host.attached) {
        this.releases.delete(ref.operationId);
        pending.reject(error);
        void this.waitForHost(host, ref).catch((failure: unknown) => {
          this.onError(failure, 'hook-queue-recover');
        });
        return;
      }
      this.onError(error, 'hook-queue-recover');
      pending.reject(
        new OperationRecoveryUnavailableError(
          'Queued hook recovery is unavailable.',
        ),
      );
      const { operationId } = ref;
      if (!this.releases.has(operationId)) return;
      const delay = Math.min(
        (this.readRetries.get(operationId)?.delay ?? 500) * 2,
        30_000,
      );
      const timer = setTimeout(() => {
        if (!pending.shutdown?.aborted) this.recoverWaitingEntry(operationId);
      }, delay);
      timer.unref();
      this.readRetries.set(operationId, { delay, timer });
    });
  }

  async sweep(): Promise<void> {
    for (const queueId of await this.payloads.list()) {
      if (this.enqueuing.has(queueId)) continue;
      await this.withQueueLock(queueId, async (): Promise<void> => {
        const saved = await this.payloads.read(queueId);
        if (saved.status !== 'ok') return;
        const entry = saved.entry;
        const result = await this.operations.lookupReceipt(
          KINDS[entry.kind],
          receipt(entry.kind, queueId, entry.runOperationId, entry.actionIndex),
        );
        if (result.status === 'key-reused')
          this.onError(
            new Error('The queued hook work receipt has different details.'),
            'hook-queue-sweep',
          );
        else if (result.status !== 'in-progress')
          await this.payloads.remove(queueId);
      });
    }
  }
}
