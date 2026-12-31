import type {
  LedgerActorLabel,
  LedgerAddEntryParams,
  LedgerCommandReceipt,
  LedgerEntriesSearchParams,
  LedgerEntryGetResult,
  LedgerEntrySearchItem,
  LedgerEntryType,
  LedgerErrorReason,
  LedgerGlobalOwner,
  LedgerOwnerCandidatePage,
  LedgerRollupItem,
  LedgerRootChatFilter,
  LedgerSourceAvailability,
  LedgerStatus,
  LedgerUpdateEntryParams,
} from '../canopy-core';
import type {
  LedgerMirrorActorLabel,
  LedgerMirrorEntry,
  LedgerMirrorEntryResponse,
  LedgerMirrorEntryResponseV2,
  LedgerMirrorEntryV2,
  LedgerScopeKind,
} from '../ledger-sync';

export interface LedgerTaskViewScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface LedgerGlobalViewScope {
  readonly kind: 'global';
  readonly owner: LedgerGlobalOwner;
  readonly ledgerId: string;
}

export type LedgerViewScope = LedgerTaskViewScope | LedgerGlobalViewScope;

export function isLedgerTaskViewScope(
  scope: LedgerViewScope,
): scope is LedgerTaskViewScope {
  return !('kind' in scope);
}

export function ledgerViewScopeKey(scope: LedgerViewScope): string {
  if (isLedgerTaskViewScope(scope)) {
    return JSON.stringify(['task', scope.projectId, scope.worktreeId]);
  }
  const owner =
    scope.owner.kind === 'personal'
      ? 'personal'
      : `org:${scope.owner.organizationId.toLowerCase()}`;
  return JSON.stringify(['global', owner, scope.ledgerId]);
}

export const LEDGER_VIEW_UNAVAILABLE_REASONS = [
  'disabled',
  'no_scope',
  'runtime_unavailable',
] as const;

export type LedgerViewUnavailableReason =
  (typeof LEDGER_VIEW_UNAVAILABLE_REASONS)[number];

export type LedgerViewResult<Value> =
  | { readonly status: 'ok'; readonly value: Value }
  | {
      readonly status: 'unavailable';
      readonly reason: LedgerViewUnavailableReason;
    }
  | {
      readonly status: 'error';
      readonly reason: LedgerErrorReason | 'UNKNOWN';
      readonly message: string;
    };

export interface LedgerViewFilters {
  readonly types: readonly LedgerEntryType[];
  readonly statuses: readonly LedgerStatus[];
  readonly owner: 'anyone' | 'you';
  readonly rootChat?: LedgerRootChatFilter | null;
}

export interface LedgerViewSearchRequest {
  readonly scope: LedgerViewScope;
  readonly params: LedgerEntriesSearchParams;
}

export interface LedgerViewEntryRequest {
  readonly scope: LedgerViewScope;
  readonly entryId: string;
  readonly historyCursor?: string;
}

export interface LedgerViewSummarySnapshot {
  readonly title: string;
  readonly description: string;
  readonly highlights: readonly string[];
  readonly generatedAt: string;
}

export type LedgerViewSourceTarget =
  | {
      readonly kind: 'chat';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly archived: boolean;
      readonly delegationId?: string;
    }
  | {
      readonly kind: 'pipeline';
      readonly projectId?: string;
      readonly worktreeId?: string;
      readonly executionId: string;
      readonly jobId?: string;
      readonly stepId?: string;
      readonly attempt?: number;
    }
  | {
      readonly kind: 'summary';
      readonly snapshot: LedgerViewSummarySnapshot;
    };

export interface LedgerViewSource {
  readonly availability: LedgerSourceAvailability;
  readonly target: LedgerViewSourceTarget | null;
}

export interface LedgerViewEntry {
  readonly entry: LedgerEntryGetResult;
  readonly source: LedgerViewSource | null;
}

export type LedgerViewOpenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface LedgerViewChange {
  readonly scope: LedgerViewScope;
  readonly entryId: string;
  readonly revision: number;
  readonly titleResolved?: true;
}

export interface LedgerViewChangedEvent {
  readonly changes: readonly LedgerViewChange[];
  readonly syncChanged?: readonly LedgerViewScope[] | 'all';
}

export interface LedgerViewAddRequest {
  readonly scope: LedgerViewScope;
  readonly requestKey: string;
  readonly params: LedgerAddEntryParams;
}

export interface LedgerViewUpdateRequest {
  readonly scope: LedgerViewScope;
  readonly requestKey: string;
  readonly params: LedgerUpdateEntryParams;
}

export type LedgerViewReceipt = LedgerCommandReceipt;

export interface LedgerViewOwnersRequest {
  readonly scope: LedgerViewScope;
  readonly cursor?: string;
}

export type LedgerViewOwnerPage = LedgerOwnerCandidatePage;

export interface LedgerViewFileCandidate {
  readonly rootId: string;
  readonly rootName: string;
  readonly path: string;
}

export const LEDGER_FEED_AUDIENCES = [
  'mine',
  'teammates',
  'this_device',
] as const;

export type LedgerFeedAudience = (typeof LEDGER_FEED_AUDIENCES)[number];

export const LEDGER_FEED_PERIODS = ['any', 'day', 'week', 'month'] as const;

export type LedgerFeedPeriod = (typeof LEDGER_FEED_PERIODS)[number];

export interface LedgerFeedFilters extends LedgerViewFilters {
  readonly author: 'anyone' | 'you';
  readonly period: LedgerFeedPeriod;
  readonly includeArchived: boolean;
}

export interface LedgerFeedRequest {
  readonly audience: LedgerFeedAudience;
  readonly query: string;
  readonly filters: LedgerFeedFilters;
  readonly cursor?: string;
  readonly refresh?: boolean;
  readonly peek?: boolean;
  readonly ledgerIds?: readonly string[];
  readonly scope?: LedgerViewScope;
}

export type LedgerFeedOrigin =
  | {
      readonly kind: 'this_device';
      readonly scope: LedgerViewScope;
    }
  | {
      readonly kind: 'other_device';
      readonly deviceLabel: string;
    }
  | {
      readonly kind: 'teammate';
      readonly teammateName: string;
      readonly organizationName: string;
    };

export interface LedgerFeedGlobalOwner {
  readonly owner: LedgerGlobalOwner;
  readonly organizationName?: string;
}

export interface LedgerFeedRow {
  readonly entry: LedgerEntrySearchItem;
  readonly ledgerId: string;
  readonly scopeKind: LedgerScopeKind;
  readonly scopeArchived: boolean;
  readonly origin: LedgerFeedOrigin;
  readonly global?: LedgerFeedGlobalOwner;
}

export type LedgerFeedNotice = 'signed_out' | 'remote_unavailable';

export interface LedgerFeedPage {
  readonly rows: readonly LedgerFeedRow[];
  readonly actors: readonly LedgerActorLabel[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly notice: LedgerFeedNotice | null;
}

export interface LedgerFeedEntryRequest {
  readonly entryId: string;
  readonly historyCursor?: string;
}

export type LedgerViewActorHost =
  | {
      readonly kind: 'chat';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }
  | {
      readonly kind: 'delegation';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly delegationId: string;
      readonly rootChatId: string | null;
    }
  | {
      readonly kind: 'pipeline';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly executionId: string;
    };

export interface LedgerFeedWorkRow {
  readonly ledgerId: string;
  readonly scope: LedgerViewScope;
  readonly scopeKind: LedgerScopeKind;
  readonly scopeArchived: boolean;
  readonly projectName: string | null;
  readonly taskName: string | null;
  readonly item: LedgerRollupItem;
  readonly chatId: string | null;
  readonly older?: true;
}

export interface LedgerFeedWorkRequest {
  readonly includeOlder: boolean;
  readonly refresh?: boolean;
  readonly scope?: LedgerViewScope;
}

export interface LedgerFeedWorkPage {
  readonly rows: readonly LedgerFeedWorkRow[];
  readonly actors: readonly LedgerActorLabel[];
  readonly actorHosts: Readonly<Record<string, LedgerViewActorHost>>;
  readonly olderCount: number;
  readonly truncated: boolean;
}

const LEDGER_FEED_COMPLETED_WORKING_DAYS = 2;

export function ledgerFeedCompletedCutoff(now: Date): Date {
  const cutoff = new Date(now.getTime());
  let counted = 0;
  while (counted < LEDGER_FEED_COMPLETED_WORKING_DAYS) {
    cutoff.setDate(cutoff.getDate() - 1);
    const day = cutoff.getDay();
    if (day !== 0 && day !== 6) counted += 1;
  }
  return cutoff;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LEDGER_FEED_PERIOD_MS: {
  readonly [Period in LedgerFeedPeriod]: number | null;
} = {
  any: null,
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
};

export interface LedgerFeedSearchFilters {
  readonly query?: string;
  readonly types?: LedgerEntriesSearchParams['types'];
  readonly statuses?: LedgerEntriesSearchParams['statuses'];
  readonly owner?: 'self';
  readonly author?: 'self';
  readonly updatedAfter?: string;
}

export function ledgerFeedSearchFilters(
  query: string,
  filters: LedgerFeedFilters,
  now: number,
): LedgerFeedSearchFilters {
  const trimmed = query.trim();
  const period = LEDGER_FEED_PERIOD_MS[filters.period];
  return {
    ...(trimmed.length > 0 ? { query: trimmed } : {}),
    ...(filters.types.length > 0 ? { types: [...filters.types] } : {}),
    ...(filters.statuses.length > 0 ? { statuses: [...filters.statuses] } : {}),
    ...(filters.owner === 'you' ? { owner: 'self' as const } : {}),
    ...(filters.author === 'you' ? { author: 'self' as const } : {}),
    ...(period === null
      ? {}
      : { updatedAfter: new Date(now - period).toISOString() }),
  };
}

export function ledgerFeedRowFromMirror(
  entry: LedgerMirrorEntry | LedgerMirrorEntryV2,
): LedgerFeedRow {
  const {
    ledgerId,
    scopeKind,
    scopeArchived,
    source,
    globalOwner,
    organizationName,
    ...item
  } = entry;
  const searchItem: LedgerEntrySearchItem = item;
  return {
    entry: searchItem,
    ledgerId,
    scopeKind,
    scopeArchived,
    ...(globalOwner === undefined
      ? {}
      : {
          global: {
            owner: globalOwner,
            ...(organizationName === undefined ? {} : { organizationName }),
          },
        }),
    origin:
      source.kind === 'mine'
        ? { kind: 'other_device', deviceLabel: source.deviceLabel }
        : {
            kind: 'teammate',
            teammateName: source.teammateName,
            organizationName: source.organizationName,
          },
  };
}

export function ledgerActorLabelFromMirror(
  label: Pick<LedgerMirrorActorLabel, 'actorId' | 'kind' | 'displayName'>,
): LedgerActorLabel {
  return {
    actorId: label.actorId,
    kind: label.kind,
    displayName: label.displayName,
  };
}

export function ledgerMirrorHistoryRevision(cursor: string): number | null {
  return /^[1-9][0-9]{0,8}$/.test(cursor) ? Number(cursor) : null;
}

export function ledgerViewEntryFromMirror(
  response: LedgerMirrorEntryResponse | LedgerMirrorEntryResponseV2,
): LedgerViewEntry {
  return {
    entry: {
      entry: response.entry,
      sourceAvailability: response.sourceAvailability,
      history: {
        mutations: response.history.mutations,
        nextCursor:
          response.history.nextBeforeRevision === null
            ? null
            : String(response.history.nextBeforeRevision),
      },
      actors: response.actors.map(ledgerActorLabelFromMirror),
    },
    source: { availability: response.sourceAvailability, target: null },
  };
}

const LEDGER_VIEW_QUERY_MAX_CODE_POINTS = 256;

export function normalizeLedgerViewQuery(text: string): string {
  let result = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    result +=
      codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)
        ? ' '
        : character;
  }
  return Array.from(result.trim())
    .slice(0, LEDGER_VIEW_QUERY_MAX_CODE_POINTS)
    .join('')
    .trim();
}
