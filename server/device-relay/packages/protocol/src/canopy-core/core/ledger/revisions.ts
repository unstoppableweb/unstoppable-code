import type {
  LedgerAttribution,
  LedgerEntry,
  LedgerMutation,
  LedgerOrigin,
  LedgerScopeRef,
} from './schemas';
import type { LedgerOwnerChange, LedgerStatusChange } from './policy';

export type LedgerNewEntryFields = Omit<
  LedgerEntry,
  | 'schemaVersion'
  | 'entryId'
  | 'scope'
  | 'createdAt'
  | 'updatedAt'
  | 'revision'
  | 'parentEntryId'
>;

export interface LedgerEntryChange {
  readonly status: LedgerStatusChange | null;
  readonly owner: LedgerOwnerChange | null;
  readonly parent: {
    readonly from: string | null;
    readonly to: string | null;
  } | null;
}

export function laterLedgerTimestamp(
  candidate: string,
  previous: string,
): string {
  return Date.parse(candidate) >= Date.parse(previous) ? candidate : previous;
}

export function buildLedgerCreation(input: {
  readonly scope: LedgerScopeRef;
  readonly fields: LedgerNewEntryFields;
  readonly entryId: string;
  readonly mutationId: string;
  readonly createdAt: string;
  readonly parentEntryId: string | undefined;
}): { readonly entry: LedgerEntry; readonly mutation: LedgerMutation } {
  const { fields } = input;
  const entry: LedgerEntry = {
    schemaVersion: 1,
    entryId: input.entryId,
    scope: input.scope,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    revision: 1,
    author: fields.author,
    authorDetails: fields.authorDetails,
    owner: fields.owner,
    type: fields.type,
    title: fields.title,
    content: fields.content,
    highlights: fields.highlights,
    referenceFiles: fields.referenceFiles,
    status: fields.status,
    origin: fields.origin,
    attribution: fields.attribution,
    ...(fields.supersedesEntryId === undefined
      ? {}
      : { supersedesEntryId: fields.supersedesEntryId }),
    ...(input.parentEntryId === undefined
      ? {}
      : { parentEntryId: input.parentEntryId }),
  };
  return {
    entry,
    mutation: {
      mutationId: input.mutationId,
      entryId: entry.entryId,
      kind: 'create',
      revision: 1,
      previousRevision: null,
      occurredAt: input.createdAt,
      status: { from: null, to: entry.status },
      owner: { from: null, to: entry.owner },
      attribution: entry.attribution,
      invocationOrigin: entry.origin,
    },
  };
}

export function buildLedgerRevision(input: {
  readonly previous: LedgerEntry;
  readonly change: LedgerEntryChange;
  readonly mutationId: string;
  readonly now: string;
  readonly attribution: LedgerAttribution;
  readonly invocationOrigin: LedgerOrigin;
  readonly leftOpen?: NonNullable<LedgerMutation['leftOpen']>;
}): { readonly entry: LedgerEntry; readonly mutation: LedgerMutation } {
  const { previous, change } = input;
  const updatedAt = laterLedgerTimestamp(input.now, previous.updatedAt);
  const { parentEntryId: previousParent, ...rest } = previous;
  const parentEntryId =
    change.parent === null ? previousParent : (change.parent.to ?? undefined);
  const entry: LedgerEntry = {
    ...rest,
    revision: previous.revision + 1,
    updatedAt,
    status: change.status?.to ?? previous.status,
    owner: change.owner?.to ?? previous.owner,
    ...(parentEntryId === undefined ? {} : { parentEntryId }),
  };
  return {
    entry,
    mutation: {
      mutationId: input.mutationId,
      entryId: entry.entryId,
      kind: 'update',
      revision: entry.revision,
      previousRevision: previous.revision,
      occurredAt: updatedAt,
      ...(change.status === null ? {} : { status: change.status }),
      ...(change.owner === null ? {} : { owner: change.owner }),
      ...(change.parent === null ? {} : { parent: change.parent }),
      ...(input.leftOpen === undefined ? {} : { leftOpen: input.leftOpen }),
      attribution: input.attribution,
      invocationOrigin: input.invocationOrigin,
    },
  };
}
