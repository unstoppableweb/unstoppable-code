import {
  LEDGER_LIMITS,
  LedgerEntrySchema,
  LedgerMutationSchema,
  LedgerV1EntrySchema,
  LedgerV1MutationSchema,
  type LedgerActorRef,
  type LedgerEntry,
  type LedgerMutation,
  type LedgerV1Entry,
  type LedgerV1Mutation,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerMirrorActorLabel,
  LedgerMirrorEntryResponse,
  LedgerMirrorEntryResponseV2,
  LedgerMirrorReadVersion,
  LedgerMirrorSource,
} from '@canopy/protocol/ledger-sync';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { canReadAudience, canReadGlobalAudience } from './audience';
import { ledgerEntryNotFound } from './errors';
import { pinnedGlobalOwner, visibleOrganizationNames } from './global-owner';
import { WIRE_ACTOR_KIND, WIRE_SCOPE_KIND } from './kinds';
import { ownDeviceSource, teammateSource } from './source';

/*
 * One mirrored entry with where it came from and a page of its history
 * (phase 12). The reader is its owner on any device, or a teammate an
 * organization audience admits right now. Everything else, including an
 * unknown ID, is the same opaque 404.
 *
 * A global entry (CAN-4545) exists only for a version-2 read: at version 1,
 * even its owner gets the 404. A teammate reads one only through its global
 * audience, never a project's; a task entry never through a global one.
 */

type Reader = Pick<CurrentCanopyApiUser, 'id'>;

export interface LedgerEntryHistoryOptions {
  /** Return operations, parent fields, and their mutations. */
  readonly operations?: boolean;
  /** Read mutations below this revision; the newest first. */
  readonly beforeRevision?: number;
  readonly limit?: number;
  /** The negotiated read version; 1 (the default) never reads a global entry. */
  readonly readVersion?: LedgerMirrorReadVersion;
}

type LedgerEntryHistoryV1Options = LedgerEntryHistoryOptions & {
  readonly operations?: false;
};

type LedgerEntryHistoryV2Options = LedgerEntryHistoryOptions & {
  readonly operations: true;
};

function mutationActors(mutation: LedgerMutation): LedgerActorRef[] {
  return [
    mutation.attribution.effectiveActor,
    mutation.attribution.recordedBy,
    ...(mutation.owner === undefined
      ? []
      : [
          mutation.owner.to,
          ...(mutation.owner.from === null ? [] : [mutation.owner.from]),
        ]),
  ];
}

function entryActors(entry: LedgerEntry): LedgerActorRef[] {
  return [
    entry.author,
    entry.owner,
    entry.attribution.effectiveActor,
    entry.attribution.recordedBy,
  ];
}

function toV1Entry(entry: LedgerEntry): LedgerV1Entry {
  const { parentEntryId: omittedParent, ...withoutParent } = entry;
  void omittedParent;
  return LedgerV1EntrySchema.parse(withoutParent);
}

function toV1Mutation(mutation: LedgerMutation): LedgerV1Mutation {
  const {
    parent: omittedParent,
    leftOpen: omittedLeftOpen,
    ...withoutV2Fields
  } = mutation;
  void omittedParent;
  void omittedLeftOpen;
  return LedgerV1MutationSchema.parse(withoutV2Fields);
}

function v1HistoryMutations(
  mutations: readonly LedgerMutation[],
): LedgerV1Mutation[] {
  return mutations.flatMap((mutation): LedgerV1Mutation[] => {
    if (
      mutation.kind === 'update' &&
      mutation.status === undefined &&
      mutation.owner === undefined
    ) {
      return [];
    }
    return [toV1Mutation(mutation)];
  });
}

export function getLedgerMirrorEntry(
  reader: Reader,
  entryId: string,
  options: LedgerEntryHistoryV2Options,
  now?: Date,
): Promise<LedgerMirrorEntryResponseV2>;
export function getLedgerMirrorEntry(
  reader: Reader,
  entryId: string,
  options?: LedgerEntryHistoryV1Options,
  now?: Date,
): Promise<LedgerMirrorEntryResponse>;
export function getLedgerMirrorEntry(
  reader: Reader,
  entryId: string,
  options: LedgerEntryHistoryOptions,
  now?: Date,
): Promise<LedgerMirrorEntryResponse | LedgerMirrorEntryResponseV2>;
export async function getLedgerMirrorEntry(
  reader: Reader,
  entryId: string,
  options: LedgerEntryHistoryOptions = {},
  now: Date = new Date(),
): Promise<LedgerMirrorEntryResponse | LedgerMirrorEntryResponseV2> {
  if (!isUuid(entryId)) throw ledgerEntryNotFound();
  const operations = options.operations ?? false;
  const row = await prisma.ledgerEntry.findFirst({
    where: {
      externalId: entryId,
      ...(operations ? {} : { type: { not: 'OPERATION' } }),
    },
    select: {
      id: true,
      revision: true,
      scope: {
        select: {
          id: true,
          externalId: true,
          userId: true,
          kind: true,
          state: true,
          writerDeviceId: true,
          deviceLabel: true,
          globalOwnerKind: true,
          globalOwnerOrganizationId: true,
          user: { select: { name: true } },
          audience: {
            select: {
              organizationId: true,
              expiresAt: true,
              organization: { select: { externalId: true, name: true } },
              trackedWorkspace: { select: { externalId: true } },
            },
          },
          globalAudience: {
            select: {
              organizationId: true,
              expiresAt: true,
              organization: { select: { externalId: true, name: true } },
            },
          },
        },
      },
    },
  });
  if (row === null) throw ledgerEntryNotFound();
  const { scope } = row;
  const readVersion = options.readVersion ?? 1;
  const isGlobal = scope.kind === 'GLOBAL';
  const globalOwner = pinnedGlobalOwner(scope);
  // Indistinguishable from a missing entry for a reader that cannot parse it,
  // and for a global scope whose owner cannot be read.
  if (isGlobal && (readVersion !== 2 || globalOwner === null)) {
    throw ledgerEntryNotFound();
  }
  let source: LedgerMirrorSource;
  if (scope.userId === reader.id) {
    source = ownDeviceSource(scope);
  } else if (isGlobal) {
    const audience = scope.globalAudience;
    if (
      audience === null ||
      !(await canReadGlobalAudience(
        reader,
        {
          organizationId: audience.organizationId,
          expiresAt: audience.expiresAt,
        },
        { userId: scope.userId, owner: globalOwner },
        now,
      ))
    ) {
      throw ledgerEntryNotFound();
    }
    source = teammateSource(scope.user, audience.organization);
  } else {
    const audience = scope.audience;
    if (
      audience === null ||
      !(await canReadAudience(
        reader,
        {
          organizationId: audience.organizationId,
          expiresAt: audience.expiresAt,
          trackedWorkspaceExternalId: audience.trackedWorkspace.externalId,
        },
        scope.userId,
        now,
      ))
    ) {
      throw ledgerEntryNotFound();
    }
    source = teammateSource(scope.user, audience.organization);
  }

  const limit = Math.min(
    options.limit ?? LEDGER_LIMITS.historyPageDefault,
    LEDGER_LIMITS.historyPageMax,
  );
  const [current, versions] = await Promise.all([
    prisma.ledgerEntryVersion.findUnique({
      where: { entryId_revision: { entryId: row.id, revision: row.revision } },
      select: { entryJson: true },
    }),
    prisma.ledgerEntryVersion.findMany({
      where: {
        entryId: row.id,
        ...(options.beforeRevision === undefined
          ? {}
          : { revision: { lt: options.beforeRevision } }),
      },
      orderBy: { revision: 'desc' },
      take: limit + 1,
      select: { revision: true, mutationJson: true },
    }),
  ]);
  if (current === null) throw ledgerEntryNotFound();
  const entryV2: LedgerEntry = LedgerEntrySchema.parse(current.entryJson);
  if (!operations && entryV2.type === 'OPERATION') {
    // The SQL predicate above is the primary gate. Keep a response-level
    // guard so a future query path cannot leak an operation to a V1 caller.
    throw ledgerEntryNotFound();
  }
  const page = versions.slice(0, limit);
  const parsedMutations = page.map((version) =>
    LedgerMutationSchema.parse(version.mutationJson),
  );
  const v1Mutations = v1HistoryMutations(parsedMutations);
  const mutations = operations ? parsedMutations : v1Mutations;
  const named = new Set(
    [...entryActors(entryV2), ...mutations.flatMap(mutationActors)].map(
      (actor) => actor.actorId,
    ),
  );
  const actors = await prisma.ledgerActor.findMany({
    where: { scopeId: scope.id, externalId: { in: [...named] } },
    select: { externalId: true, kind: true, displayName: true },
  });
  const labels: LedgerMirrorActorLabel[] = actors.map((actor) => ({
    ledgerId: scope.externalId,
    actorId: actor.externalId,
    kind: WIRE_ACTOR_KIND[actor.kind],
    displayName: actor.displayName,
  }));
  const lastShown = page.at(-1);
  const nextBeforeRevision =
    versions.length > limit && lastShown !== undefined
      ? lastShown.revision
      : null;
  const sourceAvailability: LedgerMirrorEntryResponse['sourceAvailability'] =
    source.kind === 'mine' ? 'not_on_this_device' : 'access_denied';
  // The owning organization is named only to a reader who belongs to it now.
  const organizationName =
    globalOwner?.kind === 'organization'
      ? (
          await visibleOrganizationNames(reader.id, [
            globalOwner.organizationId,
          ])
        ).get(globalOwner.organizationId)
      : undefined;
  const base = {
    ledgerId: scope.externalId,
    scopeKind: WIRE_SCOPE_KIND[scope.kind],
    scopeArchived: scope.state === 'ARCHIVED',
    source,
    ...(globalOwner === null ? {} : { globalOwner }),
    ...(organizationName === undefined ? {} : { organizationName }),
    sourceAvailability,
    actors: labels,
  };
  return operations
    ? {
        ...base,
        entry: entryV2,
        history: { mutations: parsedMutations, nextBeforeRevision },
      }
    : {
        ...base,
        entry: toV1Entry(entryV2),
        history: { mutations: v1Mutations, nextBeforeRevision },
      };
}
