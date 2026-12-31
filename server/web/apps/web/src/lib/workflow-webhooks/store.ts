import type {
  WorkflowWebhookDestination,
  WorkflowWebhookManifest,
  WorkflowWebhookOutputMapping,
  WorkflowWebhookOutputsState,
  WorkflowWebhookPauseReason,
  WorkflowWebhookQueuePolicy,
  WorkflowWebhookQueueReason,
  WorkflowWebhookRunState,
  WorkflowWebhookWorkflowRef,
  WebhookTokenPurpose,
} from '@canopy/protocol/workflow-webhooks';
import type { WorkflowWebhookBindingState } from '@canopy/protocol/settings/account-workflow-webhooks';
import type { WebhookTokenForEvaluation } from '@/lib/messaging-channels/webhook/tokens';

export interface Envelope {
  readonly enc: string;
  readonly keyVersion: string;
}

export type WorkflowTokenRow = WebhookTokenForEvaluation & {
  readonly name: string;
  readonly purpose: WebhookTokenPurpose;
  readonly workflowBindingId: number | null;
  readonly callbackKeyEnc: string;
  readonly callbackKeyVersion: string;
};

export interface BindingRecord {
  readonly id: number;
  readonly externalId: string;
  readonly userId: number;
  readonly agentRemoteIdentityId: number;
  readonly creationKey: string;
  readonly pendingPublicationKey: string | null;
  readonly name: string;
  readonly state: WorkflowWebhookBindingState;
  readonly workflowKey: string;
  readonly workflowRef: WorkflowWebhookWorkflowRef;
  readonly workflowName: string;
  readonly destination: WorkflowWebhookDestination;
  readonly destinationLabel: string;
  readonly revision: string | null;
  readonly definitionRevision: string | null;
  readonly currentDefinitionRevision: string | null;
  readonly manifest: WorkflowWebhookManifest | null;
  readonly outputs: WorkflowWebhookOutputMapping;
  readonly queue: WorkflowWebhookQueuePolicy;
  readonly pendingConfig: Envelope | null;
  readonly publicationError: string | null;
  readonly activeRequestId: bigint | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type BindingPatch = Partial<
  Omit<
    BindingRecord,
    'id' | 'externalId' | 'userId' | 'createdAt' | 'updatedAt'
  >
>;

export interface RequestRecord {
  readonly id: bigint;
  readonly externalId: string;
  readonly bindingId: number;
  readonly tokenId: number;
  readonly keyHash: string;
  readonly fingerprint: string;
  readonly bindingRevision: string;
  readonly state: WorkflowWebhookRunState;
  readonly queueReason: WorkflowWebhookQueueReason | null;
  readonly pauseReasons: readonly WorkflowWebhookPauseReason[];
  readonly sequence: number;
  readonly inputs: Envelope | null;
  readonly callbackUrl: Envelope | null;
  readonly deadlineAt: Date;
  readonly executionId: string | null;
  readonly executionStatus: string | null;
  readonly executionRevision: number | null;
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  readonly outputsState: WorkflowWebhookOutputsState;
  readonly outputs: Envelope | null;
  readonly resultsExpiredAt: Date | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly startAttempts: number;
  readonly nextPollAt: Date | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly createdAt: Date;
}

export type RequestPatch = Partial<
  Omit<
    RequestRecord,
    | 'id'
    | 'externalId'
    | 'bindingId'
    | 'tokenId'
    | 'keyHash'
    | 'fingerprint'
    | 'createdAt'
  >
>;

export type NewRequest = Omit<RequestRecord, 'id'>;

export type CallbackStatus = 'none' | 'pending' | 'delivered' | 'failed';

export interface EventRecord {
  readonly id: bigint;
  readonly externalId: string;
  readonly requestId: bigint;
  readonly sequence: number;
  readonly type: string;
  readonly body: Envelope | null;
  readonly callbackStatus: CallbackStatus;
  readonly callbackAttempts: number;
  readonly callbackNextAt: Date | null;
  readonly callbackClaimedTill: Date | null;
  readonly callbackLastError: string | null;
  readonly createdAt: Date;
}

export type NewEvent = Omit<
  EventRecord,
  'id' | 'callbackAttempts' | 'callbackClaimedTill' | 'callbackLastError'
>;

export interface BindingComputer {
  readonly remoteId: string;
  readonly relayDeviceId: string | null;
  readonly paired: boolean;
  readonly name: string | null;
}

export interface BindingTx {
  binding(): Promise<BindingRecord>;
  updateBinding(patch: BindingPatch): Promise<BindingRecord>;
  findRequestByKey(
    tokenId: number,
    keyHash: string,
  ): Promise<RequestRecord | null>;
  countTokenRequestsSince(tokenId: number, since: Date): Promise<number>;
  countQueued(): Promise<number>;
  revokeTokens(at: Date): Promise<number>;
  queued(limit: number): Promise<readonly RequestRecord[]>;
  request(id: bigint): Promise<RequestRecord | null>;
  insertRequest(data: NewRequest): Promise<RequestRecord>;
  updateRequest(id: bigint, patch: RequestPatch): Promise<RequestRecord>;
  insertEvent(data: NewEvent): Promise<EventRecord>;
}

export interface ClaimedEvent {
  readonly id: bigint;
  readonly attempts: number;
  readonly lease: Date;
}

export interface EventForDelivery {
  readonly event: EventRecord;
  readonly request: {
    readonly externalId: string;
    readonly callbackUrl: Envelope | null;
  };
  readonly token: WorkflowTokenRow | null;
}

export interface NewBinding {
  readonly externalId: string;
  readonly userId: number;
  readonly agentRemoteIdentityId: number;
  readonly creationKey: string;
  readonly pendingPublicationKey: string;
  readonly name: string;
  readonly workflowKey: string;
  readonly workflowRef: WorkflowWebhookWorkflowRef;
  readonly destination: WorkflowWebhookDestination;
  readonly outputs: WorkflowWebhookOutputMapping;
  readonly queue: WorkflowWebhookQueuePolicy;
  readonly pendingConfig: Envelope;
}

export interface NewWorkflowToken {
  readonly externalId: string;
  readonly userId: number;
  readonly bindingId: number;
  readonly agentRemoteIdentityId: number;
  readonly name: string;
  readonly tokenHash: string;
  readonly callbackKey: Envelope;
}

export interface WorkflowTokenView {
  readonly externalId: string;
  readonly name: string;
  readonly lastUsedAt: Date | null;
  readonly createdAt: Date;
}

export interface WorkflowWebhookStore {
  loadTokenByHash(hash: string): Promise<WorkflowTokenRow | null>;
  loadTokenById(id: number): Promise<WorkflowTokenRow | null>;
  markTokenUsed(id: number, now: Date): Promise<void>;

  loadBindingByExternalId(externalId: string): Promise<BindingRecord | null>;
  loadBindingById(id: number): Promise<BindingRecord | null>;
  loadBindingComputer(bindingId: number): Promise<BindingComputer | null>;
  listBindingsForUser(
    userId: number,
    workflowKey?: string,
  ): Promise<readonly BindingRecord[]>;
  findBindingByCreationKey(
    userId: number,
    creationKey: string,
  ): Promise<BindingRecord | null>;
  createBinding(data: NewBinding, max: number): Promise<BindingRecord | null>;
  updateBinding(id: number, patch: BindingPatch): Promise<BindingRecord>;

  listActiveTokensForBinding(
    bindingId: number,
  ): Promise<readonly WorkflowTokenView[]>;
  createWorkflowToken(
    data: NewWorkflowToken,
    max: number,
  ): Promise<WorkflowTokenView | 'too_many' | 'not_enabled'>;
  listRecentRequests(
    bindingId: number,
    limit: number,
  ): Promise<readonly RequestRecord[]>;

  loadRequestByExternalId(externalId: string): Promise<RequestRecord | null>;
  loadRequestByKey(
    tokenId: number,
    bindingId: number,
    keyHash: string,
  ): Promise<RequestRecord | null>;
  listEventsForRequest(
    requestId: bigint,
  ): Promise<readonly Omit<EventRecord, 'body'>[]>;
  withBinding<T>(
    bindingId: number,
    fn: (tx: BindingTx) => Promise<T>,
  ): Promise<T>;
  bindingsWithWork(now: Date, limit: number): Promise<readonly number[]>;

  claimDueEvents(
    now: Date,
    leaseTill: Date,
    maxAttempts: number,
    limit: number,
  ): Promise<readonly ClaimedEvent[]>;
  loadEventForDelivery(id: bigint): Promise<EventForDelivery | null>;
  settleEvent(
    claim: ClaimedEvent,
    patch: {
      readonly callbackStatus?: CallbackStatus;
      readonly callbackNextAt?: Date | null;
      readonly callbackLastError: string | null;
    },
  ): Promise<boolean>;
  failAbandonedEvents(now: Date, maxAttempts: number): Promise<number>;

  expireResults(cutoff: Date, now: Date, limit: number): Promise<number>;
  deleteTombstones(
    acceptedBefore: Date,
    settledBefore: Date,
    limit: number,
  ): Promise<number>;
  listAbandonedSetups(
    cutoff: Date,
    limit: number,
  ): Promise<readonly BindingRecord[]>;
  deleteAbandonedSetups(ids: readonly number[]): Promise<number>;
}
