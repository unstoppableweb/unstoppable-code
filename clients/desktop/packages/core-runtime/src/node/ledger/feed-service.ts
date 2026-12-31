import { randomUUID } from 'node:crypto';
import {
  LEDGER_LIMITS,
  LedgerEntriesSearchParamsSchema,
  type LedgerActorLabel,
  type LedgerContainer,
  type LedgerEntriesSearchParams,
  type LedgerEntriesSearchResult,
  type LedgerRollupItem,
  type LedgerRollupsListParams,
  type LedgerRollupsListResult,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerMirrorAudience,
  LedgerMirrorSearchRequestV2,
} from '@canopy/protocol/ledger-sync';
import {
  ledgerActorLabelFromMirror,
  ledgerFeedRowFromMirror,
  ledgerFeedSearchFilters,
  ledgerMirrorHistoryRevision,
  ledgerViewEntryFromMirror,
  ledgerViewScopeKey,
  type LedgerFeedEntryRequest,
  type LedgerFeedNotice,
  type LedgerFeedPage,
  type LedgerFeedRequest,
  type LedgerFeedRow,
  type LedgerFeedSearchFilters,
  type LedgerViewEntry,
  type LedgerViewResult,
  type LedgerViewScope,
  type LedgerFeedWorkPage,
  type LedgerFeedWorkRequest,
  type LedgerViewActorHost,
} from '@canopy/protocol/ledger-view';
import { ledgerFeedCompletedCutoff } from '@canopy/protocol/ledger-view';
import { mapWithConcurrency } from '../concurrency';
import type { LedgerMirrorReader } from './mirror-contracts';

export const LEDGER_FEED_PAGE_SIZE = 30;
export const LEDGER_FEED_CACHE_TTL_MS = 30_000;
export const LEDGER_FEED_CACHE_MAX = 50;
const SESSIONS_MAX = 20;
const READS_PER_PAGE_MAX = 64;
export const LEDGER_FEED_WORK_ROW_MAX = 1_000;
const WORK_CONTEXT_CONCURRENCY = 8;

export type LedgerFeedAccount =
  | { readonly kind: 'signed_in'; readonly accountId: string }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'unknown' };

export interface LedgerFeedLocalScope {
  readonly ledgerId: string;
  readonly accountId: string | null;
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly archived: boolean;
  readonly lifecycleState?: 'active' | 'archived' | 'retirement_pending';
}

export interface LedgerFeedScopeIncarnation {
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
}

export interface LedgerFeedRollupsIncarnation extends LedgerFeedScopeIncarnation {
  readonly ledgerId: string;
}

export type LedgerFeedScopeSearch = (
  scope: LedgerViewScope,
  params: LedgerEntriesSearchParams,
  incarnation: LedgerFeedScopeIncarnation,
) => Promise<LedgerViewResult<LedgerEntriesSearchResult>>;

export interface LedgerFeedWorkContext {
  readonly projectName: string | null;
  readonly taskName: string | null;
  readonly mostRecentChatId: string | null;
  readonly actors: readonly LedgerActorLabel[];
  readonly actorHosts: Readonly<Record<string, LedgerViewActorHost>>;
}

export type LedgerFeedWorkContextReader = (
  scope: LedgerFeedLocalScope,
  actorIds: readonly string[],
) => Promise<LedgerFeedWorkContext>;

export interface LedgerFeedWorkCall {
  readonly listRollups: (
    params: LedgerRollupsListParams,
    incarnation: LedgerFeedRollupsIncarnation,
  ) => Promise<LedgerViewResult<LedgerRollupsListResult>>;
}

export interface LedgerFeedServiceOptions {
  readonly readAccount: () => Promise<LedgerFeedAccount>;
  readonly listScopes: () => Promise<readonly LedgerFeedLocalScope[]>;
  readonly viewScope: (
    container: LedgerContainer,
    ledgerId: string,
  ) => LedgerViewScope;
  readonly mirror: LedgerMirrorReader;
  readonly readWorkContext?: LedgerFeedWorkContextReader;
  readonly now?: () => number;
  readonly newSessionId?: () => string;
}

interface FeedCall {
  readonly searchScope: LedgerFeedScopeSearch;
}

interface SortKey {
  readonly updatedAt: string;
  readonly entryId: string;
}

type StreamRead =
  | {
      readonly kind: 'page';
      readonly rows: readonly LedgerFeedRow[];
      readonly actors: readonly LedgerActorLabel[];
      readonly nextCursor: string | null;
      readonly hasMore: boolean;
      readonly floor: SortKey | null;
    }
  | { readonly kind: 'expired' }
  | { readonly kind: 'ended'; readonly notice: LedgerFeedNotice | null }
  | { readonly kind: 'failed'; readonly result: LedgerViewResult<never> };

interface FeedStream {
  buffer: LedgerFeedRow[];
  cursor: string | null;
  exhausted: boolean;
  floor: SortKey | null;
  readonly read: (cursor: string | null, call: FeedCall) => Promise<StreamRead>;
}

interface FeedSession {
  readonly id: string;
  readonly accountKey: string;
  readonly expiresAt: number;
  readonly streams: readonly FeedStream[];
  readonly actors: Map<string, LedgerActorLabel>;
  notice: LedgerFeedNotice | null;
  nextPage: number;
  last: { readonly page: number; readonly value: LedgerFeedPage } | null;
  queue: Promise<unknown>;
}

interface FeedWorkRecord {
  readonly scope: LedgerFeedLocalScope;
  readonly item: LedgerRollupItem;
}

interface FeedWorkRead {
  readonly items: readonly FeedWorkRecord[];
  readonly truncated: boolean;
}

const EMPTY_WORK_CONTEXT: LedgerFeedWorkContext = {
  projectName: null,
  taskName: null,
  mostRecentChatId: null,
  actors: [],
  actorHosts: {},
};

const EXPIRED: LedgerViewResult<never> = {
  status: 'error',
  reason: 'CURSOR_EXPIRED',
  message: 'The Feed changed. Load it again.',
};

const INVALID_SEARCH: LedgerViewResult<never> = {
  status: 'error',
  reason: 'INVALID_INPUT',
  message: 'Invalid Feed search.',
};

const ACCOUNT_CHANGED: LedgerViewResult<never> = {
  status: 'error',
  reason: 'CURSOR_EXPIRED',
  message: 'Your account changed. Load the Feed again.',
};

const ENTRY_NOT_AVAILABLE: LedgerViewResult<never> = {
  status: 'error',
  reason: 'NOT_FOUND',
  message: "This entry isn't available.",
};

function accountKeyOf(
  account: Exclude<LedgerFeedAccount, { kind: 'unknown' }>,
): string {
  return account.kind === 'signed_in'
    ? `account:${account.accountId}`
    : 'signed_out';
}

function keyOf(entry: {
  readonly updatedAt: string;
  readonly entryId: string;
}): SortKey {
  return { updatedAt: entry.updatedAt, entryId: entry.entryId };
}

function isNewer(left: SortKey, right: SortKey): boolean {
  const leftTime = Date.parse(left.updatedAt);
  const rightTime = Date.parse(right.updatedAt);
  if (leftTime !== rightTime) return leftTime > rightTime;
  return left.entryId > right.entryId;
}

function floorOf(
  entries: ReadonlyArray<{
    readonly updatedAt: string;
    readonly entryId: string;
  }>,
): SortKey | null {
  const last = entries[entries.length - 1];
  return last === undefined ? null : keyOf(last);
}

function newestStream(streams: readonly FeedStream[]): FeedStream | null {
  let newest: FeedStream | null = null;
  for (const stream of streams) {
    const head = stream.buffer[0];
    if (head === undefined) continue;
    const best = newest?.buffer[0];
    if (best === undefined || isNewer(keyOf(head.entry), keyOf(best.entry))) {
      newest = stream;
    }
  }
  return newest;
}

function blockingStreams(
  streams: readonly FeedStream[],
  head: LedgerFeedRow | undefined,
): FeedStream[] {
  return streams.filter(
    (stream) =>
      stream.buffer.length === 0 &&
      !stream.exhausted &&
      (head === undefined ||
        stream.floor === null ||
        isNewer(stream.floor, keyOf(head.entry))),
  );
}

function queryKey(request: LedgerFeedRequest): string {
  const { filters } = request;
  return JSON.stringify([
    request.audience,
    request.query.trim(),
    request.scope === undefined ? null : ledgerViewScopeKey(request.scope),
    [...filters.types].sort(),
    [...filters.statuses].sort(),
    filters.owner,
    filters.author,
    filters.period,
    filters.includeArchived,
    request.ledgerIds === undefined
      ? null
      : Array.from(new Set(request.ledgerIds)).sort(),
  ]);
}

function parseCursor(
  cursor: string,
): { readonly sessionId: string; readonly page: number } | null {
  const match = /^feed:([A-Za-z0-9-]{1,64}):([1-9][0-9]{0,5})$/.exec(cursor);
  if (match === null) return null;
  const [, sessionId, page] = match;
  if (sessionId === undefined || page === undefined) return null;
  return { sessionId, page: Number(page) };
}

export class LedgerFeedService {
  private readonly options: LedgerFeedServiceOptions;
  private readonly sessions = new Map<string, FeedSession>();
  private cacheRevision = 0;
  private readonly cache = new Map<
    string,
    { readonly at: number; readonly page: LedgerFeedPage }
  >();
  private readonly workCache = new Map<
    string,
    { readonly at: number; readonly page: LedgerFeedWorkPage }
  >();

  constructor(options: LedgerFeedServiceOptions) {
    this.options = options;
  }

  async search(
    request: LedgerFeedRequest,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    const account = await this.readAccount();
    if (account === null) {
      return {
        status: 'error',
        reason: 'UNKNOWN',
        message: "Couldn't read your account. Try again.",
      };
    }
    const accountKey = accountKeyOf(account);
    if (request.cursor !== undefined) {
      return this.settled(
        accountKey,
        await this.continueSearch(request.cursor, accountKey, call),
        parseCursor(request.cursor)?.sessionId,
      );
    }
    if (request.peek === true) {
      return this.settled(accountKey, await this.peek(request, account, call));
    }
    const key = `${accountKey}\n${queryKey(request)}`;
    const cached = this.cache.get(key);
    if (
      request.refresh !== true &&
      cached !== undefined &&
      this.now() - cached.at < LEDGER_FEED_CACHE_TTL_MS &&
      this.isContinuable(cached.page)
    ) {
      return { status: 'ok', value: cached.page };
    }
    const cacheRevision = this.cacheRevision;
    const session = await this.createSession(request, account, accountKey);
    if (session === null) return INVALID_SEARCH;
    this.keepSession(session);
    const result = await this.settled(
      accountKey,
      await this.servePage(session, 1, call),
      session.id,
    );
    if (result.status === 'ok' && cacheRevision === this.cacheRevision) {
      this.cache.delete(key);
      this.cache.set(key, { at: this.now(), page: result.value });
      while (this.cache.size > LEDGER_FEED_CACHE_MAX) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    return result;
  }

  async listWork(
    request: LedgerFeedWorkRequest,
    call: LedgerFeedWorkCall,
  ): Promise<LedgerViewResult<LedgerFeedWorkPage>> {
    const account = await this.readAccount();
    if (account === null) {
      return {
        status: 'error',
        reason: 'UNKNOWN',
        message: "Couldn't read your account. Try again.",
      };
    }

    const accountKey = accountKeyOf(account);
    const key = JSON.stringify([
      accountKey,
      request.includeOlder,
      request.scope === undefined ? null : ledgerViewScopeKey(request.scope),
    ]);
    const cached = this.workCache.get(key);
    if (
      request.refresh !== true &&
      cached !== undefined &&
      this.now() - cached.at < LEDGER_FEED_CACHE_TTL_MS
    ) {
      return { status: 'ok', value: cached.page };
    }

    const cacheRevision = this.cacheRevision;
    try {
      const scopes = await this.options.listScopes();
      const eligible = scopes.filter(
        (scope) =>
          this.matchesViewScope(scope, request.scope) &&
          !scope.archived &&
          scope.lifecycleState !== 'archived' &&
          scope.lifecycleState !== 'retirement_pending' &&
          (account.kind === 'signed_in'
            ? scope.accountId === account.accountId
            : scope.accountId === null),
      );
      const rollups = await this.readWorkRollups(eligible, call);
      if (rollups.status !== 'ok') return rollups;

      const value = await this.buildWorkPage(
        rollups.value.items,
        rollups.value.truncated,
        request.includeOlder,
      );
      if (!(await this.isSignedIn(accountKey))) return ACCOUNT_CHANGED;

      if (cacheRevision === this.cacheRevision) {
        this.workCache.delete(key);
        this.workCache.set(key, { at: this.now(), page: value });
        while (this.workCache.size > LEDGER_FEED_CACHE_MAX) {
          const oldest = this.workCache.keys().next().value;
          if (oldest === undefined) break;
          this.workCache.delete(oldest);
        }
      }
      return { status: 'ok', value };
    } catch {
      return {
        status: 'error',
        reason: 'UNKNOWN',
        message: "Couldn't load work. Try again.",
      };
    }
  }

  private matchesViewScope(
    scope: Pick<LedgerFeedLocalScope, 'container' | 'ledgerId'>,
    requested: LedgerViewScope | undefined,
  ): boolean {
    if (requested === undefined) return true;
    return (
      ledgerViewScopeKey(
        this.options.viewScope(scope.container, scope.ledgerId),
      ) === ledgerViewScopeKey(requested)
    );
  }

  private async readWorkRollups(
    scopes: readonly LedgerFeedLocalScope[],
    call: LedgerFeedWorkCall,
  ): Promise<LedgerViewResult<FeedWorkRead>> {
    const scopesByLedgerId = new Map(
      scopes.map((scope) => [scope.ledgerId, scope] as const),
    );
    const items: FeedWorkRecord[] = [];
    const seenItems = new Set<string>();
    let truncated = false;

    for (
      let offset = 0;
      offset < scopes.length && !truncated;
      offset += LEDGER_LIMITS.rollupsLedgerIdsMax
    ) {
      const batch = scopes.slice(
        offset,
        offset + LEDGER_LIMITS.rollupsLedgerIdsMax,
      );
      const first = batch[0];
      if (first === undefined) continue;
      const batchIds = new Set(batch.map((scope) => scope.ledgerId));
      const incarnation: LedgerFeedRollupsIncarnation = {
        container: first.container,
        containerCreatedAt: first.containerCreatedAt,
        ledgerId: first.ledgerId,
      };
      let cursor: string | undefined;
      const seenCursors = new Set<string>();

      do {
        const result = await call.listRollups(
          {
            ledgerIds: batch.map((scope) => scope.ledgerId),
            ...(cursor === undefined ? {} : { cursor }),
          },
          incarnation,
        );
        if (result.status !== 'ok') return result;

        for (const rollupScope of result.value.scopes) {
          const scope = scopesByLedgerId.get(rollupScope.ledgerId);
          if (scope === undefined || !batchIds.has(rollupScope.ledgerId)) {
            continue;
          }
          for (const item of rollupScope.items) {
            const key = `${rollupScope.ledgerId}\n${item.entryId}`;
            if (seenItems.has(key)) continue;
            seenItems.add(key);
            if (items.length === LEDGER_FEED_WORK_ROW_MAX) {
              truncated = true;
              break;
            }
            items.push({ scope, item });
          }
          if (truncated) break;
        }

        cursor = result.value.nextCursor;
        if (cursor !== undefined) {
          if (seenCursors.has(cursor)) {
            return {
              status: 'error',
              reason: 'UNKNOWN',
              message: "Couldn't page through work. Try again.",
            };
          }
          seenCursors.add(cursor);
        }
      } while (cursor !== undefined && !truncated);
    }

    return { status: 'ok', value: { items, truncated } };
  }

  private async buildWorkPage(
    records: readonly FeedWorkRecord[],
    truncated: boolean,
    includeOlder: boolean,
  ): Promise<LedgerFeedWorkPage> {
    const cutoff = ledgerFeedCompletedCutoff(new Date(this.now())).getTime();
    let olderCount = 0;
    const visible: FeedWorkRecord[] = [];
    const older = new Set<FeedWorkRecord>();
    for (const record of records) {
      if (isOlderCompletedWork(record.item, cutoff)) {
        olderCount += 1;
        if (!includeOlder) continue;
        older.add(record);
      }
      visible.push(record);
    }

    const byLedger = new Map<string, FeedWorkRecord[]>();
    for (const record of visible) {
      const existing = byLedger.get(record.scope.ledgerId);
      if (existing === undefined) byLedger.set(record.scope.ledgerId, [record]);
      else existing.push(record);
    }

    const rows: LedgerFeedWorkPage['rows'][number][] = [];
    const actors = new Map<string, LedgerActorLabel>();
    const actorHosts: Record<string, LedgerViewActorHost> = {};
    const scopeGroups = Array.from(byLedger.values());
    const readWorkContext = this.options.readWorkContext;
    const contexts =
      readWorkContext === undefined
        ? scopeGroups.map((): LedgerFeedWorkContext => EMPTY_WORK_CONTEXT)
        : await mapWithConcurrency(
            scopeGroups,
            WORK_CONTEXT_CONCURRENCY,
            (scopeRecords): Promise<LedgerFeedWorkContext> => {
              const first = scopeRecords[0];
              if (first === undefined)
                return Promise.resolve(EMPTY_WORK_CONTEXT);
              return readWorkContext(
                first.scope,
                actorIdsOfRollups(scopeRecords.map(({ item }) => item)),
              ).catch((): LedgerFeedWorkContext => EMPTY_WORK_CONTEXT);
            },
          );
    for (let index = 0; index < scopeGroups.length; index += 1) {
      const scopeRecords = scopeGroups[index];
      const first = scopeRecords?.[0];
      const context = contexts[index];
      if (scopeRecords === undefined || first === undefined) continue;
      if (context === undefined) continue;
      const scope = first.scope;
      const actorIds = actorIdsOfRollups(scopeRecords.map(({ item }) => item));
      const expectedActors = new Set(actorIds);
      for (const actor of context.actors) {
        if (expectedActors.has(actor.actorId)) actors.set(actor.actorId, actor);
      }
      for (const [actorId, host] of Object.entries(context.actorHosts)) {
        if (expectedActors.has(actorId)) actorHosts[actorId] = host;
      }
      for (const record of scopeRecords) {
        const { item } = record;
        const ownerHost = context.actorHosts[item.owner.actorId];
        const chatId =
          item.owner.kind === 'chat'
            ? ownerHost?.kind === 'chat'
              ? ownerHost.chatId
              : null
            : context.mostRecentChatId;
        rows.push({
          ledgerId: scope.ledgerId,
          scope: this.options.viewScope(scope.container, scope.ledgerId),
          scopeKind: scope.container.kind,
          scopeArchived: scope.archived,
          projectName: context.projectName,
          taskName: context.taskName,
          item,
          chatId,
          ...(older.has(record) ? { older: true } : {}),
        });
      }
    }

    rows.sort(compareWorkRows);
    return {
      rows,
      actors: Array.from(actors.values()),
      actorHosts,
      olderCount,
      truncated,
    };
  }

  async getEntry(
    request: LedgerFeedEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>> {
    const account = await this.readAccount();
    if (account === null || account.kind !== 'signed_in') {
      return {
        status: 'error',
        reason: 'NOT_FOUND',
        message: 'Log in to see entries from your other devices.',
      };
    }
    let beforeRevision: number | undefined;
    if (request.historyCursor !== undefined) {
      const revision = ledgerMirrorHistoryRevision(request.historyCursor);
      if (revision === null) {
        return {
          status: 'error',
          reason: 'INVALID_INPUT',
          message: 'Invalid history page.',
        };
      }
      beforeRevision = revision;
    }
    const read = await this.options.mirror.getEntry(
      request.entryId,
      { ...(beforeRevision === undefined ? {} : { beforeRevision }) },
      account.accountId,
    );
    if (!read.ok) {
      return read.failure === 'not_found' || read.failure === 'account_changed'
        ? ENTRY_NOT_AVAILABLE
        : {
            status: 'error',
            reason: 'UNKNOWN',
            message: "Couldn't load this entry. Try again.",
          };
    }
    if (!(await this.isSignedIn(accountKeyOf(account)))) {
      return ENTRY_NOT_AVAILABLE;
    }
    return { status: 'ok', value: ledgerViewEntryFromMirror(read.value) };
  }

  private async peek(
    request: LedgerFeedRequest,
    account: Exclude<LedgerFeedAccount, { kind: 'unknown' }>,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    const session = await this.createSession(
      request,
      account,
      accountKeyOf(account),
    );
    if (session === null) return INVALID_SEARCH;
    const result = await this.nextPage(session, call);
    return result.status === 'ok'
      ? { status: 'ok', value: { ...result.value, nextCursor: null } }
      : result;
  }

  private async settled(
    accountKey: string,
    result: LedgerViewResult<LedgerFeedPage>,
    sessionId?: string,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    if (result.status !== 'ok' || (await this.isSignedIn(accountKey))) {
      return result;
    }
    if (sessionId !== undefined) this.sessions.delete(sessionId);
    return ACCOUNT_CHANGED;
  }

  private async isSignedIn(accountKey: string): Promise<boolean> {
    const account = await this.readAccount();
    return account !== null && accountKeyOf(account) === accountKey;
  }

  invalidate(): void {
    this.cacheRevision += 1;
    this.cache.clear();
    this.workCache.clear();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async readAccount(): Promise<Exclude<
    LedgerFeedAccount,
    { kind: 'unknown' }
  > | null> {
    let account: LedgerFeedAccount;
    try {
      account = await this.options.readAccount();
    } catch {
      return null;
    }
    return account.kind === 'unknown' ? null : account;
  }

  private isContinuable(page: LedgerFeedPage): boolean {
    if (page.nextCursor === null) return true;
    const parsed = parseCursor(page.nextCursor);
    if (parsed === null) return false;
    const session = this.sessions.get(parsed.sessionId);
    return (
      session !== undefined &&
      this.now() < session.expiresAt &&
      (session.nextPage === parsed.page || session.last?.page === parsed.page)
    );
  }

  private async continueSearch(
    cursor: string,
    accountKey: string,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    const parsed = parseCursor(cursor);
    const session =
      parsed === null ? undefined : this.sessions.get(parsed.sessionId);
    if (
      parsed === null ||
      session === undefined ||
      session.accountKey !== accountKey ||
      this.now() >= session.expiresAt
    ) {
      return EXPIRED;
    }
    return this.servePage(session, parsed.page, call);
  }

  private async createSession(
    request: LedgerFeedRequest,
    account: Exclude<LedgerFeedAccount, { kind: 'unknown' }>,
    accountKey: string,
  ): Promise<FeedSession | null> {
    const filters = ledgerFeedSearchFilters(
      request.query,
      request.filters,
      this.now(),
    );
    const localParams = LedgerEntriesSearchParamsSchema.safeParse({
      ...filters,
      sort: 'updated_desc',
      limit: LEDGER_FEED_PAGE_SIZE,
    });
    if (!localParams.success) return null;
    const scopes = await this.options.listScopes();
    const owned = scopes.filter(
      (scope) =>
        (account.kind === 'signed_in'
          ? scope.accountId === account.accountId
          : scope.accountId === null) &&
        scope.lifecycleState !== 'retirement_pending' &&
        (request.filters.includeArchived || !scope.archived),
    );
    const narrowed = owned.filter(
      (scope) =>
        this.matchesViewScope(scope, request.scope) &&
        (request.ledgerIds === undefined ||
          request.ledgerIds.includes(scope.ledgerId)),
    );
    const streams: FeedStream[] = narrowed.map((scope) =>
      this.localStream(scope, localParams.data),
    );
    if (
      request.scope === undefined &&
      request.ledgerIds === undefined &&
      account.kind === 'signed_in' &&
      request.audience !== 'this_device'
    ) {
      const local = new Set(scopes.map((scope) => scope.ledgerId));
      const audiences: LedgerMirrorAudience[] =
        request.audience === 'teammates' ? ['mine', 'teammates'] : ['mine'];
      for (const audience of audiences) {
        streams.push(
          this.mirrorStream(
            audience,
            {
              ...filters,
              includeArchived: request.filters.includeArchived,
              local,
            },
            account.accountId,
          ),
        );
      }
    }
    const id = (this.options.newSessionId ?? randomUUID)();
    const session: FeedSession = {
      id,
      accountKey,
      expiresAt: this.now() + LEDGER_LIMITS.cursorLifetimeMs,
      streams,
      actors: new Map(),
      notice: account.kind === 'signed_out' ? 'signed_out' : null,
      nextPage: 1,
      last: null,
      queue: Promise.resolve(),
    };
    return session;
  }

  private keepSession(session: FeedSession): void {
    this.sessions.set(session.id, session);
    while (this.sessions.size > SESSIONS_MAX) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private localStream(
    scope: LedgerFeedLocalScope,
    params: LedgerEntriesSearchParams,
  ): FeedStream {
    const viewScope = this.options.viewScope(scope.container, scope.ledgerId);
    return {
      buffer: [],
      cursor: null,
      exhausted: false,
      floor: null,
      read: async (cursor, call): Promise<StreamRead> => {
        const result = await call.searchScope(
          viewScope,
          {
            ...params,
            ...(cursor === null ? {} : { cursor }),
          },
          {
            container: scope.container,
            containerCreatedAt: scope.containerCreatedAt,
          },
        );
        if (result.status !== 'ok') return localFailure(result);
        return {
          kind: 'page',
          rows: result.value.entries.map((entry): LedgerFeedRow => ({
            entry,
            ledgerId: scope.ledgerId,
            scopeKind: scope.container.kind,
            scopeArchived: scope.archived,
            origin: { kind: 'this_device', scope: viewScope },
          })),
          actors: result.value.actors ?? [],
          nextCursor: result.value.nextCursor,
          hasMore: result.value.hasMore,
          floor: floorOf(result.value.entries),
        };
      },
    };
  }

  private mirrorStream(
    audience: LedgerMirrorAudience,
    search: LedgerFeedSearchFilters & {
      readonly includeArchived: boolean;
      readonly local: ReadonlySet<string>;
    },
    accountId: string,
  ): FeedStream {
    const { local, ...filters } = search;
    return {
      buffer: [],
      cursor: null,
      exhausted: false,
      floor: null,
      read: async (cursor): Promise<StreamRead> => {
        const request: LedgerMirrorSearchRequestV2 = {
          ...filters,
          audience,
          sort: 'updated_desc',
          limit: LEDGER_FEED_PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        };
        const read = await this.options.mirror.search(request, accountId);
        if (!read.ok) {
          return read.failure === 'expired' ||
            read.failure === 'account_changed'
            ? { kind: 'expired' }
            : { kind: 'ended', notice: 'remote_unavailable' };
        }
        return {
          kind: 'page',
          rows: read.value.entries
            .filter((entry) => !local.has(entry.ledgerId))
            .map(ledgerFeedRowFromMirror),
          actors: read.value.actors.map(ledgerActorLabelFromMirror),
          nextCursor: read.value.nextCursor,
          hasMore: read.value.hasMore,
          floor: floorOf(read.value.entries),
        };
      },
    };
  }

  private servePage(
    session: FeedSession,
    page: number,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    const served = session.queue.then(
      (): Promise<LedgerViewResult<LedgerFeedPage>> => {
        if (session.last !== null && page === session.last.page) {
          return Promise.resolve({ status: 'ok', value: session.last.value });
        }
        if (page !== session.nextPage) return Promise.resolve(EXPIRED);
        return this.nextPage(session, call);
      },
    );
    session.queue = served.catch((): void => undefined);
    return served;
  }

  private async nextPage(
    session: FeedSession,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedPage>> {
    const merged = await this.mergeRows(session, call);
    if (merged.status !== 'ok') {
      if (merged === EXPIRED) this.sessions.delete(session.id);
      return merged;
    }
    const rows = merged.value;
    const hasMore = session.streams.some(
      (stream) => stream.buffer.length > 0 || !stream.exhausted,
    );
    const page = session.nextPage;
    const value: LedgerFeedPage = {
      rows,
      actors: actorsOf(rows, session.actors),
      nextCursor: hasMore ? `feed:${session.id}:${String(page + 1)}` : null,
      hasMore,
      notice: session.notice,
    };
    session.nextPage = page + 1;
    session.last = { page, value };
    return { status: 'ok', value };
  }

  private async mergeRows(
    session: FeedSession,
    call: FeedCall,
  ): Promise<LedgerViewResult<LedgerFeedRow[]>> {
    const rows: LedgerFeedRow[] = [];
    const sources: FeedStream[] = [];
    let reads = 0;
    while (rows.length < LEDGER_FEED_PAGE_SIZE) {
      const next = newestStream(session.streams);
      const head = next?.buffer[0];
      const dry = blockingStreams(session.streams, head);
      if (dry.length > 0) {
        if (reads >= READS_PER_PAGE_MAX) break;
        reads += dry.length;
        const failure = await this.fill(session, dry, call);
        if (failure !== null) {
          putBack(rows, sources);
          return failure;
        }
        continue;
      }
      if (next === null || head === undefined) break;
      next.buffer.shift();
      rows.push(head);
      sources.push(next);
    }
    return { status: 'ok', value: rows };
  }

  private async fill(
    session: FeedSession,
    streams: readonly FeedStream[],
    call: FeedCall,
  ): Promise<LedgerViewResult<never> | null> {
    const reads = await Promise.all(
      streams.map((stream) => stream.read(stream.cursor, call)),
    );
    for (let index = 0; index < reads.length; index += 1) {
      const read = reads[index];
      const stream = streams[index];
      if (read === undefined || stream === undefined) continue;
      switch (read.kind) {
        case 'expired':
          return EXPIRED;
        case 'failed':
          return read.result;
        case 'ended':
          stream.exhausted = true;
          if (read.notice !== null) session.notice ??= read.notice;
          break;
        case 'page':
          stream.buffer = [...read.rows];
          stream.cursor = read.nextCursor;
          stream.exhausted = !read.hasMore || read.nextCursor === null;
          stream.floor = read.floor ?? stream.floor;
          for (const label of read.actors) {
            session.actors.set(label.actorId, label);
          }
          break;
      }
    }
    return null;
  }
}

function isOlderCompletedWork(item: LedgerRollupItem, cutoff: number): boolean {
  if (item.status !== 'COMPLETED' && item.status !== 'FAILED') return false;
  const openLeaves =
    (item.leafCounts.TODO ?? 0) +
    (item.leafCounts.IN_PROGRESS ?? 0) +
    (item.leafCounts.BLOCKED ?? 0) +
    (item.leafCounts.NEEDS_REVIEW ?? 0);
  if (openLeaves > 0 || item.openDescendantCount > 0) return false;
  const activity = Date.parse(item.lastActivityAt);
  return Number.isFinite(activity) && activity < cutoff;
}

function actorIdsOfRollups(items: readonly LedgerRollupItem[]): string[] {
  const actorIds = new Set<string>();
  for (const item of items) {
    actorIds.add(item.owner.actorId);
    for (const leaf of [
      item.currentLeaf,
      item.firstBlockedLeaf,
      item.firstFailedLeaf,
      item.nextOpenLeaf,
      item.firstReviewLeaf,
    ]) {
      if (leaf !== undefined) actorIds.add(leaf.owner.actorId);
    }
    for (const leaf of item.inProgressLeaves) {
      actorIds.add(leaf.owner.actorId);
    }
    for (const leafOwner of item.openLeafOwners) {
      actorIds.add(leafOwner.owner.actorId);
    }
  }
  return Array.from(actorIds);
}

function compareWorkRows(
  left: LedgerFeedWorkPage['rows'][number],
  right: LedgerFeedWorkPage['rows'][number],
): number {
  const byActivity =
    Date.parse(right.item.lastActivityAt) -
    Date.parse(left.item.lastActivityAt);
  if (byActivity !== 0 && Number.isFinite(byActivity)) return byActivity;
  if (left.ledgerId !== right.ledgerId) {
    return left.ledgerId < right.ledgerId ? -1 : 1;
  }
  if (left.item.entryId === right.item.entryId) return 0;
  return left.item.entryId < right.item.entryId ? -1 : 1;
}

function putBack(
  rows: readonly LedgerFeedRow[],
  sources: readonly FeedStream[],
): void {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    const stream = sources[index];
    if (row !== undefined && stream !== undefined) stream.buffer.unshift(row);
  }
}

function localFailure(
  result: Exclude<LedgerViewResult<unknown>, { status: 'ok' }>,
): StreamRead {
  if (result.status === 'unavailable') {
    return result.reason === 'no_scope'
      ? { kind: 'ended', notice: null }
      : { kind: 'failed', result };
  }
  switch (result.reason) {
    case 'CURSOR_EXPIRED':
      return { kind: 'expired' };
    case 'NOT_FOUND':
    case 'SCOPE_RETIRED':
      return { kind: 'ended', notice: null };
    default:
      return { kind: 'failed', result };
  }
}

function actorsOf(
  rows: readonly LedgerFeedRow[],
  known: ReadonlyMap<string, LedgerActorLabel>,
): LedgerActorLabel[] {
  const labels = new Map<string, LedgerActorLabel>();
  for (const row of rows) {
    for (const actorId of [row.entry.author.actorId, row.entry.owner.actorId]) {
      const label = known.get(actorId);
      if (label !== undefined) labels.set(actorId, label);
    }
  }
  return Array.from(labels.values());
}
