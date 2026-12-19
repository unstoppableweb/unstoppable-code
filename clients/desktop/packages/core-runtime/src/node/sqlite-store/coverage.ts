import { types } from 'node:util';
import type { SqliteStoreErrorReason } from './errors';
import {
  COMMITTED_NOT_SYNCED,
  isSqliteStoreCoverageWindow,
  type SqliteStoreCoverageWindow,
  type SqliteStoreDurabilityCounts,
  type SqliteStoreShutdownReport,
} from './worker-contract';

type LiveState =
  | 'pending'
  | 'committed'
  | 'supersededUnsynced'
  | 'crossed'
  | 'reopened';
type TerminalState = 'proven' | 'failed' | 'hole';

interface IncarnationMeta {
  epoch: number;
  dirty: boolean;
  lostThroughEpoch: number;
}

interface DiscardedRange {
  readonly first: number;
  readonly last: number;
}

interface Entry {
  readonly key: string;
  readonly sequence: number;
  incarnation: string | undefined;
  scopeEpoch: number;
  readonly unboundEpoch: number;
  state: LiveState | TerminalState;
  acknowledged: boolean;
  reason?: SqliteStoreErrorReason;
}

export interface CoverageTokenSigner {
  sign(data: string): string;
  verify(data: string, mac: string): boolean;
}

export interface CoverageOutcomes {
  readonly key: string;
  readonly incarnation: string | undefined;
  readonly committed: readonly number[];
  readonly superseded: readonly number[];
  readonly failed: readonly (readonly [number, SqliteStoreErrorReason])[];
  readonly holes: readonly number[];
  readonly synced: boolean;
}

export type CoverageD3 = SqliteStoreDurabilityCounts;

export type DurableVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: SqliteStoreErrorReason;
      readonly failed: number;
      readonly holes: number;
      readonly step?: string;
    };

type CoverageExpiry = 'token_expired' | 'coverage_history_expired';

type TokenLookup =
  | { readonly sequences: readonly number[] }
  | { readonly step: 'tokens' | CoverageExpiry };

const LIVE_LIMIT = 1_020;
const HISTORY_LENGTH = 2_048;
const TOKEN_MAX_LENGTH = 64;
const TOKEN = /^v1\.([1-9][0-9]*)\.([A-Za-z0-9_-]{22})$/;

function snapshotTokens(
  tokens: readonly unknown[],
  limit: number,
): string[] | undefined {
  if (types.isProxy(tokens) || !Array.isArray(tokens)) return undefined;
  const count = tokens.length;
  if (!Number.isSafeInteger(limit) || count > limit) return undefined;
  const snapshot: string[] = [];
  for (let index = 0; index < count; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(tokens, index);
    if (
      descriptor === undefined ||
      !Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ) {
      return undefined;
    }
    const token: unknown = descriptor.value;
    if (typeof token !== 'string' || token.length > TOKEN_MAX_LENGTH) {
      return undefined;
    }
    snapshot.push(token);
  }
  return snapshot;
}

function increment(count: number): number {
  return Math.min(count + 1, Number.MAX_SAFE_INTEGER);
}

function floorFor(sequence: number): number {
  return Math.max(1, sequence - HISTORY_LENGTH + 1);
}

function includeRange(
  previous: DiscardedRange | undefined,
  next: DiscardedRange,
): DiscardedRange {
  return previous === undefined
    ? next
    : {
        first: Math.min(previous.first, next.first),
        last: Math.max(previous.last, next.last),
      };
}

function overlaps(
  range: DiscardedRange | undefined,
  window: SqliteStoreCoverageWindow,
): boolean {
  return (
    range !== undefined &&
    range.first <= window.through &&
    range.last >= window.from
  );
}

function recordDiscardedRange(
  byKey: Map<string, DiscardedRange>,
  key: string,
  span: DiscardedRange,
  overflow: DiscardedRange | undefined,
): DiscardedRange | undefined {
  let nextOverflow = overflow;
  const previous = byKey.get(key);
  if (previous === undefined && byKey.size === HISTORY_LENGTH) {
    for (const [evictedKey, range] of byKey) {
      byKey.delete(evictedKey);
      nextOverflow = includeRange(nextOverflow, range);
      break;
    }
  }
  byKey.set(key, includeRange(previous, span));
  return nextOverflow;
}

export class StoreCoverage {
  private readonly live = new Map<number, Entry>();
  private readonly history = new Map<number, Entry>();
  private readonly keys = new Map<
    string,
    Map<string | undefined, Map<number, Entry>>
  >();
  private readonly incarnationMeta = new Map<
    string,
    Map<string | undefined, IncarnationMeta>
  >();
  private incarnationMetaCount = 0;
  private globalNamedLost = false;
  private readonly discardedTokenlessByKey = new Map<string, DiscardedRange>();
  private overflowDiscardedTokenless: DiscardedRange | undefined;
  private readonly discardedAckProvenByKey = new Map<string, DiscardedRange>();
  private overflowDiscardedAckProven: DiscardedRange | undefined;
  private sequence = 0;
  private failures = 0;
  private holes = 0;
  private committedNotSynced = 0;
  private lastFailureReason: SqliteStoreErrorReason | null = null;

  public constructor(private readonly signer: CoverageTokenSigner) {}

  public canReserve(): boolean {
    return (
      this.live.size < LIVE_LIMIT && this.sequence < Number.MAX_SAFE_INTEGER
    );
  }

  public checkpointKey(after: string | undefined): string | undefined {
    let first: string | undefined;
    let past = after === undefined;
    for (const [key, incarnations] of this.keys) {
      if (key === after) past = true;
      for (const incarnation of incarnations.keys()) {
        if (incarnation === undefined) continue;
        if (!this.hasLiveInBucket(key, incarnation)) continue;
        if (past && key !== after) return key;
        first ??= key;
        break;
      }
    }
    return first;
  }

  public reserve(key: string): number | undefined {
    if (!this.canReserve()) return undefined;
    const sequence = ++this.sequence;
    const expired = this.history.get(sequence - HISTORY_LENGTH);
    if (expired !== undefined) {
      this.history.delete(expired.sequence);
      this.discardTerminal(expired, expired.sequence);
    }
    const unboundEpoch = this.metaOf(key, undefined)?.epoch ?? 0;
    const entry: Entry = {
      key,
      sequence,
      incarnation: undefined,
      scopeEpoch: unboundEpoch,
      unboundEpoch,
      state: 'pending',
      acknowledged: false,
    };
    this.bucket(key, undefined).set(sequence, entry);
    this.live.set(sequence, entry);
    return sequence;
  }

  public window(through = this.sequence): SqliteStoreCoverageWindow {
    return { from: floorFor(through), through };
  }

  public notAccepted(key: string, sequence: number): boolean {
    const entry = this.live.get(sequence);
    if (entry?.key !== key || entry.state !== 'pending' || entry.acknowledged) {
      return false;
    }
    this.live.delete(sequence);
    this.unlink(entry);
    return true;
  }

  public bind(
    key: string,
    sequence: number,
    incarnation: string | undefined,
  ): void {
    const entry = this.live.get(sequence);
    if (
      entry?.key !== key ||
      incarnation === undefined ||
      entry.incarnation !== undefined
    ) {
      return;
    }
    const boundEpoch = this.metaOf(key, incarnation)?.epoch ?? 0;
    const oldBucket = this.keys.get(key)?.get(undefined);
    entry.incarnation = incarnation;
    entry.scopeEpoch = boundEpoch;
    this.bucket(key, incarnation).set(sequence, entry);
    oldBucket?.delete(sequence);
    if (oldBucket !== undefined && oldBucket.size === 0) {
      this.keys.get(key)?.delete(undefined);
    }
  }

  public acknowledge(key: string, sequence: number): string | undefined {
    const entry = this.entry(key, sequence);
    if (
      entry === undefined ||
      entry.state === 'failed' ||
      entry.state === 'hole'
    ) {
      return undefined;
    }
    entry.acknowledged = true;
    return `v1.${sequence}.${this.signer.sign(this.macInput(key, sequence))}`;
  }

  public proves(
    key: string,
    sequence: number,
    incarnation: string | null,
  ): boolean {
    const entry = this.history.get(sequence);
    return (
      incarnation !== null &&
      entry?.key === key &&
      entry.incarnation === incarnation &&
      entry.state === 'proven'
    );
  }

  public sequencesOf(
    key: string,
    tokens: readonly unknown[],
    limit: number,
  ): TokenLookup {
    const snapshot = snapshotTokens(tokens, limit);
    if (snapshot === undefined) return { step: 'tokens' };
    const sequences: number[] = [];
    for (const token of new Set(snapshot)) {
      const match = TOKEN.exec(token);
      const sequence = Number(match?.[1]);
      const mac = match?.[2];
      if (
        match?.[0] !== token ||
        mac === undefined ||
        !Number.isSafeInteger(sequence) ||
        sequence > this.sequence ||
        !this.signer.verify(this.macInput(key, sequence), mac)
      ) {
        return { step: 'tokens' };
      }
      sequences.push(sequence);
    }
    const step = this.expiry(key, sequences);
    return step === undefined ? { sequences } : { step };
  }

  public expiry(
    key: string,
    explicit: readonly number[] | undefined,
    reserving = false,
  ): CoverageExpiry | undefined {
    if (explicit === undefined || explicit.length === 0) return undefined;
    const nextFloor = floorFor(this.sequence + Number(reserving));
    const nextEviction = reserving
      ? this.history.get(this.sequence + 1 - HISTORY_LENGTH)
      : undefined;
    const evicting =
      nextEviction?.key === key && nextEviction.state !== 'proven'
        ? nextEviction
        : undefined;
    const resolved: Entry[] = [];
    for (const sequence of explicit) {
      const entry = this.entry(key, sequence);
      if (sequence < nextFloor || entry?.acknowledged !== true) {
        return 'token_expired';
      }
      resolved.push(entry);
    }
    if (this.globalNamedLost) return 'coverage_history_expired';
    const unboundMeta = this.metaOf(key, undefined);
    for (const entry of resolved) {
      if (entry.incarnation !== undefined) {
        const meta = this.metaOf(key, entry.incarnation);
        if (
          (meta !== undefined && entry.scopeEpoch <= meta.lostThroughEpoch) ||
          (evicting?.incarnation === entry.incarnation &&
            entry.scopeEpoch <= evicting.scopeEpoch)
        ) {
          return 'coverage_history_expired';
        }
      }
      if (
        (unboundMeta !== undefined &&
          entry.unboundEpoch <= unboundMeta.lostThroughEpoch) ||
        (evicting !== undefined &&
          evicting.incarnation === undefined &&
          entry.unboundEpoch <= evicting.scopeEpoch)
      ) {
        return 'coverage_history_expired';
      }
    }
    return undefined;
  }

  public apply(outcomes: CoverageOutcomes): void {
    const { key, incarnation } = outcomes;
    const find = (sequence: number): Entry | undefined => {
      this.bind(key, sequence, incarnation);
      const entry = this.live.get(sequence);
      return entry?.key === key && entry.incarnation === incarnation
        ? entry
        : undefined;
    };
    for (const [sequence, reason] of outcomes.failed) {
      const entry = find(sequence);
      if (entry !== undefined) this.terminal(entry, 'failed', reason);
    }
    for (const sequence of outcomes.holes) {
      const entry = find(sequence);
      if (entry !== undefined) this.terminal(entry, 'hole');
    }
    for (const sequence of outcomes.committed) {
      const entry = find(sequence);
      if (entry?.state === 'pending') entry.state = 'committed';
    }
    for (const sequence of outcomes.superseded) {
      const entry = find(sequence);
      if (entry?.state === 'pending') entry.state = 'supersededUnsynced';
    }
    if (!outcomes.synced || incarnation === undefined) return;
    const home = this.keys.get(key)?.get(incarnation);
    if (home !== undefined) {
      for (const entry of home.values()) {
        if (this.live.has(entry.sequence) && entry.state !== 'pending') {
          this.terminal(entry, 'proven');
        }
      }
    }
    const hasLiveBound = this.hasLiveInBucket(key, incarnation);
    const hasLiveUnbound = this.hasLiveInBucket(key, undefined);
    if (!hasLiveBound && !hasLiveUnbound) {
      const meta = this.metaOf(key, incarnation);
      if (meta !== undefined && meta.dirty) {
        meta.epoch += 1;
        meta.dirty = false;
      }
      this.reclaimIfCleanAndEmpty(key, incarnation);
    }
  }

  public crossEpoch(): void {
    for (const entry of this.live.values()) {
      if (entry.state !== 'pending') entry.state = 'crossed';
    }
  }

  public reopened(key: string, incarnation: string): void {
    for (const entry of this.keys.get(key)?.get(incarnation)?.values() ?? []) {
      if (entry.state === 'crossed') entry.state = 'reopened';
    }
  }

  public retire(all = true): void {
    for (const entry of this.live.values()) {
      if (all || entry.state !== 'crossed' || entry.incarnation === undefined) {
        this.terminal(entry, 'hole');
      }
    }
  }

  public evaluate(
    key: string,
    window: SqliteStoreCoverageWindow,
    explicit: readonly number[] | undefined,
    own: number | undefined,
    served: string | null | undefined,
    readOnly: boolean,
  ): { readonly verdict: DurableVerdict; readonly outcomeUnknown: boolean } {
    if (
      !isSqliteStoreCoverageWindow(window) ||
      window.through > this.sequence ||
      window.from !== floorFor(window.through)
    ) {
      return expired('coverage_history_expired');
    }
    const named = explicit !== undefined && explicit.length > 0;
    const noProof = served === null || readOnly;
    if (!named) {
      if (
        overlaps(this.discardedTokenlessByKey.get(key), window) ||
        overlaps(this.overflowDiscardedTokenless, window)
      ) {
        return expired('coverage_history_expired');
      }
      if (
        noProof &&
        (overlaps(this.discardedAckProvenByKey.get(key), window) ||
          overlaps(this.overflowDiscardedAckProven, window))
      ) {
        return expired('coverage_history_expired');
      }
    }
    const step = this.expiry(key, explicit);
    if (step !== undefined) {
      return expired(step);
    }
    const ownEntry = own === undefined ? undefined : this.entry(key, own);
    if (own !== undefined && ownEntry === undefined) {
      return expired('coverage_history_expired');
    }
    const selected = new Set(explicit ?? []);
    if (ownEntry !== undefined) selected.add(ownEntry.sequence);
    for (const sequence of selected) {
      if (sequence > window.through) {
        return expired('coverage_history_expired');
      }
    }
    const selectedBoundEpochs = new Map<string, Set<number>>();
    let minSelectedUnboundEpoch = Infinity;
    if (named) {
      if (this.globalNamedLost) {
        return expired('coverage_history_expired');
      }
      for (const sequence of selected) {
        const entry = this.entry(key, sequence);
        if (entry === undefined) {
          return expired('coverage_history_expired');
        }
        minSelectedUnboundEpoch = Math.min(
          minSelectedUnboundEpoch,
          entry.unboundEpoch,
        );
        if (entry.incarnation === undefined) continue;
        let epochs = selectedBoundEpochs.get(entry.incarnation);
        if (epochs === undefined) {
          epochs = new Set<number>();
          selectedBoundEpochs.set(entry.incarnation, epochs);
        }
        epochs.add(entry.scopeEpoch);
      }
      for (const [incarnation, epochs] of selectedBoundEpochs) {
        const meta = this.metaOf(key, incarnation);
        if (meta === undefined) continue;
        for (const epoch of epochs) {
          if (epoch <= meta.lostThroughEpoch) {
            return expired('coverage_history_expired');
          }
        }
      }
      const unboundMeta = this.metaOf(key, undefined);
      if (
        unboundMeta !== undefined &&
        minSelectedUnboundEpoch <= unboundMeta.lostThroughEpoch
      ) {
        return expired('coverage_history_expired');
      }
    }
    let open = false;
    let unknown = false;
    let nonEmpty = false;
    let oldIncarnation = false;
    let failed = 0;
    let holes = 0;
    let newestFailure: Entry | undefined;
    for (const [incarnation, entries] of this.keys.get(key) ?? []) {
      const foreign =
        typeof served === 'string' &&
        incarnation !== undefined &&
        incarnation !== served;
      const incEpochs =
        incarnation === undefined
          ? undefined
          : selectedBoundEpochs.get(incarnation);
      for (const entry of entries.values()) {
        if (entry.sequence > window.through) continue;
        const live = this.live.has(entry.sequence);
        if (live && (!foreign || (!named && entry.acknowledged))) open = true;
        const adverse = entry.state === 'hole' || entry.state === 'failed';
        const inWindow = live || entry.sequence >= window.from;
        const inScope =
          selected.has(entry.sequence) ||
          (named
            ? adverse &&
              (incarnation === undefined
                ? minSelectedUnboundEpoch <= entry.scopeEpoch
                : incEpochs?.has(entry.scopeEpoch) === true)
            : inWindow &&
              (entry.state === 'hole' ||
                (entry.acknowledged &&
                  (!foreign || entry.state !== 'proven' || noProof))));
        if (!inScope) continue;
        nonEmpty = true;
        if (entry.state === 'hole') holes += 1;
        if (entry.state === 'failed') {
          failed += 1;
          if (
            newestFailure === undefined ||
            entry.sequence > newestFailure.sequence
          ) {
            newestFailure = entry;
          }
        }
        if (
          entry.state === 'hole' ||
          (live && entry.state !== 'pending') ||
          (foreign && selected.has(entry.sequence))
        ) {
          unknown = true;
        }
        if (foreign && (adverse || live || named)) oldIncarnation = true;
      }
    }
    if (!open && (noProof ? !nonEmpty : !unknown && failed === 0)) {
      return { verdict: { ok: true }, outcomeUnknown: noProof };
    }
    const outcomeUnknown = unknown || noProof;
    const reason = outcomeUnknown
      ? 'STORE_OUTCOME_UNKNOWN'
      : ((ownEntry === undefined ? newestFailure?.reason : ownEntry.reason) ??
        'STORE_OUTCOME_UNKNOWN');
    const failureStep = noProof
      ? served === null
        ? 'incarnation'
        : 'read_only'
      : oldIncarnation
        ? 'old_incarnation'
        : undefined;
    return {
      verdict: {
        ok: false,
        reason,
        failed,
        holes,
        ...(failureStep === undefined ? {} : { step: failureStep }),
      },
      outcomeUnknown,
    };
  }

  public d3(): CoverageD3 {
    return {
      failures: this.failures,
      holes: this.holes,
      lastFailureReason: this.lastFailureReason,
      pendingSequences: this.report().pending,
      retainedSequences: this.live.size + this.history.size,
      [COMMITTED_NOT_SYNCED]: this.committedNotSynced,
    };
  }

  public report(): SqliteStoreShutdownReport {
    let pending = 0;
    for (const entry of this.live.values()) {
      if (entry.state === 'pending') pending += 1;
    }
    return { pending, holes: this.holes, unsynced: this.live.size - pending };
  }

  private terminal(
    entry: Entry,
    state: TerminalState,
    reason?: SqliteStoreErrorReason,
  ): void {
    this.live.delete(entry.sequence);
    if (state === 'hole') {
      if (entry.state !== 'pending') {
        this.committedNotSynced = increment(this.committedNotSynced);
      }
      this.holes = increment(this.holes);
      this.lastFailureReason = 'STORE_OUTCOME_UNKNOWN';
    } else if (state === 'failed') {
      this.failures = increment(this.failures);
      this.lastFailureReason = reason ?? 'INTERNAL';
    }
    entry.state = state;
    if (reason !== undefined) entry.reason = reason;
    if (state !== 'proven') {
      const unbound = entry.incarnation === undefined;
      const meta = this.metaOf(entry.key, entry.incarnation);
      if (meta !== undefined) {
        if (unbound) {
          entry.scopeEpoch = meta.epoch;
          meta.epoch += 1;
        } else {
          meta.dirty = true;
        }
      } else if (this.incarnationMetaCount < HISTORY_LENGTH) {
        let byInc = this.incarnationMeta.get(entry.key);
        if (byInc === undefined) {
          byInc = new Map<string | undefined, IncarnationMeta>();
          this.incarnationMeta.set(entry.key, byInc);
        }
        if (unbound) entry.scopeEpoch = 0;
        byInc.set(entry.incarnation, {
          epoch: unbound ? 1 : 0,
          dirty: !unbound,
          lostThroughEpoch: -1,
        });
        this.incarnationMetaCount += 1;
      } else {
        this.globalNamedLost = true;
      }
    }
    const floor = floorFor(this.sequence);
    if (entry.sequence < floor) {
      this.discardTerminal(entry, floor);
    } else {
      this.history.set(entry.sequence, entry);
    }
  }

  private discardTerminal(entry: Entry, discardLast: number): void {
    const span: DiscardedRange = {
      first: entry.sequence,
      last: discardLast,
    };
    if (entry.state === 'failed' || entry.state === 'hole') {
      const meta = this.metaOf(entry.key, entry.incarnation);
      if (meta !== undefined) {
        meta.lostThroughEpoch = Math.max(
          meta.lostThroughEpoch,
          entry.scopeEpoch,
        );
      }
    }
    if (
      entry.state === 'hole' ||
      (entry.state === 'failed' && entry.acknowledged)
    ) {
      this.overflowDiscardedTokenless = recordDiscardedRange(
        this.discardedTokenlessByKey,
        entry.key,
        span,
        this.overflowDiscardedTokenless,
      );
    }
    if (entry.state === 'proven' && entry.acknowledged) {
      this.overflowDiscardedAckProven = recordDiscardedRange(
        this.discardedAckProvenByKey,
        entry.key,
        span,
        this.overflowDiscardedAckProven,
      );
    }
    this.unlink(entry);
  }

  private unlink(entry: Entry): void {
    const incarnations = this.keys.get(entry.key);
    const entries = incarnations?.get(entry.incarnation);
    if (incarnations === undefined || entries === undefined) return;
    entries.delete(entry.sequence);
    if (entries.size !== 0) return;
    incarnations.delete(entry.incarnation);
    if (entry.incarnation !== undefined) {
      this.reclaimIfCleanAndEmpty(entry.key, entry.incarnation);
    }
    if (incarnations.size === 0) {
      this.keys.delete(entry.key);
      this.reclaimUnboundMetaIfKeyEmpty(entry.key);
    }
  }

  private reclaimIfCleanAndEmpty(key: string, incarnation: string): void {
    if (this.keys.get(key)?.get(incarnation) !== undefined) return;
    const byInc = this.incarnationMeta.get(key);
    const meta = byInc?.get(incarnation);
    if (byInc === undefined || meta === undefined || meta.dirty) return;
    byInc.delete(incarnation);
    this.incarnationMetaCount -= 1;
    if (byInc.size === 0) this.incarnationMeta.delete(key);
  }

  private reclaimUnboundMetaIfKeyEmpty(key: string): void {
    if (this.keys.has(key)) return;
    const byInc = this.incarnationMeta.get(key);
    if (byInc === undefined || !byInc.delete(undefined)) return;
    this.incarnationMetaCount -= 1;
    if (byInc.size === 0) this.incarnationMeta.delete(key);
  }

  private metaOf(
    key: string,
    incarnation: string | undefined,
  ): IncarnationMeta | undefined {
    return this.incarnationMeta.get(key)?.get(incarnation);
  }

  private hasLiveInBucket(
    key: string,
    incarnation: string | undefined,
  ): boolean {
    const entries = this.keys.get(key)?.get(incarnation);
    if (entries === undefined) return false;
    for (const sequence of entries.keys()) {
      if (this.live.has(sequence)) return true;
    }
    return false;
  }

  private bucket(
    key: string,
    incarnation: string | undefined,
  ): Map<number, Entry> {
    let incarnations = this.keys.get(key);
    if (incarnations === undefined) {
      incarnations = new Map<string | undefined, Map<number, Entry>>();
      this.keys.set(key, incarnations);
    }
    let entries = incarnations.get(incarnation);
    if (entries === undefined) {
      entries = new Map<number, Entry>();
      incarnations.set(incarnation, entries);
    }
    return entries;
  }

  private entry(key: string, sequence: number): Entry | undefined {
    const entry = this.live.get(sequence) ?? this.history.get(sequence);
    return entry?.key === key ? entry : undefined;
  }

  private macInput(key: string, sequence: number): string {
    return JSON.stringify(['v1', key, sequence]);
  }
}

function expired(step: CoverageExpiry): {
  readonly verdict: DurableVerdict;
  readonly outcomeUnknown: boolean;
} {
  return {
    verdict: {
      ok: false,
      reason: 'STORE_OUTCOME_UNKNOWN',
      failed: 0,
      holes: 0,
      step,
    },
    outcomeUnknown: true,
  };
}
