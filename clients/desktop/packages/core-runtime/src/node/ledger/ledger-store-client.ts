import type {
  LedgerAcknowledgeOutboxInput,
  LedgerActorRecord,
  LedgerAddEntryInput,
  LedgerBindGlobalScopeInput,
  LedgerBindScopeInput,
  LedgerBindScopeResult,
  LedgerFindGlobalScopeInput,
  LedgerFindContainerScopesInput,
  LedgerFindScopeInput,
  LedgerGetEntryInput,
  LedgerHandBackEntryInput,
  LedgerListChangesInput,
  LedgerListReceiptKeysInput,
  LedgerOutboxEventRecord,
  LedgerPendingTitleRecord,
  LedgerPublishSummaryInput,
  LedgerRecordPendingTitleAttemptInput,
  LedgerReadOutboxInput,
  LedgerRebindAccountInput,
  LedgerRebindAccountResult,
  LedgerRecordMirrorAudienceInput,
  LedgerRegisterActorInput,
  LedgerRegisterActorResult,
  LedgerResolvePendingTitleInput,
  LedgerResolvePendingTitleResult,
  LedgerScopeLifecycleState,
  LedgerScopeRecord,
  LedgerScopeSyncRecord,
  LedgerSearchEntriesInput,
  LedgerSearchEntriesResult,
  LedgerSetScopeRepairInput,
  LedgerStorageCounts,
  LedgerStoreCommandReceipt,
  LedgerUpdateEntryInput,
  LedgerRollupsInput,
  LedgerWorkSummaryInput,
} from './store';
import type {
  LedgerChangesListResult,
  LedgerContainer,
  LedgerEntryGetResult,
  LedgerRollupsListResult,
  LedgerWorkSummaryGetResult,
} from '@canopy/protocol/canopy-core';

export type LedgerStoreGetEntryInput = Omit<
  LedgerGetEntryInput,
  'resolveSourceAvailability'
>;

export type LedgerStoreSearchEntriesInput = Omit<
  LedgerSearchEntriesInput,
  'resolveSourceAvailability'
>;

export interface LedgerStoreSetScopeLifecycleInput {
  ledgerId: string;
  state: LedgerScopeLifecycleState;
}

export interface LedgerStoreRebindScopeInput {
  ledgerId: string;
  container: LedgerContainer;
  containerCreatedAt: string;
  worktreeSavedReferences?: readonly string[];
}

export interface LedgerStorePurgeScopeResult {
  purged: boolean;
}

export interface LedgerStoreClient {
  getAuthorityId(): Promise<string>;
  bindScope(input: LedgerBindScopeInput): Promise<LedgerBindScopeResult>;
  findScope(input: LedgerFindScopeInput): Promise<LedgerScopeRecord | null>;
  bindGlobalScope(
    input: LedgerBindGlobalScopeInput,
  ): Promise<LedgerBindScopeResult>;
  findGlobalScope(
    input: LedgerFindGlobalScopeInput,
  ): Promise<LedgerScopeRecord | null>;
  getScope(ledgerId: string): Promise<LedgerScopeRecord | null>;
  registerActor(
    input: LedgerRegisterActorInput,
  ): Promise<LedgerRegisterActorResult>;
  listActors(ledgerId: string): Promise<LedgerActorRecord[]>;
  addEntry(input: LedgerAddEntryInput): Promise<LedgerStoreCommandReceipt>;
  listPendingTitles(): Promise<LedgerPendingTitleRecord[]>;
  recordPendingTitleAttempt(
    input: LedgerRecordPendingTitleAttemptInput,
  ): Promise<LedgerPendingTitleRecord | null>;
  resolvePendingTitle(
    input: LedgerResolvePendingTitleInput,
  ): Promise<LedgerResolvePendingTitleResult>;
  updateEntry(
    input: LedgerUpdateEntryInput,
  ): Promise<LedgerStoreCommandReceipt>;
  handBackEntry(
    input: LedgerHandBackEntryInput,
  ): Promise<LedgerStoreCommandReceipt>;
  publishSummary(
    input: LedgerPublishSummaryInput,
  ): Promise<LedgerStoreCommandReceipt>;
  listReceiptKeys(input: LedgerListReceiptKeysInput): Promise<string[]>;
  getEntry(input: LedgerStoreGetEntryInput): Promise<LedgerEntryGetResult>;
  searchEntries(
    input: LedgerStoreSearchEntriesInput,
  ): Promise<LedgerSearchEntriesResult>;
  listChanges(input: LedgerListChangesInput): Promise<LedgerChangesListResult>;
  listRollups(input: LedgerRollupsInput): Promise<LedgerRollupsListResult>;
  getWorkSummary(
    input: LedgerWorkSummaryInput,
  ): Promise<LedgerWorkSummaryGetResult>;
  getStorageCounts(): Promise<LedgerStorageCounts>;
  listScopes(): Promise<LedgerScopeRecord[]>;
  findContainerScopes(
    input: LedgerFindContainerScopesInput,
  ): Promise<LedgerScopeRecord[]>;
  setScopeLifecycle(
    input: LedgerStoreSetScopeLifecycleInput,
  ): Promise<LedgerScopeRecord>;
  rebindScope(input: LedgerStoreRebindScopeInput): Promise<LedgerScopeRecord>;
  purgeScope(ledgerId: string): Promise<LedgerStorePurgeScopeResult>;
}

export interface LedgerSyncStoreClient {
  listSyncScopes(): Promise<LedgerScopeSyncRecord[]>;
  getScopeSync(ledgerId: string): Promise<LedgerScopeSyncRecord | null>;
  readOutbox(input: LedgerReadOutboxInput): Promise<LedgerOutboxEventRecord[]>;
  acknowledgeOutbox(
    input: LedgerAcknowledgeOutboxInput,
  ): Promise<LedgerScopeSyncRecord>;
  recordMirrorAudience(
    input: LedgerRecordMirrorAudienceInput,
  ): Promise<LedgerScopeSyncRecord>;
  setScopeRepair(
    input: LedgerSetScopeRepairInput,
  ): Promise<LedgerScopeSyncRecord>;
  rebindAccount(
    input: LedgerRebindAccountInput,
  ): Promise<LedgerRebindAccountResult>;
}

export type LedgerStorageClient = LedgerStoreClient & LedgerSyncStoreClient;
