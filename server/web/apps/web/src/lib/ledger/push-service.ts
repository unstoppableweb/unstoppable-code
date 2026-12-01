import { createHash } from 'node:crypto';
import {
  LedgerEntrySchema,
  isLedgerTerminalStatus,
  type LedgerActorRef,
  type LedgerEntry,
  type LedgerMutation,
  type LedgerScopeRef,
} from '@canopy/protocol/canopy-core';
import {
  LedgerActorRegisteredPayloadSchema,
  LedgerEntryRevisionPayloadSchema,
  LedgerEntryRevisionPayloadV2Schema,
  LedgerScopeLifecyclePayloadSchema,
  LedgerScopeRegisteredPayloadSchema,
  isLedgerCanonicalValue,
  isLedgerSyncGlobalVersion,
  isLedgerSyncOperationsVersion,
  toLedgerCanonicalJson,
  type LedgerEntryRevisionPayloadV2,
  type LedgerSyncEvent,
  type LedgerSyncPushRequest,
  type LedgerSyncPushResponse,
} from '@canopy/protocol/ledger-sync';
import type { z } from 'zod';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { ownsLedgerAccount } from './account-binding';
import { hasSummariesProhibition } from './audience';
import {
  invalidLedgerRequest,
  ledgerDivergentEvent,
  ledgerIllegalEvent,
  ledgerScopeNotRegistered,
  ledgerScopeProhibited,
  ledgerSequenceGap,
  ledgerStaleBinding,
  ledgerStaleWriter,
} from './errors';
import { containerMatchesScope } from './global-owner';
import {
  DB_ACTOR_KIND,
  DB_ATTRIBUTION_KIND,
  DB_ENTRY_TYPE,
  DB_EVENT_KIND,
  DB_STATUS,
  WIRE_SCOPE_KIND,
} from './kinds';
import { dropLedgerScopeAudiences } from './register-service';
import {
  isUniqueViolation,
  lockLedgerScope,
  type LockedLedgerScope,
} from './scope-lock';

/*
 * Applies a scope's outbox batch (phase 12, LD02). A batch is one scope's
 * contiguous events; it is applied whole or not at all. An exact replay of
 * acknowledged events returns the same watermark, and new events must
 * continue it without a gap. Every push re-applies the owner's organization
 * policy first: a `summaries` prohibition acknowledges nothing and removes
 * the scope's organization audience.
 *
 * A batch's schema version names its scope's kind: 1 for a task scope, 2 for
 * a global scope (CAN-4545). Every container an event names must be the
 * registered kind and, for a global scope, the owner its registration pinned.
 * A global scope has no lifecycle, so it is never archived or restored. A
 * push never grants or renews an audience; only a registration does.
 */

/** Interactive transaction budget for one batch of at most 100 events. */
const PUSH_TRANSACTION_TIMEOUT_MS = 20_000;

/** A scope's first sequence, and the step between consecutive events. */
const ONE = BigInt(1);

interface PreparedBase {
  readonly eventId: string;
  readonly sequence: bigint;
  readonly payloadHash: string;
  readonly occurredAt: Date;
}

/** An event's payload, parsed for its kind. */
type PreparedPayload =
  | {
      readonly kind: 'scope_registered';
      readonly payload: z.output<typeof LedgerScopeRegisteredPayloadSchema>;
    }
  | {
      readonly kind: 'actor_registered';
      readonly payload: z.output<typeof LedgerActorRegisteredPayloadSchema>;
    }
  | {
      readonly kind: 'entry_revision';
      readonly payload: LedgerEntryRevisionPayloadV2;
      readonly payloadSchemaVersion: 1 | 2;
    }
  | {
      readonly kind: 'scope_archived' | 'scope_restored';
      readonly payload: z.output<typeof LedgerScopeLifecyclePayloadSchema>;
    };

type PreparedEvent = PreparedBase & PreparedPayload;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Half of a surrogate pair on its own: not a character Postgres stores. */
const UNPAIRED_SURROGATE = /\p{Cs}/u;

function isStorableText(text: string): boolean {
  return !text.includes('\0') && !UNPAIRED_SURROGATE.test(text);
}

/**
 * Whether the database can store every key and string of a payload. The
 * contract bounds opaque IDs and settings by length only, and Postgres takes
 * neither U+0000 nor an unpaired surrogate in text or JSON.
 */
function isStorable(value: unknown): boolean {
  if (typeof value === 'string') return isStorableText(value);
  if (typeof value !== 'object' || value === null) return true;
  if (Array.isArray(value)) return value.every(isStorable);
  return Object.entries(value).every(
    ([key, member]) => isStorableText(key) && isStorable(member),
  );
}

/** The payload parsed strictly for the event's kind; null when it does not fit. */
function parsePayload(
  event: LedgerSyncEvent,
  schemaVersion: LedgerSyncPushRequest['schemaVersion'],
): PreparedPayload | null {
  switch (event.kind) {
    case 'scope_registered': {
      const parsed = LedgerScopeRegisteredPayloadSchema.safeParse(
        event.payload,
      );
      return parsed.success ? { kind: event.kind, payload: parsed.data } : null;
    }
    case 'actor_registered': {
      const parsed = LedgerActorRegisteredPayloadSchema.safeParse(
        event.payload,
      );
      return parsed.success ? { kind: event.kind, payload: parsed.data } : null;
    }
    case 'entry_revision': {
      if (!isLedgerSyncOperationsVersion(schemaVersion)) {
        const parsedV1 = LedgerEntryRevisionPayloadSchema.safeParse(
          event.payload,
        );
        if (!parsedV1.success) return null;
        // V1 is parsed with its frozen strict schema first. Normalize the
        // accepted shape to the V2 DTO for storage and common validation.
        const normalized = LedgerEntryRevisionPayloadV2Schema.safeParse(
          parsedV1.data,
        );
        return normalized.success
          ? {
              kind: event.kind,
              payload: normalized.data,
              payloadSchemaVersion: 1,
            }
          : null;
      }
      const parsedV2 = LedgerEntryRevisionPayloadV2Schema.safeParse(
        event.payload,
      );
      return parsedV2.success
        ? {
            kind: event.kind,
            payload: parsedV2.data,
            payloadSchemaVersion: 2,
          }
        : null;
    }
    case 'scope_archived':
    case 'scope_restored': {
      const parsed = LedgerScopeLifecyclePayloadSchema.safeParse(event.payload);
      return parsed.success ? { kind: event.kind, payload: parsed.data } : null;
    }
  }
}

/** Whether the envelope names the entry revision its payload carries, if any. */
function envelopeNamesPayload(
  event: LedgerSyncEvent,
  parsed: PreparedPayload,
): boolean {
  return parsed.kind === 'entry_revision'
    ? event.entryId === parsed.payload.entry.entryId &&
        event.entryRevision === parsed.payload.entry.revision
    : event.entryId === null && event.entryRevision === null;
}

/** The event's payload, parsed by kind once its hash checks out. */
function prepareEvent(
  event: LedgerSyncEvent,
  sequence: bigint,
  schemaVersion: LedgerSyncPushRequest['schemaVersion'],
): PreparedEvent {
  if (!isLedgerCanonicalValue(event.payload)) {
    throw invalidLedgerRequest(
      `Event ${event.scopeSequence} is not JSON data.`,
    );
  }
  const hashed = toLedgerCanonicalJson(event.payload);
  if (sha256Hex(hashed) !== event.payloadHash) {
    throw invalidLedgerRequest(
      `Event ${event.scopeSequence} does not match its payload hash.`,
    );
  }
  const parsed = parsePayload(event, schemaVersion);
  // What is stored must be what was hashed: a payload that parsing would
  // alter, such as untrimmed text, is not one the Ledger wrote.
  if (
    parsed === null ||
    toLedgerCanonicalJson(parsed.payload) !== hashed ||
    !envelopeNamesPayload(event, parsed) ||
    !isStorable(event.payload)
  ) {
    // The message names the event, never its content.
    throw ledgerIllegalEvent(
      `Event ${event.scopeSequence} has an invalid ${event.kind} payload.`,
    );
  }
  return {
    eventId: event.eventId,
    sequence,
    payloadHash: event.payloadHash,
    occurredAt: new Date(event.occurredAt),
    ...parsed,
  };
}

/** Contiguous, unique and hash-checked events, before any database work. */
function prepareBatch(request: LedgerSyncPushRequest): PreparedEvent[] {
  const prepared: PreparedEvent[] = [];
  const eventIds = new Set<string>();
  let previous: bigint | null = null;
  for (const event of request.events) {
    const sequence = BigInt(event.scopeSequence);
    if (sequence < ONE || (previous !== null && sequence !== previous + ONE)) {
      throw invalidLedgerRequest('Events must carry consecutive sequences.');
    }
    if (eventIds.has(event.eventId)) {
      throw invalidLedgerRequest('An event ID appears twice in the batch.');
    }
    eventIds.add(event.eventId);
    prepared.push(prepareEvent(event, sequence, request.schemaVersion));
    previous = sequence;
  }
  return prepared;
}

/** An actor of the scope, by the desktop's actor ID. */
interface ScopeActor {
  readonly id: number;
  readonly kind: string;
}

/** The indexed columns needed to validate a current parent relationship. */
interface ParentEntryRecord {
  readonly id: number;
  readonly externalId: string;
  readonly scopeId: number;
  readonly type: string;
  readonly parentEntryExternalId: string | null;
}

/** A moved subtree row whose open root-membership interval must be replaced. */
type SubtreeEntryRecord = ParentEntryRecord;

/** The account a batch is pushed for. */
type ScopeOwner = Pick<CurrentCanopyApiUser, 'id' | 'externalId'>;

/** Mirror state one batch reads and writes. */
class BatchApplier {
  private readonly actors = new Map<string, ScopeActor>();
  private authorityId: string | null;
  private state: 'ACTIVE' | 'ARCHIVED';

  constructor(
    private readonly tx: Prisma.TransactionClient,
    private readonly scope: LockedLedgerScope,
    private readonly owner: ScopeOwner,
  ) {
    this.authorityId = scope.authorityId;
    this.state = scope.state;
  }

  get scopeState(): 'ACTIVE' | 'ARCHIVED' {
    return this.state;
  }

  get scopeAuthorityId(): string | null {
    return this.authorityId;
  }

  async apply(event: PreparedEvent): Promise<void> {
    if (event.kind !== 'scope_registered' && this.authorityId === null) {
      throw ledgerIllegalEvent("A scope's first event must register it.");
    }
    // The desktop refuses every write to an archived scope; so does its
    // mirror, until an event restores the scope.
    if (
      this.state === 'ARCHIVED' &&
      (event.kind === 'actor_registered' || event.kind === 'entry_revision')
    ) {
      throw ledgerIllegalEvent('An archived scope takes no entries.');
    }
    switch (event.kind) {
      case 'scope_registered':
        await this.registerScope(event);
        break;
      case 'actor_registered':
        await this.registerActor(event);
        break;
      case 'entry_revision':
        await this.applyRevision(event);
        break;
      case 'scope_archived':
      case 'scope_restored':
        this.applyLifecycle(event);
        break;
    }
    await this.tx.ledgerReplicationEvent.create({
      data: {
        externalId: event.eventId,
        scopeId: this.scope.id,
        scopeSequence: event.sequence,
        kind: DB_EVENT_KIND[event.kind],
        payloadHash: event.payloadHash,
        writerEpoch: this.scope.writerEpoch,
        occurredAt: event.occurredAt,
      },
    });
  }

  private async registerScope(
    event: Extract<PreparedEvent, { kind: 'scope_registered' }>,
  ): Promise<void> {
    const { scope, accountId } = event.payload;
    if (
      event.sequence !== ONE ||
      this.authorityId !== null ||
      scope.ledgerId !== this.scope.externalId ||
      !this.namesOwnContainer(scope)
    ) {
      throw ledgerIllegalEvent(
        'The scope registration does not match the registered scope.',
      );
    }
    // A scope only ever syncs to the account it was first used under (LD02).
    // One first used signed out names no account and never uploads.
    if (accountId === null) {
      throw ledgerIllegalEvent('The scope was first used signed out.');
    }
    // The batch names the caller's account; the scope's first event must
    // too, or name a guest account since merged into the caller's.
    if (!(await ownsLedgerAccount(this.tx, this.owner, accountId))) {
      throw ledgerIllegalEvent(
        'The scope was first used under another account.',
      );
    }
    this.authorityId = scope.authorityId;
  }

  /**
   * Whether the reference names a container of the registered kind and, for
   * a global scope, of the pinned owner.
   */
  private namesOwnContainer(ref: LedgerScopeRef): boolean {
    return containerMatchesScope(
      ref.container,
      this.scope,
      WIRE_SCOPE_KIND[this.scope.kind],
    );
  }

  /**
   * A rebind moves a scope to another container, never to another kind, and
   * a global scope never to another owner.
   */
  private assertOwnScope(ref: LedgerScopeRef): void {
    if (
      ref.ledgerId !== this.scope.externalId ||
      ref.authorityId !== this.authorityId ||
      !this.namesOwnContainer(ref)
    ) {
      throw ledgerIllegalEvent('The event names another scope.');
    }
  }

  private async registerActor(
    event: Extract<PreparedEvent, { kind: 'actor_registered' }>,
  ): Promise<void> {
    const { actor, displayName } = event.payload;
    if (actor.authorityId !== this.authorityId) {
      throw ledgerIllegalEvent('The actor belongs to another authority.');
    }
    const existing = await this.tx.ledgerActor.findUnique({
      where: {
        scopeId_externalId: {
          scopeId: this.scope.id,
          externalId: actor.actorId,
        },
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw ledgerDivergentEvent('The actor is already registered.');
    }
    const created = await this.tx.ledgerActor.create({
      data: {
        externalId: actor.actorId,
        scopeId: this.scope.id,
        kind: DB_ACTOR_KIND[actor.kind],
        displayName,
      },
      select: { id: true, kind: true },
    });
    this.actors.set(actor.actorId, created);
  }

  /** A registered actor of this scope, matching the reference's kind. */
  private async actor(ref: LedgerActorRef): Promise<ScopeActor> {
    let actor = this.actors.get(ref.actorId);
    if (actor === undefined) {
      const found = await this.tx.ledgerActor.findUnique({
        where: {
          scopeId_externalId: {
            scopeId: this.scope.id,
            externalId: ref.actorId,
          },
        },
        select: { id: true, kind: true },
      });
      if (found === null) {
        throw ledgerIllegalEvent('The event names an unregistered actor.');
      }
      actor = found;
      this.actors.set(ref.actorId, actor);
    }
    if (
      actor.kind !== DB_ACTOR_KIND[ref.kind] ||
      ref.authorityId !== this.authorityId
    ) {
      throw ledgerIllegalEvent('The event names an actor of another kind.');
    }
    return actor;
  }

  /** Every actor an entry and its mutation name must be registered. */
  private async checkActors(
    entry: LedgerEntry,
    mutation: LedgerMutation,
  ): Promise<{ author: ScopeActor; owner: ScopeActor }> {
    const author = await this.actor(entry.author);
    const owner = await this.actor(entry.owner);
    await this.actor(entry.attribution.effectiveActor);
    await this.actor(entry.attribution.recordedBy);
    await this.actor(mutation.attribution.effectiveActor);
    await this.actor(mutation.attribution.recordedBy);
    if (mutation.owner !== undefined) {
      await this.actor(mutation.owner.to);
      if (mutation.owner.from !== null) await this.actor(mutation.owner.from);
    }
    return { author, owner };
  }

  private async applyRevision(
    event: Extract<PreparedEvent, { kind: 'entry_revision' }>,
  ): Promise<void> {
    const { entry, mutation } = event.payload;
    this.assertOwnScope(entry.scope);
    if (
      mutation.entryId !== entry.entryId ||
      mutation.revision !== entry.revision
    ) {
      throw ledgerIllegalEvent('The mutation does not match its entry.');
    }
    const { author, owner } = await this.checkActors(entry, mutation);
    if (entry.revision === 1) {
      await this.createEntry(
        event,
        entry,
        mutation,
        author,
        owner,
        event.payloadSchemaVersion,
      );
    } else {
      await this.updateEntry(
        event,
        entry,
        mutation,
        owner,
        event.payloadSchemaVersion,
      );
    }
  }

  private async createEntry(
    event: PreparedEvent,
    entry: LedgerEntry,
    mutation: LedgerMutation,
    author: ScopeActor,
    owner: ScopeActor,
    payloadSchemaVersion: 1 | 2,
  ): Promise<void> {
    if (mutation.kind !== 'create' || mutation.previousRevision !== null) {
      throw ledgerIllegalEvent('A first revision must be a creation.');
    }
    if (!describesCreation(entry, mutation)) {
      throw ledgerIllegalEvent(
        'A first revision records the status and owner it starts with.',
      );
    }
    const existing = await this.tx.ledgerEntry.findUnique({
      where: { externalId: entry.entryId },
      select: { id: true },
    });
    if (existing !== null) {
      throw ledgerDivergentEvent('The entry already exists.');
    }
    await this.assertCorrects(entry.supersedesEntryId);
    const parentEntryExternalId =
      payloadSchemaVersion === 2 ? (entry.parentEntryId ?? null) : null;
    if (
      mutation.parent !== undefined &&
      (mutation.parent.from !== null ||
        mutation.parent.to !== parentEntryExternalId)
    ) {
      throw ledgerIllegalEvent(
        'The creation mutation does not match its parent.',
      );
    }
    if (payloadSchemaVersion === 2 || parentEntryExternalId !== null) {
      await this.assertValidParent(
        entry.type,
        parentEntryExternalId,
        undefined,
      );
    }
    const created = await this.tx.ledgerEntry.create({
      data: {
        externalId: entry.entryId,
        scopeId: this.scope.id,
        authorActorId: author.id,
        ownerActorId: owner.id,
        type: DB_ENTRY_TYPE[entry.type],
        status: DB_STATUS[entry.status],
        attributionKind: DB_ATTRIBUTION_KIND[entry.attribution.kind],
        revision: entry.revision,
        title: entry.title,
        content: entry.content,
        highlightsText: entry.highlights.join('\n'),
        supersedesEntryExternalId: entry.supersedesEntryId ?? null,
        parentEntryExternalId,
        entryCreatedAt: new Date(entry.createdAt),
        entryUpdatedAt: new Date(entry.updatedAt),
      },
      select: { id: true },
    });
    const versionId = await this.insertVersion(
      created.id,
      event,
      parentEntryExternalId === null
        ? entry
        : { ...entry, parentEntryId: parentEntryExternalId },
      mutation,
      owner,
    );
    const rootEntryExternalId =
      parentEntryExternalId === null
        ? entry.entryId
        : await this.currentRootForEntry(parentEntryExternalId);
    await this.tx.ledgerEntryRoot.create({
      data: {
        scopeId: this.scope.id,
        entryId: created.id,
        rootEntryExternalId,
        fromVersionId: versionId,
        toVersionId: null,
      },
    });
  }

  /**
   * A correction links an entry of its own scope, which an earlier event
   * created. One in another scope reads as missing, as it does on the desktop.
   */
  private async assertCorrects(entryId: string | undefined): Promise<void> {
    if (entryId === undefined) return;
    const corrected = await this.tx.ledgerEntry.findUnique({
      where: { externalId: entryId },
      select: { scopeId: true },
    });
    if (corrected?.scopeId !== this.scope.id) {
      throw ledgerIllegalEvent(
        'The entry corrects an entry the scope does not hold.',
      );
    }
  }

  private async updateEntry(
    event: PreparedEvent,
    entry: LedgerEntry,
    mutation: LedgerMutation,
    owner: ScopeActor,
    payloadSchemaVersion: 1 | 2,
  ): Promise<void> {
    const current = await this.tx.ledgerEntry.findUnique({
      where: { externalId: entry.entryId },
      select: {
        id: true,
        scopeId: true,
        revision: true,
        parentEntryExternalId: true,
        versions: {
          where: { revision: entry.revision - 1 },
          select: { entryJson: true },
        },
      },
    });
    if (current === null || current.scopeId !== this.scope.id) {
      throw ledgerIllegalEvent('The revision updates an unknown entry.');
    }
    const previous = current.versions[0]?.entryJson;
    if (
      current.revision !== entry.revision - 1 ||
      mutation.kind !== 'update' ||
      mutation.previousRevision !== current.revision ||
      previous === undefined
    ) {
      throw ledgerIllegalEvent('The revision does not follow the last one.');
    }
    const before = parseStoredEntry(previous);
    if (isLedgerTerminalStatus(before.status)) {
      throw ledgerIllegalEvent('A closed entry cannot change.');
    }
    if ((before.parentEntryId ?? null) !== current.parentEntryExternalId) {
      throw ledgerIllegalEvent(
        'The current parent does not match its revision.',
      );
    }
    if (
      !sameImmutableFields(before, entry) ||
      !(payloadSchemaVersion === 2
        ? describesV2Change(before, entry, mutation)
        : describesChange(before, entry, mutation))
    ) {
      // Version 1 batches keep the message they always had.
      throw ledgerIllegalEvent(
        payloadSchemaVersion === 2
          ? 'The revision does not describe a supported change.'
          : 'The revision changes more than status and owner.',
      );
    }
    const nextParentEntryExternalId =
      payloadSchemaVersion === 2
        ? (entry.parentEntryId ?? null)
        : current.parentEntryExternalId;
    const parentChanged =
      current.parentEntryExternalId !== nextParentEntryExternalId;
    const movedSubtree = parentChanged
      ? await this.subtreeEntries(entry.entryId)
      : [];
    if (payloadSchemaVersion === 2) {
      await this.assertValidParent(
        entry.type,
        nextParentEntryExternalId,
        entry.entryId,
      );
    }
    const nextEntry: LedgerEntry =
      payloadSchemaVersion === 1 && current.parentEntryExternalId !== null
        ? { ...entry, parentEntryId: current.parentEntryExternalId }
        : entry;
    await this.tx.ledgerEntry.update({
      where: { id: current.id },
      data: {
        ownerActorId: owner.id,
        status: DB_STATUS[entry.status],
        revision: entry.revision,
        parentEntryExternalId: nextParentEntryExternalId,
        entryUpdatedAt: new Date(entry.updatedAt),
      },
    });
    const versionId = await this.insertVersion(
      current.id,
      event,
      nextEntry,
      mutation,
      owner,
    );
    if (parentChanged) {
      const newRootEntryExternalId =
        nextParentEntryExternalId === null
          ? entry.entryId
          : await this.currentRootForEntry(nextParentEntryExternalId);
      await this.moveSubtreeRoots(
        movedSubtree,
        newRootEntryExternalId,
        versionId,
      );
    }
  }

  private async insertVersion(
    entryId: number,
    event: PreparedEvent,
    entry: LedgerEntry,
    mutation: LedgerMutation,
    owner: ScopeActor,
  ): Promise<bigint> {
    const version = await this.tx.ledgerEntryVersion.create({
      data: {
        entryId,
        scopeId: this.scope.id,
        revision: entry.revision,
        scopeSequence: event.sequence,
        status: DB_STATUS[entry.status],
        ownerActorId: owner.id,
        entryUpdatedAt: new Date(entry.updatedAt),
        entryJson: entry,
        mutationJson: mutation,
      },
      select: { id: true },
    });
    return version.id;
  }

  /** Validates the current parent tree without requiring that the parent be open. */
  private async assertValidParent(
    childType: LedgerEntry['type'],
    parentEntryExternalId: string | null,
    movingEntryExternalId: string | undefined,
  ): Promise<void> {
    if (childType === 'OPERATION' || childType === 'SUMMARY') {
      if (parentEntryExternalId !== null) {
        throw ledgerIllegalEvent('This entry type cannot have a parent.');
      }
      return;
    }
    let parentTaskDepth = 0;
    if (parentEntryExternalId !== null) {
      const parent = await this.parentEntry(parentEntryExternalId);
      if (parent === null || parent.scopeId !== this.scope.id) {
        throw ledgerIllegalEvent('The parent entry is not in this scope.');
      }
      if (parent.type !== 'OPERATION' && parent.type !== 'TASK') {
        throw ledgerIllegalEvent('The parent entry has an invalid type.');
      }

      if (movingEntryExternalId !== undefined) {
        const visited = new Set<string>();
        let ancestor: ParentEntryRecord | null = parent;
        while (ancestor !== null) {
          if (
            ancestor.externalId === movingEntryExternalId ||
            visited.has(ancestor.externalId)
          ) {
            throw ledgerIllegalEvent('The parent change would create a cycle.');
          }
          visited.add(ancestor.externalId);
          if (ancestor.parentEntryExternalId === null) break;
          ancestor = await this.parentEntry(ancestor.parentEntryExternalId);
          if (ancestor === null || ancestor.scopeId !== this.scope.id) {
            throw ledgerIllegalEvent('The parent chain is incomplete.');
          }
        }
      }
      if (childType === 'TASK') {
        parentTaskDepth = await this.taskAncestorDepth(parent);
      }
    }
    if (childType === 'TASK') {
      const movedTaskDepth =
        movingEntryExternalId === undefined
          ? 0
          : await this.maxTaskDescendantDepth(movingEntryExternalId);
      if (parentTaskDepth + 1 + movedTaskDepth > 2) {
        throw ledgerIllegalEvent('The task hierarchy is too deep.');
      }
    }
  }

  /** Finds an entry's indexed current projection, including across scopes. */
  private async parentEntry(
    externalId: string,
  ): Promise<ParentEntryRecord | null> {
    return this.tx.ledgerEntry.findUnique({
      where: { externalId },
      select: {
        id: true,
        externalId: true,
        scopeId: true,
        type: true,
        parentEntryExternalId: true,
      },
    });
  }

  /** Counts TASK ancestors; an OPERATION is the top of a task chain. */
  private async taskAncestorDepth(parent: ParentEntryRecord): Promise<number> {
    const visited = new Set<string>();
    let current: ParentEntryRecord | null = parent;
    let depth = 0;
    while (current !== null) {
      if (visited.has(current.externalId)) {
        throw ledgerIllegalEvent('The parent chain contains a cycle.');
      }
      visited.add(current.externalId);
      if (current.type === 'OPERATION') return depth;
      if (current.type !== 'TASK') {
        throw ledgerIllegalEvent('The parent chain has an invalid type.');
      }
      depth += 1;
      if (depth > 2)
        throw ledgerIllegalEvent('The task hierarchy is too deep.');
      if (current.parentEntryExternalId === null) {
        current = null;
      } else {
        const ancestor = await this.parentEntry(current.parentEntryExternalId);
        if (ancestor === null || ancestor.scopeId !== this.scope.id) {
          throw ledgerIllegalEvent('The parent chain is incomplete.');
        }
        current = ancestor;
      }
    }
    return depth;
  }

  /** Maximum TASK-only depth below a moved task, excluding the moved task. */
  private async maxTaskDescendantDepth(
    entryExternalId: string,
  ): Promise<number> {
    const visited = new Set<string>([entryExternalId]);
    const visit = async (
      parentExternalId: string,
      taskDepth: number,
    ): Promise<number> => {
      const children = await this.tx.ledgerEntry.findMany({
        where: {
          scopeId: this.scope.id,
          parentEntryExternalId: parentExternalId,
        },
        select: {
          id: true,
          externalId: true,
          scopeId: true,
          type: true,
          parentEntryExternalId: true,
        },
      });
      let maximum = taskDepth;
      for (const child of children) {
        if (visited.has(child.externalId)) {
          throw ledgerIllegalEvent('The parent tree contains a cycle.');
        }
        visited.add(child.externalId);
        const childTaskDepth = taskDepth + (child.type === 'TASK' ? 1 : 0);
        maximum = Math.max(
          maximum,
          await visit(child.externalId, childTaskDepth),
        );
      }
      return maximum;
    };
    return visit(entryExternalId, 0);
  }

  /** Returns a moved entry and all its descendants, regardless of status. */
  private async subtreeEntries(
    entryExternalId: string,
  ): Promise<SubtreeEntryRecord[]> {
    const root = await this.parentEntry(entryExternalId);
    if (root === null || root.scopeId !== this.scope.id) {
      throw ledgerIllegalEvent('The moved entry is not in this scope.');
    }
    const visited = new Set<string>([entryExternalId]);
    const result: SubtreeEntryRecord[] = [root];
    const visit = async (parentExternalId: string): Promise<void> => {
      const children = await this.tx.ledgerEntry.findMany({
        where: {
          scopeId: this.scope.id,
          parentEntryExternalId: parentExternalId,
        },
        select: {
          id: true,
          externalId: true,
          scopeId: true,
          type: true,
          parentEntryExternalId: true,
        },
      });
      for (const child of children) {
        if (visited.has(child.externalId)) {
          throw ledgerIllegalEvent('The parent tree contains a cycle.');
        }
        visited.add(child.externalId);
        result.push(child);
        await visit(child.externalId);
      }
    };
    await visit(entryExternalId);
    return result;
  }

  /** The open root currently assigned to an existing entry. */
  private async currentRootForEntry(entryExternalId: string): Promise<string> {
    const entry = await this.parentEntry(entryExternalId);
    if (entry === null || entry.scopeId !== this.scope.id) {
      throw ledgerIllegalEvent('The parent entry is not in this scope.');
    }
    const roots = await this.tx.ledgerEntryRoot.findMany({
      where: {
        scopeId: this.scope.id,
        entryId: entry.id,
        toVersionId: null,
      },
      select: { rootEntryExternalId: true },
    });
    if (roots.length !== 1) {
      throw ledgerIllegalEvent('The parent entry has an invalid current root.');
    }
    const [root] = roots;
    if (root === undefined) {
      throw ledgerIllegalEvent('The parent entry has an invalid current root.');
    }
    return root.rootEntryExternalId;
  }

  /** Closes only open intervals, then opens their replacements at one version. */
  private async moveSubtreeRoots(
    subtree: readonly SubtreeEntryRecord[],
    rootEntryExternalId: string,
    versionId: bigint,
  ): Promise<void> {
    const entryIds = subtree.map((entry) => entry.id);
    const openRoots = await this.tx.ledgerEntryRoot.findMany({
      where: {
        scopeId: this.scope.id,
        entryId: { in: entryIds },
        toVersionId: null,
      },
      select: { entryId: true },
    });
    const counts = new Map<number, number>();
    for (const root of openRoots) {
      counts.set(root.entryId, (counts.get(root.entryId) ?? 0) + 1);
    }
    if (entryIds.some((entryId) => counts.get(entryId) !== 1)) {
      throw ledgerIllegalEvent(
        'The moved subtree has an invalid root history.',
      );
    }
    const closed = await this.tx.ledgerEntryRoot.updateMany({
      where: {
        scopeId: this.scope.id,
        entryId: { in: entryIds },
        toVersionId: null,
      },
      data: { toVersionId: versionId },
    });
    if (closed.count !== entryIds.length) {
      throw ledgerIllegalEvent('The moved subtree root history changed.');
    }
    await this.tx.ledgerEntryRoot.createMany({
      data: subtree.map((entry) => ({
        scopeId: this.scope.id,
        entryId: entry.id,
        rootEntryExternalId,
        fromVersionId: versionId,
        toVersionId: null,
      })),
    });
  }

  private applyLifecycle(
    event: Extract<
      PreparedEvent,
      { kind: 'scope_archived' | 'scope_restored' }
    >,
  ): void {
    // A global scope has no container that could be archived.
    if (this.scope.kind === 'GLOBAL') {
      throw ledgerIllegalEvent('A global scope is never archived or restored.');
    }
    this.assertOwnScope(event.payload.scope);
    // The desktop numbers a lifecycle event only when the state changes.
    if (event.kind === 'scope_archived') {
      if (this.state === 'ARCHIVED') {
        throw ledgerIllegalEvent('The scope is already archived.');
      }
      this.state = 'ARCHIVED';
      return;
    }
    if (this.state === 'ACTIVE') {
      throw ledgerIllegalEvent('The scope is not archived.');
    }
    this.state = 'ACTIVE';
  }
}

function parseStoredEntry(value: Prisma.JsonValue): LedgerEntry {
  return LedgerEntrySchema.parse(value);
}

/** What a revision may never change: everything but status, owner, parent and time. */
function immutableFields(entry: LedgerEntry): string {
  return toLedgerCanonicalJson({
    entryId: entry.entryId,
    ledgerId: entry.scope.ledgerId,
    authorityId: entry.scope.authorityId,
    createdAt: entry.createdAt,
    author: entry.author,
    authorDetails: entry.authorDetails,
    type: entry.type,
    title: entry.title,
    content: entry.content,
    highlights: entry.highlights,
    referenceFiles: entry.referenceFiles,
    origin: entry.origin,
    attribution: entry.attribution,
    supersedesEntryId: entry.supersedesEntryId,
  });
}

function sameImmutableFields(before: LedgerEntry, after: LedgerEntry): boolean {
  return immutableFields(before) === immutableFields(after);
}

/** Whether a creation records the status and owner its entry starts with. */
function describesCreation(
  entry: LedgerEntry,
  mutation: LedgerMutation,
): boolean {
  return (
    mutation.status?.from === null &&
    mutation.status.to === entry.status &&
    mutation.owner?.from === null &&
    mutation.owner.to.actorId === entry.owner.actorId
  );
}

/**
 * Whether the mutation records exactly the status and owner change between
 * the two revisions. A revision always changes one of them.
 */
function describesChange(
  before: LedgerEntry,
  after: LedgerEntry,
  mutation: LedgerMutation,
): boolean {
  const statusChanged = before.status !== after.status;
  const ownerChanged = before.owner.actorId !== after.owner.actorId;
  if (!statusChanged && !ownerChanged) return false;
  const statusRecorded = statusChanged
    ? mutation.status?.from === before.status &&
      mutation.status.to === after.status
    : mutation.status === undefined;
  const ownerRecorded = ownerChanged
    ? mutation.owner?.from?.actorId === before.owner.actorId &&
      mutation.owner.to.actorId === after.owner.actorId
    : mutation.owner === undefined;
  return statusRecorded && ownerRecorded;
}

/**
 * V2 may also change parent, and a left-open-only revision is meaningful
 * even when status, owner and parent are unchanged.
 */
function describesV2Change(
  before: LedgerEntry,
  after: LedgerEntry,
  mutation: LedgerMutation,
): boolean {
  const statusChanged = before.status !== after.status;
  const ownerChanged = before.owner.actorId !== after.owner.actorId;
  const parentFrom = before.parentEntryId ?? null;
  const parentTo = after.parentEntryId ?? null;
  const parentChanged = parentFrom !== parentTo;
  const hasStateChange = statusChanged || ownerChanged || parentChanged;
  if (!hasStateChange) {
    return (
      mutation.leftOpen !== undefined &&
      mutation.status === undefined &&
      mutation.owner === undefined &&
      mutation.parent === undefined
    );
  }

  const statusRecorded = statusChanged
    ? mutation.status?.from === before.status &&
      mutation.status.to === after.status
    : mutation.status === undefined;
  const ownerRecorded = ownerChanged
    ? mutation.owner?.from?.actorId === before.owner.actorId &&
      mutation.owner.to.actorId === after.owner.actorId
    : mutation.owner === undefined;
  const parentRecorded = parentChanged
    ? mutation.parent?.from === parentFrom && mutation.parent.to === parentTo
    : mutation.parent === undefined;
  return statusRecorded && ownerRecorded && parentRecorded;
}

/** An acknowledged event resent in a batch must match what was stored. */
async function verifyReplay(
  tx: Prisma.TransactionClient,
  scopeId: number,
  replayed: readonly PreparedEvent[],
): Promise<void> {
  const first = replayed[0];
  const last = replayed.at(-1);
  if (first === undefined || last === undefined) return;
  const stored = await tx.ledgerReplicationEvent.findMany({
    where: {
      scopeId,
      scopeSequence: { gte: first.sequence, lte: last.sequence },
    },
    select: {
      externalId: true,
      scopeSequence: true,
      kind: true,
      payloadHash: true,
    },
  });
  const bySequence = new Map(
    stored.map((event) => [event.scopeSequence.toString(), event]),
  );
  for (const event of replayed) {
    const match = bySequence.get(event.sequence.toString());
    if (
      match === undefined ||
      match.externalId !== event.eventId ||
      match.kind !== DB_EVENT_KIND[event.kind] ||
      match.payloadHash !== event.payloadHash
    ) {
      throw ledgerDivergentEvent(
        `Event ${event.sequence.toString()} differs from the one acknowledged.`,
      );
    }
  }
}

async function applyBatch(
  tx: Prisma.TransactionClient,
  user: ScopeOwner,
  request: LedgerSyncPushRequest,
  prepared: readonly PreparedEvent[],
): Promise<LedgerSyncPushResponse> {
  const scope = await lockLedgerScope(tx, request.ledgerId);
  if (scope === null || scope.userId !== user.id) {
    throw ledgerScopeNotRegistered();
  }
  // Versions per kind of scope; a batch never carries the other's.
  if (
    isLedgerSyncGlobalVersion(request.schemaVersion) !==
    (scope.kind === 'GLOBAL')
  ) {
    throw invalidLedgerRequest(
      "The batch's schema version does not match its scope.",
    );
  }
  if (String(scope.writerEpoch) !== request.writerEpoch) {
    throw ledgerStaleWriter();
  }
  const acknowledged = scope.acknowledgedSequence;
  if (BigInt(request.acknowledgedSequence) > acknowledged) {
    // The mirror holds less than the desktop saw acknowledged.
    throw ledgerSequenceGap(acknowledged + ONE);
  }
  const replayed = prepared.filter((event) => event.sequence <= acknowledged);
  await verifyReplay(tx, scope.id, replayed);
  const fresh = prepared.filter((event) => event.sequence > acknowledged);
  const first = fresh[0];
  if (first !== undefined && first.sequence !== acknowledged + ONE) {
    throw ledgerSequenceGap(acknowledged + ONE);
  }
  const applier = new BatchApplier(tx, scope, user);
  for (const event of fresh) await applier.apply(event);
  const last = fresh.at(-1);
  if (last !== undefined) {
    await tx.ledgerScope.update({
      where: { id: scope.id },
      data: {
        acknowledgedSequence: last.sequence,
        state: applier.scopeState,
        authorityId: applier.scopeAuthorityId,
      },
    });
  }
  return {
    ledgerId: request.ledgerId,
    acknowledgedSequence: (last?.sequence ?? acknowledged).toString(),
    applied: fresh.length,
    replayed: replayed.length,
  };
}

/**
 * Applies one batch inside the caller's transaction, after the caller has
 * applied the summaries policy: what the web core's cloud writer appends
 * goes through the same checks as a device's push (CAN-6422). A unique
 * violation is left to the caller, as the transaction fails with it.
 */
export async function applyLedgerPushInTransaction(
  tx: Prisma.TransactionClient,
  user: ScopeOwner,
  request: LedgerSyncPushRequest,
): Promise<LedgerSyncPushResponse> {
  if (request.accountId !== user.externalId) throw ledgerStaleBinding();
  return applyBatch(tx, user, request, prepareBatch(request));
}

/**
 * Applies one batch for its owner. Refusals are `LedgerSyncError`s; a refused
 * batch applies and acknowledges nothing.
 */
export async function pushLedgerEvents(
  user: ScopeOwner,
  request: LedgerSyncPushRequest,
): Promise<LedgerSyncPushResponse> {
  if (request.accountId !== user.externalId) throw ledgerStaleBinding();
  // Policy first, so no batch, however malformed, keeps the audience alive.
  if (await hasSummariesProhibition(user.id)) {
    await dropLedgerScopeAudiences(user, request.ledgerId);
    throw ledgerScopeProhibited();
  }
  const prepared = prepareBatch(request);
  try {
    return await prisma.$transaction(
      (tx) => applyBatch(tx, user, request, prepared),
      { timeout: PUSH_TRANSACTION_TIMEOUT_MS },
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw ledgerDivergentEvent('An event or entry ID is already in use.');
    }
    throw error;
  }
}
