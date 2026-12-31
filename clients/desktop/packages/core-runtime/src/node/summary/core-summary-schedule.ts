import type {
  CanopyErrorPayload,
  OperationOrigin,
  OperationRecord,
} from '@canopy/protocol/canopy-core';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type { OperationReceiptInput } from '../operations/ledger';
import type {
  OperationRecovery,
  OperationServicePort,
} from '../operations/service';

export const CORE_SUMMARY_DOMAIN = 'core.summary';
export const CORE_SUMMARY_REGENERATE_KIND = 'core.summary.regenerate';
export const SUMMARY_DEBOUNCE_MS = 30_000;
export const SUMMARY_LEDGER_QUIET_MS = 5 * 60_000;
export const SUMMARY_LEDGER_MAX_WAIT_MS = 30 * 60_000;
export const SUMMARY_RECOVERY_DELAY_MS = 60_000;
export const SUMMARY_GENERATION_FAILED: CanopyErrorPayload = {
  kind: 'internal',
  code: 'core.summary.generationFailed',
  message: 'The summary could not be generated.',
  retry: { kind: 'never' },
};
export const SUMMARY_SCHEDULE_SOURCE_ID = 'summary-schedule';

export type SummaryMode = 'incremental' | 'full';
export type SummaryCadence = 'debounce' | 'ledger';

export interface SummaryScope {
  workspaceId: string;
  worktreeId: string;
}

/** What one generation did. Portable: no summary text, provider output or path. */
export type SummaryGenerationResult =
  | { result: 'written'; sourceRevision: string }
  | { result: 'unchanged'; sourceRevision: string }
  | { result: 'skipped' }
  | { result: 'cancelled' };

export interface SummaryTimerHandle {
  cancel(): void;
}

export interface CoreSummaryScheduleHost {
  /** False in E2E builds: completed turns schedule nothing and nothing resumes. */
  isAutomaticSchedulingEnabled(): boolean;
  /** `ledger` while Summary publication is enabled, else `debounce`. Read per schedule. */
  cadence(): SummaryCadence;
  hasActiveTurns(scope: SummaryScope): boolean | Promise<boolean>;
  /**
   * Optional readiness check before starting a ready queued generation (e.g.
   * daemon waiting for a compatible desktop owner to attach after restart).
   * When false, the scope stays queued-ready until `kickReady()` is called.
   */
  canStart?(): boolean;
  /**
   * Optional scope eligibility filter during restart recovery. Returns false
   * for sentinel or unsupported workspaces this host cannot execute, so
   * recovery cancels them rather than stranding or rejecting them on run.
   */
  canRecoverScope?(scope: SummaryScope): boolean;
  now(): number;
  setTimer(callback: () => void, delayMs: number): SummaryTimerHandle;
  /** One generation. Resolves with what it did; rejects when it failed. */
  generate(
    scope: SummaryScope,
    mode: SummaryMode,
    signal: AbortSignal,
  ): Promise<SummaryGenerationResult>;
  onError(error: unknown, context: string): void;
}

interface QueuedGeneration {
  operationId: string;
  mode: SummaryMode;
  cadence?: SummaryCadence;
  timer?: SummaryTimerHandle;
  ready: boolean;
  firstDeferredAt?: number;
}

interface RunningGeneration {
  operationId: string;
  controller: AbortController;
  execution?: Promise<void>;
}

interface ScopeState {
  queued?: QueuedGeneration;
  running?: RunningGeneration;
}

interface PendingRecovery {
  operation: OperationRecord;
  resolve(recovery: OperationRecovery): void;
}

function scopeKey(scope: SummaryScope): string {
  return `${scope.workspaceId}\u0000${scope.worktreeId}`;
}

function summaryScopeOf(operation: OperationRecord): SummaryScope | null {
  const { workspaceId, worktreeId } = operation.scope;
  return workspaceId && worktreeId ? { workspaceId, worktreeId } : null;
}

function summaryModeOf(operation: OperationRecord): SummaryMode | null {
  const context = operation.origin.context;
  if (typeof context !== 'object' || context === null || Array.isArray(context))
    return null;
  const mode = context.mode;
  return mode === 'incremental' || mode === 'full' ? mode : null;
}

function summaryCadenceOf(operation: OperationRecord): SummaryCadence | null {
  const context = operation.origin.context;
  if (typeof context !== 'object' || context === null || Array.isArray(context))
    return null;
  const cadence = context.cadence;
  return cadence === 'debounce' || cadence === 'ledger' ? cadence : null;
}

/**
 * Worktree summary generations as `core.summary.regenerate` operations
 * (CAN-4114). The schedule owns the debounce and Ledger cadence, coalescing,
 * manual refresh and cancellation; the host supplies every fact and runs the
 * generation. A generation queued before a restart runs once after it; one
 * a restart interrupted is never run again.
 */
export class CoreSummarySchedule {
  private readonly operations: OperationServicePort;
  private readonly owner: { kind: 'system'; id: string };
  private readonly scopes = new Map<string, ScopeState>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private readonly pendingRecoveries: PendingRecovery[] = [];
  private host: CoreSummaryScheduleHost | null = null;
  private closed = false;

  constructor(options: {
    operations: OperationServicePort;
    ownerId: string;
    /**
     * When false, the caller leaves domain registration to another process
     * (e.g. Electron main when core-daemon already owns `core.summary` in the
     * shared operation ledger). Defaults to true.
     */
    registerDomain?: boolean;
    /**
     * When true, unfinished rows are reconciled on this process's ledger open
     * even when admitted under a surviving remote `ownerRun` (daemon-only restart).
     */
    reconcileOnProcessStart?: boolean;
  }) {
    this.operations = options.operations;
    this.owner = { kind: 'system', id: options.ownerId };
    if (options.registerDomain !== false) {
      this.operations.registerDomain({
        domain: CORE_SUMMARY_DOMAIN,
        kinds: [CORE_SUMMARY_REGENERATE_KIND],
        restartClass: 'resumable',
        ...(options.reconcileOnProcessStart
          ? {
              reconcileOnProcessStart: true,
              reconcileProcessStartFilter: (
                operation: OperationRecord,
              ): boolean => operation.owner.id === this.owner.id,
            }
          : {}),
        cancel: (operation) => this.cancelOperation(operation),
        recover: (operation) => this.recover(operation),
      });
    }
  }

  /** Recoveries wait for the host, as HookQueue's do. Call once. */
  registerHost(host: CoreSummaryScheduleHost): void {
    if (this.host) throw new Error('The summary schedule already has a host.');
    this.host = host;
    for (const recovery of this.pendingRecoveries.splice(0))
      this.recoverWith(host, recovery);
  }

  /** A completed turn: arm the debounce or Ledger cadence for the scope. */
  schedule(
    scope: SummaryScope,
    options?: {
      readonly cadence?: SummaryCadence;
      readonly beforeCommit?: () => void;
    },
  ): Promise<void> {
    const host = this.requireHost();
    if (this.closed || !host.isAutomaticSchedulingEnabled())
      return Promise.resolve();
    const key = scopeKey(scope);
    return this.withScopeLock(key, async () => {
      if (this.closed) return;
      options?.beforeCommit?.();
      const state = this.stateOf(key);
      const cadence = options?.cadence ?? host.cadence();
      if (!state.queued) {
        const accepted = await this.operations.admit({
          kind: CORE_SUMMARY_REGENERATE_KIND,
          status: 'queued',
          origin: {
            kind: 'system',
            sourceId: SUMMARY_SCHEDULE_SOURCE_ID,
            context: { mode: 'incremental', cadence },
          },
          owner: this.owner,
          scope: { ...scope },
        });
        state.queued = {
          operationId: accepted.operation.operationId,
          mode: 'incremental',
          cadence,
          ready: false,
        };
      }
      const queued = state.queued;
      queued.cadence = cadence;
      queued.timer?.cancel();
      queued.timer = undefined;
      if (cadence === 'ledger') {
        queued.firstDeferredAt ??= host.now();
        this.armLedgerCadence(host, scope, queued, SUMMARY_LEDGER_QUIET_MS);
        return;
      }
      queued.firstDeferredAt = undefined;
      this.armTimer(host, scope, queued, SUMMARY_DEBOUNCE_MS, () =>
        this.markReady(scope),
      );
    });
  }

  /**
   * A manual refresh: generate in full mode now, or right after the running
   * one. `precondition` runs as it is admitted, under the scope lock; a throw
   * admits nothing.
   */
  refresh(
    scope: SummaryScope,
    origin: OperationOrigin,
    precondition?: () => Promise<void>,
    beforeCommit?: () => void,
  ): Promise<OperationRecord> {
    return this.request(scope, origin, undefined, precondition, beforeCommit);
  }

  /**
   * A keyed request (core.summary.regenerate, PR3); same as refresh,
   * deduplicated by the receipt. `precondition` runs after the receipt lookup
   * finds no earlier request and before admission; `beforeCommit` runs
   * synchronously immediately before the first durable mutation. A throw
   * admits nothing.
   */
  regenerate(
    scope: SummaryScope,
    origin: OperationOrigin,
    receipt: OperationReceiptInput,
    precondition?: () => Promise<void>,
    beforeCommit?: () => void,
  ): Promise<OperationRecord> {
    return this.request(scope, origin, receipt, precondition, beforeCommit);
  }

  /** Worktree cleanup: drop the queued run, stop the running one, and wait for it to settle. */
  async cancel(scope: SummaryScope): Promise<void> {
    const key = scopeKey(scope);
    let runningExecution: Promise<void> | undefined;
    await this.withScopeLock(key, async () => {
      const state = this.stateOf(key);
      const queued = state.queued;
      if (queued) {
        queued.timer?.cancel();
        state.queued = undefined;
        await this.operations.finish(queued.operationId, {
          status: 'cancelled',
        });
      }
      state.running?.controller.abort();
      runningExecution = state.running?.execution;
      this.release(key);
    });
    if (runningExecution) {
      await runningExecution;
    }
  }

  isRunning(scope: SummaryScope): boolean {
    return this.scopes.get(scopeKey(scope))?.running !== undefined;
  }

  /** A queued or running generation exists for the scope. */
  isPending(scope: SummaryScope): boolean {
    const state = this.scopes.get(scopeKey(scope));
    return state?.queued !== undefined || state?.running !== undefined;
  }

  /** Whether this schedule currently tracks `operationId` (queued or running). */
  hasOperation(operationId: string): boolean {
    for (const state of this.scopes.values()) {
      if (
        state.queued?.operationId === operationId ||
        state.running?.operationId === operationId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Cancels an operation owned by this schedule instance directly (e.g. a
   * local fallback/sentinel run in Electron main when `core.summary` is
   * registered on core-daemon). Returns `null` if this schedule does not own
   * `operationId`.
   */
  async cancelOwnedOperation(
    operationId: string,
  ): Promise<'cancelled' | 'requested' | null> {
    for (const [key, state] of this.scopes.entries()) {
      if (
        state.queued?.operationId !== operationId &&
        state.running?.operationId !== operationId
      ) {
        continue;
      }
      return this.withScopeLock(key, async () => {
        const current = this.scopes.get(key);
        if (current?.queued?.operationId === operationId) {
          current.queued.timer?.cancel();
          current.queued = undefined;
          await this.operations.finish(operationId, { status: 'cancelled' });
          this.release(key);
          return 'cancelled';
        }
        if (current?.running?.operationId === operationId) {
          current.running.controller.abort();
          return 'requested';
        }
        this.release(key);
        return null;
      });
    }
    return null;
  }

  /** Starts any queued-ready scopes that were waiting for host readiness. */
  kickReady(): void {
    if (this.closed || !this.host) return;
    if (this.host.canStart && !this.host.canStart()) return;
    for (const [key, state] of Array.from(this.scopes.entries())) {
      if (!state.queued?.ready || state.running) continue;
      const sep = key.indexOf('\u0000');
      if (sep <= 0) continue;
      const scope: SummaryScope = {
        workspaceId: key.slice(0, sep),
        worktreeId: key.slice(sep + 1),
      };
      void this.withScopeLock(key, () => this.start(scope)).catch(
        (error: unknown) => {
          this.host?.onError(error, 'summary-kick');
        },
      );
    }
  }

  /** Stop all timers, abort running generations, and drain active executions. */
  async close(): Promise<void> {
    this.closed = true;
    for (const recovery of this.pendingRecoveries.splice(0)) {
      recovery.resolve({ status: 'lost' });
    }
    for (const state of this.scopes.values()) {
      state.queued?.timer?.cancel();
      state.queued = undefined;
      state.running?.controller.abort();
    }
    while (this.activeExecutions.size > 0 || this.chains.size > 0) {
      for (const state of this.scopes.values()) {
        state.queued?.timer?.cancel();
        state.queued = undefined;
        state.running?.controller.abort();
      }
      await Promise.allSettled([
        ...Array.from(this.activeExecutions),
        ...Array.from(this.chains.values()),
      ]);
    }
    this.scopes.clear();
  }

  private request(
    scope: SummaryScope,
    origin: OperationOrigin,
    receipt: OperationReceiptInput | undefined,
    precondition: (() => Promise<void>) | undefined,
    beforeCommit: (() => void) | undefined,
  ): Promise<OperationRecord> {
    this.requireHost();
    const key = scopeKey(scope);
    return this.withScopeLock(key, async () => {
      if (receipt) {
        const lookup = await this.operations.lookupReceipt(
          CORE_SUMMARY_REGENERATE_KIND,
          receipt,
        );
        if (lookup.status === 'key-reused')
          throw new OperationLedgerRefusedError(
            'key-reused',
            'This idempotency key was used with other parameters.',
          );
        if (lookup.status !== 'none') return lookup.operation;
      }
      await precondition?.();
      beforeCommit?.();
      const state = this.stateOf(key);
      const superseded = state.queued;
      if (superseded) {
        superseded.timer?.cancel();
        state.queued = undefined;
        await this.operations.finish(superseded.operationId, {
          status: 'completed',
          outcome: { result: 'superseded' },
        });
      }
      const accepted = await this.operations.admit({
        kind: CORE_SUMMARY_REGENERATE_KIND,
        status: 'queued',
        origin,
        owner: this.owner,
        scope: { ...scope },
        ...(receipt ? { receipt } : {}),
      });
      if (accepted.status !== 'accepted') return accepted.operation;
      state.queued = {
        operationId: accepted.operation.operationId,
        mode: 'full',
        ready: true,
      };
      if (!state.running) await this.start(scope);
      return accepted.operation;
    });
  }

  private armTimer(
    host: CoreSummaryScheduleHost,
    scope: SummaryScope,
    queued: QueuedGeneration,
    delayMs: number,
    fire: () => Promise<void>,
  ): void {
    const key = scopeKey(scope);
    const timer = host.setTimer(() => {
      void this.withScopeLock(key, async () => {
        if (this.scopes.get(key)?.queued !== queued || queued.timer !== timer)
          return;
        queued.timer = undefined;
        await fire();
      }).catch((error: unknown) => {
        host.onError(error, 'summary-timer');
      });
    }, delayMs);
    queued.timer = timer;
  }

  /**
   * Waits `delayMs`, cut short by the scope's maximum wait, then marks the
   * run ready unless a turn is running: that defers it until the turn's
   * completion restarts the quiet period, or until the maximum wait runs out.
   */
  private armLedgerCadence(
    host: CoreSummaryScheduleHost,
    scope: SummaryScope,
    queued: QueuedGeneration,
    delayMs: number,
  ): void {
    const deadline =
      (queued.firstDeferredAt ?? host.now()) + SUMMARY_LEDGER_MAX_WAIT_MS;
    this.armTimer(
      host,
      scope,
      queued,
      Math.max(0, Math.min(delayMs, deadline - host.now())),
      () => this.ledgerCadenceFired(host, scope, queued, deadline),
    );
  }

  private async ledgerCadenceFired(
    host: CoreSummaryScheduleHost,
    scope: SummaryScope,
    queued: QueuedGeneration,
    deadline: number,
  ): Promise<void> {
    const remainingMs = deadline - host.now();
    if (remainingMs > 0 && (await host.hasActiveTurns(scope))) {
      this.armLedgerCadence(host, scope, queued, remainingMs);
      return;
    }
    queued.firstDeferredAt = undefined;
    await this.markReady(scope);
  }

  /** Runs under the scope lock. */
  private async markReady(scope: SummaryScope): Promise<void> {
    const state = this.stateOf(scopeKey(scope));
    if (!state.queued) return;
    state.queued.ready = true;
    if (!state.running) await this.start(scope);
  }

  /** Runs under the scope lock: moves the ready queued run to running. */
  private async start(scope: SummaryScope): Promise<void> {
    const host = this.requireHost();
    if (this.closed) return;
    if (host.canStart && !host.canStart()) return;
    const key = scopeKey(scope);
    const state = this.stateOf(key);
    const queued = state.queued;
    if (!queued?.ready || state.running) return;
    if (queued.cadence === 'ledger') {
      const deadline =
        (queued.firstDeferredAt ?? host.now()) + SUMMARY_LEDGER_MAX_WAIT_MS;
      const remainingMs = deadline - host.now();
      if (remainingMs > 0 && (await host.hasActiveTurns(scope))) {
        if (this.closed || state.queued !== queued) return;
        queued.ready = false;
        this.armLedgerCadence(host, scope, queued, remainingMs);
        return;
      }
      if (this.closed || state.queued !== queued) return;
      if (host.canStart && !host.canStart()) return;
    }
    queued.timer?.cancel();
    state.queued = undefined;
    const running: RunningGeneration = {
      operationId: queued.operationId,
      controller: new AbortController(),
    };
    state.running = running;
    try {
      await this.operations.transition(queued.operationId, 'running');
    } catch (error) {
      state.running = undefined;
      host.onError(error, 'summary-start');
      this.release(key);
      return;
    }
    if (this.closed) {
      state.running = undefined;
      try {
        await this.operations.finish(queued.operationId, {
          status: 'cancelled',
        });
      } catch (error) {
        host.onError(error, 'summary-settle');
      }
      this.release(key);
      return;
    }
    const execution = this.execute(host, scope, running, queued.mode);
    running.execution = execution;
    this.activeExecutions.add(execution);
    void execution.finally(() => {
      this.activeExecutions.delete(execution);
    });
  }

  private async execute(
    host: CoreSummaryScheduleHost,
    scope: SummaryScope,
    running: RunningGeneration,
    mode: SummaryMode,
  ): Promise<void> {
    const { signal } = running.controller;
    let settled:
      | { kind: 'resolved'; value: SummaryGenerationResult }
      | { kind: 'rejected'; error: unknown };
    try {
      settled = {
        kind: 'resolved',
        value: await host.generate(scope, mode, signal),
      };
    } catch (error) {
      settled = { kind: 'rejected', error };
    }
    const key = scopeKey(scope);
    await this.withScopeLock(key, async () => {
      try {
        await this.settle(host, running, settled);
      } catch (error) {
        host.onError(error, 'summary-settle');
      }
      const state = this.stateOf(key);
      if (state.running === running) state.running = undefined;
      if (state.queued?.ready) await this.start(scope);
      this.release(key);
    }).catch((error: unknown) => {
      host.onError(error, 'summary-settle');
    });
  }

  private async settle(
    host: CoreSummaryScheduleHost,
    running: RunningGeneration,
    settled:
      | { kind: 'resolved'; value: SummaryGenerationResult }
      | { kind: 'rejected'; error: unknown },
  ): Promise<void> {
    const { operationId, controller } = running;
    if (
      controller.signal.aborted ||
      (settled.kind === 'resolved' && settled.value.result === 'cancelled')
    ) {
      await this.operations.finish(operationId, { status: 'cancelled' });
      return;
    }
    if (settled.kind === 'rejected') {
      host.onError(settled.error, 'summary-generate');
      await this.operations.finish(operationId, {
        status: 'failed',
        error: SUMMARY_GENERATION_FAILED,
      });
      return;
    }
    const { value } = settled;
    await this.operations.finish(operationId, {
      status: 'completed',
      outcome:
        value.result === 'written' || value.result === 'unchanged'
          ? { result: value.result, sourceRevision: value.sourceRevision }
          : { result: 'skipped' },
    });
  }

  private async cancelOperation(
    operation: OperationRecord,
  ): Promise<'cancelled' | 'requested'> {
    const scope = summaryScopeOf(operation);
    if (!scope) return 'cancelled';
    const key = scopeKey(scope);
    return this.withScopeLock(key, async () => {
      const state = this.stateOf(key);
      const queued = state.queued;
      if (queued?.operationId === operation.operationId) {
        queued.timer?.cancel();
        state.queued = undefined;
        await this.operations.finish(queued.operationId, {
          status: 'cancelled',
        });
        this.release(key);
        return 'cancelled';
      }
      if (state.running?.operationId === operation.operationId) {
        state.running.controller.abort();
        return 'requested';
      }
      this.release(key);
      return 'cancelled';
    });
  }

  private recover(operation: OperationRecord): Promise<OperationRecovery> {
    return new Promise((resolve) => {
      const recovery = { operation, resolve };
      if (this.host) this.recoverWith(this.host, recovery);
      else this.pendingRecoveries.push(recovery);
    });
  }

  private recoverWith(
    host: CoreSummaryScheduleHost,
    recovery: PendingRecovery,
  ): void {
    const { operation } = recovery;
    void (async (): Promise<OperationRecovery> => {
      const scope = summaryScopeOf(operation);
      const mode = summaryModeOf(operation);
      if (
        !scope ||
        !mode ||
        !host.isAutomaticSchedulingEnabled() ||
        (host.canRecoverScope && !host.canRecoverScope(scope))
      )
        return { status: 'cancelled' };
      const before = await this.operations.statusBeforeRestart(
        operation.operationId,
      );
      if (before !== 'queued') return { status: 'lost' };
      const recoveredCadence = summaryCadenceOf(operation) ?? host.cadence();
      const key = scopeKey(scope);
      return this.withScopeLock(key, (): Promise<OperationRecovery> => {
        const state = this.stateOf(key);
        if (state.queued) return Promise.resolve({ status: 'cancelled' });
        const queued: QueuedGeneration = {
          operationId: operation.operationId,
          mode,
          cadence: recoveredCadence,
          ready: false,
          firstDeferredAt: host.now(),
        };
        state.queued = queued;
        this.armTimer(host, scope, queued, SUMMARY_RECOVERY_DELAY_MS, () =>
          recoveredCadence === 'ledger'
            ? this.ledgerCadenceFired(
                host,
                scope,
                queued,
                (queued.firstDeferredAt ?? host.now()) +
                  SUMMARY_LEDGER_MAX_WAIT_MS,
              )
            : this.markReady(scope),
        );
        return Promise.resolve({ status: 'queued' });
      });
    })().then(
      (result) => recovery.resolve(result),
      (error: unknown) => {
        host.onError(error, 'summary-recover');
        recovery.resolve({ status: 'lost' });
      },
    );
  }

  private requireHost(): CoreSummaryScheduleHost {
    if (!this.host)
      throw new Error('The summary schedule has no host registered.');
    return this.host;
  }

  private stateOf(key: string): ScopeState {
    let state = this.scopes.get(key);
    if (!state) {
      state = {};
      this.scopes.set(key, state);
    }
    return state;
  }

  private release(key: string): void {
    const state = this.scopes.get(key);
    if (state && !state.queued && !state.running) this.scopes.delete(key);
  }

  private withScopeLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key);
    const pending = previous
      ? previous.catch(() => undefined).then(work)
      : work();
    this.chains.set(key, pending);
    const clear = (): void => {
      if (this.chains.get(key) === pending) this.chains.delete(key);
    };
    void pending.then(clear, clear);
    return pending;
  }
}
