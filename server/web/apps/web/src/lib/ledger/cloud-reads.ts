// ---------------------------------------------------------------------------
// Reading a cloud Ledger as an attempt's agent (CAN-6422, plan CP-75).
//
// `core.ledger.entries.search`, `core.ledger.entry.get` and
// `core.ledger.owners.list` for an agent writing through the cloud writer
// (`cloud-writer.ts`): its tools search its own Ledger, read an entry's
// history and list the owners it may hand an entry to.
//
// - Search is the mirror's own search (`searchLedgerMirror`), narrowed to
//   the attempt's Ledger, with `self` meaning the agent rather than the
//   person, so the agent's tools filter as they do on desktop.
// - The owners an agent may assign are the run's person and the agent
//   itself: a cloud run has no live chats or delegates. Each comes with an
//   eligibility token bound to the attempt (`cloudLedgerEligibilityToken`),
//   which the writer checks when an entry is handed over.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  LEDGER_LIMITS,
  LEDGER_STATUSES,
  isLedgerEntryOpen,
  LedgerEntrySchema,
  LedgerMutationSchema,
  type LedgerActorLabel,
  type LedgerEntriesSearchParams,
  type LedgerEntriesSearchResult,
  type LedgerEntryGetParams,
  type LedgerEntryGetResult,
  type LedgerEntrySearchItem,
  type LedgerOwnerCandidatePage,
  type LedgerOwnersListParams,
} from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import {
  CloudLedgerError,
  cloudLedgerEligibilityToken,
  cloudLedgerOwnerActors,
  type CloudLedgerAttempt,
} from './cloud-writer';
import { LedgerSyncError } from './errors';
import { searchLedgerMirror } from './search-service';

async function actorLabels(
  attempt: CloudLedgerAttempt,
  actorIds: readonly string[],
): Promise<LedgerActorLabel[]> {
  if (actorIds.length === 0) return [];
  const rows = await prisma.ledgerActor.findMany({
    where: {
      scope: { externalId: attempt.ledger.scope.ledgerId },
      externalId: { in: [...new Set(actorIds)] },
    },
    select: { externalId: true, displayName: true, kind: true },
  });
  const kinds: Readonly<Record<string, LedgerActorLabel['kind']>> = {
    USER: 'user',
    CHAT: 'chat',
    PIPELINE_AGENT: 'pipeline_agent',
    MANAGED_DELEGATION: 'managed_delegation',
    BACKGROUND: 'background',
    LEDGER_SIDECAR: 'ledger_sidecar',
  };
  return rows.flatMap((row) => {
    const kind = kinds[row.kind];
    return kind === undefined
      ? []
      : [{ actorId: row.externalId, kind, displayName: row.displayName }];
  });
}

/**
 * `core.ledger.owners.list` for an attempt: the run's person and its agent,
 * in that order, one page at a time. A cloud run has no delegates, so an
 * exact delegation filter finds none.
 */
export async function listCloudLedgerOwners(
  attempt: CloudLedgerAttempt,
  params: LedgerOwnersListParams = {},
): Promise<LedgerOwnerCandidatePage> {
  if (params.delegationId !== undefined)
    return { candidates: [], nextCursor: null };
  const owners = cloudLedgerOwnerActors(attempt);
  const offset = params.cursor === undefined ? 0 : Number(params.cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > owners.length)
    throw new CloudLedgerError({ reason: 'CURSOR_EXPIRED', field: 'cursor' });
  const limit = params.limit ?? LEDGER_LIMITS.ownersPageMax;
  const shown = owners.slice(offset, offset + limit);
  const labels = new Map(
    (
      await actorLabels(
        attempt,
        shown.map(({ actor }) => actor.actorId),
      )
    ).map((label) => [label.actorId, label.displayName]),
  );
  return {
    candidates: shown.map(({ actor, isSelf }) => ({
      actor,
      displayName:
        labels.get(actor.actorId) ?? (isSelf ? 'Workflow agent' : 'You'),
      eligibilityToken: cloudLedgerEligibilityToken(attempt, actor.actorId),
      isSelf,
    })),
    nextCursor:
      offset + shown.length < owners.length
        ? String(offset + shown.length)
        : null,
  };
}

/** The mirror's refusal of a read, as the Ledger's typed refusal. */
function ledgerRefusalOf(error: unknown): unknown {
  if (!(error instanceof LedgerSyncError)) return error;
  switch (error.code) {
    case 'ledger_cursor_expired':
      return new CloudLedgerError({
        reason: 'CURSOR_EXPIRED',
        field: 'cursor',
      });
    case 'ledger_invalid_request':
      return new CloudLedgerError({ reason: 'INVALID_INPUT' });
    default:
      return new CloudLedgerError({ reason: 'STORAGE_UNAVAILABLE' });
  }
}

/** An empty first page: a filter nothing in a cloud Ledger can match. */
async function emptyPage(
  attempt: CloudLedgerAttempt,
  includeAssignableOwners: boolean | undefined,
): Promise<LedgerEntriesSearchResult> {
  return {
    entries: [],
    nextCursor: null,
    hasMore: false,
    watermark: await watermarkOf(attempt),
    actors: [],
    ...(includeAssignableOwners === true
      ? { owners: await listCloudLedgerOwners(attempt) }
      : {}),
  };
}

async function watermarkOf(attempt: CloudLedgerAttempt): Promise<string> {
  const scope = await prisma.ledgerScope.findUnique({
    where: { externalId: attempt.ledger.scope.ledgerId },
    select: { acknowledgedSequence: true },
  });
  return (scope?.acknowledgedSequence ?? BigInt(0)).toString();
}

/**
 * `core.ledger.entries.search` in the attempt's own Ledger. The host-only
 * filters mean what they mean on desktop: `updatableByCaller` is the
 * agent's own entries (a cloud run has no delegates), a delegation filter
 * matches nothing, and a cloud Ledger's entries are all pipeline agents'
 * and in no chat.
 */
export async function searchCloudLedgerEntries(
  attempt: CloudLedgerAttempt,
  params: LedgerEntriesSearchParams,
): Promise<LedgerEntriesSearchResult> {
  const {
    includeAssignableOwners,
    ownersCursor,
    authorIn,
    updatableByCaller,
    ownerDelegationId,
    sourceKinds,
    rootChat,
    ...filters
  } = params;
  if (
    ownerDelegationId !== undefined ||
    rootChat !== undefined ||
    (sourceKinds !== undefined && !sourceKinds.includes('pipeline'))
  )
    return emptyPage(attempt, includeAssignableOwners);
  if (updatableByCaller === true) {
    // What the agent may update: its own open entries.
    if (
      filters.owner !== undefined &&
      filters.owner !== 'self' &&
      filters.owner.actorId !== attempt.actor.actorId
    )
      return emptyPage(attempt, includeAssignableOwners);
    filters.owner = 'self';
    const open = (filters.statuses ?? LEDGER_STATUSES).filter((status) =>
      isLedgerEntryOpen(status),
    );
    if (open.length === 0) return emptyPage(attempt, includeAssignableOwners);
    filters.statuses = open;
  }
  let page: Awaited<ReturnType<typeof searchLedgerMirror>>;
  try {
    page = await searchLedgerMirror(
      { id: attempt.ledger.account.id },
      { ...filters, audience: 'mine' },
      undefined,
      {
        operations: true,
        readVersion: 2,
        ledgerId: attempt.ledger.scope.ledgerId,
        selfActorId: attempt.actor.actorId,
        ...(authorIn === undefined ? {} : { authorIn }),
      },
    );
  } catch (error) {
    throw ledgerRefusalOf(error);
  }
  const entries: LedgerEntrySearchItem[] = page.entries.map(
    ({
      ledgerId: _ledgerId,
      scopeKind: _scopeKind,
      scopeArchived: _scopeArchived,
      source: _source,
      globalOwner: _globalOwner,
      organizationName: _organizationName,
      ...item
    }) => ({ ...item, syncState: 'mirrored' }),
  );
  return {
    entries,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    watermark: await watermarkOf(attempt),
    actors: page.actors.map(({ ledgerId: _ledgerId, ...label }) => label),
    ...(includeAssignableOwners === true
      ? {
          owners: await listCloudLedgerOwners(
            attempt,
            ownersCursor === undefined ? {} : { cursor: ownersCursor },
          ),
        }
      : {}),
  };
}

/** `core.ledger.entry.get` in the attempt's own Ledger. */
export async function getCloudLedgerEntry(
  attempt: CloudLedgerAttempt,
  params: LedgerEntryGetParams,
): Promise<LedgerEntryGetResult> {
  const row = await prisma.ledgerEntry.findFirst({
    where: {
      externalId: params.entryId,
      scope: { externalId: attempt.ledger.scope.ledgerId },
    },
    select: {
      versions: {
        orderBy: { revision: 'asc' },
        select: { revision: true, entryJson: true, mutationJson: true },
      },
    },
  });
  const latest = row?.versions.at(-1);
  if (row === null || latest === undefined)
    throw new CloudLedgerError({ reason: 'NOT_FOUND', field: 'entryId' });
  const entry = LedgerEntrySchema.parse(latest.entryJson);
  const wantsHistory =
    params.includeHistory === true || params.historyCursor !== undefined;
  let history: LedgerEntryGetResult['history'] = null;
  if (wantsHistory) {
    const limit = params.historyLimit ?? LEDGER_LIMITS.historyPageMax;
    const after =
      params.historyCursor === undefined ? 0 : Number(params.historyCursor);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new CloudLedgerError({
        reason: 'INVALID_INPUT',
        field: 'historyCursor',
      });
    const shown = row.versions.filter((version) => version.revision > after);
    const pageRows = shown.slice(0, limit);
    const last = pageRows.at(-1);
    history = {
      mutations: pageRows.map((version) =>
        LedgerMutationSchema.parse(version.mutationJson),
      ),
      nextCursor:
        shown.length > limit && last !== undefined
          ? String(last.revision)
          : null,
    };
  }
  const actorIds = [
    entry.author.actorId,
    entry.owner.actorId,
    ...(history?.mutations.flatMap((mutation) => [
      mutation.attribution.effectiveActor.actorId,
      ...(mutation.owner === undefined
        ? []
        : [
            mutation.owner.to.actorId,
            ...(mutation.owner.from === null
              ? []
              : [mutation.owner.from.actorId]),
          ]),
    ]) ?? []),
  ];
  return {
    entry,
    sourceAvailability: 'available',
    history,
    actors: await actorLabels(attempt, actorIds),
    syncState: 'mirrored',
  };
}
