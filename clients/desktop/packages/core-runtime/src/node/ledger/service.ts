import {
  LedgerAuthorDetailsSchema,
  LedgerEntrySourceSchema,
  LedgerOriginSchema,
  ledgerSourceKindOfOrigin,
  type LedgerActorFilter,
  type LedgerActorKind,
  type LedgerActorRef,
  type LedgerAddEntryParams,
  type LedgerAttribution,
  type LedgerAuthorDetails,
  type LedgerChangesListParams,
  type LedgerChangesListResult,
  type LedgerCommandReceipt,
  type LedgerEntriesSearchParams,
  type LedgerEntriesSearchResult,
  type LedgerEntry,
  type LedgerEntryAddParams,
  type LedgerEntryAddResult,
  type LedgerEntryGetParams,
  type LedgerEntryGetResult,
  type LedgerEntryGetWithSourceResult,
  type LedgerEntrySearchItem,
  type LedgerEntrySource,
  type LedgerEntryUpdateParams,
  type LedgerEntryUpdateResult,
  type LedgerWorkSummaryGetParams,
  type LedgerWorkSummaryGetResult,
  type LedgerRollupsListParams,
  type LedgerRollupsListResult,
  type LedgerMutation,
  type LedgerOrigin,
  type LedgerOwnerCandidatePage,
  type LedgerOwnersListParams,
  type LedgerOwnersListResult,
  type LedgerSourceAvailability,
  type LedgerPublishSummaryParams,
  type LedgerSummaryPublishParams,
  type LedgerSummaryPublishResult,
  type LedgerSyncState,
  redactLedgerEntryText,
  type LedgerRedaction,
} from '@canopy/protocol/canopy-core';
import type { LedgerViewSource } from '@canopy/protocol/ledger-view';
import type { CanopyHandlerContext } from '../../runtime/types';
import { redactSecrets } from '@canopy/protocol/value-redaction';
import {
  LedgerActorDirectory,
  type LedgerChatLivenessSource,
  type LedgerOwnerEligibility,
} from './actor-directory';
import type { LedgerEntryChange } from './change-events';
import {
  readLedgerDelegateLineage,
  type LedgerDelegateLineageOwner,
  type LedgerDelegateLivenessSource,
} from './delegate-owners';
import type { LedgerPipelineAgentSource } from './pipeline-agent-owners';
import type {
  LedgerPendingTitleRecord,
  LedgerRelatedEntryChange,
  LedgerScopeRecord,
  LedgerStoreCommandReceipt,
} from './store';
import {
  getLedgerCallerBindingRegistry,
  type LedgerCallerBinding,
  type LedgerCallerBindingRegistry,
  type LedgerCallerDelegationOrigin,
  type LedgerCallerRole,
} from './caller-bindings';
import type { LedgerStoreClient } from './ledger-store-client';
import { LedgerScopeBindings, type LedgerBoundScope } from './scope-bindings';
import {
  ledgerDisabledError,
  ledgerOperationError,
  toLedgerOperationError,
  type LedgerErrorSite,
  type LedgerOperation,
} from './service-errors';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './host-ports';
import { LedgerStorageHostError } from './storage-host';
import type { LedgerSyncHold } from './sync-policy';

export interface LedgerService {
  searchEntries(
    params: LedgerEntriesSearchParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntriesSearchResult>;
  getEntry(
    params: LedgerEntryGetParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryGetWithSourceResult>;
  listOwners(
    params: LedgerOwnersListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerOwnersListResult>;
  getWorkSummary(
    params: LedgerWorkSummaryGetParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerWorkSummaryGetResult>;
  listChanges(
    params: LedgerChangesListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerChangesListResult>;
  listRollups(
    params: LedgerRollupsListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerRollupsListResult>;
  addEntry(
    params: LedgerEntryAddParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryAddResult>;
  updateEntry(
    params: LedgerEntryUpdateParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryUpdateResult>;
  publishSummary(
    params: LedgerSummaryPublishParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerSummaryPublishResult>;
}

export type LedgerSourceAvailabilitySubject =
  | { readonly kind: 'entry'; readonly entry: LedgerEntry }
  | {
      readonly kind: 'search_item';
      readonly item: LedgerEntrySearchItem;
      readonly origin: LedgerOrigin;
    };

export interface LedgerSourceAvailabilityRequest {
  readonly scope: LedgerBoundScope;
  readonly subject: LedgerSourceAvailabilitySubject;
  readonly stored: LedgerSourceAvailability;
  readonly page: object;
}

export type LedgerSourceAvailabilityOverride = (
  request: LedgerSourceAvailabilityRequest,
) => LedgerSourceAvailability | Promise<LedgerSourceAvailability>;

export interface LedgerSyncStatusSource {
  hold(scope: LedgerBoundScope): Promise<LedgerSyncHold | null>;
  audienceChangePending(scope: LedgerBoundScope): Promise<boolean>;
}

function withSyncHold(
  stored: LedgerSyncState,
  hold: LedgerSyncHold | null,
): LedgerSyncState {
  return hold !== null && (stored === 'pending' || stored === 'repair_needed')
    ? hold
    : stored;
}

export type LedgerCallerBindingResolver = Pick<
  LedgerCallerBindingRegistry,
  'resolve'
>;

export interface LedgerServiceOptions {
  readonly store: () => LedgerStoreClient;
  readonly isEnabled: () => boolean;
  readonly getAccountId: () => string | null | Promise<string | null>;
  readonly getGlobalAccountId?: () => Promise<string | null>;
  readonly liveChats: LedgerChatLivenessSource;
  readonly liveDelegates?: LedgerDelegateLivenessSource;
  readonly pipelineAgents?: LedgerPipelineAgentSource;
  readonly callerBindings?: LedgerCallerBindingResolver;
  readonly eligibility?: LedgerOwnerEligibility;
  readonly resolveSourceAvailability?: LedgerSourceAvailabilityOverride;
  readonly resolveSource?: (
    scope: LedgerBoundScope,
    origin: LedgerOrigin,
  ) => Promise<LedgerViewSource>;
  readonly syncStatus?: LedgerSyncStatusSource;
  readonly onEntryChanged?: (change: LedgerEntryChange) => void;
  readonly redact?: (text: string) => string;
  readonly now?: () => number;
}

let pendingTitleScheduler:
  | ((record: LedgerPendingTitleRecord) => void)
  | undefined;

export function setLedgerPendingTitleScheduler(
  schedule: ((record: LedgerPendingTitleRecord) => void) | undefined,
): void {
  pendingTitleScheduler = schedule;
}

export async function schedulePendingTitleFromStore(
  store: {
    listPendingTitles(): Promise<LedgerPendingTitleRecord[]>;
  },
  ledgerId: string,
  entryId: string,
  requestedTitle: string | undefined,
): Promise<void> {
  const schedule = pendingTitleScheduler;
  if (requestedTitle !== undefined || schedule === undefined) return;
  try {
    const records = await store.listPendingTitles();
    const pending = records.find(
      (record) => record.ledgerId === ledgerId && record.entryId === entryId,
    );
    if (pending !== undefined) schedule(pending);
  } catch {}
}

const ROLE_ACTOR_KIND: {
  readonly [Role in LedgerCallerRole]: LedgerActorKind;
} = {
  user: 'user',
  interactive_chat: 'chat',
  pipeline_agent: 'pipeline_agent',
  managed_delegation: 'managed_delegation',
  summary_publisher: 'background',
};

function roleMayUse(
  role: LedgerCallerRole,
  operation: LedgerOperation,
): boolean {
  const publishing = operation === 'core.ledger.summary.publish';
  return role === 'summary_publisher' ? publishing : !publishing;
}

interface LedgerResolvedCaller {
  readonly binding: LedgerCallerBinding;
  readonly scope: LedgerBoundScope;
  readonly actor: LedgerActorRef;
}

type OwnerCommit<Result> = (
  owner: LedgerActorRef,
  ownerEligible: boolean,
) => Promise<Result>;

function resolveActorFilter(
  filter: LedgerActorFilter | undefined,
  self: LedgerActorRef,
): string | undefined {
  if (filter === undefined) return undefined;
  return filter === 'self' ? self.actorId : filter.actorId;
}

function boundScopeFromRecord(scope: LedgerScopeRecord): LedgerBoundScope {
  return {
    ledgerId: scope.scope.ledgerId,
    authorityId: scope.scope.authorityId,
    container: scope.scope.container,
    containerCreatedAt: scope.containerCreatedAt,
    accountId: scope.accountId,
  };
}

function entryActorIds(
  entry: LedgerEntry,
  mutations: readonly LedgerMutation[],
): string[] {
  const ids = [
    entry.author.actorId,
    entry.owner.actorId,
    entry.attribution.recordedBy.actorId,
  ];
  for (const mutation of mutations) {
    ids.push(
      mutation.attribution.effectiveActor.actorId,
      mutation.attribution.recordedBy.actorId,
    );
    if (mutation.owner !== undefined) {
      if (mutation.owner.from !== null) ids.push(mutation.owner.from.actorId);
      ids.push(mutation.owner.to.actorId);
    }
  }
  return ids;
}

function keepStoredAvailability(
  request: LedgerSourceAvailabilityRequest,
): LedgerSourceAvailability {
  return request.stored;
}

export class LedgerCoreService implements LedgerService {
  readonly scopes: LedgerScopeBindings;
  readonly actors: LedgerActorDirectory;
  private readonly options: LedgerServiceOptions;
  private readonly callerBindings: LedgerCallerBindingResolver;
  private readonly redact: (text: string) => string;
  private readonly resolveSourceAvailability: LedgerSourceAvailabilityOverride;

  constructor(options: LedgerServiceOptions) {
    this.options = options;
    this.callerBindings =
      options.callerBindings ?? getLedgerCallerBindingRegistry();
    this.redact = options.redact ?? redactSecrets;
    this.resolveSourceAvailability =
      options.resolveSourceAvailability ?? keepStoredAvailability;
    this.scopes = new LedgerScopeBindings({
      store: options.store,
      getAccountId: options.getAccountId,
      ...(options.getGlobalAccountId === undefined
        ? {}
        : { getGlobalAccountId: options.getGlobalAccountId }),
    });
    this.actors = new LedgerActorDirectory({
      store: options.store,
      liveChats: options.liveChats,
      liveDelegates: options.liveDelegates,
      pipelineAgents: options.pipelineAgents,
      eligibility: options.eligibility,
      now: options.now,
    });
  }

  searchEntries(
    params: LedgerEntriesSearchParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntriesSearchResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.entries.search',
      mode: 'query',
    };
    return this.run(site, context, async (caller) => {
      const { scope, actor } = caller;
      const sync = this.scopeSync(scope);
      let ownerIn: readonly string[] | undefined;
      if (params.ownerDelegationId !== undefined) {
        ownerIn = await this.actors.managedDelegationActorIds(scope, [
          params.ownerDelegationId,
        ]);
      }
      if (params.updatableByCaller === true) {
        const updatableOwnerIds = await this.updatableOwnerActorIds(caller);
        if (updatableOwnerIds !== undefined) {
          ownerIn =
            ownerIn === undefined
              ? updatableOwnerIds
              : ownerIn.filter((actorId) =>
                  updatableOwnerIds.includes(actorId),
                );
        }
      }
      const rootChat = params.rootChat;
      const rootChatOwnerIn =
        rootChat?.chatId === undefined || rootChat.rootOnly
          ? undefined
          : await this.actors.rootChatActorIds(scope, rootChat.chatId);
      const result = await this.options.store().searchEntries({
        ledgerId: scope.ledgerId,
        query: params.query,
        entryIds: params.entryIds,
        ...(ownerIn === undefined ? {} : { ownerIn }),
        ...(params.updatableByCaller === true ? { openOnly: true } : {}),
        ownerActorId: resolveActorFilter(params.owner, actor),
        authorActorId: resolveActorFilter(params.author, actor),
        ...(params.parentEntryId === undefined
          ? {}
          : { parentEntryId: params.parentEntryId }),
        ...(params.rootEntryId === undefined
          ? {}
          : { rootEntryId: params.rootEntryId }),
        ...(params.authorIn === undefined ? {} : { authorIn: params.authorIn }),
        ...(params.sourceKinds === undefined
          ? {}
          : { sourceKinds: params.sourceKinds }),
        ...(rootChat === undefined ? {} : { rootChat }),
        ...(rootChatOwnerIn === undefined ? {} : { rootChatOwnerIn }),
        types: params.types,
        statuses: params.statuses,
        attribution: params.attribution,
        createdAfter: params.createdAfter,
        createdBefore: params.createdBefore,
        updatedAfter: params.updatedAfter,
        updatedBefore: params.updatedBefore,
        sort: params.sort,
        limit: params.limit,
        cursor: params.cursor,
      });
      const { hold, audienceChangePending } = await sync;
      const page = {};
      const entries = await Promise.all(
        result.entries.map(
          async (item, index): Promise<LedgerEntrySearchItem> => {
            const origin = result.origins[index];
            const sourceKind =
              origin === undefined
                ? undefined
                : ledgerSourceKindOfOrigin(origin);
            return {
              ...item,
              ...(item.syncState === undefined
                ? {}
                : { syncState: withSyncHold(item.syncState, hold) }),
              sourceAvailability:
                origin === undefined
                  ? item.sourceAvailability
                  : await this.resolveSourceAvailability({
                      scope,
                      subject: { kind: 'search_item', item, origin },
                      stored: item.sourceAvailability,
                      page,
                    }),
              ...(sourceKind === undefined ? {} : { sourceKind }),
            };
          },
        ),
      );
      const owners =
        params.includeAssignableOwners === true
          ? await this.ownersPage(
              caller,
              { cursor: params.ownersCursor },
              'ownersCursor',
              site,
            )
          : undefined;
      const actors = await this.actors.labelsFor(
        scope,
        entries.flatMap((item): string[] => [
          item.author.actorId,
          item.owner.actorId,
        ]),
      );
      return {
        entries,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        watermark: result.watermark,
        ...(owners === undefined ? {} : { owners }),
        actors,
        ...(this.options.syncStatus === undefined
          ? {}
          : { scopeSync: { audienceChangePending } }),
      };
    });
  }

  getEntry(
    params: LedgerEntryGetParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryGetWithSourceResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.entry.get',
      mode: 'query',
    };
    const withSource = params.revision !== undefined;
    return this.run(site, context, async ({ binding, scope }) => {
      if (withSource && binding.role !== 'user')
        throw ledgerOperationError('FORBIDDEN', site, { field: 'revision' });
      const hold = this.syncHold(scope);
      const result = await this.options.store().getEntry({
        ledgerId: scope.ledgerId,
        entryId: params.entryId,
        includeHistory: params.includeHistory,
        historyLimit: params.historyLimit,
        historyCursor: params.historyCursor,
      });
      const syncState =
        result.syncState === undefined
          ? undefined
          : withSyncHold(result.syncState, await hold);
      const actors = await this.actors.labelsFor(
        scope,
        entryActorIds(result.entry, result.history?.mutations ?? []),
      );
      const sourceFields = withSource
        ? await this.readSource(scope, result)
        : {
            sourceAvailability: await this.resolveSourceAvailability({
              scope,
              subject: { kind: 'entry', entry: result.entry },
              stored: result.sourceAvailability,
              page: {},
            }),
          };
      return {
        entry: result.entry,
        ...sourceFields,
        history: result.history,
        actors,
        ...(result.titlePending === true ? { titlePending: true } : {}),
        ...(syncState === undefined ? {} : { syncState }),
      };
    });
  }

  private async readSource(
    scope: LedgerBoundScope,
    { entry, sourceAvailability }: LedgerEntryGetResult,
  ): Promise<{
    sourceAvailability: LedgerSourceAvailability;
    source: LedgerEntrySource | null;
  }> {
    let source: LedgerEntrySource | null = null;
    try {
      const read = await this.options.resolveSource?.(scope, entry.origin);
      if (read !== undefined) source = LedgerEntrySourceSchema.parse(read);
    } catch {}
    return {
      sourceAvailability: source?.availability ?? sourceAvailability,
      source,
    };
  }

  listOwners(
    params: LedgerOwnersListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerOwnersListResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.owners.list',
      mode: 'query',
    };
    return this.run(site, context, (caller) =>
      this.ownersPage(
        caller,
        {
          limit: params.limit,
          cursor: params.cursor,
          ...(params.delegationId === undefined
            ? {}
            : { delegationId: params.delegationId }),
        },
        'cursor',
        site,
      ),
    );
  }

  getWorkSummary(
    params: LedgerWorkSummaryGetParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerWorkSummaryGetResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.workSummary.get',
      mode: 'query',
    };
    return this.run(site, context, async (caller) => {
      const delegationIds = await readLedgerDelegateLineage(
        caller.scope.container,
        {
          kind: 'managed_delegation',
          delegationId: params.delegationId,
        },
      );
      const actorIds = await this.actors.managedDelegationActorIds(
        caller.scope,
        delegationIds === null
          ? [params.delegationId]
          : [params.delegationId, ...delegationIds],
      );
      return this.options.store().getWorkSummary({
        ledgerId: caller.scope.ledgerId,
        actorIds,
      });
    });
  }

  listChanges(
    params: LedgerChangesListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerChangesListResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.changes.list',
      mode: 'query',
    };
    return this.run(site, context, ({ scope }) =>
      this.options.store().listChanges({
        ledgerId: scope.ledgerId,
        afterSequence: params.afterSequence,
        limit: params.limit,
      }),
    );
  }

  async listRollups(
    params: LedgerRollupsListParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerRollupsListResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.rollups.list',
      mode: 'query',
    };
    if (!this.isEnabled()) throw ledgerDisabledError(site);
    const binding = this.resolveBinding(context, site);
    try {
      const accountId = await this.options.getAccountId();
      const store = this.options.store();
      const records = await Promise.all(
        params.ledgerIds.map((ledgerId) => store.getScope(ledgerId)),
      );
      if (
        records.some(
          (record, index) =>
            record === null ||
            record.scope.ledgerId !== params.ledgerIds[index] ||
            record.lifecycleState !== 'active' ||
            record.accountId !== accountId,
        )
      ) {
        throw ledgerOperationError('NOT_FOUND', site, {
          field: 'ledgerIds',
        });
      }
      const scopes = await Promise.all(
        records.map(async (record) => {
          if (record === null || record.lifecycleState !== 'active') {
            throw ledgerOperationError('NOT_FOUND', site, {
              field: 'ledgerIds',
            });
          }
          const user = await this.actors.findCaller(
            boundScopeFromRecord(record),
            binding.actor,
          );
          if (user === null) {
            return { ledgerId: record.scope.ledgerId, callerActorId: null };
          }
          if (user.actor.kind !== 'user') {
            throw ledgerOperationError('NOT_FOUND', site, {
              field: 'ledgerIds',
            });
          }
          return {
            ledgerId: record.scope.ledgerId,
            callerActorId: user.actor.actorId,
          };
        }),
      );
      const result = await store.listRollups({
        scopes,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      });
      if ((await this.options.getAccountId()) !== accountId) {
        throw ledgerOperationError('NOT_FOUND', site, {
          field: 'ledgerIds',
        });
      }
      return result;
    } catch (error) {
      throw toLedgerOperationError(error, site);
    }
  }

  addEntry(
    params: LedgerEntryAddParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryAddResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.entry.add',
      mode: 'command',
    };
    return this.run(site, context, async (caller) => {
      const { _meta: requestMeta, ...entry } = params;
      const idempotencyKey = requireIdempotencyKey(context, site, requestMeta);
      const authorDetails = this.authorDetails(caller, site);
      const origin = await this.origin(caller, site);
      const redacted = redactedOrRefused(
        redactLedgerEntryText<LedgerAddEntryParams>(
          entry,
          caller.binding.secretValues ?? [],
          this.redact,
        ),
        site,
      );
      const commit: OwnerCommit<LedgerStoreCommandReceipt> = (
        owner,
        ownerEligible,
      ) =>
        this.options.store().addEntry({
          ledgerId: caller.scope.ledgerId,
          author: caller.actor,
          authorDetails,
          origin,
          attribution: attributionFor(caller, authorDetails),
          owner,
          ownerEligible,
          params: redacted,
          idempotencyKey,
        });
      const target = entry.owner;
      const receipt =
        target === undefined || target === 'self'
          ? await commit(caller.actor, true)
          : await this.withEligibleOwner(caller, target, site, commit);
      const result = this.committed(
        caller.scope,
        await this.held(caller, receipt),
      );
      if (receipt.changed && entry.title === undefined) {
        try {
          void schedulePendingTitleFromStore(
            this.options.store(),
            caller.scope.ledgerId,
            receipt.entry.entryId,
            entry.title,
          );
        } catch {}
      }
      return result;
    });
  }

  updateEntry(
    params: LedgerEntryUpdateParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerEntryUpdateResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.entry.update',
      mode: 'command',
    };
    return this.run(site, context, async (caller) => {
      const { _meta: requestMeta, ...update } = params;
      const idempotencyKey = requireIdempotencyKey(context, site, requestMeta);
      const authorDetails = this.authorDetails(caller, site);
      const invocationOrigin = await this.origin(caller, site);
      const delegateOwnerActorIds = await this.delegateOwnerActorIds(caller);
      const commit = (
        newOwner: LedgerActorRef | null,
        ownerEligible: boolean,
      ): Promise<LedgerStoreCommandReceipt> =>
        this.options.store().updateEntry({
          ledgerId: caller.scope.ledgerId,
          attribution: attributionFor(caller, authorDetails),
          invocationOrigin,
          params: update,
          newOwner,
          ownerEligible,
          mayUpdateAnyOpenEntry: caller.binding.role === 'user',
          ...(delegateOwnerActorIds === undefined
            ? {}
            : { delegateOwnerActorIds }),
          idempotencyKey,
        });
      const target = update.owner;
      const receipt =
        target === undefined
          ? await commit(null, true)
          : target === 'self'
            ? await commit(caller.actor, true)
            : await this.withEligibleOwner(caller, target, site, commit);
      return this.committed(caller.scope, await this.held(caller, receipt));
    });
  }

  private async delegateOwnerActorIds(
    caller: LedgerResolvedCaller,
  ): Promise<readonly string[] | undefined> {
    const owner = delegateLineageOwnerForCaller(caller.binding);
    if (owner === undefined) return undefined;
    const delegationIds = await readLedgerDelegateLineage(
      caller.scope.container,
      owner,
    );
    if (delegationIds === null) return undefined;
    try {
      return await this.actors.managedDelegationActorIds(
        caller.scope,
        delegationIds,
      );
    } catch {
      return undefined;
    }
  }

  private async updatableOwnerActorIds(
    caller: LedgerResolvedCaller,
  ): Promise<readonly string[] | undefined> {
    switch (caller.binding.role) {
      case 'user':
        return undefined;
      case 'interactive_chat':
      case 'managed_delegation': {
        const descendantActorIds = await this.delegateOwnerActorIds(caller);
        return [caller.actor.actorId, ...(descendantActorIds ?? [])];
      }
      case 'pipeline_agent':
        return [caller.actor.actorId];
      case 'summary_publisher':
        return [];
    }
  }

  publishSummary(
    params: LedgerSummaryPublishParams,
    context: CanopyHandlerContext,
  ): Promise<LedgerSummaryPublishResult> {
    const site: LedgerErrorSite = {
      operation: 'core.ledger.summary.publish',
      mode: 'command',
    };
    return this.run(site, context, async (caller) => {
      const { _meta: requestMeta, ...publication } = params;
      const idempotencyKey = requireIdempotencyKey(context, site, requestMeta);
      const helperDetails = this.authorDetails(caller, site);
      const redacted = redactedOrRefused(
        redactLedgerEntryText<LedgerPublishSummaryParams>(
          publication,
          [],
          this.redact,
        ),
        site,
      );
      const receipt = await this.options.store().publishSummary({
        ledgerId: caller.scope.ledgerId,
        helper: caller.actor,
        helperDetails,
        params: redacted,
        idempotencyKey,
      });
      return this.committed(caller.scope, await this.held(caller, receipt));
    });
  }

  private async syncHold(
    scope: LedgerBoundScope,
  ): Promise<LedgerSyncHold | null> {
    const source = this.options.syncStatus;
    if (source === undefined) return null;
    try {
      return await source.hold(scope);
    } catch {
      return null;
    }
  }

  private async scopeSync(scope: LedgerBoundScope): Promise<{
    readonly hold: LedgerSyncHold | null;
    readonly audienceChangePending: boolean;
  }> {
    const source = this.options.syncStatus;
    const [hold, audienceChangePending] = await Promise.all([
      this.syncHold(scope),
      source === undefined
        ? Promise.resolve(false)
        : source.audienceChangePending(scope).catch((): boolean => false),
    ]);
    return { hold, audienceChangePending };
  }

  private async held<Receipt extends LedgerCommandReceipt>(
    caller: LedgerResolvedCaller,
    receipt: Receipt,
  ): Promise<Receipt> {
    const hold = await this.syncHold(caller.scope);
    const syncState = withSyncHold(receipt.syncState, hold);
    return syncState === receipt.syncState
      ? receipt
      : { ...receipt, syncState };
  }

  private committed(
    scope: LedgerBoundScope,
    receipt: LedgerStoreCommandReceipt,
  ): LedgerCommandReceipt {
    const { relatedChanges, ...protocolReceipt } = receipt;
    const changes: LedgerRelatedEntryChange[] = receipt.changed
      ? [
          {
            entryId: receipt.entry.entryId,
            revision: receipt.entry.revision,
          },
        ]
      : [];
    changes.push(...(relatedChanges ?? []));
    for (const change of changes) {
      try {
        this.options.onEntryChanged?.({
          container: scope.container,
          ledgerId: scope.ledgerId,
          entryId: change.entryId,
          revision: change.revision,
        });
      } catch {}
    }
    return protocolReceipt;
  }

  private async run<Result>(
    site: LedgerErrorSite,
    context: CanopyHandlerContext,
    body: (caller: LedgerResolvedCaller) => Promise<Result>,
  ): Promise<Result> {
    if (!this.isEnabled()) throw ledgerDisabledError(site);
    const binding = this.resolveBinding(context, site);
    let ledgerId: string | undefined;
    try {
      const caller = await this.resolveCaller(binding, site);
      ledgerId = caller.scope.ledgerId;
      return await body(caller);
    } catch (error) {
      throw toLedgerOperationError(error, { ...site, ledgerId });
    }
  }

  private async resolveCaller(
    binding: LedgerCallerBinding,
    site: LedgerErrorSite,
  ): Promise<LedgerResolvedCaller> {
    try {
      const scope = await this.scopes.resolve(
        binding.container,
        binding.containerCreatedAt,
      );
      await this.assertGlobalAccount(scope, site);
      const record = await this.actors.ensureCaller(scope, binding.actor);
      return { binding, scope, actor: record.actor };
    } catch (error) {
      if (
        site.mode !== 'query' ||
        !(error instanceof LedgerStorageHostError) ||
        error.reason !== 'UNSUPPORTED_SCHEMA'
      ) {
        throw error;
      }
      const scope = await this.scopes.find(
        binding.container,
        binding.containerCreatedAt,
      );
      const record =
        scope === null
          ? null
          : await this.actors.findCaller(scope, binding.actor);
      if (scope === null || record === null) throw error;
      await this.assertGlobalAccount(scope, site);
      return { binding, scope, actor: record.actor };
    }
  }

  private async assertGlobalAccount(
    scope: LedgerBoundScope,
    site: LedgerErrorSite,
  ): Promise<void> {
    if (scope.container.kind !== 'global') return;
    const accountId = await this.scopes
      .readGlobalAccountId()
      .catch((): undefined => undefined);
    if (scope.accountId !== accountId) {
      throw ledgerOperationError('FORBIDDEN', site, { field: 'ledgerId' });
    }
  }

  private isEnabled(): boolean {
    try {
      return this.options.isEnabled();
    } catch {
      return false;
    }
  }

  private resolveBinding(
    context: CanopyHandlerContext,
    site: LedgerErrorSite,
  ): LedgerCallerBinding {
    const binding = this.callerBindings.resolve(context.caller.principalId);
    if (
      binding === undefined ||
      !roleMayUse(binding.role, site.operation) ||
      binding.actor.kind !== ROLE_ACTOR_KIND[binding.role] ||
      (site.operation === 'core.ledger.rollups.list' &&
        (binding.role !== 'user' ||
          context.caller.interfaceKind !== 'desktop' ||
          context.caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID))
    ) {
      throw ledgerOperationError('FORBIDDEN', site);
    }
    return binding;
  }

  private ownersPage(
    caller: LedgerResolvedCaller,
    request: {
      readonly limit?: number;
      readonly cursor?: string;
      readonly delegationId?: string;
    },
    cursorField: string,
    site: LedgerErrorSite,
  ): Promise<LedgerOwnerCandidatePage> {
    const delegateOwner = delegateLineageOwnerForCaller(caller.binding);
    return this.actors
      .pageOwnerCandidates(caller.scope, {
        callerActorId: caller.actor.actorId,
        ...(delegateOwner === undefined ? {} : { delegateOwner }),
        ...(request.delegationId === undefined
          ? {}
          : { delegationId: request.delegationId }),
        limit: request.limit,
        cursor: request.cursor,
      })
      .then((result): LedgerOwnerCandidatePage => {
        if (result.kind === 'cursor_expired') {
          throw ledgerOperationError('CURSOR_EXPIRED', site, {
            field: cursorField,
          });
        }
        return result.page;
      });
  }

  private withEligibleOwner<Result>(
    caller: LedgerResolvedCaller,
    target: { readonly actorId: string; readonly eligibilityToken: string },
    site: LedgerErrorSite,
    commit: OwnerCommit<Result>,
  ): Promise<Result> {
    const { scope } = caller;
    return this.actors.withOwnerAdmission(scope.ledgerId, async () => {
      const owner = await this.actors.findActor(scope, target.actorId);
      if (owner === null) {
        throw ledgerOperationError('OWNER_UNAVAILABLE', site, {
          field: 'owner',
        });
      }
      return this.actors.withOwnerLifecycleAdmission(owner, async () => {
        const eligible = await this.actors.verifyOwnerEligibility(
          scope,
          owner,
          target.eligibilityToken,
          delegateLineageOwnerForCaller(caller.binding),
        );
        return commit(owner.actor, eligible);
      });
    });
  }

  private authorDetails(
    caller: LedgerResolvedCaller,
    site: LedgerErrorSite,
  ): LedgerAuthorDetails {
    const parsed = LedgerAuthorDetailsSchema.safeParse(
      caller.binding.authorDetails,
    );
    if (!parsed.success) {
      throw ledgerOperationError('FORBIDDEN', site, { field: 'authorDetails' });
    }
    return parsed.data;
  }

  private async origin(
    caller: LedgerResolvedCaller,
    site: LedgerErrorSite,
  ): Promise<LedgerOrigin> {
    const parsed = LedgerOriginSchema.safeParse(
      await this.callerOrigin(caller),
    );
    if (!parsed.success) {
      throw ledgerOperationError('FORBIDDEN', site, { field: 'origin' });
    }
    return parsed.data;
  }

  private async callerOrigin(
    caller: LedgerResolvedCaller,
  ): Promise<LedgerOrigin | undefined> {
    const { binding, scope, actor } = caller;
    switch (binding.role) {
      case 'user':
        return {
          kind: 'user',
          ledgerId: scope.ledgerId,
          userActorId: actor.actorId,
        };
      case 'interactive_chat':
        return {
          kind: 'chat',
          ledgerId: scope.ledgerId,
          chatId: binding.actor.originKey,
        };
      case 'pipeline_agent': {
        const hostOrigin = binding.origin;
        return hostOrigin?.kind === 'pipeline_agent' &&
          hostOrigin.agentSessionId === binding.actor.originKey &&
          hostOrigin.predecessorAgentSessionId !== hostOrigin.agentSessionId
          ? { ...hostOrigin, ledgerId: scope.ledgerId }
          : undefined;
      }
      case 'managed_delegation': {
        const hostOrigin = binding.origin;
        if (
          hostOrigin?.kind !== 'managed_delegation' ||
          !isConsistentDelegateLineage(binding, hostOrigin)
        ) {
          return undefined;
        }
        const { parent, ...lineage } = hostOrigin;
        const parentActor = await this.actors.ensureHostActor(scope, parent);
        return {
          ...lineage,
          ledgerId: scope.ledgerId,
          parentActorId: parentActor.actor.actorId,
        };
      }
      case 'summary_publisher':
        return undefined;
    }
  }
}

function redactedOrRefused<Value>(
  redaction: LedgerRedaction<Value>,
  site: LedgerErrorSite,
): Value {
  if (redaction.ok) return redaction.value;
  throw ledgerOperationError('INVALID_INPUT', site, {
    field: redaction.field,
    ...(redaction.limit === undefined ? {} : { limit: redaction.limit }),
  });
}

function requireIdempotencyKey(
  context: CanopyHandlerContext,
  site: LedgerErrorSite,
  requestMeta: { readonly idempotencyKey: string },
): string {
  const key = context.metadata.idempotencyKey;
  if (
    key === undefined ||
    key.length === 0 ||
    requestMeta.idempotencyKey !== key
  ) {
    throw ledgerOperationError('INVALID_INPUT', site, {
      field: '_meta.idempotencyKey',
    });
  }
  return key;
}

function isConsistentDelegateLineage(
  binding: LedgerCallerBinding,
  origin: LedgerCallerDelegationOrigin,
): boolean {
  const { parent } = origin;
  return (
    origin.delegationId === binding.actor.originKey &&
    origin.runGeneration === binding.runtimeGeneration &&
    (parent.kind === 'chat' ||
      (parent.kind === 'managed_delegation' &&
        parent.originKey !== origin.delegationId))
  );
}

function delegateLineageOwnerForCaller(
  binding: LedgerCallerBinding,
): LedgerDelegateLineageOwner | undefined {
  switch (binding.role) {
    case 'interactive_chat':
      return binding.actor.kind === 'chat'
        ? { kind: 'chat', chatId: binding.actor.originKey }
        : undefined;
    case 'managed_delegation':
      return binding.actor.kind === 'managed_delegation' &&
        binding.origin?.kind === 'managed_delegation' &&
        isConsistentDelegateLineage(binding, binding.origin)
        ? {
            kind: 'managed_delegation',
            delegationId: binding.actor.originKey,
          }
        : undefined;
    default:
      return undefined;
  }
}

function attributionFor(
  caller: LedgerResolvedCaller,
  executorDetails: LedgerAuthorDetails,
): LedgerAttribution {
  const actor = caller.actor;
  return caller.binding.role === 'user'
    ? {
        kind: 'user',
        effectiveActor: actor,
        recordedBy: actor,
        executorDetails,
      }
    : {
        kind: 'self_reported',
        effectiveActor: actor,
        recordedBy: actor,
        executorDetails,
      };
}

export function createLedgerService(
  options: LedgerServiceOptions,
): LedgerCoreService {
  return new LedgerCoreService(options);
}
