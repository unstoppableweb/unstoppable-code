/**
 * CAN-9909 B2a: a delegation broker actor's lifetime owner and
 * generation-store policy, lifted unchanged from Electron main's actor
 * (`apps/desktop-app/src/main/agents/delegation/service.ts`), which imports
 * them from here, so the core-daemon's broker actor host (B2b) shares them.
 */
import {
  DELEGATION_STORAGE_RECORD_LIMIT,
  MAX_MANAGED_DELEGATION_LIFETIME_LIMIT,
  managedDelegationEffectiveLifetimeLimit,
  normalizeManagedDelegationLifetimeLimit,
} from '@canopy/protocol/delegation/discovery';
import type {
  AgentDelegationBrokerOptions,
  DelegationLifetimePolicy,
  GenerationStoreDecision,
} from '../../chat/delegation/broker';
import {
  readDelegationLifetimeBaseline,
  writeDelegationLifetimeBaseline,
} from '../../chat/delegation/lifetime-baseline';
import type { FileDelegationStorage } from '../../chat/delegation/storage';

export type ManagedDelegationLifetimeLimitResult =
  | {
      readonly ok: true;
      readonly baseline: number;
      readonly effectiveLimit: number;
      readonly retained: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'at_cap' | 'no_increase' | 'unavailable';
    };

/** Host policy construction. The shipped singleton never overrides the measured cap. */
export class ManagedDelegationLifetimeService {
  private setting: unknown;
  readonly cap: number;
  constructor(options: { readonly measuredCap?: number } = {}) {
    const cap = options.measuredCap ?? MAX_MANAGED_DELEGATION_LIFETIME_LIMIT;
    if (!Number.isSafeInteger(cap) || cap < 1)
      throw new Error('Invalid delegation lifetime cap');
    this.cap = Math.min(cap, DELEGATION_STORAGE_RECORD_LIMIT);
  }

  update(value: unknown): void {
    this.setting = this.normalize(value);
  }

  normalize(value: unknown): number {
    return normalizeManagedDelegationLifetimeLimit(value, this.cap);
  }

  createOwner(options: {
    readonly storage: FileDelegationStorage;
    readonly retained: () => number;
    readonly active: () => boolean;
    readonly initialSetting?: number;
  }): ManagedDelegationLifetimeOwner {
    return new ManagedDelegationLifetimeOwner(
      options.storage,
      options.retained,
      options.active,
      () => this.normalize(this.setting ?? options.initialSetting),
      this.cap,
    );
  }
}

export class ManagedDelegationLifetimeOwner {
  private baseline = 0;
  private unavailable: 'unreadable' | 'uncertain' | undefined;
  private queue: Promise<void> = Promise.resolve();
  private retired = false;
  constructor(
    private readonly storage: FileDelegationStorage,
    private readonly retained: () => number,
    private readonly active: () => boolean,
    private readonly setting: () => number,
    private readonly cap: number,
  ) {}

  async initialize(): Promise<void> {
    try {
      this.baseline = await readDelegationLifetimeBaseline(this.storage);
      this.unavailable = undefined;
    } catch {
      this.unavailable = 'unreadable';
    }
  }

  /** core-daemon reported an uncertain baseline write; fence until re-read. */
  markUncertain(): void {
    this.unavailable = 'uncertain';
  }

  policy(): DelegationLifetimePolicy {
    if (this.unavailable)
      return { kind: 'unavailable', reason: this.unavailable };
    const limit = managedDelegationEffectiveLifetimeLimit(
      this.baseline,
      this.setting(),
      this.cap,
    );
    const next = managedDelegationEffectiveLifetimeLimit(
      this.retained(),
      this.setting(),
      this.cap,
    );
    return {
      kind: 'available',
      limit,
      extension:
        limit >= this.cap ? 'at_cap' : next > limit ? 'possible' : 'none',
    };
  }

  close(): Promise<void> {
    this.retired = true;
    return this.queue;
  }

  extendLifetimeLimit(): Promise<ManagedDelegationLifetimeLimitResult> {
    const result = this.queue.then(() => this.extendCommittedBaseline());
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async extendCommittedBaseline(): Promise<ManagedDelegationLifetimeLimitResult> {
    if (this.retired || !this.active() || this.unavailable)
      return { ok: false, reason: 'unavailable' };
    // Confirm inside the single owner queue before counting or checking eligibility.
    await this.initialize();
    if (this.retired || !this.active() || this.unavailable)
      return { ok: false, reason: 'unavailable' };
    const policy = this.policy();
    if (policy.kind !== 'available')
      return { ok: false, reason: 'unavailable' };
    if (policy.extension === 'at_cap') return { ok: false, reason: 'at_cap' };
    if (policy.extension === 'none')
      return { ok: false, reason: 'no_increase' };
    const retained = this.retained();
    const extended = (): ManagedDelegationLifetimeLimitResult => {
      this.baseline = retained;
      this.unavailable = undefined;
      return {
        ok: true,
        baseline: retained,
        effectiveLimit: managedDelegationEffectiveLifetimeLimit(
          retained,
          this.setting(),
          this.cap,
        ),
        retained,
      };
    };
    const outcome = await writeDelegationLifetimeBaseline(
      this.storage,
      retained,
    );
    if (outcome.outcome === 'written') return extended();
    if (outcome.outcome === 'not_written')
      return { ok: false, reason: 'unavailable' };
    this.unavailable = 'uncertain';
    let confirmed: number | undefined;
    try {
      confirmed = await readDelegationLifetimeBaseline(this.storage);
    } catch {
      // Admission stays fenced until a confirmed actor is constructed afresh.
    }
    // The re-read decides: the new value confirms the write, the old restores it.
    if (confirmed === retained) return extended();
    if (confirmed === this.baseline) this.unavailable = undefined;
    return { ok: false, reason: 'unavailable' };
  }
}

/** A scope's chat-storage format, as `ChatStateV2Repository.generationStoreReadiness` reports it. */
export interface DelegationGenerationStoreReadiness {
  readonly formatVersion: 1 | 2 | 3 | 4;
  readonly enableFormat4: boolean;
  readonly promotes: boolean;
}

/**
 * Where a record's generations are stored: a v3 record always streams; any
 * other streams once its scope is on format 4, stays legacy while format 4
 * is off or its scope will not promote, and is refused while a promotion is
 * due or the readiness read fails.
 */
export function createDelegationGenerationStore(
  readiness: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<DelegationGenerationStoreReadiness>,
): NonNullable<AgentDelegationBrokerOptions['generationStore']> {
  return async ({ record }): Promise<GenerationStoreDecision> => {
    if (record.version === 3) return 'stream';
    try {
      const current = await readiness({
        projectId: record.parent.projectId,
        worktreeId: record.parent.worktreeId,
      });
      if (!current.enableFormat4) return 'legacy';
      if (current.formatVersion === 4) return 'stream';
      if (!current.promotes) return 'legacy';
      return {
        kind: 'refused',
        message: 'Delegation storage is not ready. Try again.',
      };
    } catch {
      return {
        kind: 'refused',
        message: 'Delegation storage is unavailable. Try again.',
      };
    }
  };
}
