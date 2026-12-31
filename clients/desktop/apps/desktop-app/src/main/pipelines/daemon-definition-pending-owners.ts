import { pipelineDefinitionError } from '@canopy/core-runtime/node/pipeline';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';

export interface PendingDefinitionOwner {
  readonly owner?: string;
  readonly agentAuthor: PipelineAgentAuthor | null;
}

export type PendingDefinitionOwnerRelease = (
  outcome: 'settled' | 'unknown',
) => void;

const PENDING_MAX = 64;
const PENDING_TTL_MS = 5 * 60_000;

interface Entry {
  readonly expiresAt: number;
}

export interface PendingDefinitionClaim {
  readonly definitionId: string;
  readonly markedPending: boolean;
}

type PendingEntry = Entry & {
  readonly owner: PendingDefinitionOwner;
  claimed?: string;
  unknown?: boolean;
};

interface DefinitionMark {
  owned: boolean;
  readonly holders: Set<string>;
  readonly unknown: Map<string, number>;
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

export function pendingDefinitionOwner(
  ownerKey: string,
): PendingDefinitionOwner | undefined {
  const registered = pending.get(ownerKey);
  return live(registered) ? registered?.owner : undefined;
}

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
    mark.owned = true;
    mark.held = false;
  }
  if (registered.unknown) mark.unknown.set(ownerKey, registered.expiresAt);
  else mark.holders.add(ownerKey);
}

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
    if (outcome === 'confirmed') mark.owned = true;
    return undefined;
  }
  marks.delete(id);
  return (outcome === 'refused' || outcome === 'superseded') && mark.owned
    ? id
    : undefined;
}

export function markDefinitionOwnerInFlight(definitionId: string): void {
  prune(inFlight);
  inFlight.set(definitionId, entry());
}

export function clearDefinitionOwnerInFlight(definitionId: string): void {
  inFlight.delete(definitionId);
}

export function isDefinitionOwnerInFlight(definitionId: string): boolean {
  return live(inFlight.get(definitionId));
}

const ownerless = new Map<string, Entry>();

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

export function isOwnerlessDefinitionWrite(ownerKey: string): boolean {
  return live(ownerless.get(ownerKey));
}

export interface JournalUndoTarget {
  readonly definitionId: string;
  readonly op: 'upsert' | 'delete';
  readonly unlistedSha256?: string;
}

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
