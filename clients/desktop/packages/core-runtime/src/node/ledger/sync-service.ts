import type {
  LedgerOutboxEventRecord,
  LedgerScopeSyncRecord,
  LedgerSyncRepairReason,
} from './store';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  LEDGER_SYNC_GLOBAL_SCHEMA_VERSION,
  LEDGER_SYNC_LIMITS,
  LEDGER_SYNC_SCHEMA_VERSION,
  LedgerEntryRevisionPayloadV2Schema,
  isLedgerSyncOperationsVersion,
  ledgerEntryRevisionNeedsV2,
  ledgerSyncPushVersion,
  type LedgerSyncPushVersion,
  type LedgerRequestedAudience,
  type LedgerScopeAudience,
  type LedgerScopeRegisterRequest,
  type LedgerSyncEvent,
  type LedgerTaskScopeKind,
  type LedgerWriterSession,
} from '@canopy/protocol/ledger-sync';
import type { LedgerSyncStoreClient } from './ledger-store-client';
import { LedgerStorageHostError } from './storage-host';
import type { LedgerMirrorClient, LedgerSyncFailure } from './mirror-contracts';
import {
  desiredLedgerAudience,
  isLedgerAudienceApplied,
  isLedgerScopeOfAccount,
  ledgerAccountHold,
  ledgerSyncPolicyKey,
  resolveLedgerSyncDisposition,
  type LedgerSyncAccount,
  type LedgerSyncDisposition,
  type LedgerSyncHold,
  type LedgerSyncScope,
  type LedgerWorkspaceOwner,
} from './sync-policy';

const PUSH_ENVELOPE_BYTES = 64 * 1024;
const PUSH_PAYLOAD_BYTES =
  LEDGER_SYNC_LIMITS.pushRequestMaxBytes - PUSH_ENVELOPE_BYTES;

export const LEDGER_SYNC_RETRY_INITIAL_MS = 1_000;
export const LEDGER_SYNC_RETRY_MAX_MS = 60_000;
const RETRY_AFTER_MAX_MS = 10 * 60_000;
export const LEDGER_SYNC_STARTUP_DELAY_MS = 15_000;
export const LEDGER_SYNC_LOCAL_CHANGE_DELAY_MS = 2_000;
export const LEDGER_SYNC_POLICY_CHANGE_DELAY_MS = 250;
export const LEDGER_SYNC_PERIODIC_CHECK_MS = 30 * 60_000;
export const LEDGER_SYNC_DRAIN_TIMEOUT_MS = 10_000;

export interface LedgerSyncTiming {
  readonly startupDelayMs: number;
  readonly localChangeDelayMs: number;
  readonly policyChangeDelayMs: number;
  readonly retryInitialMs: number;
  readonly retryMaxMs: number;
  readonly periodicCheckMs: number;
  readonly drainTimeoutMs: number;
}

export const LEDGER_SYNC_TIMING: LedgerSyncTiming = {
  startupDelayMs: LEDGER_SYNC_STARTUP_DELAY_MS,
  localChangeDelayMs: LEDGER_SYNC_LOCAL_CHANGE_DELAY_MS,
  policyChangeDelayMs: LEDGER_SYNC_POLICY_CHANGE_DELAY_MS,
  retryInitialMs: LEDGER_SYNC_RETRY_INITIAL_MS,
  retryMaxMs: LEDGER_SYNC_RETRY_MAX_MS,
  periodicCheckMs: LEDGER_SYNC_PERIODIC_CHECK_MS,
  drainTimeoutMs: LEDGER_SYNC_DRAIN_TIMEOUT_MS,
};
const STOP_WAIT_MS = 2_000;
const SCOPE_TURNS_MAX = 3;

const SCOPE_KIND: {
  readonly [
    Kind in Exclude<LedgerContainer['kind'], 'global'>
  ]: LedgerTaskScopeKind;
} = {
  code_worktree: 'code_worktree',
  cowork_entry: 'cowork_entry',
  advisor_entry: 'advisor_entry',
};

const PRIVATE_AUDIENCE: LedgerScopeAudience = { kind: 'private' };

export type LedgerSyncTrigger = 'local_change' | 'policy' | 'account';

export interface LedgerSyncDiagnostic {
  readonly code:
    | 'repair'
    | 'paused'
    | 'drain_timeout'
    | 'drain_incomplete'
    | 'rebind_failed'
    | 'global_waiting'
    | 'unexpected';
  readonly detail: string;
}

export type LedgerDrainOutcome =
  | 'drained'
  | 'held'
  | 'incomplete'
  | 'timed_out';

export interface LedgerSyncTimer {
  cancel(): void;
}

function setUnrefTimer(run: () => void, delayMs: number): LedgerSyncTimer {
  const handle = setTimeout(run, delayMs);
  if (typeof handle === 'object' && 'unref' in handle) handle.unref();
  return {
    cancel: (): void => {
      clearTimeout(handle);
    },
  };
}

export interface LedgerSyncServiceOptions {
  readonly store: () => LedgerSyncStoreClient;
  readonly mirror: LedgerMirrorClient;
  readonly isEnabled: () => boolean;
  readonly databaseExists: () => Promise<boolean>;
  readonly readAccount: () => Promise<LedgerSyncAccount | null>;
  readonly readSession: () => Promise<LedgerWriterSession | null>;
  readonly readWorkspaceOwner: (
    container: LedgerContainer,
  ) => Promise<LedgerWorkspaceOwner>;
  readonly supportsGlobalScopes?: (options: {
    readonly live: boolean;
  }) => Promise<boolean>;
  readonly onScopeSyncChanged: (
    container: LedgerContainer,
    ledgerId: string,
  ) => void;
  readonly onProhibited: () => void;
  readonly recordDiagnostic: (diagnostic: LedgerSyncDiagnostic) => void;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly setTimer?: (run: () => void, delayMs: number) => LedgerSyncTimer;
}

type ScopeOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'repair' }
  | { readonly kind: 'held' }
  | { readonly kind: 'stop'; readonly failure: LedgerSyncFailure }
  | { readonly kind: 'again' }
  | { readonly kind: 'superseded' };

const DONE: ScopeOutcome = { kind: 'done' };
const AGAIN: ScopeOutcome = { kind: 'again' };
const HELD: ScopeOutcome = { kind: 'held' };
const SUPERSEDED: ScopeOutcome = { kind: 'superseded' };

type PassEnd = Extract<ScopeOutcome, { readonly kind: 'stop' | 'superseded' }>;

function stop(failure: LedgerSyncFailure): ScopeOutcome {
  return { kind: 'stop', failure };
}

interface PassTurn {
  readonly account: LedgerSyncAccount;
  readonly session: LedgerWriterSession;
  readonly owners: Map<string, Promise<LedgerWorkspaceOwner>>;
  globalSupported: boolean;
  readonly generation: number;
}

interface MirrorAudience {
  readonly audience: LedgerScopeAudience | null;
  readonly confirmedAt: string | null;
}

const NO_MIRROR_AUDIENCE: MirrorAudience = {
  audience: null,
  confirmedAt: null,
};

function sequenceOf(text: string): bigint {
  return BigInt(text);
}

function isGoneScopeError(error: unknown): boolean {
  return (
    error instanceof LedgerStorageHostError &&
    (error.reason === 'NOT_FOUND' || error.reason === 'SCOPE_RETIRED')
  );
}

function hasUnsent(record: LedgerScopeSyncRecord): boolean {
  return (
    sequenceOf(record.scope.sequence) > sequenceOf(record.acknowledgedSequence)
  );
}

function toWireEvent(event: LedgerOutboxEventRecord): LedgerSyncEvent {
  const payload: unknown = JSON.parse(event.payloadJson);
  return {
    eventId: event.eventId,
    scopeSequence: event.scopeSequence,
    kind: event.kind,
    entryId: event.entryId,
    entryRevision: event.entryRevision,
    occurredAt: event.occurredAt,
    payloadHash: event.payloadHash,
    payload:
      typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? { ...payload }
        : {},
  };
}

function pushVersionFor(
  events: readonly LedgerOutboxEventRecord[],
  global: boolean,
): LedgerSyncPushVersion {
  const carriesOperations = events.some((event): boolean => {
    if (event.kind !== 'entry_revision') return false;
    let payload: unknown;
    try {
      payload = JSON.parse(event.payloadJson);
    } catch {
      return false;
    }
    const parsed = LedgerEntryRevisionPayloadV2Schema.safeParse(payload);
    return parsed.success && ledgerEntryRevisionNeedsV2(parsed.data);
  });
  return ledgerSyncPushVersion(global, carriesOperations);
}

function ownerKey(
  container: Exclude<LedgerContainer, { kind: 'global' }>,
): string {
  return container.kind === 'advisor_entry'
    ? container.appWorkspaceId
    : container.workspaceId;
}

function taskAudience(
  audience: LedgerRequestedAudience,
): Extract<LedgerRequestedAudience, { kind: 'private' | 'organization' }> {
  return audience.kind === 'organization_global'
    ? { kind: 'private' }
    : audience;
}

function globalAudience(
  audience: LedgerRequestedAudience,
): Extract<
  LedgerRequestedAudience,
  { kind: 'private' | 'organization_global' }
> {
  return audience.kind === 'organization' ? { kind: 'private' } : audience;
}

function isOrganizationAudience(audience: {
  readonly kind: LedgerScopeAudience['kind'];
}): boolean {
  return (
    audience.kind === 'organization' || audience.kind === 'organization_global'
  );
}

function isGlobalRecord(record: LedgerScopeSyncRecord): boolean {
  return record.scope.scope.container.kind === 'global';
}

function isGlobalRefusal(failure: LedgerSyncFailure): boolean {
  return failure.kind === 'repair' && failure.reason === 'invalid_request';
}

export class LedgerSyncService {
  private readonly options: LedgerSyncServiceOptions;
  private readonly epochs = new Map<string, string>();
  private readonly mirrored = new Map<string, MirrorAudience>();
  private readonly refusedAudiences = new Map<string, number>();
  private readonly unregistrable = new Set<string>();
  private readonly repairTried = new Set<string>();
  private readonly scopeRetryNotBefore = new Map<string, number>();
  private readonly scopeRetryAttempts = new Map<string, number>();
  private passStartedAt = 0;
  private prohibited: { readonly accountId: string; readonly until: number } = {
    accountId: '',
    until: 0,
  };
  private timer: LedgerSyncTimer | null = null;
  private timerDueAt = Number.POSITIVE_INFINITY;
  private running: Promise<void> = Promise.resolve();
  private active = false;
  private rerun = false;
  private stopped = true;
  private fullPassDue = true;
  private lastFullPassAt = Number.NEGATIVE_INFINITY;
  private abort = new AbortController();
  private generation = 0;
  private pausedUntil = 0;
  private retryAttempts = 0;
  private retryNotBefore = 0;
  private startupNotBefore = 0;
  private stalledDrains = 0;
  private globalSupport: {
    readonly supported: boolean;
    readonly until: number;
  } | null = null;
  private globalLiveCheckDue = false;

  private readonly timing = LEDGER_SYNC_TIMING;

  constructor(options: LedgerSyncServiceOptions) {
    this.options = options;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.abort = new AbortController();
    this.fullPassDue = true;
    this.startupNotBefore = this.now() + this.timing.startupDelayMs;
    this.schedule(this.timing.startupDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelTimer();
    this.abort.abort();
    const wait = this.after<'waited'>(STOP_WAIT_MS, 'waited');
    await Promise.race([this.whenIdle(), wait.settled]);
    wait.timer.cancel();
  }

  requestSync(trigger: LedgerSyncTrigger): void {
    if (trigger !== 'local_change') {
      this.generation += 1;
      this.pausedUntil = 0;
      this.fullPassDue = true;
      this.prohibited = { accountId: '', until: 0 };
      this.refusedAudiences.clear();
      this.globalSupport = null;
    }
    if (this.stopped) return;
    this.schedule(
      trigger === 'local_change'
        ? this.timing.localChangeDelayMs
        : this.timing.policyChangeDelayMs,
    );
  }

  async holdFor(scopeAccountId: string | null): Promise<LedgerSyncHold | null> {
    const account = await this.readAccount();
    if (!isLedgerScopeOfAccount(scopeAccountId, account)) return 'local_only';
    return ledgerAccountHold(account);
  }

  async isAudienceChangePending(
    scope: LedgerSyncScope & { readonly ledgerId: string },
  ): Promise<boolean> {
    const { audience } = await this.mirrorAudienceOf(scope.ledgerId);
    if (audience === null) return false;
    const account = await this.readAccount();
    const disposition = await this.dispositionOf(scope, account, new Map());
    if (disposition.kind === 'hold' && !disposition.canNarrow) return false;
    return !isLedgerAudienceApplied(
      this.requestedAudience(scope.ledgerId, disposition),
      this.liveAudience(audience),
    );
  }

  async drainScope(
    ledgerId: string,
    timeoutMs: number = this.timing.drainTimeoutMs,
  ): Promise<LedgerDrainOutcome> {
    if (this.stalledDrains > 0) {
      this.options.recordDiagnostic({ code: 'drain_incomplete', detail: '1' });
      return 'incomplete';
    }
    const timeout = this.after<'timed_out'>(timeoutMs, 'timed_out');
    const drained = this.enqueue((): Promise<LedgerDrainOutcome> =>
      this.drain(ledgerId),
    ).catch((): LedgerDrainOutcome => 'incomplete');
    const outcome = await Promise.race([drained, timeout.settled]);
    timeout.timer.cancel();
    if (outcome === 'timed_out') {
      this.stalledDrains += 1;
      void drained.then((): void => {
        this.stalledDrains -= 1;
        this.forget(ledgerId);
      });
      this.options.recordDiagnostic({ code: 'drain_timeout', detail: '1' });
      return outcome;
    }
    this.forget(
      ledgerId,
      outcome === 'incomplete' && this.scopeRetryNotBefore.has(ledgerId),
    );
    if (outcome === 'incomplete') {
      this.options.recordDiagnostic({ code: 'drain_incomplete', detail: '1' });
    }
    return outcome;
  }

  async rebindMergedGuest(
    fromAccountId: string,
    toAccountId: string,
  ): Promise<number> {
    const { rebound } = await this.enqueue(() =>
      this.options.store().rebindAccount({ fromAccountId, toAccountId }),
    );
    this.requestSync('account');
    return rebound;
  }

  async whenIdle(): Promise<void> {
    let observed: Promise<void>;
    do {
      observed = this.running;
      await observed;
    } while (observed !== this.running);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private setTimer(run: () => void, delayMs: number): LedgerSyncTimer {
    return (this.options.setTimer ?? setUnrefTimer)(run, delayMs);
  }

  private after<Value>(
    delayMs: number,
    value: Value,
  ): { readonly settled: Promise<Value>; readonly timer: LedgerSyncTimer } {
    let timer: LedgerSyncTimer = { cancel: (): void => undefined };
    const settled = new Promise<Value>((resolve) => {
      timer = this.setTimer((): void => resolve(value), delayMs);
    });
    return { settled, timer };
  }

  private cancelTimer(): void {
    this.timer?.cancel();
    this.timer = null;
    this.timerDueAt = Number.POSITIVE_INFINITY;
  }

  private schedule(delayMs: number): void {
    const dueAt = Math.max(
      this.now() + delayMs,
      this.startupNotBefore,
      this.retryNotBefore,
      this.pausedUntil,
    );
    if (this.timer !== null && this.timerDueAt <= dueAt) return;
    this.cancelTimer();
    this.timerDueAt = dueAt;
    this.timer = this.setTimer(
      (): void => {
        this.timer = null;
        this.timerDueAt = Number.POSITIVE_INFINITY;
        void this.runPass();
      },
      Math.max(0, dueAt - this.now()),
    );
  }

  private nextPassDelay(): number {
    const now = this.now();
    let delayMs = this.timing.periodicCheckMs;
    for (const retryAt of Array.from(this.scopeRetryNotBefore.values())) {
      if (retryAt > now) delayMs = Math.min(delayMs, retryAt - now);
      else if (retryAt > this.passStartedAt) delayMs = 0;
    }
    return delayMs;
  }

  private enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
    const result = this.running.then(task);
    this.running = result.then(
      (): void => undefined,
      (): void => undefined,
    );
    return result;
  }

  private runPass(): Promise<void> {
    if (this.active) {
      this.rerun = true;
      return this.running;
    }
    this.active = true;
    return this.enqueue(async (): Promise<void> => {
      try {
        await this.pass();
      } catch {
        this.options.recordDiagnostic({ code: 'unexpected', detail: 'pass' });
        this.fullPassDue = true;
        this.backOff(undefined);
      } finally {
        this.active = false;
        if (!this.stopped) {
          const again = this.rerun;
          this.rerun = false;
          this.schedule(again ? 0 : this.nextPassDelay());
        }
      }
    });
  }

  private async readAccount(): Promise<LedgerSyncAccount | null> {
    let account: LedgerSyncAccount | null;
    try {
      account = await this.options.readAccount();
    } catch {
      return null;
    }
    return account !== null &&
      account.id === this.prohibited.accountId &&
      this.now() < this.prohibited.until
      ? { ...account, summariesProhibited: true }
      : account;
  }

  private async mirrorAudienceOf(ledgerId: string): Promise<MirrorAudience> {
    const known = this.mirrored.get(ledgerId);
    if (known !== undefined) return known;
    if (!(await this.options.databaseExists())) return NO_MIRROR_AUDIENCE;
    const record = await this.options.store().getScopeSync(ledgerId);
    if (record === null) return NO_MIRROR_AUDIENCE;
    return this.rememberMirror(record);
  }

  private rememberMirror(record: LedgerScopeSyncRecord): MirrorAudience {
    const mirror: MirrorAudience = {
      audience: record.mirrorAudience,
      confirmedAt: record.audienceConfirmedAt,
    };
    this.mirrored.set(record.scope.scope.ledgerId, mirror);
    return mirror;
  }

  private forget(ledgerId: string, preserveScopeRetry = false): void {
    this.epochs.delete(ledgerId);
    this.mirrored.delete(ledgerId);
    this.refusedAudiences.delete(ledgerId);
    this.unregistrable.delete(ledgerId);
    this.repairTried.delete(ledgerId);
    if (!preserveScopeRetry) this.clearScopeRetry(ledgerId);
  }

  private clearScopeRetry(ledgerId: string): void {
    this.scopeRetryNotBefore.delete(ledgerId);
    this.scopeRetryAttempts.delete(ledgerId);
  }

  private async dispositionOf(
    scope: LedgerSyncScope,
    account: LedgerSyncAccount | null,
    owners: Map<string, Promise<LedgerWorkspaceOwner>>,
  ): Promise<LedgerSyncDisposition> {
    let owner: LedgerWorkspaceOwner = { kind: 'unknown' };
    const { container } = scope;
    if (
      isLedgerScopeOfAccount(scope.accountId, account) &&
      account.summaries === 'organization' &&
      container.kind !== 'advisor_entry' &&
      container.kind !== 'global'
    ) {
      const key = ownerKey(container);
      let reading = owners.get(key);
      if (reading === undefined) {
        reading = this.options
          .readWorkspaceOwner(container)
          .catch((): LedgerWorkspaceOwner => ({ kind: 'unknown' }));
        owners.set(key, reading);
      }
      owner = await reading;
    }
    return resolveLedgerSyncDisposition(scope, account, owner);
  }

  private requestedAudience(
    ledgerId: string,
    disposition: LedgerSyncDisposition,
  ): LedgerRequestedAudience {
    return (this.refusedAudiences.get(ledgerId) ?? 0) > this.now()
      ? PRIVATE_AUDIENCE
      : desiredLedgerAudience(disposition);
  }

  private liveAudience(audience: LedgerScopeAudience): LedgerScopeAudience {
    return audience.kind !== 'private' &&
      Date.parse(audience.expiresAt) <= this.now()
      ? PRIVATE_AUDIENCE
      : audience;
  }

  private async isGlobalSupported(): Promise<boolean> {
    const now = this.now();
    if (this.globalSupport !== null && now < this.globalSupport.until) {
      return this.globalSupport.supported;
    }
    const check = this.options.supportsGlobalScopes;
    let supported = false;
    if (check !== undefined) {
      try {
        supported = await check({ live: this.globalLiveCheckDue });
      } catch {
        supported = false;
      }
    }
    if (supported) this.globalLiveCheckDue = false;
    this.globalSupport = {
      supported,
      until: supported ? now : now + this.timing.periodicCheckMs,
    };
    return supported;
  }

  private async globalRolledBack(): Promise<boolean> {
    this.globalSupport = null;
    this.globalLiveCheckDue = true;
    return !(await this.isGlobalSupported());
  }

  private globalRefused(turn: PassTurn, detail: string): ScopeOutcome {
    turn.globalSupported = false;
    this.globalSupport = {
      supported: false,
      until: this.now() + this.timing.periodicCheckMs,
    };
    this.globalLiveCheckDue = true;
    this.options.recordDiagnostic({ code: 'global_waiting', detail });
    return DONE;
  }

  private async pass(): Promise<void> {
    const startedAt = this.now();
    this.passStartedAt = startedAt;
    if (this.stopped || !this.options.isEnabled()) return;
    if (startedAt < this.retryNotBefore || startedAt < this.pausedUntil) {
      this.rerun = true;
      return;
    }
    if (!(await this.options.databaseExists())) return;
    const full =
      this.fullPassDue ||
      startedAt - this.lastFullPassAt >= this.timing.periodicCheckMs;
    this.fullPassDue = false;
    const generation = this.generation;
    const account = await this.readAccount();
    const session = await this.options.readSession();
    const allRecords = await this.options.store().listSyncScopes();
    const presentLedgerIds = new Set(
      allRecords.map((record) => record.scope.scope.ledgerId),
    );
    for (const ledgerId of Array.from(this.scopeRetryNotBefore.keys())) {
      if (!presentLedgerIds.has(ledgerId)) this.forget(ledgerId);
    }
    for (const record of allRecords) {
      if (!hasUnsent(record)) {
        this.clearScopeRetry(record.scope.scope.ledgerId);
      }
    }
    const records = allRecords.filter(
      (record) => record.scope.lifecycleState !== 'retirement_pending',
    );
    for (const record of records) this.rememberMirror(record);
    if (account === null || session === null) return;
    const turn: PassTurn = {
      account,
      session,
      owners: new Map(),
      generation,
      globalSupported: records.some(
        (record) =>
          isGlobalRecord(record) &&
          isLedgerScopeOfAccount(record.scope.accountId, account),
      )
        ? await this.isGlobalSupported()
        : false,
    };
    const ended = await this.syncScopes(records, turn, full);
    if (ended === null) {
      this.retryAttempts = 0;
      if (full) this.lastFullPassAt = startedAt;
      return;
    }
    if (ended.kind === 'superseded') {
      this.startOver();
      return;
    }
    this.fullPassDue = this.fullPassDue || full;
    this.stopFor(ended.failure, generation);
  }

  private startOver(): void {
    this.fullPassDue = true;
    if (!this.stopped) this.schedule(this.timing.policyChangeDelayMs);
  }

  private async syncScopes(
    records: readonly LedgerScopeSyncRecord[],
    turn: PassTurn,
    full: boolean,
  ): Promise<PassEnd | null> {
    if (full) {
      const ended = await this.eachScope(records, (record) =>
        this.changeAudience(record, turn),
      );
      if (ended !== null) return ended;
    }
    return this.eachScope(
      full ? records : records.filter(hasUnsent),
      (record) => this.syncScope(record, turn),
    );
  }

  private async eachScope(
    records: readonly LedgerScopeSyncRecord[],
    take: (record: LedgerScopeSyncRecord) => Promise<ScopeOutcome>,
  ): Promise<PassEnd | null> {
    for (const record of records) {
      if (this.stopped) return null;
      const outcome = await this.guarded(() => take(record));
      if (outcome.kind === 'stop' || outcome.kind === 'superseded') {
        return outcome;
      }
    }
    return null;
  }

  private async isSuperseded(turn: PassTurn): Promise<boolean> {
    if (turn.generation !== this.generation) return true;
    const account = await this.readAccount();
    return (
      turn.generation !== this.generation ||
      ledgerSyncPolicyKey(account) !== ledgerSyncPolicyKey(turn.account)
    );
  }

  private async guarded(
    turn: () => Promise<ScopeOutcome>,
  ): Promise<ScopeOutcome> {
    try {
      return await turn();
    } catch (error) {
      if (isGoneScopeError(error)) return DONE;
      throw error;
    }
  }

  private stopFor(failure: LedgerSyncFailure, generation: number): void {
    switch (failure.kind) {
      case 'retry':
        this.backOff(failure.retryAfterMs);
        return;
      case 'prohibited':
        this.rerun = true;
        return;
      case 'paused':
      case 'stale_binding':
      case 'audience_forbidden':
      case 'not_registered':
      case 'repair':
        if (generation !== this.generation) {
          this.rerun = true;
          return;
        }
        this.pausedUntil = this.now() + this.timing.periodicCheckMs;
        this.options.recordDiagnostic({ code: 'paused', detail: failure.kind });
    }
  }

  private backOff(retryAfterMs: number | undefined): void {
    const exponential = Math.min(
      this.timing.retryMaxMs,
      this.timing.retryInitialMs * 2 ** this.retryAttempts,
    );
    const jittered =
      exponential * (0.5 + 0.5 * (this.options.random ?? Math.random)());
    const delay =
      retryAfterMs === undefined
        ? jittered
        : Math.min(RETRY_AFTER_MAX_MS, Math.max(retryAfterMs, jittered));
    this.retryAttempts += 1;
    this.retryNotBefore = this.now() + delay;
    this.rerun = true;
  }

  private async planFor(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
  ): Promise<{
    readonly disposition: LedgerSyncDisposition;
    readonly audience: LedgerRequestedAudience;
    readonly mirror: MirrorAudience;
    readonly applied: boolean;
  }> {
    const { ledgerId, container } = record.scope.scope;
    const disposition = await this.dispositionOf(
      { accountId: record.scope.accountId, container },
      turn.account,
      turn.owners,
    );
    const audience = this.requestedAudience(ledgerId, disposition);
    const mirror = this.mirrored.get(ledgerId) ?? this.rememberMirror(record);
    return {
      disposition,
      audience,
      mirror,
      applied: isLedgerAudienceApplied(audience, mirror.audience),
    };
  }

  private async changeAudience(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
  ): Promise<ScopeOutcome> {
    const { ledgerId } = record.scope.scope;
    if (this.unregistrable.has(ledgerId)) return DONE;
    if (isGlobalRecord(record) && !turn.globalSupported) return DONE;
    const plan = await this.planFor(record, turn);
    if (plan.mirror.audience === null || plan.applied) return DONE;
    if (plan.disposition.kind === 'hold') {
      if (
        !plan.disposition.canNarrow ||
        !isOrganizationAudience(plan.mirror.audience)
      ) {
        return DONE;
      }
      return this.register(record, turn, plan.audience, { narrowing: true });
    }
    const outcome = await this.register(record, turn, plan.audience, {
      narrowing: false,
    });
    return outcome.kind === 'again'
      ? this.register(record, turn, PRIVATE_AUDIENCE, { narrowing: false })
      : outcome;
  }

  private async syncScope(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
  ): Promise<ScopeOutcome> {
    let current = record;
    for (let taken = 0; taken < SCOPE_TURNS_MAX; taken += 1) {
      const outcome = await this.syncScopeOnce(current, turn);
      if (outcome.kind !== 'again') return outcome;
      const fresh = await this.options
        .store()
        .getScopeSync(record.scope.scope.ledgerId);
      if (fresh === null) {
        this.forget(record.scope.scope.ledgerId);
        return DONE;
      }
      current = fresh;
    }
    return stop({ kind: 'retry' });
  }

  private async syncScopeOnce(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
  ): Promise<ScopeOutcome> {
    const { ledgerId } = record.scope.scope;
    if (this.unregistrable.has(ledgerId)) return DONE;
    if (isGlobalRecord(record) && !turn.globalSupported) return DONE;
    const retryNotBefore = this.scopeRetryNotBefore.get(ledgerId);
    if (retryNotBefore !== undefined && this.now() < retryNotBefore) {
      return HELD;
    }
    const plan = await this.planFor(record, turn);
    if (plan.disposition.kind === 'hold') return DONE;
    const sending = this.wantsToSend(record);
    if (
      this.isRegistrationDue(plan) ||
      (sending && !this.epochs.has(ledgerId))
    ) {
      const registered = await this.register(record, turn, plan.audience, {
        narrowing: false,
      });
      if (registered.kind !== 'done') return registered;
    }
    const writerEpoch = this.epochs.get(ledgerId);
    if (!sending || writerEpoch === undefined) return DONE;
    const pushed = await this.pushOutbox(record, turn, writerEpoch);
    if (pushed.kind === 'done' && record.repairReason !== null) {
      await this.repaired(record);
    }
    return pushed;
  }

  private wantsToSend(record: LedgerScopeSyncRecord): boolean {
    return record.repairReason === null
      ? hasUnsent(record)
      : !this.repairTried.has(record.scope.scope.ledgerId);
  }

  private isRegistrationDue(plan: {
    readonly audience: LedgerRequestedAudience;
    readonly mirror: MirrorAudience;
    readonly applied: boolean;
  }): boolean {
    return (
      !plan.applied ||
      (isOrganizationAudience(plan.audience) &&
        this.isLeaseDue(plan.mirror.confirmedAt))
    );
  }

  private isLeaseDue(confirmedAt: string | null): boolean {
    return (
      confirmedAt === null ||
      this.now() - Date.parse(confirmedAt) >=
        LEDGER_SYNC_LIMITS.audienceReconfirmMs
    );
  }

  private async register(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
    audience: LedgerRequestedAudience,
    options: { readonly narrowing: boolean },
  ): Promise<ScopeOutcome> {
    if (await this.isSuperseded(turn)) return SUPERSEDED;
    const { ledgerId, container } = record.scope.scope;
    const writerEpoch = this.epochs.get(ledgerId);
    const common = {
      ledgerId,
      accountId: turn.account.id,
      session: turn.session,
      ...(writerEpoch === undefined ? {} : { writerEpoch }),
    };
    const request: LedgerScopeRegisterRequest =
      container.kind === 'global'
        ? {
            schemaVersion: LEDGER_SYNC_GLOBAL_SCHEMA_VERSION,
            ...common,
            scopeKind: 'global',
            globalOwner: container.owner,
            audience: globalAudience(audience),
          }
        : {
            schemaVersion: LEDGER_SYNC_SCHEMA_VERSION,
            ...common,
            scopeKind: SCOPE_KIND[container.kind],
            audience: taskAudience(audience),
          };
    const result = await this.options.mirror.register(
      request,
      this.abort.signal,
    );
    if (!result.ok) {
      if (
        isGlobalRecord(record) &&
        isGlobalRefusal(result.failure) &&
        (await this.globalRolledBack())
      ) {
        return this.globalRefused(turn, 'register');
      }
      return this.registrationRefused(record, result.failure, {
        ...options,
        audience,
        accountId: turn.account.id,
      });
    }
    this.epochs.set(ledgerId, result.value.writerEpoch);
    await this.rememberAudience(record, result.value.audience);
    const mirrorHolds = sequenceOf(result.value.acknowledgedSequence);
    if (mirrorHolds > sequenceOf(record.scope.sequence)) {
      return this.needsRepair(record, 'mirror_ahead');
    }
    if (mirrorHolds < sequenceOf(record.acknowledgedSequence)) {
      return this.needsRepair(record, 'sequence_gap');
    }
    return DONE;
  }

  private async registrationRefused(
    record: LedgerScopeSyncRecord,
    failure: LedgerSyncFailure,
    request: {
      readonly narrowing: boolean;
      readonly audience: LedgerRequestedAudience;
      readonly accountId: string;
    },
  ): Promise<ScopeOutcome> {
    const { ledgerId } = record.scope.scope;
    switch (failure.kind) {
      case 'audience_forbidden':
        await this.rememberAudience(record, PRIVATE_AUDIENCE);
        if (request.audience.kind === 'private') return stop(failure);
        this.refusedAudiences.set(
          ledgerId,
          this.now() + this.timing.periodicCheckMs,
        );
        return AGAIN;
      case 'prohibited':
        await this.rememberAudience(record, PRIVATE_AUDIENCE);
        if (request.narrowing) return DONE;
        this.holdProhibited(request.accountId);
        return stop(failure);
      case 'local_invalid_request':
        this.unregistrable.add(ledgerId);
        return this.needsRepair(record, 'invalid_request');
      case 'not_registered':
        this.unregistrable.add(ledgerId);
        return this.needsRepair(record, 'invalid_request');
      case 'repair':
        this.unregistrable.add(ledgerId);
        return this.needsRepair(record, failure.reason);
      case 'stale_binding':
      case 'retry':
      case 'paused':
        return stop(failure);
    }
  }

  private holdProhibited(accountId: string): void {
    const known =
      this.prohibited.accountId === accountId &&
      this.now() < this.prohibited.until;
    this.prohibited = {
      accountId,
      until: this.now() + this.timing.periodicCheckMs,
    };
    this.fullPassDue = true;
    if (!known) this.options.onProhibited();
  }

  private async rememberAudience(
    record: LedgerScopeSyncRecord,
    audience: LedgerScopeAudience,
  ): Promise<void> {
    const { ledgerId, container } = record.scope.scope;
    const before = this.mirrored.get(ledgerId)?.audience ?? null;
    const updated = await this.options
      .store()
      .recordMirrorAudience({ ledgerId, audience });
    this.rememberMirror(updated);
    if (
      before === null ||
      before.kind !== audience.kind ||
      (before.kind === 'organization' &&
        audience.kind === 'organization' &&
        before.trackedWorkspaceId !== audience.trackedWorkspaceId) ||
      (before.kind === 'organization_global' &&
        audience.kind === 'organization_global' &&
        before.organizationId !== audience.organizationId)
    ) {
      this.options.onScopeSyncChanged(container, ledgerId);
    }
  }

  private async needsRepair(
    record: LedgerScopeSyncRecord,
    reason: LedgerSyncRepairReason,
  ): Promise<ScopeOutcome> {
    const { ledgerId, container } = record.scope.scope;
    this.repairTried.add(ledgerId);
    await this.options.store().setScopeRepair({ ledgerId, reason });
    this.options.recordDiagnostic({ code: 'repair', detail: reason });
    this.options.onScopeSyncChanged(container, ledgerId);
    return { kind: 'repair' };
  }

  private async repaired(record: LedgerScopeSyncRecord): Promise<void> {
    const { ledgerId, container } = record.scope.scope;
    await this.options.store().setScopeRepair({ ledgerId, reason: null });
    this.options.onScopeSyncChanged(container, ledgerId);
  }

  private async pushOutbox(
    record: LedgerScopeSyncRecord,
    turn: PassTurn,
    writerEpoch: string,
  ): Promise<ScopeOutcome> {
    const { ledgerId, container } = record.scope.scope;
    let acknowledged = record.acknowledgedSequence;
    for (;;) {
      if (this.stopped) return stop({ kind: 'retry' });
      const events = await this.options.store().readOutbox({
        ledgerId,
        afterSequence: acknowledged,
        limit: LEDGER_SYNC_LIMITS.pushEventsMax,
        maxPayloadBytes: PUSH_PAYLOAD_BYTES,
      });
      const last = events[events.length - 1];
      if (last === undefined) return DONE;
      if (await this.isSuperseded(turn)) return SUPERSEDED;
      const request = {
        schemaVersion: pushVersionFor(events, container.kind === 'global'),
        ledgerId,
        accountId: turn.account.id,
        writerEpoch,
        acknowledgedSequence: acknowledged,
        events: events.map(toWireEvent),
      };
      const result = await this.options.mirror.push(request, this.abort.signal);
      if (!result.ok) {
        if (
          isGlobalRecord(record) &&
          isGlobalRefusal(result.failure) &&
          (await this.globalRolledBack())
        ) {
          return this.globalRefused(turn, 'push');
        }
        return this.pushRefused(
          record,
          result.failure,
          turn.account.id,
          request.schemaVersion,
        );
      }
      this.clearScopeRetry(ledgerId);
      const sent = sequenceOf(last.scopeSequence);
      const held = sequenceOf(result.value.acknowledgedSequence);
      const upTo = held < sent ? held : sent;
      if (upTo <= sequenceOf(acknowledged)) return stop({ kind: 'retry' });
      acknowledged = upTo.toString();
      await this.options
        .store()
        .acknowledgeOutbox({ ledgerId, sequence: acknowledged });
      this.options.onScopeSyncChanged(container, ledgerId);
    }
  }

  private async pushRefused(
    record: LedgerScopeSyncRecord,
    failure: LedgerSyncFailure,
    accountId: string,
    requestVersion: LedgerSyncPushVersion,
  ): Promise<ScopeOutcome> {
    const { ledgerId } = record.scope.scope;
    switch (failure.kind) {
      case 'not_registered':
        this.epochs.delete(ledgerId);
        return AGAIN;
      case 'local_invalid_request':
        return this.needsRepair(record, 'invalid_request');
      case 'repair':
        if (
          isLedgerSyncOperationsVersion(requestVersion) &&
          failure.reason === 'invalid_request'
        ) {
          return this.deferOperationsScope(ledgerId);
        }
        if (failure.reason === 'stale_writer') this.unregistrable.add(ledgerId);
        return this.needsRepair(record, failure.reason);
      case 'prohibited':
        await this.rememberAudience(record, PRIVATE_AUDIENCE);
        this.holdProhibited(accountId);
        return stop(failure);
      case 'audience_forbidden':
      case 'stale_binding':
      case 'retry':
      case 'paused':
        return stop(failure);
    }
  }

  private deferOperationsScope(ledgerId: string): ScopeOutcome {
    const attempts = this.scopeRetryAttempts.get(ledgerId) ?? 0;
    const exponential = Math.min(
      this.timing.retryMaxMs,
      this.timing.retryInitialMs * 2 ** attempts,
    );
    const jittered =
      exponential * (0.5 + 0.5 * (this.options.random ?? Math.random)());
    this.scopeRetryAttempts.set(ledgerId, attempts + 1);
    this.scopeRetryNotBefore.set(ledgerId, this.now() + jittered);
    this.options.recordDiagnostic({
      code: 'paused',
      detail: 'mirror_requires_sync_v2',
    });
    return HELD;
  }

  private async drain(ledgerId: string): Promise<LedgerDrainOutcome> {
    const outcome = await this.drainOnce(ledgerId);
    if (outcome !== 'superseded') return outcome;
    this.startOver();
    const retried = await this.drainOnce(ledgerId);
    return retried === 'superseded' ? 'incomplete' : retried;
  }

  private async drainOnce(
    ledgerId: string,
  ): Promise<LedgerDrainOutcome | 'superseded'> {
    if (!this.options.isEnabled()) return 'held';
    const record = await this.options.store().getScopeSync(ledgerId);
    if (record === null) {
      this.forget(ledgerId);
      return 'drained';
    }
    if (!hasUnsent(record)) {
      this.clearScopeRetry(ledgerId);
      return 'drained';
    }
    const generation = this.generation;
    const account = await this.readAccount();
    const scope: LedgerSyncScope = {
      accountId: record.scope.accountId,
      container: record.scope.scope.container,
    };
    const owners = new Map<string, Promise<LedgerWorkspaceOwner>>();
    const disposition = await this.dispositionOf(scope, account, owners);
    if (account === null || disposition.kind === 'hold') return 'held';
    const session = await this.options.readSession();
    const now = this.now();
    const scopeRetryNotBefore = this.scopeRetryNotBefore.get(ledgerId);
    if (scopeRetryNotBefore !== undefined && now < scopeRetryNotBefore) {
      return 'incomplete';
    }
    if (
      session === null ||
      record.repairReason !== null ||
      now < this.retryNotBefore ||
      now < this.pausedUntil
    ) {
      return 'incomplete';
    }
    this.rememberMirror(record);
    const outcome = await this.syncScope(record, {
      account,
      session,
      owners,
      generation,
      globalSupported: false,
    });
    if (outcome.kind === 'superseded') return 'superseded';
    if (outcome.kind === 'stop') this.drainStopped(outcome.failure, generation);
    const after = await this.options.store().getScopeSync(ledgerId);
    if (after === null) {
      this.forget(ledgerId);
      return 'drained';
    }
    if (!hasUnsent(after)) {
      this.clearScopeRetry(ledgerId);
      return 'drained';
    }
    return 'incomplete';
  }

  private drainStopped(failure: LedgerSyncFailure, generation: number): void {
    this.stopFor(failure, generation);
    if (this.active) return;
    this.rerun = false;
    if (!this.stopped) this.schedule(0);
  }
}
