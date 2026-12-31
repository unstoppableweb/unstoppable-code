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

const CLOUD_WRITER_LABEL = 'Cloud';
const CLOUD_WRITER_DEVICE_ID = 'canopy-cloud';
const USER_ACTOR_DISPLAY_NAME = 'You';
const USER_ACTOR_ORIGIN_KEY = 'user:cloud';
const DEFAULT_ACTOR_NAMES: Readonly<
  Record<Exclude<LedgerActorKind, 'user'>, string>
> = {
  chat: 'Chat',
  pipeline_agent: 'Workflow agent',
  managed_delegation: 'Delegate',
  background: 'Background task',
  ledger_sidecar: 'Feed sidecar',
};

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

export interface CloudLedgerAccount {
  readonly id: number;
  readonly externalId: string;
}

export interface CloudLedgerScope {
  readonly account: CloudLedgerAccount;
  readonly owner: LedgerGlobalOwner;
  readonly scope: LedgerScopeRef;
  readonly userActor: LedgerActorRef;
}

export interface CloudLedgerAttempt {
  readonly attemptKey: string;
  readonly ledger: CloudLedgerScope;
  readonly actor: LedgerActorRef;
  readonly authorDetails: LedgerAuthorDetails;
  readonly origin: LedgerOrigin;
  readonly secretValues: readonly string[];
}

function derivedUuid(...parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update(parts.join('\u0000'), 'utf8')
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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

function canonicalJson(payload: unknown): string {
  if (!isLedgerCanonicalValue(payload)) throw refuse('INVALID_INPUT');
  return toLedgerCanonicalJson(payload);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function assertMayWrite(account: CloudLedgerAccount): Promise<void> {
  if (await hasSummariesProhibition(account.id))
    throw refuse('WRITER_UNAVAILABLE');
}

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

async function readAncestry(
  tx: Prisma.TransactionClient,
  scopeId: number,
  entryId: string,
): Promise<Map<string, CurrentEntry>> {
  const found = new Map<string, CurrentEntry>();
  let next: string | undefined = entryId;
  for (let depth = 0; next !== undefined && depth < 5; depth += 1) {
    if (found.has(next)) break;
    const current = await readEntry(tx, scopeId, next);
    if (current === undefined) break;
    found.set(next, current);
    next = current.entry.parentEntryId;
  }
  return found;
}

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

function attributionOf(attempt: CloudLedgerAttempt): LedgerAttribution {
  return {
    kind: 'self_reported',
    effectiveActor: attempt.actor,
    recordedBy: attempt.actor,
    executorDetails: attempt.authorDetails,
  };
}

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

export function cloudLedgerOwnerActors(
  attempt: CloudLedgerAttempt,
): readonly { readonly actor: LedgerActorRef; readonly isSelf: boolean }[] {
  return [
    { actor: attempt.actor, isSelf: true },
    { actor: attempt.ledger.userActor, isSelf: false },
  ];
}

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
    syncState: 'mirrored',
  };
}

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
