import type {
  LedgerActorKind,
  LedgerActorRef,
  LedgerAddEntryParams,
  LedgerAttribution,
  LedgerAttributionKind,
  LedgerAuthorDetails,
  LedgerCommandReceipt,
  LedgerContainer,
  LedgerEntriesSearchResult,
  LedgerEntry,
  LedgerEntryType,
  LedgerMutation,
  LedgerGlobalOwner,
  LedgerOrigin,
  LedgerPublishSummaryParams,
  LedgerScopeRef,
  LedgerSourceKind,
  LedgerSearchSort,
  LedgerSourceAvailability,
  LedgerStatus,
  LedgerUpdateEntryParams,
  LedgerRootChatFilter,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerScopeAudience,
  LedgerSyncEventKind,
} from '@canopy/protocol/ledger-sync';

export const LEDGER_SCOPE_LIFECYCLE_STATES = [
  'active',
  'archived',
  'retirement_pending',
] as const;

export type LedgerScopeLifecycleState =
  (typeof LEDGER_SCOPE_LIFECYCLE_STATES)[number];

export type LedgerStoreOperation =
  | 'bindScope'
  | 'bindGlobalScope'
  | 'registerActor'
  | 'addEntry'
  | 'updateEntry'
  | 'handBackEntry'
  | 'publishSummary'
  | 'recordPendingTitleAttempt'
  | 'resolvePendingTitle'
  | 'setScopeLifecycle'
  | 'rebindScope'
  | 'purgeScope'
  | 'acknowledgeOutbox'
  | 'recordMirrorAudience'
  | 'setScopeRepair'
  | 'rebindAccount';

export interface LedgerCommitHookContext {
  readonly operation: LedgerStoreOperation;
}

export interface LedgerRepositoryOptions {
  readonly databasePath: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
  readonly openBusyTimeoutMs?: number;
  readonly beforeCommit?: (context: LedgerCommitHookContext) => void;
}

export interface LedgerSchemaStatus {
  readonly version: number;
  readonly readOnly: boolean;
}

export interface LedgerScopeRecord {
  readonly scope: LedgerScopeRef;
  readonly containerCreatedAt: string;
  readonly accountId: string | null;
  readonly lifecycleState: LedgerScopeLifecycleState;
  readonly sequence: string;
  readonly createdAt: string;
}

export interface LedgerBindScopeInput {
  readonly authorityId: string;
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly accountId: string | null;
  readonly worktreeSavedReferences?: readonly string[];
}

export interface LedgerBindScopeResult {
  readonly scope: LedgerScopeRecord;
  readonly created: boolean;
}

export interface LedgerFindScopeInput {
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly worktreeSavedReferences?: readonly string[];
}

export interface LedgerFindContainerScopesInput {
  readonly container: LedgerContainer;
  readonly worktreeSavedReferences?: readonly string[];
}

export interface LedgerFindGlobalScopeInput {
  readonly owner: LedgerGlobalOwner;
  readonly accountId: string | null;
}

export interface LedgerBindGlobalScopeInput extends LedgerFindGlobalScopeInput {
  readonly authorityId: string;
}

export interface LedgerSetScopeLifecycleInput {
  readonly ledgerId: string;
  readonly state: LedgerScopeLifecycleState;
}

export interface LedgerRebindScopeInput {
  readonly ledgerId: string;
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
  readonly worktreeSavedReferences?: readonly string[];
}

export interface LedgerPurgeScopeResult {
  readonly purged: boolean;
}

export interface LedgerActorRecord {
  readonly actor: LedgerActorRef;
  readonly ledgerId: string;
  readonly originKey: string;
  readonly displayName: string;
  readonly createdAt: string;
}

export interface LedgerRegisterActorInput {
  readonly ledgerId: string;
  readonly kind: LedgerActorKind;
  readonly authorityId: string;
  readonly originKey: string;
  readonly displayName: string;
}

export interface LedgerRegisterActorResult {
  readonly actor: LedgerActorRecord;
  readonly created: boolean;
}

export interface LedgerAddEntryInput {
  readonly ledgerId: string;
  readonly author: LedgerActorRef;
  readonly authorDetails: LedgerAuthorDetails;
  readonly origin: LedgerOrigin;
  readonly attribution: LedgerAttribution;
  readonly owner: LedgerActorRef;
  readonly ownerEligible?: boolean;
  readonly params: LedgerAddEntryParams;
  readonly idempotencyKey: string;
}

export interface LedgerUpdateEntryInput {
  readonly ledgerId: string;
  readonly attribution: LedgerAttribution;
  readonly invocationOrigin: LedgerOrigin;
  readonly params: LedgerUpdateEntryParams;
  readonly newOwner: LedgerActorRef | null;
  readonly ownerEligible?: boolean;
  readonly delegateOwnerActorIds?: readonly string[];
  readonly mayUpdateAnyOpenEntry: boolean;
  readonly idempotencyKey: string;
}

export interface LedgerWorkSummaryInput {
  readonly ledgerId: string;
  readonly actorIds: readonly string[];
}

export interface LedgerHandBackEntryInput {
  readonly ledgerId: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly endedActorId: string;
  readonly newOwner: LedgerActorRef;
  readonly transitionAt: string;
  readonly reason: NonNullable<LedgerMutation['leftOpen']>;
  readonly idempotencyKey: string;
}

export interface LedgerRelatedEntryChange {
  readonly entryId: string;
  readonly revision: number;
}

export type LedgerStoreCommandReceipt = LedgerCommandReceipt & {
  readonly relatedChanges?: readonly LedgerRelatedEntryChange[];
};

export interface LedgerPublishSummaryInput {
  readonly ledgerId: string;
  readonly helper: LedgerActorRef;
  readonly helperDetails: LedgerAuthorDetails;
  readonly params: LedgerPublishSummaryParams;
  readonly idempotencyKey: string;
}

export interface LedgerListReceiptKeysInput {
  readonly ledgerId: string;
  readonly operation: string;
  readonly idempotencyKeys: readonly string[];
}

export type LedgerSourceAvailabilityResolver = (
  entry: LedgerEntry,
) => LedgerSourceAvailability;

export interface LedgerGetEntryInput {
  readonly ledgerId: string;
  readonly entryId: string;
  readonly includeHistory?: boolean;
  readonly historyLimit?: number;
  readonly historyCursor?: string;
  readonly resolveSourceAvailability?: LedgerSourceAvailabilityResolver;
}

export interface LedgerPendingTitleRecord {
  readonly entryId: string;
  readonly ledgerId: string;
  readonly createdAt: string;
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
}

export interface LedgerRecordPendingTitleAttemptInput {
  readonly entryId: string;
}

export interface LedgerResolvePendingTitleInput {
  readonly entryId: string;
  readonly title: string | null;
}

export interface LedgerResolvePendingTitleResult {
  readonly resolved: boolean;
  readonly entry: LedgerEntry | null;
}

export interface LedgerSearchEntriesInput {
  readonly ledgerId: string;
  readonly ownerIn?: readonly string[];
  readonly openOnly?: true;
  readonly query?: string;
  readonly entryIds?: readonly string[];
  readonly ownerActorId?: string;
  readonly authorActorId?: string;
  readonly parentEntryId?: string | null;
  readonly rootEntryId?: string;
  readonly authorIn?: readonly string[];
  readonly sourceKinds?: readonly LedgerSourceKind[];
  readonly rootChat?: LedgerRootChatFilter;
  readonly rootChatOwnerIn?: readonly string[];
  readonly types?: readonly LedgerEntryType[];
  readonly statuses?: readonly LedgerStatus[];
  readonly attribution?: readonly LedgerAttributionKind[];
  readonly createdAfter?: string;
  readonly createdBefore?: string;
  readonly updatedAfter?: string;
  readonly updatedBefore?: string;
  readonly sort?: LedgerSearchSort;
  readonly limit?: number;
  readonly cursor?: string;
  readonly resolveSourceAvailability?: LedgerSourceAvailabilityResolver;
}

export type LedgerSearchEntriesResult = Omit<
  LedgerEntriesSearchResult,
  'owners'
> & {
  readonly origins: readonly LedgerOrigin[];
};

export interface LedgerListChangesInput {
  readonly ledgerId: string;
  readonly afterSequence: string;
  readonly limit?: number;
}

export const LEDGER_SYNC_REPAIR_REASONS = [
  'stale_writer',
  'sequence_gap',
  'divergent_event',
  'illegal_event',
  'invalid_request',
  'mirror_ahead',
] as const;

export type LedgerSyncRepairReason =
  (typeof LEDGER_SYNC_REPAIR_REASONS)[number];

export interface LedgerScopeSyncRecord {
  readonly scope: LedgerScopeRecord;
  readonly acknowledgedSequence: string;
  readonly mirrorAudience: LedgerScopeAudience | null;
  readonly audienceConfirmedAt: string | null;
  readonly repairReason: LedgerSyncRepairReason | null;
}

export interface LedgerOutboxEventRecord {
  readonly eventId: string;
  readonly scopeSequence: string;
  readonly kind: LedgerSyncEventKind;
  readonly entryId: string | null;
  readonly entryRevision: number | null;
  readonly occurredAt: string;
  readonly payloadHash: string;
  readonly payloadJson: string;
}

export interface LedgerReadOutboxInput {
  readonly ledgerId: string;
  readonly afterSequence: string;
  readonly limit: number;
  readonly maxPayloadBytes?: number;
}

export interface LedgerAcknowledgeOutboxInput {
  readonly ledgerId: string;
  readonly sequence: string;
}

export interface LedgerRecordMirrorAudienceInput {
  readonly ledgerId: string;
  readonly audience: LedgerScopeAudience;
}

export interface LedgerSetScopeRepairInput {
  readonly ledgerId: string;
  readonly reason: LedgerSyncRepairReason | null;
}

export interface LedgerRebindAccountInput {
  readonly fromAccountId: string;
  readonly toAccountId: string;
}

export interface LedgerRebindAccountResult {
  readonly rebound: number;
}

export interface LedgerStorageCounts {
  readonly scopes: number;
  readonly actors: number;
  readonly entries: number;
  readonly entryVersions: number;
  readonly mutations: number;
  readonly receipts: number;
  readonly outbox: number;
  readonly searchRows: number;
}
