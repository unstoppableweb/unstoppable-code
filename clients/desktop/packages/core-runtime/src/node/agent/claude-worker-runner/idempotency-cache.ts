export class IdempotencyKeyConflictError extends Error {
  public constructor(public readonly key: string) {
    super(`Idempotency key reused with a different request: ${key}`);
    this.name = 'IdempotencyKeyConflictError';
  }
}

export class IdempotencyPendingCapacityError extends Error {
  public constructor(public readonly maxPending: number) {
    super(`Pending idempotency reservation capacity reached (${maxPending}).`);
    this.name = 'IdempotencyPendingCapacityError';
  }
}

export class IdempotencyRetentionCapacityError extends Error {
  public constructor(public readonly maxPinned: number) {
    super(
      `Retained pinned idempotency entries reached ceiling (${maxPinned}).`,
    );
    this.name = 'IdempotencyRetentionCapacityError';
  }
}

export interface IdempotencyReservationCacheOptions<TResult> {
  /** Maximum number of retained unpinned settled replay entries (finite >= 0). */
  readonly maxSettled: number;
  /** Maximum number of concurrent in-flight pending reservations (finite >= 1). */
  readonly maxPending: number;
  /**
   * Optional predicate keeping settled entries pinned while their backing
   * record is live. Throwing counts fail-closed as pinned, bounded by `maxPinned`.
   */
  readonly isPinned?: (key: string, result: TResult) => boolean;
  /**
   * Hard ceiling on pinned/unprunable settled admissions when `isPinned` is
   * used (total retained `settled + pending` never exceeds `maxSettled + maxPinned`).
   * Defaults to `Math.max(1, maxSettled)` when `isPinned` is provided.
   */
  readonly maxPinned?: number;
  /** Optional custom conflict error factory. */
  readonly createConflictError?: (key: string) => Error;
  /** Optional custom pending-capacity error factory. */
  readonly createPendingCapacityError?: (maxPending: number) => Error;
  /** Optional custom pinned-retention-capacity error factory. */
  readonly createRetentionCapacityError?: (maxPinned: number) => Error;
}

interface PendingEntry<TResult> {
  readonly token: symbol;
  readonly fingerprint: string;
  readonly promise: Promise<TResult>;
}

interface SettledEntry<TResult> {
  readonly fingerprint: string;
  readonly result: TResult;
}

type ExistingLookupResult<TResult> =
  | { readonly found: false }
  | { readonly found: true; readonly value: Promise<TResult> | TResult };

/**
 * Stores idempotent stage/run reservations across async policy and I/O checks.
 * Pending reservations are bounded independently from settled replay entries,
 * never evicted by settled-cache pruning, kept charged until their owning work
 * settles, and guarded by reservation-token ownership (CAN-9909).
 */
export class IdempotencyReservationCache<TResult> {
  private readonly pending = new Map<string, PendingEntry<TResult>>();
  private readonly settled = new Map<string, SettledEntry<TResult>>();
  private readonly maxSettled: number;
  private readonly maxPending: number;
  private readonly maxPinned: number;
  private pinScanDepth = 0;
  private pinScanEpoch = 0;

  public constructor(
    private readonly options: IdempotencyReservationCacheOptions<TResult>,
  ) {
    if (!Number.isFinite(options.maxSettled) || options.maxSettled < 0) {
      throw new RangeError('maxSettled must be a finite non-negative number.');
    }
    if (!Number.isFinite(options.maxPending) || options.maxPending < 1) {
      throw new RangeError('maxPending must be a finite number >= 1.');
    }
    this.maxSettled = Math.floor(options.maxSettled);
    this.maxPending = Math.floor(options.maxPending);
    if (options.maxPinned !== undefined) {
      if (!Number.isFinite(options.maxPinned) || options.maxPinned < 0) {
        throw new RangeError('maxPinned must be a finite non-negative number.');
      }
      this.maxPinned = Math.floor(options.maxPinned);
    } else {
      this.maxPinned = options.isPinned ? Math.max(1, this.maxSettled) : 0;
    }
  }

  public get pendingSize(): number {
    return this.pending.size;
  }

  public get settledSize(): number {
    return this.settled.size;
  }

  public hasPending(key: string): boolean {
    return this.pending.has(key);
  }

  public hasSettled(key: string): boolean {
    return this.settled.has(key);
  }

  public async execute(
    key: string,
    fingerprint: string,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    const existing = this.lookupExisting(key, fingerprint);
    if (existing.found) {
      return existing.value;
    }

    if (this.pending.size >= this.maxPending) {
      throw this.capacityError();
    }

    if (this.options.isPinned) {
      const { pinnedCount } = this.pruneSettledWithPinCounts();

      // Revalidate key ownership, fingerprint, pending capacity, and unified
      // retention ceiling after user `isPinned` callbacks complete.
      const revalidated = this.lookupExisting(key, fingerprint);
      if (revalidated.found) {
        return revalidated.value;
      }
      if (this.pending.size >= this.maxPending) {
        throw this.capacityError();
      }
      const totalRetentionBudget = this.maxSettled + this.maxPinned;
      if (
        pinnedCount + this.pending.size >= this.maxPinned ||
        this.settled.size + this.pending.size >= totalRetentionBudget
      ) {
        throw this.retentionCapacityError();
      }
    }

    const token = Symbol(key);
    let resolvePending!: (value: TResult) => void;
    let rejectPending!: (error: unknown) => void;
    const sharedPromise = new Promise<TResult>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    // Prevent unhandled rejections if joined callers detach before rejection.
    sharedPromise.catch(() => undefined);

    this.pending.set(key, {
      token,
      fingerprint,
      promise: sharedPromise,
    });

    let result: TResult;
    try {
      result = await work();
    } catch (error: unknown) {
      if (this.pending.get(key)?.token === token) {
        this.pending.delete(key);
      }
      rejectPending(error);
      throw error;
    }

    if (this.pending.get(key)?.token === token) {
      this.pending.delete(key);
      if (this.maxSettled > 0 || this.options.isPinned !== undefined) {
        this.pinScanEpoch += 1;
        this.settled.delete(key);
        this.settled.set(key, { fingerprint, result });
        this.pruneSettled();
      }
    }
    resolvePending(result);
    return result;
  }

  /** Removes a settled replay entry without ever touching a pending reservation. */
  public deleteSettled(key: string): boolean {
    const deleted = this.settled.delete(key);
    if (deleted || this.pinScanDepth > 0) {
      this.pinScanEpoch += 1;
    }
    return deleted;
  }

  /**
   * Atomically evicts matching settled entries without touching pending
   * reservations. Evaluates the predicate across all entries before deleting
   * any entry so a throwing predicate never leaves partial deletions behind.
   */
  public deleteSettledWhere(
    predicate: (key: string, result: TResult) => boolean,
  ): number {
    const matched: Array<readonly [string, SettledEntry<TResult>]> = [];
    for (const [key, entry] of [...this.settled.entries()]) {
      if (this.settled.get(key) !== entry) continue;
      if (predicate(key, entry.result)) {
        matched.push([key, entry]);
      }
    }
    let removed = 0;
    for (const [key, entry] of matched) {
      if (this.settled.get(key) === entry) {
        this.settled.delete(key);
        removed += 1;
      }
    }
    if (removed > 0 || this.pinScanDepth > 0) {
      this.pinScanEpoch += 1;
    }
    return removed;
  }

  /**
   * Evicts oldest unpinned settled entries past `maxSettled`; pending
   * reservations and pinned live entries are never evicted.
   */
  public pruneSettled(): number {
    return this.pruneSettledWithPinCounts().evicted;
  }

  private lookupExisting(
    key: string,
    fingerprint: string,
  ): ExistingLookupResult<TResult> {
    const existingPending = this.pending.get(key);
    if (existingPending) {
      if (existingPending.fingerprint !== fingerprint) {
        throw this.conflictError(key);
      }
      return { found: true, value: existingPending.promise };
    }

    const existingSettled = this.settled.get(key);
    if (existingSettled) {
      if (existingSettled.fingerprint !== fingerprint) {
        throw this.conflictError(key);
      }
      return { found: true, value: existingSettled.result };
    }

    return { found: false };
  }

  private pruneSettledWithPinCounts(): {
    readonly evicted: number;
    readonly pinnedCount: number;
  } {
    if (this.pinScanDepth > 0) {
      // Fail closed on reentrant cache calls inside `isPinned`: invalidate the
      // outer scan, avoid nested pruning, and treat all settled entries as pinned.
      this.pinScanEpoch += 1;
      return { evicted: 0, pinnedCount: this.settled.size };
    }

    const startEpoch = this.pinScanEpoch;
    const pinnedEntries: Array<readonly [string, SettledEntry<TResult>]> = [];
    const unpinnedEntries: Array<readonly [string, SettledEntry<TResult>]> = [];
    this.pinScanDepth += 1;
    try {
      for (const [key, entry] of [...this.settled.entries()]) {
        if (this.settled.get(key) !== entry) continue;
        if (this.isEntryPinned(key, entry.result)) {
          pinnedEntries.push([key, entry]);
        } else {
          unpinnedEntries.push([key, entry]);
        }
      }
    } finally {
      this.pinScanDepth -= 1;
    }

    // If any reentrant cache operation ran during `isPinned`, fail closed:
    // do not evict or admit based on a potentially invalidated classification.
    if (this.pinScanEpoch !== startEpoch) {
      return { evicted: 0, pinnedCount: this.settled.size };
    }

    const liveUnpinned = unpinnedEntries.filter(
      ([key, entry]) => this.settled.get(key) === entry,
    );
    const excess = liveUnpinned.length - this.maxSettled;
    let evicted = 0;
    if (excess > 0) {
      for (let i = 0; i < excess; i += 1) {
        const candidate = liveUnpinned[i];
        if (candidate !== undefined) {
          const [key, entry] = candidate;
          if (this.settled.get(key) === entry) {
            this.settled.delete(key);
            evicted += 1;
          }
        }
      }
    }

    let pinnedCount = 0;
    for (const [key, entry] of pinnedEntries) {
      if (this.settled.get(key) === entry) {
        pinnedCount += 1;
      }
    }
    return { evicted, pinnedCount };
  }

  private isEntryPinned(key: string, result: TResult): boolean {
    if (!this.options.isPinned) return false;
    try {
      return this.options.isPinned(key, result);
    } catch {
      // Fail closed: keep entry if pin check throws; hard cap bounds growth.
      return true;
    }
  }

  private conflictError(key: string): Error {
    return (
      this.options.createConflictError?.(key) ??
      new IdempotencyKeyConflictError(key)
    );
  }

  private capacityError(): Error {
    return (
      this.options.createPendingCapacityError?.(this.maxPending) ??
      new IdempotencyPendingCapacityError(this.maxPending)
    );
  }

  private retentionCapacityError(): Error {
    return (
      this.options.createRetentionCapacityError?.(this.maxPinned) ??
      new IdempotencyRetentionCapacityError(this.maxPinned)
    );
  }
}
