import { join } from 'node:path';
import {
  DELEGATION_STORAGE_RECORD_LIMIT,
  MAX_MANAGED_DELEGATION_LIFETIME_LIMIT,
  managedDelegationEffectiveLifetimeLimit,
  normalizeManagedDelegationLifetimeLimit,
} from '@canopy/protocol/delegation/discovery';
import type { ManagedDelegationLifetimeExtendResult } from '@canopy/protocol/canopy-core';
import {
  readDelegationLifetimeBaseline,
  writeDelegationLifetimeBaseline,
} from '../../chat/delegation/lifetime-baseline';
import { FileDelegationStorage } from '../../chat/delegation/storage';
import { isValidId } from '../../identifiers';
import { isSavedWorktreeReference } from '../../w5/worktree-storage-keys';

export interface DelegationLifetimeExtendScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export class DelegationLifetimeCancelledError extends Error {
  constructor() {
    super('Delegation lifetime extension was cancelled.');
    this.name = 'DelegationLifetimeCancelledError';
  }
}

export interface DelegationLifetimeExtenderOptions {
  /** Resolves the worktree's `delegation` directory on disk. */
  readonly delegationDirectory: (
    scope: DelegationLifetimeExtendScope,
  ) => string;
  /** Checks whether the worktree scope currently exists and is available. */
  readonly worktreeExists: (
    scope: DelegationLifetimeExtendScope,
  ) => Promise<boolean>;
  /** Returns true while the scope is closing or daemon is shutting down. */
  readonly isScopeClosing: (directory: string) => boolean;
  /**
   * Refuses a scope before its directory (or storage key) is resolved, so a
   * refused scope such as a custom Bot never reaches storage.
   */
  readonly isRefusedScope?: (scope: DelegationLifetimeExtendScope) => boolean;
  /** Reads the configured `managedDelegationLifetimeLimit` preference value. */
  readonly readConfiguredLimit: () => Promise<
    | { readonly readable: true; readonly value: unknown }
    | { readonly readable: false }
  >;
  /** Notified when an uncertain write fences admission until re-confirmed. */
  readonly onUncertainWrite?: (scope: DelegationLifetimeExtendScope) => void;
  /** Optional measured cap override (defaults to MAX_MANAGED_DELEGATION_LIFETIME_LIMIT). */
  readonly measuredCap?: number;
}

/**
 * Native file-backed delegation lifetime baseline extender for `core-daemon`
 * (CAN-9909). Mirrors `ManagedDelegationLifetimeOwner.extendCommittedBaseline`:
 * serialized per worktree directory, atomic private file commit via
 * `FileDelegationStorage`, and uncertain-write re-read confirmation.
 */
export class DelegationLifetimeExtender {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly uncertainDirs = new Set<string>();
  private readonly cap: number;

  constructor(private readonly options: DelegationLifetimeExtenderOptions) {
    const cap = options.measuredCap ?? MAX_MANAGED_DELEGATION_LIFETIME_LIMIT;
    if (!Number.isSafeInteger(cap) || cap < 1) {
      throw new Error('Invalid delegation lifetime cap');
    }
    this.cap = Math.min(cap, DELEGATION_STORAGE_RECORD_LIMIT);
  }

  async extend(
    scope: DelegationLifetimeExtendScope,
    signal?: AbortSignal,
  ): Promise<ManagedDelegationLifetimeExtendResult> {
    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId)) {
      return { ok: false, reason: 'invalid_request' };
    }
    if (this.options.isRefusedScope?.(scope) === true) {
      return { ok: false, reason: 'unavailable' };
    }
    const directory = this.options.delegationDirectory(scope);
    if (this.options.isScopeClosing(directory)) {
      return { ok: false, reason: 'unavailable' };
    }
    return this.enqueue(directory, () =>
      this.extendCommittedBaseline(scope, directory, signal),
    );
  }

  /**
   * Awaits any in-flight baseline commit queued for `directory`. Called after
   * `isScopeClosing(directory)` has fenced new extensions so scope teardown
   * never races an active `writeDelegationLifetimeBaseline` call.
   */
  async drain(directory: string): Promise<void> {
    for (;;) {
      const pending = this.queues.get(directory);
      if (!pending) return;
      await pending.catch(() => undefined);
      if (this.queues.get(directory) === pending) return;
    }
  }

  private enqueue<T>(directory: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(directory) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    this.queues.set(directory, queued);
    return previous
      .then(() => task())
      .finally(() => {
        release();
        if (this.queues.get(directory) === queued) {
          this.queues.delete(directory);
        }
      });
  }

  private async extendCommittedBaseline(
    scope: DelegationLifetimeExtendScope,
    directory: string,
    signal?: AbortSignal,
  ): Promise<ManagedDelegationLifetimeExtendResult> {
    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    if (
      this.options.isScopeClosing(directory) ||
      this.uncertainDirs.has(directory)
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    let exists = false;
    try {
      exists = await this.options.worktreeExists(scope);
    } catch {
      exists = false;
    }
    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    if (!exists || this.options.isScopeClosing(directory)) {
      return { ok: false, reason: 'unavailable' };
    }

    const configured = await this.options.readConfiguredLimit();
    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    if (!configured.readable) {
      return { ok: false, reason: 'unavailable' };
    }
    const setting = normalizeManagedDelegationLifetimeLimit(
      configured.value,
      this.cap,
    );

    const baselineStorage = new FileDelegationStorage(directory);
    const runsStorage = new FileDelegationStorage(join(directory, 'runs'));
    let baseline: number;
    let retained: number;
    try {
      baseline = await readDelegationLifetimeBaseline(baselineStorage);
      const loaded = await runsStorage.loadReadOnly();
      if (
        loaded.records.some(
          (record) =>
            record.parent.projectId !== scope.projectId ||
            !isSavedWorktreeReference(
              scope.projectId,
              scope.worktreeId,
              record.parent.worktreeId,
            ),
        )
      ) {
        return { ok: false, reason: 'unavailable' };
      }
      retained = loaded.records.length;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    if (this.options.isScopeClosing(directory)) {
      return { ok: false, reason: 'unavailable' };
    }

    const currentLimit = managedDelegationEffectiveLifetimeLimit(
      baseline,
      setting,
      this.cap,
    );
    const nextLimit = managedDelegationEffectiveLifetimeLimit(
      retained,
      setting,
      this.cap,
    );
    if (currentLimit >= this.cap) {
      return { ok: false, reason: 'at_cap' };
    }
    if (nextLimit <= currentLimit) {
      return { ok: false, reason: 'no_increase' };
    }

    const extended = (): ManagedDelegationLifetimeExtendResult => ({
      ok: true,
      baseline: retained,
      effectiveLimit: managedDelegationEffectiveLifetimeLimit(
        retained,
        setting,
        this.cap,
      ),
      retained,
    });

    if (signal?.aborted) {
      throw new DelegationLifetimeCancelledError();
    }
    const outcome = await writeDelegationLifetimeBaseline(
      baselineStorage,
      retained,
    );
    if (outcome.outcome === 'written') {
      return extended();
    }
    if (outcome.outcome === 'not_written') {
      return { ok: false, reason: 'unavailable' };
    }

    // Uncertain commit: fence until re-read confirms either the new or old value.
    this.uncertainDirs.add(directory);
    let confirmed: number | undefined;
    try {
      confirmed = await readDelegationLifetimeBaseline(baselineStorage);
    } catch {
      /* Remains fenced until confirmed. */
    }
    if (confirmed === retained) {
      this.uncertainDirs.delete(directory);
      return extended();
    }
    if (confirmed === baseline) {
      this.uncertainDirs.delete(directory);
    } else {
      this.options.onUncertainWrite?.(scope);
    }
    return { ok: false, reason: 'unavailable' };
  }
}
