// ---------------------------------------------------------------------------
// The workflow webhook's hosted persistence, as a port. The Prisma store
// (`prisma-store.ts`) implements it over Postgres; the golden runs the same
// admission, dispatch, callback and retention logic over an in-memory one.
//
// Every change to one binding's queue goes through `withBinding`, which runs
// its body in one transaction under the binding's advisory lock: the slot,
// the FIFO order, the idempotency read and insert, and a transition with its
// event are all decided by one holder at a time, across web pods and
// workers. A unique partial index on the requests table backs the slot.
// ---------------------------------------------------------------------------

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

/** An encrypted value and the key version it was sealed with. */
export interface Envelope {
  readonly enc: string;
  readonly keyVersion: string;
}

/** A token as the workflow endpoints and callbacks read it. */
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

/** The computer a binding runs on, as the dispatcher needs it. */
export interface BindingComputer {
  readonly remoteId: string;
  readonly relayDeviceId: string | null;
  /** Paired for agents, not being removed, with a pinned host key. */
  readonly paired: boolean;
  readonly name: string | null;
}

/** One binding's queue, inside its locked transaction. */
export interface BindingTx {
  binding(): Promise<BindingRecord>;
  updateBinding(patch: BindingPatch): Promise<BindingRecord>;
  findRequestByKey(
    tokenId: number,
    keyHash: string,
  ): Promise<RequestRecord | null>;
  /** Requests a token was accepted for since `since` (its start limits). */
  countTokenRequestsSince(tokenId: number, since: Date): Promise<number>;
  countQueued(): Promise<number>;
  /** Revokes the binding's active workflow tokens; answers how many. */
  revokeTokens(at: Date): Promise<number>;
  /** Queued requests, oldest first. */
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

/** An event with what delivering it needs. */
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
  /**
   * Creates a binding unless the account already holds `max` that aren't
   * disabled (or four times that in all), counted and inserted under one
   * per-account lock; a retry of the same setup reads back the binding it
   * made. Null when the account is at the limit.
   */
  createBinding(data: NewBinding, max: number): Promise<BindingRecord | null>;
  /** Outside a binding's queue lock: publication bookkeeping only. */
  updateBinding(id: number, patch: BindingPatch): Promise<BindingRecord>;

  listActiveTokensForBinding(
    bindingId: number,
  ): Promise<readonly WorkflowTokenView[]>;
  /**
   * Creates a token unless the binding already holds `max` active ones or
   * isn't enabled, checked under the binding's lock so a Disable can't land
   * between the check and the insert.
   */
  createWorkflowToken(
    data: NewWorkflowToken,
    max: number,
  ): Promise<WorkflowTokenView | 'too_many' | 'not_enabled'>;
  listRecentRequests(
    bindingId: number,
    limit: number,
  ): Promise<readonly RequestRecord[]>;

  loadRequestByExternalId(externalId: string): Promise<RequestRecord | null>;
  /**
   * A token's request for a binding by its idempotency key hash, without
   * the binding's lock (the locked re-check stays the authority).
   */
  loadRequestByKey(
    tokenId: number,
    bindingId: number,
    keyHash: string,
  ): Promise<RequestRecord | null>;
  /** A request's events, oldest first, without their bodies. */
  listEventsForRequest(
    requestId: bigint,
  ): Promise<readonly Omit<EventRecord, 'body'>[]>;
  /** Runs `fn` in one transaction under the binding's lock. */
  withBinding<T>(
    bindingId: number,
    fn: (tx: BindingTx) => Promise<T>,
  ): Promise<T>;
  /**
   * Bindings with due work: a held slot whose status read is due, or a
   * queue whose slot is free (ranked by its head). Least recently served
   * first.
   */
  bindingsWithWork(now: Date, limit: number): Promise<readonly number[]>;

  /** Claims due callback deliveries under a lease, counting the attempt. */
  claimDueEvents(
    now: Date,
    leaseTill: Date,
    maxAttempts: number,
    limit: number,
  ): Promise<readonly ClaimedEvent[]>;
  loadEventForDelivery(id: bigint): Promise<EventForDelivery | null>;
  /** Settles one claim while the row is still that claim. */
  settleEvent(
    claim: ClaimedEvent,
    patch: {
      readonly callbackStatus?: CallbackStatus;
      readonly callbackNextAt?: Date | null;
      readonly callbackLastError: string | null;
    },
  ): Promise<boolean>;
  /** Fails deliveries whose last attempt's lease lapsed. */
  failAbandonedEvents(now: Date, maxAttempts: number): Promise<number>;

  /**
   * Deletes results and event bodies of runs that settled before `cutoff`,
   * keeping their tombstones and queued callbacks' bodies.
   */
  expireResults(cutoff: Date, now: Date, limit: number): Promise<number>;
  /** Deletes settled requests accepted before `cutoff`. */
  /**
   * Deletes settled requests accepted before `acceptedBefore` whose results
   * already expired (settled before `settledBefore`) and whose callbacks
   * are done.
   */
  deleteTombstones(
    acceptedBefore: Date,
    settledBefore: Date,
    limit: number,
  ): Promise<number>;
  /**
   * Setups never finished here (pending, with no approved revision) last
   * changed before `cutoff`, oldest first. They hold no tokens or requests:
   * both need an enabled binding.
   */
  listAbandonedSetups(
    cutoff: Date,
    limit: number,
  ): Promise<readonly BindingRecord[]>;
  /** Deletes those of `ids` that are still unfinished setups. */
  deleteAbandonedSetups(ids: readonly number[]): Promise<number>;
}
