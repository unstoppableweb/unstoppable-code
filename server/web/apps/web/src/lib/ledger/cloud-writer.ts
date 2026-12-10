// ---------------------------------------------------------------------------
// The web core's cloud Ledger writer (CAN-6422, plan CP-75).
//
// A cloud run's agent steps record their Feed entries in the mirror itself,
// with no device in between (docs/planning/2026-11-11-can-6422-cloud-run-feed).
// The web core is one more writer: it binds one global Ledger per run owner
// and account, registers each attempt's agent as an actor, and writes entries
// as that actor. Each rule has one owner, which this writer calls rather than
// copies:
//
// - who may author, own and update an entry, the update order, the close and
//   auto-start cascades, the parent rules and the masking of entry text: the
//   protocol's Ledger policy (`@canopy/protocol/canopy-core`);
// - how a revision and its mutation are shaped: the protocol's revision
//   builders, which the desktop store uses too;
// - frozen fields, revision continuity, the hierarchy, scope and actor
//   membership: the mirror's push application, which this writer appends
//   through in-process, so a cloud event is checked like a device's;
// - audience, owner pinning and the summaries policy: the mirror's register
//   service.
//
// A keyed write runs once per attempt and key (`withTransactionalIdempotency`).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  LedgerEntryAddResultSchema,
  LedgerEntrySchema,
  LedgerEntryUpdateResultSchema,
  LedgerMutationSchema,
  buildLedgerCreation,
  buildLedgerRevision,
  checkLedgerCreation,
  checkLedgerParent,
  checkLedgerScopeContent,
  evaluateLedgerUpdate,
  findLedgerAutoStartOperation,
  isLedgerPolicyViolation,
  ledgerGlobalOwnerKey,
  ledgerTaskAncestorDepth,
  planLedgerChildClose,
  redactLedgerEntryText,
  resolveLedgerCreationParent,
  resolveLedgerInitialStatus,
  toLedgerDisplayName,
  type LedgerActorKind,
  type LedgerActorRef,
  type LedgerAttribution,
  type LedgerAuthorDetails,
  type LedgerCommandReceipt,
  type LedgerEntry,
  type LedgerEntryAddParams,
  type LedgerEntryChange,
  type LedgerEntryUpdateParams,
  type LedgerErrorDetails,
  type LedgerErrorReason,
  type LedgerGlobalOwner,
  type LedgerMutation,
  type LedgerOwnerTarget,
  type LedgerOrigin,
  type LedgerPolicyViolation,
  type LedgerScopeRef,
} from '@canopy/protocol/canopy-core';
import {
  LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION,
  LEDGER_SYNC_GLOBAL_SCHEMA_VERSION,
  isLedgerCanonicalValue,
  ledgerEntryRevisionNeedsV2,
  toLedgerCanonicalJson,
  type LedgerSyncEvent,
} from '@canopy/protocol/ledger-sync';
import { prisma } from '@/lib/prisma';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import type { Prisma } from '../../../generated/client';
import { hasSummariesProhibition } from './audience';
import { LedgerSyncError } from './errors';
import { applyLedgerPushInTransaction } from './push-service';
import { registerLedgerScope } from './register-service';
import { lockLedgerScope } from './scope-lock';

/** How the Feed names where a cloud run's entries were written. */
const CLOUD_WRITER_LABEL = 'Cloud';
/** The writer session's device: one fixed session per cloud Ledger. */
const CLOUD_WRITER_DEVICE_ID = 'canopy-cloud';
/** The name the person's own actor is registered under, as on desktop. */
const USER_ACTOR_DISPLAY_NAME = 'You';
const USER_ACTOR_ORIGIN_KEY = 'user:cloud';
/** Names an actor falls back to, as desktop's actor directory names them. */
const DEFAULT_ACTOR_NAMES: Readonly<
  Record<Exclude<LedgerActorKind, 'user'>, string>
> = {
  chat: 'Chat',
  pipeline_agent: 'Workflow agent',
  managed_delegation: 'Delegate',
  background: 'Background task',
  ledger_sidecar: 'Feed sidecar',
};

/** A Ledger refusal: the protocol's reason and details. */
export class CloudLedgerError extends Error {
  constructor(readonly details: LedgerErrorDetails) {
    super(details.reason);
    this.name = 'CloudLedgerError';
  }
}

function refuse(
  reason: LedgerErrorReason,
  details: Omit<LedgerErrorDetails, 'reason'> = {},
): CloudLedgerError {
  return new CloudLedgerError({ reason, ...details });
}

function refuseViolation(violation: LedgerPolicyViolation): CloudLedgerError {
  return refuse(
    violation.reason,
    violation.field === undefined ? {} : { field: violation.field },
  );
}

/** The person a cloud Ledger belongs to: the run's initiator. */
export interface CloudLedgerAccount {
  readonly id: number;
  /** The account's external ID: the mirror's `accountId`. */
  readonly externalId: string;
}

/** One bound cloud Ledger: a run owner's global Ledger for one account. */
export interface CloudLedgerScope {
  readonly account: CloudLedgerAccount;
  readonly owner: LedgerGlobalOwner;
  readonly scope: LedgerScopeRef;
  readonly userActor: LedgerActorRef;
}

/** An agent attempt's binding: who writes, as what, from where. */
export interface CloudLedgerAttempt {
  /** Keys the attempt's idempotency records. */
  readonly attemptKey: string;
  readonly ledger: CloudLedgerScope;
  readonly actor: LedgerActorRef;
  readonly authorDetails: LedgerAuthorDetails;
  readonly origin: LedgerOrigin;
  /** Exact values masked out of every entry; never sent anywhere. */
  readonly secretValues: readonly string[];
}

/** A version 8 UUID from a hash of its parts: stable across retries. */
function derivedUuid(...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update(parts.join('\u0000'), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The cloud Ledger of one owner and account. */
export function cloudLedgerId(
  accountExternalId: string,
  owner: LedgerGlobalOwner,
): string {
  return derivedUuid(
    'canopy-cloud-ledger/v1',
    accountExternalId.toLowerCase(),
    ledgerGlobalOwnerKey(owner),
  );
}

function cloudActorId(ledgerId: string, originKey: string): string {
  return derivedUuid('canopy-cloud-ledger-actor/v1', ledgerId, originKey);
}

/** The payload's canonical JSON; a payload that is not JSON data is refused. */
function canonicalJson(payload: unknown): string {
  if (!isLedgerCanonicalValue(payload)) throw refuse('INVALID_INPUT');
  return toLedgerCanonicalJson(payload);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Whether a stored policy prohibits sharing summaries: nothing is written. */
async function assertMayWrite(account: CloudLedgerAccount): Promise<void> {
  if (await hasSummariesProhibition(account.id))
    throw refuse('WRITER_UNAVAILABLE');
}

// ---------------------------------------------------------------------------
// Appending through the mirror
// ---------------------------------------------------------------------------

type EventDraft =
  | {
      readonly kind: 'scope_registered' | 'actor_registered';
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly kind: 'entry_revision';
      readonly entry: LedgerEntry;
      readonly mutation: LedgerMutation;
    };

/**
 * Appends events to the scope inside `tx`, after the last one the mirror
 * holds, through the mirror's own push checks. The scope row stays locked to
 * the end of the transaction, so concurrent writes queue.
 */
async function appendEvents(
  tx: Prisma.TransactionClient,
  ledger: CloudLedgerScope,
  drafts: readonly EventDraft[],
  now: Date,
): Promise<bigint> {
  const locked = await lockLedgerScope(tx, ledger.scope.ledgerId);
  if (locked === null) throw refuse('WRITER_UNAVAILABLE');
  const acknowledged = locked.acknowledgedSequence;
  const occurredAt = now.toISOString();
  let needsOperations = false;
  const events: LedgerSyncEvent[] = drafts.map((draft, index) => {
    const sequence = acknowledged + BigInt(index + 1);
    if (draft.kind !== 'entry_revision') {
      return syncEvent(draft.kind, sequence, occurredAt, draft.payload, null);
    }
    const payload = {
      entry: LedgerEntrySchema.parse(draft.entry),
      mutation: LedgerMutationSchema.parse(draft.mutation),
    };
    if (ledgerEntryRevisionNeedsV2(payload)) needsOperations = true;
    return syncEvent('entry_revision', sequence, occurredAt, payload, {
      entryId: payload.entry.entryId,
      revision: payload.entry.revision,
    });
  });
  await applyLedgerPushInTransaction(tx, ledger.account, {
    schemaVersion: needsOperations
      ? LEDGER_SYNC_GLOBAL_OPERATIONS_SCHEMA_VERSION
      : LEDGER_SYNC_GLOBAL_SCHEMA_VERSION,
    ledgerId: ledger.scope.ledgerId,
    accountId: ledger.account.externalId,
    writerEpoch: String(locked.writerEpoch),
    acknowledgedSequence: acknowledged.toString(),
    events,
  });
  return acknowledged + BigInt(drafts.length);
}

function syncEvent(
  kind: LedgerSyncEvent['kind'],
  sequence: bigint,
  occurredAt: string,
  payload: Record<string, unknown>,
  entry: { readonly entryId: string; readonly revision: number } | null,
): LedgerSyncEvent {
  return {
    eventId: randomUUID(),
    scopeSequence: sequence.toString(),
    kind,
    entryId: entry?.entryId ?? null,
    entryRevision: entry?.revision ?? null,
    occurredAt,
    payloadHash: sha256Hex(canonicalJson(payload)),
    payload,
  };
}

// ---------------------------------------------------------------------------
// Binding a cloud Ledger and its actors
// ---------------------------------------------------------------------------

/**
 * Binds the run owner's cloud Ledger for the account, registering it with
 * the mirror on first use and renewing its audience after: an organization's
 * Ledger asks for the organization, which the mirror grants only under its
 * membership, teams and summaries rules; a Personal one stays private. Null
 * when the account's organizations prohibit sharing summaries: nothing is
 * written, and the step runs without Feed tools.
 */
export async function bindCloudLedger(
  account: CloudLedgerAccount,
  owner: LedgerGlobalOwner,
  now: Date = new Date(),
): Promise<CloudLedgerScope | null> {
  const ledgerId = cloudLedgerId(account.externalId, owner);
  const authorityId = `canopy-cloud:${ledgerId}`;
  try {
    await registerLedgerScope(
      account,
      {
        schemaVersion: LEDGER_SYNC_GLOBAL_SCHEMA_VERSION,
        ledgerId,
        accountId: account.externalId,
        scopeKind: 'global',
        globalOwner: owner,
        session: {
          deviceId: CLOUD_WRITER_DEVICE_ID,
          installationGeneration: 0,
          nonce: derivedUuid('canopy-cloud-ledger-session/v1', ledgerId),
        },
        audience:
          owner.kind === 'organization'
            ? {
                kind: 'organization_global',
                organizationId: owner.organizationId,
              }
            : { kind: 'private' },
      },
      now,
      CLOUD_WRITER_LABEL,
    );
  } catch (error) {
    if (
      error instanceof LedgerSyncError &&
      error.code === 'ledger_scope_prohibited'
    )
      return null;
    throw error;
  }
  const ledger: CloudLedgerScope = {
    account,
    owner,
    scope: { ledgerId, authorityId, container: { kind: 'global', owner } },
    userActor: {
      actorId: cloudActorId(ledgerId, USER_ACTOR_ORIGIN_KEY),
      kind: 'user',
      authorityId,
    },
  };
  await prisma.$transaction(async (tx) => {
    const locked = await lockLedgerScope(tx, ledgerId);
    if (locked === null || locked.acknowledgedSequence > BigInt(0)) return;
    await appendEvents(
      tx,
      ledger,
      [
        {
          kind: 'scope_registered',
          payload: {
            scope: ledger.scope,
            containerCreatedAt: now.toISOString(),
            accountId: account.externalId,
          },
        },
        actorRegistered(
          ledger.userActor,
          USER_ACTOR_ORIGIN_KEY,
          USER_ACTOR_DISPLAY_NAME,
        ),
      ],
      now,
    );
  });
  return ledger;
}

function actorRegistered(
  actor: LedgerActorRef,
  originKey: string,
  displayName: string,
): EventDraft {
  return {
    kind: 'actor_registered',
    payload: { actor, originKey, displayName },
  };
}

/**
 * Registers an actor in the cloud Ledger once, by its origin: a retried or
 * resumed attempt keeps the same actor.
 */
export async function registerCloudLedgerActor(
  ledger: CloudLedgerScope,
  actor: {
    readonly kind: Exclude<LedgerActorKind, 'user'>;
    readonly originKey: string;
    readonly displayName: string;
  },
  now: Date = new Date(),
): Promise<LedgerActorRef> {
  const ref: LedgerActorRef = {
    actorId: cloudActorId(ledger.scope.ledgerId, actor.originKey),
    kind: actor.kind,
    authorityId: ledger.scope.authorityId,
  };
  await prisma.$transaction(async (tx) => {
    const scope = await lockLedgerScope(tx, ledger.scope.ledgerId);
    if (scope === null) throw refuse('WRITER_UNAVAILABLE');
    const existing = await tx.ledgerActor.findUnique({
      where: {
        scopeId_externalId: { scopeId: scope.id, externalId: ref.actorId },
      },
      select: { id: true },
    });
    if (existing !== null) return;
    await appendEvents(
      tx,
      ledger,
      [
        actorRegistered(
          ref,
          actor.originKey,
          // A host-supplied name, normalized as every writer does, so the
          // mirror takes it as it was hashed.
          toLedgerDisplayName(
            actor.displayName,
            DEFAULT_ACTOR_NAMES[actor.kind],
          ),
        ),
      ],
      now,
    );
  });
  return ref;
}

// ---------------------------------------------------------------------------
// Reading entries inside a write
// ---------------------------------------------------------------------------

interface CurrentEntry {
  readonly entry: LedgerEntry;
}

async function scopeIdOf(
  tx: Prisma.TransactionClient,
  ledger: CloudLedgerScope,
): Promise<number> {
  const scope = await lockLedgerScope(tx, ledger.scope.ledgerId);
  if (scope === null) throw refuse('WRITER_UNAVAILABLE');
  return scope.id;
}

/** Current revisions by entry ID, read with their latest version. */
async function readEntries(
  tx: Prisma.TransactionClient,
  scopeId: number,
  where: Prisma.LedgerEntryWhereInput,
): Promise<CurrentEntry[]> {
  const rows = await tx.ledgerEntry.findMany({
    where: { ...where, scopeId },
    orderBy: [{ entryCreatedAt: 'asc' }, { externalId: 'asc' }],
    select: {
      versions: {
        orderBy: { revision: 'desc' },
        take: 1,
        select: { entryJson: true },
      },
    },
  });
  return rows.flatMap((row) => {
    const json = row.versions[0]?.entryJson;
    return json === undefined ? [] : [{ entry: LedgerEntrySchema.parse(json) }];
  });
}

async function readEntry(
  tx: Prisma.TransactionClient,
  scopeId: number,
  entryId: string,
): Promise<CurrentEntry | undefined> {
  return (await readEntries(tx, scopeId, { externalId: entryId }))[0];
}

/** An entry and its ancestors, enough for the parent and auto-start rules. */
async function readAncestry(
  tx: Prisma.TransactionClient,
  scopeId: number,
  entryId: string,
): Promise<Map<string, CurrentEntry>> {
  const found = new Map<string, CurrentEntry>();
  let next: string | undefined = entryId;
  // Three levels at most (operation › task › subtask), plus one for damage.
  for (let depth = 0; next !== undefined && depth < 5; depth += 1) {
    if (found.has(next)) break;
    const current = await readEntry(tx, scopeId, next);
    if (current === undefined) break;
    found.set(next, current);
    next = current.entry.parentEntryId;
  }
  return found;
}

/** Every entry under `entryId`, by parent, for the close cascade. */
async function readSubtree(
  tx: Prisma.TransactionClient,
  scopeId: number,
  entryId: string,
): Promise<Map<string, CurrentEntry[]>> {
  const children = new Map<string, CurrentEntry[]>();
  let level = [entryId];
  for (let depth = 0; level.length > 0 && depth < 5; depth += 1) {
    const rows = await readEntries(tx, scopeId, {
      parentEntryExternalId: { in: level },
    });
    const nextLevel: string[] = [];
    for (const row of rows) {
      const parent = row.entry.parentEntryId;
      if (parent === undefined || children.has(row.entry.entryId)) continue;
      children.set(parent, [...(children.get(parent) ?? []), row]);
      nextLevel.push(row.entry.entryId);
    }
    level = nextLevel;
  }
  return children;
}

function requireFrom(
  entries: ReadonlyMap<string, CurrentEntry>,
  entryId: string,
): CurrentEntry {
  const found = entries.get(entryId);
  if (found === undefined) throw refuse('STORAGE_UNAVAILABLE');
  return found;
}

/** The parent check, with the tree reads it may need already loaded. */
async function checkParent(
  tx: Prisma.TransactionClient,
  scopeId: number,
  childType: LedgerEntry['type'],
  parentEntryId: string,
  options: {
    readonly allowClosedParent?: boolean;
    readonly moving?: { readonly entryId: string; readonly taskDepth: number };
  } = {},
): Promise<void> {
  const ancestry = await readAncestry(tx, scopeId, parentEntryId);
  const parent = ancestry.get(parentEntryId)?.entry;
  const violation = checkLedgerParent({
    childType,
    parent,
    ...(options.allowClosedParent === undefined
      ? {}
      : { allowClosedParent: options.allowClosedParent }),
    ...(options.moving === undefined
      ? {}
      : {
          parentInMovedSubtree: (): boolean =>
            [...ancestry.keys()].includes(options.moving?.entryId ?? ''),
          movedTaskDepth: (): number => options.moving?.taskDepth ?? 0,
        }),
    parentTaskDepth: (): number => {
      const depth = ledgerTaskAncestorDepth(
        requireFrom(ancestry, parentEntryId).entry,
        (id) => requireFrom(ancestry, id).entry,
      );
      if (typeof depth !== 'number') throw refuse('STORAGE_UNAVAILABLE');
      return depth;
    },
  });
  if (violation !== null) throw refuseViolation(violation);
}

/** TASK levels beneath a task, for moving it. */
function taskDepthBeneath(
  children: ReadonlyMap<string, CurrentEntry[]>,
  entryId: string,
): number {
  let deepest = 0;
  for (const child of children.get(entryId) ?? []) {
    if (child.entry.type !== 'TASK') continue;
    deepest = Math.max(
      deepest,
      1 + taskDepthBeneath(children, child.entry.entryId),
    );
  }
  return deepest;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

function attributionOf(attempt: CloudLedgerAttempt): LedgerAttribution {
  return {
    kind: 'self_reported',
    effectiveActor: attempt.actor,
    recordedBy: attempt.actor,
    executorDetails: attempt.authorDetails,
  };
}

/**
 * The token that lets an attempt name `actorId` as an owner. It is bound to
 * the attempt's key, which only the runner and the web core hold, so the
 * agent cannot mint one; it gets them from `core.ledger.owners.list`.
 */
export function cloudLedgerEligibilityToken(
  attempt: CloudLedgerAttempt,
  actorId: string,
): string {
  return createHash('sha256')
    .update(
      `canopy-cloud-ledger-owner/v1\u0000${attempt.attemptKey}\u0000${actorId}`,
      'utf8',
    )
    .digest('hex');
}

/** The owners an attempt may assign: the run's person and itself. */
export function cloudLedgerOwnerActors(
  attempt: CloudLedgerAttempt,
): readonly { readonly actor: LedgerActorRef; readonly isSelf: boolean }[] {
  return [
    { actor: attempt.actor, isSelf: true },
    { actor: attempt.ledger.userActor, isSelf: false },
  ];
}

/**
 * The owner a write names: the agent for `self` or nothing, or an actor
 * whose eligibility token this attempt issued. Null for anything else,
 * which the writer refuses as unavailable.
 */
export function resolveCloudLedgerOwner(
  attempt: CloudLedgerAttempt,
  target: LedgerOwnerTarget | undefined,
): LedgerActorRef | null {
  if (target === undefined || target === 'self') return attempt.actor;
  const candidate = cloudLedgerOwnerActors(attempt).find(
    ({ actor }) => actor.actorId === target.actorId,
  );
  return candidate !== undefined &&
    cloudLedgerEligibilityToken(attempt, candidate.actor.actorId) ===
      target.eligibilityToken
    ? candidate.actor
    : null;
}

function ownerFor(
  attempt: CloudLedgerAttempt,
  target: LedgerEntryAddParams['owner'],
): LedgerActorRef {
  const owner = resolveCloudLedgerOwner(attempt, target);
  if (owner === null) throw refuse('OWNER_UNAVAILABLE', { field: 'owner' });
  return owner;
}

function receiptOf(
  entry: LedgerEntry,
  mutation: LedgerMutation | null,
  sequence: bigint,
): LedgerCommandReceipt {
  return {
    entry,
    changed: mutation !== null,
    mutationId: mutation?.mutationId ?? null,
    localSequence: sequence.toString(),
    // The mirror is the only copy: what it acknowledged is mirrored.
    syncState: 'mirrored',
  };
}

/** `core.ledger.entry.add` for an attempt's agent. */
export async function addCloudLedgerEntry(
  attempt: CloudLedgerAttempt,
  params: LedgerEntryAddParams,
  now: () => Date = () => new Date(),
): Promise<LedgerCommandReceipt> {
  const { _meta: meta, ...entry } = params;
  await assertMayWrite(attempt.ledger.account);
  return withTransactionalIdempotency(
    { principalId: `ledger-attempt:${attempt.attemptKey}` },
    { name: 'core.ledger.entry.add', result: LedgerEntryAddResultSchema },
    meta.idempotencyKey,
    params,
    async (tx) => {
      // The agents' tools always send a title; a cloud Ledger has no
      // background helper to write a missing one.
      if (entry.title === undefined)
        throw refuse('INVALID_INPUT', { field: 'title' });
      const redaction = redactLedgerEntryText(entry, attempt.secretValues);
      if (!redaction.ok)
        throw refuse('INVALID_INPUT', {
          field: redaction.field,
          ...(redaction.limit === undefined ? {} : { limit: redaction.limit }),
        });
      const masked = redaction.value;
      const owner = ownerFor(attempt, masked.owner);
      const attribution = attributionOf(attempt);
      const creation = checkLedgerCreation({
        path: 'add',
        type: masked.type,
        author: attempt.actor,
        owner,
        attribution,
      });
      if (creation !== null) throw refuseViolation(creation);
      const content = checkLedgerScopeContent({
        container: attempt.ledger.scope.container,
        referenceFileCount: masked.referenceFiles?.length ?? 0,
      });
      if (content !== null) throw refuseViolation(content);
      const status = resolveLedgerInitialStatus(masked.type, masked.status);
      if (isLedgerPolicyViolation(status)) throw refuseViolation(status);
      const scopeId = await scopeIdOf(tx, attempt.ledger);
      const corrected =
        masked.supersedesEntryId === undefined
          ? undefined
          : await readEntry(tx, scopeId, masked.supersedesEntryId);
      if (masked.supersedesEntryId !== undefined && corrected === undefined)
        throw refuse('NOT_FOUND', { field: 'supersedesEntryId' });
      const parent = resolveLedgerCreationParent({
        requestedParentEntryId: masked.parentEntryId,
        corrected: corrected?.entry,
      });
      if ('reason' in parent) throw refuseViolation(parent);
      if (parent.parentEntryId !== undefined)
        await checkParent(tx, scopeId, masked.type, parent.parentEntryId, {
          allowClosedParent: parent.allowClosedParent,
        });
      const at = now().toISOString();
      const created = buildLedgerCreation({
        scope: attempt.ledger.scope,
        fields: {
          author: attempt.actor,
          authorDetails: attempt.authorDetails,
          owner,
          type: masked.type,
          title: masked.title ?? '',
          content: masked.content,
          highlights: [...(masked.highlights ?? [])],
          referenceFiles: [...(masked.referenceFiles ?? [])],
          status,
          origin: attempt.origin,
          attribution,
          ...(masked.supersedesEntryId === undefined
            ? {}
            : { supersedesEntryId: masked.supersedesEntryId }),
        },
        entryId: randomUUID(),
        mutationId: randomUUID(),
        createdAt: at,
        parentEntryId: parent.parentEntryId,
      });
      const drafts: EventDraft[] = [{ kind: 'entry_revision', ...created }];
      if (created.entry.status === 'IN_PROGRESS')
        drafts.push(
          ...(await autoStart(
            tx,
            scopeId,
            created.entry,
            attribution,
            attempt,
            at,
          )),
        );
      const sequence = await appendEvents(
        tx,
        attempt.ledger,
        drafts,
        new Date(at),
      );
      return receiptOf(created.entry, created.mutation, sequence);
    },
  );
}

/** The auto-start of a child's `TODO` operation (L04), as a system change. */
async function autoStart(
  tx: Prisma.TransactionClient,
  scopeId: number,
  child: LedgerEntry,
  attribution: LedgerAttribution,
  attempt: CloudLedgerAttempt,
  at: string,
): Promise<EventDraft[]> {
  if (child.parentEntryId === undefined) return [];
  const ancestry = await readAncestry(tx, scopeId, child.parentEntryId);
  const operation = findLedgerAutoStartOperation(child, (id) =>
    requireFrom(ancestry, id),
  );
  if (operation === 'cycle') throw refuse('STORAGE_UNAVAILABLE');
  if (operation === null) return [];
  return [
    {
      kind: 'entry_revision',
      ...buildLedgerRevision({
        previous: operation.entry,
        change: {
          status: { from: 'TODO', to: 'IN_PROGRESS' },
          owner: null,
          parent: null,
        },
        mutationId: randomUUID(),
        now: at,
        attribution: { ...attribution, kind: 'system' },
        invocationOrigin: attempt.origin,
      }),
    },
  ];
}

/** `core.ledger.entry.update` for an attempt's agent. */
export async function updateCloudLedgerEntry(
  attempt: CloudLedgerAttempt,
  params: LedgerEntryUpdateParams,
  now: () => Date = () => new Date(),
): Promise<LedgerCommandReceipt> {
  const { _meta: meta } = params;
  await assertMayWrite(attempt.ledger.account);
  return withTransactionalIdempotency(
    { principalId: `ledger-attempt:${attempt.attemptKey}` },
    { name: 'core.ledger.entry.update', result: LedgerEntryUpdateResultSchema },
    meta.idempotencyKey,
    params,
    async (tx) => {
      const scopeId = await scopeIdOf(tx, attempt.ledger);
      const current = await readEntry(tx, scopeId, params.entryId);
      if (current === undefined)
        throw refuse('NOT_FOUND', { field: 'entryId' });
      const attribution = attributionOf(attempt);
      const requestedOwner =
        params.owner === undefined
          ? undefined
          : ownerFor(attempt, params.owner);
      const decision = evaluateLedgerUpdate({
        current: current.entry,
        expectedRevision: params.expectedRevision,
        ...(params.status === undefined
          ? {}
          : { requestedStatus: params.status }),
        ...(requestedOwner === undefined ? {} : { requestedOwner }),
        ...(params.parentEntryId === undefined
          ? {}
          : { requestedParentEntryId: params.parentEntryId }),
        attribution,
        mayUpdateAnyOpenEntry: false,
      });
      if (decision.kind === 'reject')
        throw refuse(decision.reason, {
          ...(decision.field === undefined ? {} : { field: decision.field }),
          ...(decision.reason === 'REVISION_CONFLICT'
            ? { currentEntry: current.entry }
            : {}),
        });
      if (decision.kind === 'noop')
        return receiptOf(current.entry, null, await sequenceOf(tx, attempt));
      const subtree = await readSubtree(tx, scopeId, current.entry.entryId);
      if (decision.parent !== null && decision.parent.to !== null)
        await checkParent(tx, scopeId, current.entry.type, decision.parent.to, {
          moving: {
            entryId: current.entry.entryId,
            taskDepth: taskDepthBeneath(subtree, current.entry.entryId),
          },
        });
      const plan = planLedgerChildClose({
        entryId: current.entry.entryId,
        targetStatus: decision.status?.to,
        choice: params.openChildren,
        attribution,
        mayUpdateAnyOpenEntry: false,
        childrenOf: (id) => subtree.get(id) ?? [],
      });
      if (plan.kind === 'cycle') throw refuse('STORAGE_UNAVAILABLE');
      if (plan.kind === 'refuse')
        throw refuse('OPEN_CHILDREN', {
          openChildEntryIds: [...plan.openChildEntryIds],
          ...(plan.limit === undefined ? {} : { limit: plan.limit }),
        });
      const at = now().toISOString();
      const revise = (
        previous: LedgerEntry,
        change: LedgerEntryChange,
      ): EventDraft => ({
        kind: 'entry_revision',
        ...buildLedgerRevision({
          previous,
          change,
          mutationId: randomUUID(),
          now: at,
          attribution,
          invocationOrigin: attempt.origin,
        }),
      });
      const drafts: EventDraft[] = [];
      if (plan.kind === 'plan') {
        drafts.push(
          ...(plan.choice === 'detach'
            ? plan.detachTargets.map((child) =>
                revise(child.entry, {
                  status: null,
                  owner: null,
                  parent: { from: child.entry.parentEntryId ?? null, to: null },
                }),
              )
            : plan.openDescendants.map((child) =>
                revise(child.entry, {
                  status: {
                    from: child.entry.status,
                    to: plan.choice === 'complete' ? 'COMPLETED' : 'FAILED',
                  },
                  owner: null,
                  parent: null,
                }),
              )),
        );
      }
      const changed = revise(current.entry, decision);
      drafts.push(changed);
      if (
        changed.kind === 'entry_revision' &&
        decision.status?.to === 'IN_PROGRESS'
      )
        drafts.push(
          ...(await autoStart(
            tx,
            scopeId,
            changed.entry,
            attribution,
            attempt,
            at,
          )),
        );
      const sequence = await appendEvents(
        tx,
        attempt.ledger,
        drafts,
        new Date(at),
      );
      if (changed.kind !== 'entry_revision')
        throw refuse('STORAGE_UNAVAILABLE');
      return receiptOf(changed.entry, changed.mutation, sequence);
    },
  );
}

async function sequenceOf(
  tx: Prisma.TransactionClient,
  attempt: CloudLedgerAttempt,
): Promise<bigint> {
  const scope = await lockLedgerScope(tx, attempt.ledger.scope.ledgerId);
  if (scope === null) throw refuse('WRITER_UNAVAILABLE');
  return scope.acknowledgedSequence;
}
