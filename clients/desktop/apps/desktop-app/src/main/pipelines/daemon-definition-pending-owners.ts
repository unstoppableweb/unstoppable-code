import { pipelineDefinitionError } from '@canopy/core-runtime/node/pipeline';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';

/*
 * The owners of routed definition writes, recorded before they commit
 * (CAN-7507). A routed create, import or copy gets its id from the daemon,
 * so main registers the write's owner under the write's owner key before
 * sending it, and records it when the daemon raises the write's effects
 * before the commit. The key is a digest of the sending client and the
 * idempotency key, so another client's write never matches. A registration
 * is never dropped while its write is out: a full registry refuses the next
 * write instead, and a write whose outcome is unknown keeps its registration
 * until it expires, for an effect that arrives late. Keys are never logged.
 */

/**
 * What main records for a definition it writes: a new one's owner, and the
 * agent author of an agent's write. An edit has no owner here, so the
 * stored one is kept.
 */
export interface PendingDefinitionOwner {
  readonly owner?: string;
  readonly agentAuthor: PipelineAgentAuthor | null;
}

/**
 * How the write a registration was made for ended: settled, or unknown (it
 * may still commit, and its effect may still arrive).
 */
export type PendingDefinitionOwnerRelease = (
  outcome: 'settled' | 'unknown',
) => void;

/** As many writes as the definitions' scope holds pending at once. */
const PENDING_MAX = 64;
/** Longer than a routed write's delivery and an effect arriving after it. */
const PENDING_TTL_MS = 5 * 60_000;

interface Entry {
  readonly expiresAt: number;
}

/**
 * What an agent write's record before its commit did: the definition it
 * marked pending, and whether that definition was pending already.
 */
export interface PendingDefinitionClaim {
  readonly definitionId: string;
  readonly markedPending: boolean;
}

type PendingEntry = Entry & {
  readonly owner: PendingDefinitionOwner;
  /** The definition this write marked or found marked before its commit. */
  claimed?: string;
  unknown?: boolean;
};

/**
 * Why a definition's pending mark stays (CAN-7507). The mark is on disk;
 * this records which of this session's writes need it, so a refusal or a
 * superseded answer takes it back only when none does.
 */
interface DefinitionMark {
  /** A write in this session set the mark; one from before it is never taken back by a refusal. */
  owned: boolean;
  /** The owner keys of writes out that marked the definition or found it marked. */
  readonly holders: Set<string>;
  /**
   * Writes whose outcome is unknown, until they can no longer commit. Each
   * holds the mark through a later confirmed save; once it expires, the
   * mark stays held, because it may have committed unconfirmed content.
   */
  readonly unknown: Map<string, number>;
  /**
   * A committed write whose author isn't confirmed, or a rollback that keeps
   * the mark, needs it until a later save is confirmed.
   */
  held: boolean;
}

function expireUnknown(mark: DefinitionMark): void {
  const now = Date.now();
  for (const [key, expiresAt] of mark.unknown)
    if (expiresAt <= now) {
      mark.unknown.delete(key);
      mark.held = true;
    }
}

/**
 * How a claiming write ended, for its definition's mark: confirmed (its
 * record cleared the mark, or kept it only for other writes still out),
 * kept (its record kept the mark on purpose), unconfirmed (it committed but
 * its author isn't recorded), unknown (it may still commit), refused (it
 * committed nothing), superseded (a newer revision was recorded first), or
 * answered (it committed and records nothing about the mark).
 */
export type PendingDefinitionMarkOutcome =
  | 'confirmed'
  | 'kept'
  | 'unconfirmed'
  | 'unknown'
  | 'refused'
  | 'superseded'
  | 'answered';

const pending = new Map<string, PendingEntry>();
const marks = new Map<string, DefinitionMark>();
const inFlight = new Map<string, Entry>();

function live(entry: Entry | undefined): boolean {
  return entry !== undefined && entry.expiresAt > Date.now();
}

function prune<T extends Entry>(entries: Map<string, T>): void {
  for (const [key, entry] of entries) if (!live(entry)) entries.delete(key);
}

function entry(): Entry {
  return { expiresAt: Date.now() + PENDING_TTL_MS };
}

/**
 * Registers the owner of a routed write under its owner key. The returned
 * release, called once delivery ends, removes a settled write's registration
 * and keeps an unknown one's until it expires. Refuses, retryable, when
 * every slot holds a write that hasn't settled; a same-key resend reuses its
 * slot.
 */
export function registerPendingDefinitionOwner(
  ownerKey: string,
  owner: PendingDefinitionOwner,
): PendingDefinitionOwnerRelease {
  prune(pending);
  if (!pending.has(ownerKey) && pending.size >= PENDING_MAX)
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'Too many workflow changes are waiting to be saved. Try again in a moment.',
    );
  const registered: PendingEntry = { ...entry(), owner };
  pending.set(ownerKey, registered);
  return (outcome) => {
    if (pending.get(ownerKey) !== registered) return;
    if (outcome === 'settled') pending.delete(ownerKey);
    else registered.unknown = true;
  };
}

/** The owner registered under exactly this key, while it lasts. */
export function pendingDefinitionOwner(
  ownerKey: string,
): PendingDefinitionOwner | undefined {
  const registered = pending.get(ownerKey);
  return live(registered) ? registered?.owner : undefined;
}

/**
 * Notes that the agent write registered under this key marked the
 * definition pending before its commit, or found it pending, so the mark
 * stays while that write is out. An effect that arrives after its write
 * ended unknown keeps the mark until a later save is confirmed.
 */
export function claimPendingDefinitionOwner(
  ownerKey: string,
  claim: PendingDefinitionClaim,
): void {
  const registered = pending.get(ownerKey);
  if (!registered || !live(registered)) return;
  registered.claimed = claim.definitionId;
  let mark = marks.get(claim.definitionId);
  if (!mark) {
    mark = {
      owned: claim.markedPending,
      holders: new Set(),
      unknown: new Map(),
      held: false,
    };
    marks.set(claim.definitionId, mark);
  } else if (claim.markedPending) {
    // The mark was off, so whatever needed it before was confirmed.
    mark.owned = true;
    mark.held = false;
  }
  if (registered.unknown) mark.unknown.set(ownerKey, registered.expiresAt);
  else mark.holders.add(ownerKey);
}

/**
 * Whether a write other than the one under this key is out and holds the
 * definition's mark, so a confirmed record keeps the mark for it.
 */
export function pendingDefinitionMarkHeldByOther(
  ownerKey: string,
  definitionId: string,
): boolean {
  const mark = marks.get(definitionId);
  if (!mark) return false;
  expireUnknown(mark);
  for (const key of mark.holders) if (key !== ownerKey) return true;
  for (const key of mark.unknown.keys()) if (key !== ownerKey) return true;
  return false;
}

/**
 * Records how the write under this key ended for its definition's mark, and
 * answers the definition whose mark can go now: only after a refusal or a
 * superseded answer, when no write out holds the mark, nothing committed
 * still needs it, and a write in this session set it.
 */
export function settlePendingDefinitionMark(
  ownerKey: string,
  outcome: PendingDefinitionMarkOutcome,
  definitionId?: string,
): string | undefined {
  const id = pending.get(ownerKey)?.claimed ?? definitionId;
  if (id === undefined) return undefined;
  const mark = marks.get(id);
  if (!mark) return undefined;
  expireUnknown(mark);
  mark.holders.delete(ownerKey);
  if (outcome === 'unknown')
    mark.unknown.set(ownerKey, Date.now() + PENDING_TTL_MS);
  else mark.unknown.delete(ownerKey);
  if (outcome === 'confirmed') mark.held = false;
  else if (outcome === 'kept' || outcome === 'unconfirmed') mark.held = true;
  if (mark.holders.size > 0 || mark.unknown.size > 0 || mark.held) {
    // A confirmed record kept the mark only for the writes still out.
    if (outcome === 'confirmed') mark.owned = true;
    return undefined;
  }
  marks.delete(id);
  return (outcome === 'refused' || outcome === 'superseded') && mark.owned
    ? id
    : undefined;
}

/**
 * Marks a definition whose owner was recorded before its commit, so a
 * reconcile keeps that record while the commit is in flight.
 */
export function markDefinitionOwnerInFlight(definitionId: string): void {
  prune(inFlight);
  inFlight.set(definitionId, entry());
}

/** The commit the definition's owner was recorded for has settled. */
export function clearDefinitionOwnerInFlight(definitionId: string): void {
  inFlight.delete(definitionId);
}

/** Whether a definition's owner was recorded for a commit still in flight. */
export function isDefinitionOwnerInFlight(definitionId: string): boolean {
  return live(inFlight.get(definitionId));
}

const ownerless = new Map<string, Entry>();

/**
 * Registers a routed write main sends with no owner to record (CAN-7524,
 * CAN-7729), such as an edit, under its owner key: its effect is answered
 * and records nothing, where an effect with no registration is refused.
 * Released as an owner registration is.
 */
export function registerOwnerlessDefinitionWrite(
  ownerKey: string,
): PendingDefinitionOwnerRelease {
  prune(ownerless);
  if (!ownerless.has(ownerKey) && ownerless.size >= PENDING_MAX)
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'Too many workflow changes are waiting to be saved. Try again in a moment.',
    );
  const registered = entry();
  ownerless.set(ownerKey, registered);
  return (outcome) => {
    if (outcome === 'settled' && ownerless.get(ownerKey) === registered)
      ownerless.delete(ownerKey);
  };
}

/** Whether a write with no owner to record is registered under this key. */
export function isOwnerlessDefinitionWrite(ownerKey: string): boolean {
  return live(ownerless.get(ownerKey));
}

/** The definition write an install journal undo is. */
export interface JournalUndoTarget {
  readonly definitionId: string;
  /** A restore is an upsert; a removal is a delete. */
  readonly op: 'upsert' | 'delete';
  readonly unlistedSha256?: string;
}

// Only main's journal and startup recovery create these registrations.
// Suppression lasts through the matching commit or a late, uncertain reply.
// A definite refusal releases the entire registration, including its mark.
type Compensation = Entry &
  JournalUndoTarget & {
    readonly journal: boolean;
    armed?: boolean;
  };
const compensations = new Map<string, Compensation>();

function registerCompensation(
  journal: boolean,
  ownerKey: string,
  target: JournalUndoTarget,
): PendingDefinitionOwnerRelease {
  prune(compensations);
  const registered = { ...entry(), ...target, journal };
  compensations.set(ownerKey, registered);
  return (outcome) => {
    if (outcome === 'settled' && compensations.get(ownerKey) === registered)
      compensations.delete(ownerKey);
  };
}

export function registerJournalUndoWrite(
  key: string,
  target: JournalUndoTarget,
): PendingDefinitionOwnerRelease {
  return registerCompensation(true, key, target);
}

export function registerRecoveryWrite(
  key: string,
  target: JournalUndoTarget,
): PendingDefinitionOwnerRelease {
  return registerCompensation(false, key, target);
}

export function pendingCompensation(
  ownerKey: string | undefined,
  definitionId: string,
  op: string,
): Compensation | undefined {
  const match = ownerKey && compensations.get(ownerKey);
  return match &&
    live(match) &&
    match.definitionId === definitionId &&
    match.op === op
    ? match
    : undefined;
}

export function takeCompensationEffects(
  ownerKey: string | undefined,
  definitionId: string,
  op: string,
): boolean {
  const match = pendingCompensation(ownerKey, definitionId, op);
  if (!match?.armed) return false;
  match.armed = false;
  return true;
}
