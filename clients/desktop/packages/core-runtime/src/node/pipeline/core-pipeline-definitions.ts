import { createHash } from 'node:crypto';
import {
  PipelineDefinitionDeleteResultSchema,
  PipelineDefinitionRemoteClearResultSchema,
  PipelineDefinitionSetEnabledResultSchema,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CanopyWorkspaceScope,
  type PipelineDefinition,
  type PipelineDefinitionDeleteResult,
  type PipelineDefinitionDuplicateResult,
  type PipelineDefinitionImportResult,
  type PipelineDefinitionDeleteParams,
  type PipelineDefinitionRemoteClearParams,
  type PipelineDefinitionRemoteClearResult,
  type PipelineDefinitionRemoteLink,
  type PipelineDefinitionRemoteSetParams,
  type PipelineDefinitionRemoteSetResult,
  type PipelineDefinitionUpsertParams,
  type PipelineDefinitionSetEnabledResult,
  isUnknownKeyedWriteOutcome,
  PIPELINE_GRANTS,
  PIPELINE_DEFINITION_RECEIPT_GRANTS,
  type PipelineDefinitionOwnerReceipt,
  type PipelineDefinitionReceiptGetResult,
  type CanopyErrorKind,
  type PipelineDefinitionUpsertResult,
  type PipelineDefinitionGetResult,
  type PipelineDefinitionListResult,
  type PipelineDefinitionValidateResult,
} from '@canopy/protocol/canopy-core';
import { parseShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { PipelineLocalMetadataService } from './daemon-local-metadata-service';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  PipelineDefinitionCommittedDrift,
  pipelineDefinitionError,
  PipelineDefinitionResumableDelete,
  PipelineDefinitionResumableWrite,
  type PipelineDefinitionCreateReplay,
  type PipelineDefinitionOwnerReplay,
  type PipelineDefinitionWriteCaller,
  type PipelineDefinitionPendingEnablement,
  type PipelineDefinitionIncarnation,
  type PipelineDefinitionService,
  samePipelineDefinitionIncarnation,
} from './definitions';

export const DAEMON_PIPELINE_DEFINITION_PLATFORMS: Readonly<
  Record<string, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function isDaemonPipelineDefinitionOwner(
  platform: StorageHostPlatform,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return evaluateStorageWrite(
    'pipeline_definitions',
    'daemon',
    ownership,
    platform,
  ).allowed;
}

export interface CorePipelineDefinitionHandlers {
  queries: {
    'core.pipeline.definition.list': CanopyQueryHandler<
      'core.pipeline.definition.list',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.get': CanopyQueryHandler<
      'core.pipeline.definition.get',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.validate': CanopyQueryHandler<
      'core.pipeline.definition.validate',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.receipt.get': CanopyQueryHandler<
      'core.pipeline.definition.receipt.get',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.metadata.read': CanopyQueryHandler<
      'core.pipeline.definition.metadata.read',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'core.pipeline.definition.upsert': CanopyInstructionHandler<
      'core.pipeline.definition.upsert',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.delete': CanopyInstructionHandler<
      'core.pipeline.definition.delete',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.duplicate': CanopyInstructionHandler<
      'core.pipeline.definition.duplicate',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.setEnabled': CanopyInstructionHandler<
      'core.pipeline.definition.setEnabled',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.import': CanopyInstructionHandler<
      'core.pipeline.definition.import',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.receipt.unpin': CanopyInstructionHandler<
      'core.pipeline.definition.receipt.unpin',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.receipt.recordRecovered': CanopyInstructionHandler<
      'core.pipeline.definition.receipt.recordRecovered',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.metadata.update': CanopyInstructionHandler<
      'core.pipeline.definition.metadata.update',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.remote.set': CanopyInstructionHandler<
      'core.pipeline.definition.remote.set',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.remote.clear': CanopyInstructionHandler<
      'core.pipeline.definition.remote.clear',
      CanopyHandlerContext
    >;
  };
  readonly replays: CorePipelineDefinitionReplayControls;
}

export interface RecordRecoveredReplayReceiptInput {
  readonly operation:
    | 'core.pipeline.definition.upsert'
    | 'core.pipeline.definition.import';
  readonly key: string;
  readonly fingerprint: string;
  readonly receipt: Extract<
    PipelineDefinitionReplayReceipt,
    { kind: 'definition' }
  > & { readonly checksum: string; readonly enabled: boolean };
  readonly pinnedUntilPromoted?: boolean;
}

export type CorePipelineDefinitionReplayLookup =
  | {
      readonly status: 'found';
      readonly fingerprint: string;
      readonly receipt: PipelineDefinitionReplayReceipt;
    }
  | { readonly status: 'in_flight'; readonly fingerprint: string }
  | { readonly status: 'expired' }
  | { readonly status: 'missing' };

export interface CorePipelineDefinitionReplayControls {
  recordRecoveredReceipt(
    input: RecordRecoveredReplayReceiptInput,
  ): Promise<void>;
  unpinPromotedReceipt(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): Promise<boolean>;
  isReceiptStored(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): boolean;
  getReceipt(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): Promise<CorePipelineDefinitionReplayLookup>;
}

export interface CorePipelineDefinitionHost {
  load(): Promise<PipelineDefinitionService>;
  readonly authorityId: string;
  readonly replays?: PipelineDefinitionReplayStore;
  readonly beforeAdmitWrite?: (
    operation: PipelineDefinitionWriteOperation,
  ) => Promise<void>;
  readonly localMetadata?: () => Promise<PipelineLocalMetadataService>;
}

async function localMetadataOf(
  host: CorePipelineDefinitionHost,
  caller: CanopyHandlerContext['caller'],
): Promise<PipelineLocalMetadataService> {
  assertReceiptOwner(caller);
  if (!host.localMetadata)
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'This host does not keep workflow metadata.',
    );
  return host.localMetadata();
}

function assertServingAuthority(
  host: CorePipelineDefinitionHost,
  authorityId: string | undefined,
): void {
  if (authorityId !== undefined && authorityId !== host.authorityId)
    throw pipelineDefinitionError(
      'core.pipeline.targetUnavailable',
      'This host does not serve the selected authority.',
    );
}

const REPLAY_LIMIT = 256;
const EXPIRED_LIMIT = 4_096;

export type PipelineDefinitionReplayReceipt =
  | {
      readonly kind: 'definition';
      readonly definitionId: string;
      readonly revision: number;
      readonly checksum?: string;
      readonly enabled?: boolean;
      readonly sourceDefinitionId?: string;
      readonly remoteVersion?: string;
    }
  | ({ readonly kind: 'enablement' } & PipelineDefinitionPendingEnablement)
  | { readonly kind: 'result'; readonly result: Record<string, unknown> }
  | {
      readonly kind: 'intent';
      readonly targets: readonly string[];
      readonly before: Record<string, unknown>;
    }
  | { readonly kind: 'superseded' };

export type PipelineDefinitionWriteOperation =
  | 'core.pipeline.definition.upsert'
  | 'core.pipeline.definition.delete'
  | 'core.pipeline.definition.duplicate'
  | 'core.pipeline.definition.setEnabled'
  | 'core.pipeline.definition.import'
  | 'core.pipeline.definition.remote.set'
  | 'core.pipeline.definition.remote.clear';

export interface PipelineDefinitionReplayEntry {
  readonly operation: PipelineDefinitionWriteOperation;
  readonly key: string;
  readonly fingerprint: string;
  readonly receipt: PipelineDefinitionReplayReceipt;
  readonly pinnedUntilPromoted?: boolean;
}

export interface PipelineDefinitionReplayLedger {
  readonly entries: readonly PipelineDefinitionReplayEntry[];
  readonly expired: readonly {
    readonly operation: PipelineDefinitionWriteOperation;
    readonly key: string;
  }[];
}

export interface PipelineDefinitionReplaySaveOptions {
  readonly persistFallbackMarkerOnSidecarFailure?: boolean;
}

export interface PipelineDefinitionReplayStore {
  load(): Promise<PipelineDefinitionReplayLedger>;
  save(
    ledger: PipelineDefinitionReplayLedger,
    options?: PipelineDefinitionReplaySaveOptions,
  ): Promise<void>;
  prepareWrite?(operation: PipelineDefinitionWriteOperation): Promise<void>;
}

const REPLAY_DIGEST = /^[a-f0-9]{64}$/;

export function pipelineDefinitionReplayKey(
  caller: Pick<
    CanopyHandlerContext['caller'],
    'principalId' | 'clientInstanceId'
  >,
  idempotencyKey: string | undefined,
): string {
  return createHash('sha256')
    .update(
      [caller.principalId, caller.clientInstanceId, idempotencyKey ?? ''].join(
        '\0',
      ),
    )
    .digest('hex');
}

export function pipelineDefinitionRequestFingerprint(params: object): string {
  const payload = Object.entries(params).filter(([name]) => name !== '_meta');
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function assertReceiptOwner(caller: CanopyHandlerContext['caller']): void {
  if (
    !PIPELINE_DEFINITION_RECEIPT_GRANTS.every((g) => caller.grants.includes(g))
  )
    throw canopyPermissionDeniedError(
      'Only the workflow definitions owner may read or keep write receipts.',
    );
}

function ownerReceiptOf(
  context: CanopyHandlerContext,
  params: object,
): PipelineDefinitionOwnerReceipt | undefined {
  const sent = (params as { ownerReceipt?: PipelineDefinitionOwnerReceipt })
    .ownerReceipt;
  if (sent === undefined) return undefined;
  assertReceiptOwner(context.caller);
  return sent;
}

interface Replay<T> {
  readonly fingerprint: string;
  readonly result?: Promise<T>;
  readonly resume?: (signal: AbortSignal, onWrite?: () => void) => Promise<T>;
  readonly receipt?: PipelineDefinitionReplayReceipt;
  readonly stored?: boolean;
  readonly ownerEffectsPending?: true;
  readonly admittedSeq?: number;
}

interface ReplayHandling<T, P extends object = object> {
  readonly receiptOf: (result: T) => PipelineDefinitionReplayReceipt;
  readonly restore: (
    receipt: PipelineDefinitionReplayReceipt,
    signal: AbortSignal,
    params: P,
    context: CanopyHandlerContext,
  ) => Promise<T>;
  readonly resumeOf?: (error: unknown) =>
    | {
        resume: (signal: AbortSignal, onWrite?: () => void) => Promise<T>;
        receipt: PipelineDefinitionReplayReceipt;
        ownerEffectsPending?: true;
      }
    | undefined;
  readonly committedReceiptOf?: (
    error: unknown,
  ) => PipelineDefinitionReplayReceipt | undefined;
}

interface ReplayIntent<T> {
  prepare(
    signal: AbortSignal,
    recorded?: Record<string, unknown>,
  ): Promise<
    | {
        readonly targets: readonly string[];
        readonly supersedes?: readonly string[];
        readonly before: Record<string, unknown>;
      }
    | undefined
  >;
  resolve(
    before: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly committed: T } | 'notCommitted' | 'superseded'>;
}

type ReplayCache<T, P extends object = object> = (
  context: CanopyHandlerContext,
  params: P,
  run: () => Promise<T>,
  intent?: ReplayIntent<T>,
) => Promise<T>;

interface PreparedReplayMutation<R> {
  readonly shouldSave: boolean;
  readonly result: R;
  readonly sectionOverride?: {
    readonly operation: PipelineDefinitionWriteOperation;
    readonly snapshot: Pick<
      PipelineDefinitionReplayLedger,
      'entries' | 'expired'
    >;
  };
  readonly lockKeys?: readonly string[];
  readonly commit: () => void;
}

type PersistReplayMutation = <R>(
  prepare: () => PreparedReplayMutation<R>,
  lockAdditionalKeys: (keys: readonly string[]) => () => void,
) => Promise<R>;

interface ReplaySection {
  readonly operation: PipelineDefinitionWriteOperation;
  restore(ledger: PipelineDefinitionReplayLedger): void;
  snapshot(): Pick<PipelineDefinitionReplayLedger, 'entries' | 'expired'>;
  supersedeEnablement(definitionId: string): void;
  supersedeIntents(
    targets: ReadonlySet<string>,
    key: string | undefined,
    admittedBy?: number,
  ): boolean;
  recordRecoveredReceipt(
    input: RecordRecoveredReplayReceiptInput,
    persistMutation: PersistReplayMutation,
  ): Promise<void>;
  unpinPromotedReceipt(
    key: string,
    persistMutation: PersistReplayMutation,
  ): Promise<boolean>;
  isReceiptStored(key: string): boolean;
  getReceipt(key: string): CorePipelineDefinitionReplayLookup;
}

const OWNER_EFFECTS_PENDING_RECEIPT: PipelineDefinitionReplayReceipt = {
  kind: 'intent',
  targets: [],
  before: { ownerEffectsPending: true },
};

function isOwnerEffectsPendingReceipt(
  receipt: PipelineDefinitionReplayReceipt | undefined,
): boolean {
  return (
    receipt?.kind === 'intent' && receipt.before.ownerEffectsPending === true
  );
}

function hasUnconfirmedOwnerEffects(
  receipt: PipelineDefinitionReplayReceipt | undefined,
): boolean {
  return (
    receipt?.kind === 'intent' &&
    (receipt.before.ownerEffectsPending === true ||
      receipt.before.ownerEffects === true)
  );
}

function sameReceipt(
  left: PipelineDefinitionReplayReceipt | undefined,
  right: PipelineDefinitionReplayReceipt,
): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

function upsertResumeOf(error: unknown):
  | {
      resume: (
        signal: AbortSignal,
        onWrite?: () => void,
      ) => Promise<PipelineDefinitionUpsertResult>;
      receipt: PipelineDefinitionReplayReceipt;
      ownerEffectsPending?: true;
    }
  | undefined {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  if (!(cause instanceof PipelineDefinitionResumableWrite)) return undefined;
  const { definitionId, revision, checksum, enabled } = cause.pending;
  const receipt: PipelineDefinitionReplayReceipt =
    enabled === undefined
      ? {
          kind: 'definition',
          definitionId,
          revision,
          ...(checksum === undefined ? {} : { checksum }),
        }
      : {
          kind: 'enablement',
          definitionId,
          revision,
          enabled,
          ...(checksum === undefined ? {} : { checksum }),
        };
  return {
    resume: async (
      signal,
      onWrite,
    ): Promise<PipelineDefinitionUpsertResult> => ({
      definition: await cause.resume(signal, onWrite),
    }),
    receipt:
      receipt.kind === 'enablement' && cause.superseded()
        ? supersededReceipt(receipt)
        : receipt,
    ...(cause.ownerEffects ? { ownerEffectsPending: true as const } : {}),
  };
}

function deleteResumeOf(error: unknown):
  | {
      resume: (
        signal: AbortSignal,
        onWrite?: () => void,
      ) => Promise<PipelineDefinitionDeleteResult>;
      receipt: PipelineDefinitionReplayReceipt;
      ownerEffectsPending: true;
    }
  | undefined {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  if (!(cause instanceof PipelineDefinitionResumableDelete)) return undefined;
  const result = { ...cause.result };
  return {
    resume: async (
      signal,
      onWrite,
    ): Promise<PipelineDefinitionDeleteResult> => {
      await cause.resume(signal, onWrite);
      return { ...result };
    },
    receipt: { kind: 'result', result: { ...result } },
    ownerEffectsPending: true,
  };
}

function upsertCommittedReceiptOf(
  error: unknown,
): PipelineDefinitionReplayReceipt | undefined {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  if (!(cause instanceof PipelineDefinitionCommittedDrift)) return undefined;
  const { definitionId, revision, checksum, enabled } = cause.committed;
  return {
    kind: 'definition',
    definitionId,
    revision,
    ...(checksum === undefined ? {} : { checksum }),
    ...(enabled === undefined ? {} : { enabled }),
  };
}

function importResumeOf(error: unknown):
  | {
      resume: (
        signal: AbortSignal,
        onWrite?: () => void,
      ) => Promise<PipelineDefinitionImportResult>;
      receipt: PipelineDefinitionReplayReceipt;
      ownerEffectsPending?: true;
    }
  | undefined {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  if (!(cause instanceof PipelineDefinitionResumableWrite)) return undefined;
  const {
    definitionId,
    revision,
    checksum,
    enabled,
    sourceDefinitionId,
    remoteVersion,
  } = cause.pending;
  if (sourceDefinitionId === undefined || remoteVersion === undefined)
    return undefined;
  const receipt: PipelineDefinitionReplayReceipt =
    enabled === undefined
      ? {
          kind: 'definition',
          definitionId,
          revision,
          ...(checksum === undefined ? {} : { checksum }),
          sourceDefinitionId,
          remoteVersion,
        }
      : {
          kind: 'enablement',
          definitionId,
          revision,
          enabled,
          ...(checksum === undefined ? {} : { checksum }),
          sourceDefinitionId,
          remoteVersion,
        };
  return {
    resume: async (
      signal,
      onWrite,
    ): Promise<PipelineDefinitionImportResult> => ({
      definition: await cause.resume(signal, onWrite),
      remoteDefinitionId: sourceDefinitionId,
      remoteVersion,
    }),
    receipt:
      receipt.kind === 'enablement' && cause.superseded()
        ? supersededReceipt(receipt)
        : receipt,
    ...(cause.ownerEffects ? { ownerEffectsPending: true as const } : {}),
  };
}

function replayExpired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This idempotency key is too old to replay; read the workflow and send a new request.',
    retry: { kind: 'never' },
  });
}

function receiptUnavailable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The workflow request could not be recorded; retry it.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

function receiptSuperseded(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This workflow was changed by a newer request after this one was sent; read it and send a new request.',
    retry: { kind: 'never' },
  });
}

function receiptMismatch(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This request already changed the workflow, which has changed again since; read it and send a new request.',
    retry: { kind: 'never' },
  });
}

const MAYBE_COMMITTED_KINDS: ReadonlySet<CanopyErrorKind> = new Set([
  'cancelled',
  'conflict',
  'deadline_exceeded',
  'internal',
  'resource_exhausted',
  'unavailable',
]);

function refused(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    !MAYBE_COMMITTED_KINDS.has(error.payload.kind) &&
    !isUnknownKeyedWriteOutcome(error.payload)
  );
}

function writeError(error: unknown): unknown {
  if (
    error instanceof CanopyOperationError &&
    error.payload.retry?.kind === 'same_request'
  )
    return new CanopyOperationError(
      {
        ...error.payload,
        retry: { kind: 'same_idempotency_key' },
      },
      error.runtimeCause,
    );
  return error;
}

function createReplayLedger(
  store: PipelineDefinitionReplayStore | undefined,
  beforeAdmitWrite?: (
    operation: PipelineDefinitionWriteOperation,
  ) => Promise<void>,
): {
  cache<T, P extends object = object>(
    operation: PipelineDefinitionWriteOperation,
    handling: ReplayHandling<T, P>,
  ): ReplayCache<T, P>;
  supersedeEnablement(definitionId: string): void;
  recordRecoveredReceipt(
    input: RecordRecoveredReplayReceiptInput,
  ): Promise<void>;
  unpinPromotedReceipt(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): Promise<boolean>;
  isReceiptStored(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): boolean;
  getReceipt(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): Promise<CorePipelineDefinitionReplayLookup>;
} {
  const sections: ReplaySection[] = [];
  let intentSeq = 0;
  let loaded: Promise<void> | undefined;
  let saving: Promise<void> = Promise.resolve();
  let recoveryQueue: Promise<void> = Promise.resolve();
  let activeMutation: Promise<void> | null = null;
  const currentActiveMutation = (): Promise<void> | null => activeMutation;

  const load = (): Promise<void> => {
    loaded ??= (async (): Promise<void> => {
      if (!store) return;
      const ledger = await store.load();
      for (const section of sections) section.restore(ledger);
    })().catch((error: unknown) => {
      loaded = undefined;
      throw receiptUnavailable(error);
    });
    return loaded;
  };

  const save = (): Promise<void> => {
    if (!store) return Promise.resolve();
    const write = (): Promise<void> =>
      store.save(
        {
          entries: sections.flatMap((section) => section.snapshot().entries),
          expired: sections.flatMap((section) => section.snapshot().expired),
        },
        { persistFallbackMarkerOnSidecarFailure: true },
      );
    const next = saving.then(write, write);
    saving = next.catch((): void => undefined);
    return next;
  };

  const saveMutation: PersistReplayMutation = <R>(
    prepare: () => PreparedReplayMutation<R>,
    lockAdditionalKeys: (keys: readonly string[]) => () => void,
  ): Promise<R> => {
    const work = async (): Promise<R> => {
      const prepared = prepare();
      if (!prepared.shouldSave || !store) {
        prepared.commit();
        return prepared.result;
      }
      const releaseLocks = prepared.lockKeys?.length
        ? lockAdditionalKeys(prepared.lockKeys)
        : undefined;
      let releaseMutation: (() => void) | undefined;
      const mutationGate = new Promise<void>((resolve) => {
        releaseMutation = resolve;
      });
      activeMutation = mutationGate;
      try {
        await store.save({
          entries: sections.flatMap((section) =>
            section.operation === prepared.sectionOverride?.operation
              ? prepared.sectionOverride.snapshot.entries
              : section.snapshot().entries,
          ),
          expired: sections.flatMap((section) =>
            section.operation === prepared.sectionOverride?.operation
              ? prepared.sectionOverride.snapshot.expired
              : section.snapshot().expired,
          ),
        });
        prepared.commit();
        return prepared.result;
      } finally {
        if (activeMutation === mutationGate) activeMutation = null;
        releaseMutation?.();
        releaseLocks?.();
      }
    };
    const next = saving.then(work, work);
    saving = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const runRecoveryMutation = <R>(work: () => Promise<R>): Promise<R> => {
    const next = recoveryQueue.then(work, work);
    recoveryQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    supersedeEnablement(definitionId: string): void {
      for (const section of sections) section.supersedeEnablement(definitionId);
    },
    recordRecoveredReceipt(input): Promise<void> {
      if (
        !REPLAY_DIGEST.test(input.key) ||
        !REPLAY_DIGEST.test(input.fingerprint) ||
        input.receipt.kind !== 'definition' ||
        input.receipt.definitionId.length < 1 ||
        input.receipt.definitionId.length > 512 ||
        !Number.isSafeInteger(input.receipt.revision) ||
        input.receipt.revision < 0 ||
        typeof input.receipt.enabled !== 'boolean' ||
        input.receipt.checksum.length < 1 ||
        input.receipt.checksum.length > 512
      ) {
        return Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Recovered replay receipt is malformed.',
            retry: { kind: 'never' },
          }),
        );
      }
      return runRecoveryMutation(async () => {
        await load();
        const section = sections.find(
          (candidate) => candidate.operation === input.operation,
        );
        if (!section)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: `Unsupported recovered replay operation: ${input.operation}`,
            retry: { kind: 'never' },
          });
        await section.recordRecoveredReceipt(input, saveMutation);
      });
    },
    unpinPromotedReceipt(operation, key): Promise<boolean> {
      if (!REPLAY_DIGEST.test(key)) return Promise.resolve(false);
      return runRecoveryMutation(async () => {
        await load();
        const section = sections.find(
          (candidate) => candidate.operation === operation,
        );
        if (!section) return false;
        return section.unpinPromotedReceipt(key, saveMutation);
      });
    },
    isReceiptStored(operation, key): boolean {
      if (!REPLAY_DIGEST.test(key)) return false;
      const section = sections.find(
        (candidate) => candidate.operation === operation,
      );
      return section ? section.isReceiptStored(key) : false;
    },
    async getReceipt(
      operation,
      key,
    ): Promise<CorePipelineDefinitionReplayLookup> {
      if (!REPLAY_DIGEST.test(key)) return { status: 'missing' };
      await load();
      const section = sections.find(
        (candidate) => candidate.operation === operation,
      );
      return section ? section.getReceipt(key) : { status: 'missing' };
    },
    cache<T, P extends object = object>(
      operation: PipelineDefinitionWriteOperation,
      handling: ReplayHandling<T, P>,
    ): ReplayCache<T, P> {
      const replays = new Map<string, Replay<T>>();
      const expired = new Set<string>();
      const pinnedKeys = new Set<string>();
      const keyMutations = new Map<string, Promise<void>>();
      const lockKeys = (keys: readonly string[]): (() => void) => {
        const owned: Array<{
          readonly key: string;
          readonly barrier: Promise<void>;
          readonly release: () => void;
        }> = [];
        for (const k of keys) {
          if (keyMutations.has(k)) continue;
          let release: (() => void) | undefined;
          const barrier = new Promise<void>((resolve) => {
            release = resolve;
          });
          keyMutations.set(k, barrier);
          if (release) owned.push({ key: k, barrier, release });
        }
        return (): void => {
          for (const item of owned) {
            if (keyMutations.get(item.key) === item.barrier)
              keyMutations.delete(item.key);
            item.release();
          }
        };
      };
      const withKeyMutation = async <R>(
        key: string,
        work: () => Promise<R>,
      ): Promise<R> => {
        const release = lockKeys([key]);
        try {
          return await work();
        } finally {
          release();
        }
      };

      const isEvictableIn = (
        key: string,
        replay: Replay<T>,
        pinned: ReadonlySet<string>,
      ): boolean => replay.result === undefined && !pinned.has(key);

      const trimEvictableIn = (
        targetReplays: Map<string, Replay<T>>,
        targetExpired: Set<string>,
        pinned: ReadonlySet<string>,
      ): string[] => {
        const evictedReplayKeys: string[] = [];
        let evictableCount = 0;
        for (const [k, v] of targetReplays) {
          if (isEvictableIn(k, v, pinned)) evictableCount += 1;
        }
        while (evictableCount > REPLAY_LIMIT) {
          let oldestEvictable: string | undefined;
          for (const [k, v] of targetReplays) {
            if (isEvictableIn(k, v, pinned)) {
              oldestEvictable = k;
              break;
            }
          }
          if (oldestEvictable === undefined) break;
          targetReplays.delete(oldestEvictable);
          evictedReplayKeys.push(oldestEvictable);
          targetExpired.add(oldestEvictable);
          evictableCount -= 1;
        }
        while (targetExpired.size > EXPIRED_LIMIT) {
          const oldest = targetExpired.values().next().value;
          if (oldest === undefined) break;
          targetExpired.delete(oldest);
        }
        return evictedReplayKeys;
      };

      const snapshotOf = (
        sourceReplays: ReadonlyMap<string, Replay<T>>,
        sourceExpired: ReadonlySet<string>,
        pinned: ReadonlySet<string>,
      ): Pick<PipelineDefinitionReplayLedger, 'entries' | 'expired'> => ({
        entries: Array.from(sourceReplays).flatMap(([key, replay]) =>
          replay.receipt
            ? [
                {
                  operation,
                  key,
                  fingerprint: replay.fingerprint,
                  receipt:
                    replay.ownerEffectsPending === true
                      ? OWNER_EFFECTS_PENDING_RECEIPT
                      : replay.receipt,
                  ...(pinned.has(key) ? { pinnedUntilPromoted: true } : {}),
                },
              ]
            : [],
        ),
        expired: Array.from(sourceExpired, (key) => ({ operation, key })),
      });

      const settle = (key: string, replay: Replay<T>): string[] => {
        replays.delete(key);
        replays.set(key, replay);
        return trimEvictableIn(replays, expired, pinnedKeys);
      };

      sections.push({
        operation,
        restore: (ledger): void => {
          for (const entry of ledger.expired)
            if (entry.operation === operation) expired.add(entry.key);
          for (const entry of ledger.entries)
            if (entry.operation === operation) {
              expired.delete(entry.key);
              if (entry.pinnedUntilPromoted === true) pinnedKeys.add(entry.key);
              const ownerEffectsPending = isOwnerEffectsPendingReceipt(
                entry.receipt,
              );
              replays.set(entry.key, {
                fingerprint: entry.fingerprint,
                receipt: entry.receipt,
                stored: true,
                ...(ownerEffectsPending
                  ? { ownerEffectsPending: true as const }
                  : {}),
              });
            }
        },
        snapshot: () => snapshotOf(replays, expired, pinnedKeys),
        supersedeEnablement: (definitionId): void => {
          for (const [key, replay] of Array.from(replays)) {
            const receipt = replay.receipt;
            if (
              receipt?.kind === 'enablement' &&
              receipt.definitionId === definitionId
            )
              replays.set(key, {
                fingerprint: replay.fingerprint,
                receipt: supersededReceipt(receipt),
                ...(replay.ownerEffectsPending === true &&
                (replay.resume || replay.result)
                  ? {
                      ...(replay.result ? { result: replay.result } : {}),
                      ...(replay.resume ? { resume: replay.resume } : {}),
                      ownerEffectsPending: true as const,
                    }
                  : {}),
              });
          }
        },
        recordRecoveredReceipt: async (
          input,
          persistMutation,
        ): Promise<void> => {
          for (;;) {
            const inflight = replays.get(input.key);
            if (inflight && inflight.fingerprint !== input.fingerprint)
              throw new CanopyOperationError({
                kind: 'conflict',
                message:
                  'This idempotency key was already used for a different request.',
                retry: { kind: 'never' },
              });
            if (!inflight?.result) break;
            await inflight.result.catch(() => undefined);
          }
          await withKeyMutation(input.key, async () => {
            const existing = replays.get(input.key);
            if (
              existing?.ownerEffectsPending === true ||
              hasUnconfirmedOwnerEffects(existing?.receipt)
            )
              throw receiptSuperseded();
            try {
              await persistMutation(() => {
                const nextEntry: Replay<T> = {
                  fingerprint: input.fingerprint,
                  receipt: { ...input.receipt },
                  stored: true,
                };
                const projectedReplays = new Map(replays);
                const projectedExpired = new Set(expired);
                const projectedPinned = new Set(pinnedKeys);
                projectedExpired.delete(input.key);
                if (input.pinnedUntilPromoted === true)
                  projectedPinned.add(input.key);
                projectedReplays.delete(input.key);
                projectedReplays.set(input.key, nextEntry);
                const evictedKeys = trimEvictableIn(
                  projectedReplays,
                  projectedExpired,
                  projectedPinned,
                );
                return {
                  shouldSave: true,
                  result: undefined,
                  sectionOverride: {
                    operation,
                    snapshot: snapshotOf(
                      projectedReplays,
                      projectedExpired,
                      projectedPinned,
                    ),
                  },
                  lockKeys: evictedKeys,
                  commit: (): void => {
                    expired.delete(input.key);
                    if (input.pinnedUntilPromoted === true)
                      pinnedKeys.add(input.key);
                    settle(input.key, nextEntry);
                  },
                };
              }, lockKeys);
            } catch (error) {
              throw receiptUnavailable(error);
            }
          });
        },
        unpinPromotedReceipt: async (
          key,
          persistMutation,
        ): Promise<boolean> => {
          if (!replays.has(key) || !pinnedKeys.has(key)) return false;
          return withKeyMutation(key, async () => {
            try {
              return await persistMutation(() => {
                if (!replays.has(key) || !pinnedKeys.has(key))
                  return {
                    shouldSave: false,
                    result: false,
                    commit: (): void => undefined,
                  };
                const projectedReplays = new Map(replays);
                const projectedExpired = new Set(expired);
                const projectedPinned = new Set(pinnedKeys);
                projectedPinned.delete(key);
                const evictedKeys = trimEvictableIn(
                  projectedReplays,
                  projectedExpired,
                  projectedPinned,
                );
                return {
                  shouldSave: true,
                  result: true,
                  sectionOverride: {
                    operation,
                    snapshot: snapshotOf(
                      projectedReplays,
                      projectedExpired,
                      projectedPinned,
                    ),
                  },
                  lockKeys: evictedKeys,
                  commit: (): void => {
                    pinnedKeys.delete(key);
                    trimEvictableIn(replays, expired, pinnedKeys);
                  },
                };
              }, lockKeys);
            } catch (error) {
              throw receiptUnavailable(error);
            }
          });
        },
        isReceiptStored: (key: string): boolean => {
          const entry = replays.get(key);
          return (
            entry?.receipt !== undefined &&
            entry.ownerEffectsPending !== true &&
            entry.receipt.kind !== 'intent' &&
            entry.receipt.kind !== 'superseded' &&
            (store === undefined || entry.stored === true)
          );
        },
        getReceipt: (key: string): CorePipelineDefinitionReplayLookup => {
          const entry = replays.get(key);
          if (
            entry?.receipt !== undefined &&
            entry.receipt.kind !== 'intent' &&
            entry.ownerEffectsPending !== true
          ) {
            return {
              status: 'found',
              fingerprint: entry.fingerprint,
              receipt: { ...entry.receipt },
            };
          }
          if (entry !== undefined) {
            return {
              status: 'in_flight',
              fingerprint: entry.fingerprint,
            };
          }
          if (expired.has(key)) return { status: 'expired' };
          return { status: 'missing' };
        },
        supersedeIntents: (targets, current, admittedBy): boolean => {
          let changed = false;
          for (const [key, replay] of Array.from(replays)) {
            const receipt = replay.receipt;
            if (
              key === current ||
              receipt?.kind !== 'intent' ||
              !receipt.targets.some((target) => targets.has(target)) ||
              (admittedBy !== undefined &&
                (replay.admittedSeq ?? 0) > admittedBy)
            )
              continue;
            const keepOwnerEffectsPending =
              replay.ownerEffectsPending === true ||
              hasUnconfirmedOwnerEffects(receipt);
            replays.set(key, {
              ...replay,
              receipt: keepOwnerEffectsPending
                ? OWNER_EFFECTS_PENDING_RECEIPT
                : { kind: 'superseded' },
              stored: false,
              ...(keepOwnerEffectsPending
                ? { ownerEffectsPending: true as const }
                : {}),
            });
            changed = true;
          }
          return changed;
        },
      });

      const latch = createPipelineDefinitionWriteLatch();

      const acknowledge = async (
        key: string,
        replay: Replay<T>,
        value: T,
      ): Promise<T> => {
        if (replay.stored || !store) return value;
        const saved = await save().then(
          () => true,
          () => false,
        );
        if (saved && replays.get(key) === replay)
          replays.set(key, { ...replay, stored: true });
        return value;
      };

      const pendingGateFor = (key: string): Promise<void> | undefined =>
        activeMutation ?? keyMutations.get(key);

      const lastKeyOf = (
        map: ReadonlyMap<string, Replay<T>>,
      ): string | undefined => {
        let last: string | undefined;
        for (const entryKey of map.keys()) last = entryKey;
        return last;
      };

      const answer = async (
        key: string,
        context: CanopyHandlerContext,
        params: P,
        run: () => Promise<T>,
        intent: ReplayIntent<T> | undefined,
        wrote: () => void,
      ): Promise<T> => {
        const fingerprint = pipelineDefinitionRequestFingerprint(params);
        for (let gate = pendingGateFor(key); gate; gate = pendingGateFor(key))
          await gate;
        context.signal.throwIfAborted();
        if (expired.has(key)) throw replayExpired();
        let previous = replays.get(key);
        if (previous && previous.fingerprint !== fingerprint)
          throw new CanopyOperationError({
            kind: 'conflict',
            message:
              'This idempotency key was already used for a different request.',
            retry: { kind: 'never' },
          });
        if (previous?.result)
          return acknowledge(key, previous, await previous.result);
        if (!previous?.resume && !previous?.receipt && store?.prepareWrite) {
          try {
            await store.prepareWrite(operation);
          } catch (error) {
            throw receiptUnavailable(error);
          }
          for (let gate = pendingGateFor(key); gate; gate = pendingGateFor(key))
            await gate;
          context.signal.throwIfAborted();
          if (expired.has(key)) throw replayExpired();
          previous = replays.get(key);
          if (previous && previous.fingerprint !== fingerprint)
            throw new CanopyOperationError({
              kind: 'conflict',
              message:
                'This idempotency key was already used for a different request.',
              retry: { kind: 'never' },
            });
          if (previous?.result)
            return acknowledge(key, previous, await previous.result);
        }
        if (
          previous?.receipt?.kind === 'superseded' ||
          (previous?.ownerEffectsPending === true && !previous.resume)
        )
          throw receiptSuperseded();
        let resolvedBefore: Record<string, unknown> | undefined;
        if (previous?.receipt?.kind === 'intent') {
          const recordedBefore = previous.receipt.before;
          const resolving = previous;
          const resolution = intent
            ? await intent
                .resolve(previous.receipt.before, context.signal)
                .catch((error: unknown): never => {
                  throw writeError(error);
                })
            : 'superseded';
          for (let gate = pendingGateFor(key); gate; gate = pendingGateFor(key))
            await gate;
          context.signal.throwIfAborted();
          if (resolution === 'superseded' || replays.get(key) !== resolving)
            throw receiptSuperseded();
          if (resolution !== 'notCommitted') {
            const answered: Replay<T> = {
              fingerprint,
              receipt: handling.receiptOf(resolution.committed),
            };
            settle(key, answered);
            return acknowledge(key, answered, resolution.committed);
          }
          resolvedBefore = recordedBefore;
          previous = undefined;
        }
        let recorded: PipelineDefinitionReplayReceipt | undefined;
        const wasRecorded = replays.get(key)?.receipt?.kind === 'intent';
        if (!previous && intent) {
          const preparing = replays.get(key);
          const prepared = await intent
            .prepare(context.signal, resolvedBefore)
            .catch((error: unknown): never => {
              throw writeError(error);
            });
          for (let gate = pendingGateFor(key); gate; gate = pendingGateFor(key))
            await gate;
          context.signal.throwIfAborted();
          if (replays.get(key) !== preparing) throw receiptSuperseded();
          if (wasRecorded && !prepared) {
            settle(key, { fingerprint, receipt: { kind: 'superseded' } });
            await save().catch((): void => undefined);
            throw receiptSuperseded();
          }
          if (prepared) {
            recorded = {
              kind: 'intent',
              targets: [...prepared.targets],
              before: prepared.before,
            };
            const targets = new Set(prepared.supersedes ?? prepared.targets);
            for (const section of sections)
              section.supersedeIntents(
                targets,
                section.operation === operation ? key : undefined,
              );
            const kept = replays.get(key);
            intentSeq += 1;
            settle(key, {
              fingerprint,
              receipt: recorded,
              admittedSeq: intentSeq,
            });
            try {
              await save();
            } catch (error) {
              for (
                let gate = pendingGateFor(key);
                gate;
                gate = pendingGateFor(key)
              )
                await gate;
              if (replays.get(key)?.receipt === recorded) {
                if (kept) settle(key, kept);
                else replays.delete(key);
              }
              await save().catch((): void => undefined);
              throw receiptUnavailable(error);
            }
            for (
              let gate = pendingGateFor(key);
              gate;
              gate = pendingGateFor(key)
            )
              await gate;
            context.signal.throwIfAborted();
            if (replays.get(key)?.receipt !== recorded)
              throw receiptSuperseded();
          }
        }
        context.signal.throwIfAborted();
        const stored = previous?.receipt;
        if (!previous?.resume && !stored) wrote();
        const admittedBy = !previous?.resume && !stored ? intentSeq : undefined;
        const result = previous?.resume
          ? previous.resume(context.signal, () => {
              context.signal.throwIfAborted();
              wrote();
            })
          : stored
            ? handling.restore(stored, context.signal, params, {
                ...context,
                markDispatched: wrote,
              })
            : run();
        const pending: Replay<T> = previous?.receipt
          ? {
              fingerprint,
              result,
              receipt: previous.receipt,
              stored: previous.stored,
              ...(previous.resume ? { resume: previous.resume } : {}),
              ...(previous.ownerEffectsPending === true
                ? { ownerEffectsPending: true as const }
                : {}),
            }
          : recorded
            ? {
                fingerprint,
                result,
                receipt: replays.get(key)?.receipt ?? recorded,
                stored: replays.get(key)?.stored ?? true,
                ...(replays.get(key)?.admittedSeq !== undefined
                  ? { admittedSeq: replays.get(key)?.admittedSeq }
                  : {}),
              }
            : { fingerprint, result };
        const reorderedOnAdmit =
          previous !== undefined && lastKeyOf(replays) !== key;
        settle(key, pending);
        const own = (): Replay<T> | undefined => {
          const entry = replays.get(key);
          return entry?.result === result ? entry : undefined;
        };
        let value: T;
        try {
          value = await result;
        } catch (error) {
          for (
            let gate = currentActiveMutation();
            gate;
            gate = currentActiveMutation()
          )
            await gate;
          const entry = own();
          if (entry) {
            const resumable = handling.resumeOf?.(error);
            if (resumable) {
              settle(key, {
                fingerprint,
                ...resumable,
              });
              await save().catch((): void => undefined);
            } else {
              const settledOnFailure = handling.committedReceiptOf?.(error);
              if (settledOnFailure) {
                const settledEntry: Replay<T> = {
                  fingerprint,
                  receipt: settledOnFailure,
                };
                settle(key, settledEntry);
                const saved = await save().then(
                  () => true,
                  () => false,
                );
                if (saved && replays.get(key) === settledEntry)
                  replays.set(key, { ...settledEntry, stored: true });
              } else if (
                entry.receipt?.kind === 'superseded' ||
                isOwnerEffectsPendingReceipt(entry.receipt)
              ) {
                settle(key, {
                  fingerprint,
                  receipt: entry.receipt,
                  ...(isOwnerEffectsPendingReceipt(entry.receipt)
                    ? { ownerEffectsPending: true as const }
                    : {}),
                });
              } else if (previous) {
                const reorderedOnRestore =
                  reorderedOnAdmit || lastKeyOf(replays) !== key;
                const receiptChanged = entry.receipt !== previous.receipt;
                const restoredReceipt = entry.receipt ?? previous.receipt;
                const restored: Replay<T> =
                  reorderedOnRestore || receiptChanged
                    ? {
                        fingerprint: previous.fingerprint,
                        ...(restoredReceipt
                          ? { receipt: restoredReceipt }
                          : {}),
                        ...(previous.resume ? { resume: previous.resume } : {}),
                        ...(previous.ownerEffectsPending === true
                          ? { ownerEffectsPending: true as const }
                          : {}),
                      }
                    : previous;
                const evicted = settle(key, restored);
                if (
                  (restored.receipt && !restored.stored) ||
                  evicted.length > 0 ||
                  reorderedOnRestore ||
                  receiptChanged
                ) {
                  const saved = await save().then(
                    () => true,
                    () => false,
                  );
                  if (
                    saved &&
                    replays.get(key) === restored &&
                    restored.receipt
                  )
                    replays.set(key, { ...restored, stored: true });
                }
              } else if (recorded && !refused(error)) {
                settle(key, {
                  fingerprint,
                  receipt: entry.receipt ?? recorded,
                  stored: entry.stored,
                });
              } else {
                replays.delete(key);
                if (recorded || wasRecorded)
                  await save().catch((): void => undefined);
              }
            }
          }
          throw writeError(error);
        }
        for (
          let gate = currentActiveMutation();
          gate;
          gate = currentActiveMutation()
        )
          await gate;
        const nextReceipt = handling.receiptOf(value);
        let supersededOnCommit = false;
        if (
          admittedBy !== undefined &&
          (nextReceipt.kind === 'definition' ||
            nextReceipt.kind === 'enablement')
        ) {
          const targets = new Set(
            operation === 'core.pipeline.definition.remote.set' ||
              operation === 'core.pipeline.definition.remote.clear'
              ? [linkTarget(nextReceipt.definitionId)]
              : [
                  contentTarget(nextReceipt.definitionId),
                  linkTarget(nextReceipt.definitionId),
                ],
          );
          for (const section of sections) {
            if (
              section.supersedeIntents(
                targets,
                section.operation === operation ? key : undefined,
                admittedBy,
              )
            )
              supersededOnCommit = true;
          }
        }
        const reorderedOnCommit =
          reorderedOnAdmit || lastKeyOf(replays) !== key;
        const alreadyStoredUnchanged =
          previous !== undefined &&
          !previous.resume &&
          stored !== undefined &&
          previous.stored === true &&
          !reorderedOnCommit &&
          !supersededOnCommit &&
          sameReceipt(previous.receipt, nextReceipt);
        const committed: Replay<T> = {
          fingerprint,
          receipt: nextReceipt,
          ...(alreadyStoredUnchanged ? { stored: true } : {}),
        };
        const evicted = own() !== undefined ? settle(key, committed) : [];
        if (evicted.length > 0 && replays.get(key) === committed) {
          const unsaved: Replay<T> = {
            fingerprint,
            receipt: nextReceipt,
          };
          replays.set(key, unsaved);
          return acknowledge(key, unsaved, value);
        }
        return acknowledge(key, committed, value);
      };

      const turns = new Map<string, Promise<void>>();
      return async (context, params, run, intent): Promise<T> => {
        context.signal.throwIfAborted();
        const ownerReceipt = ownerReceiptOf(context, params);
        if (ownerReceipt) {
          const fingerprintParams = { ...params } as Record<string, unknown>;
          delete fingerprintParams.ownerReceipt;
          params = fingerprintParams as P;
        }
        const ownerKey = ownerReceipt?.key;
        // prettier-ignore
        const key = ownerKey ?? pipelineDefinitionReplayKey(
          context.caller,
          context.metadata.idempotencyKey,
        );
        return latch.join(key, context, async (wrote): Promise<T> => {
          await load();
          if (beforeAdmitWrite) {
            await beforeAdmitWrite(operation);
            context.signal.throwIfAborted();
          }
          if (ownerKey !== undefined && ownerReceipt?.pinUntilPromoted === true)
            pinnedKeys.add(ownerKey);
          if (!intent)
            return answer(key, context, params, run, undefined, wrote);
          const prior = turns.get(key);
          const turn = (async (): Promise<T> => {
            if (prior) await prior;
            return answer(key, context, params, run, intent, wrote);
          })();
          const done = turn.then(
            (): void => undefined,
            (): void => undefined,
          );
          turns.set(key, done);
          try {
            return await turn;
          } finally {
            if (turns.get(key) === done) turns.delete(key);
          }
        });
      };
    },
  };
}

export interface PipelineDefinitionWriteLatch {
  join<R>(
    key: string,
    context: CanopyHandlerContext,
    attempt: (wrote: () => void) => Promise<R>,
  ): Promise<R>;
}

export function createPipelineDefinitionWriteLatch(): PipelineDefinitionWriteLatch {
  const latches = new Map<
    string,
    { writers: number; readonly marks: Set<() => void> }
  >();
  const mark = (marker: () => void): void => {
    try {
      marker();
    } catch {}
  };
  return {
    async join<R>(
      key: string,
      context: CanopyHandlerContext,
      attempt: (wrote: () => void) => Promise<R>,
    ): Promise<R> {
      const latch = latches.get(key) ?? { writers: 0, marks: new Set() };
      latches.set(key, latch);
      const marker = (): void => context.markDispatched?.();
      latch.marks.add(marker);
      let writing = false;
      let settled = false;
      const wrote = (): void => {
        if (writing || settled) return;
        writing = true;
        latch.writers += 1;
        for (const each of latch.marks) mark(each);
      };
      try {
        if (latch.writers > 0) mark(marker);
        return await attempt(wrote);
      } finally {
        settled = true;
        if (writing) latch.writers -= 1;
        latch.marks.delete(marker);
        if (latch.marks.size === 0 && latches.get(key) === latch)
          latches.delete(key);
      }
    },
  };
}

function supersededReceipt(
  receipt: Extract<PipelineDefinitionReplayReceipt, { kind: 'enablement' }>,
): PipelineDefinitionReplayReceipt {
  return {
    kind: 'definition',
    definitionId: receipt.definitionId,
    revision: receipt.revision,
    enabled: receipt.enabled,
    ...(receipt.checksum === undefined ? {} : { checksum: receipt.checksum }),
    ...(receipt.sourceDefinitionId === undefined
      ? {}
      : { sourceDefinitionId: receipt.sourceDefinitionId }),
    ...(receipt.remoteVersion === undefined
      ? {}
      : { remoteVersion: receipt.remoteVersion }),
  };
}

function createReplay(
  operation: PipelineDefinitionWriteOperation,
  context: CanopyHandlerContext,
): PipelineDefinitionCreateReplay {
  const hex = createHash('sha256')
    .update(
      [
        'pipeline-definition-create',
        operation,
        context.caller.principalId,
        context.caller.clientInstanceId,
        context.metadata.idempotencyKey ?? '',
      ].join('\0'),
    )
    .digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return {
    createId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    ...ownerReplay(context),
  };
}

function upsertReplay(
  params: PipelineDefinitionUpsertParams,
  context: CanopyHandlerContext,
): PipelineDefinitionCreateReplay | PipelineDefinitionOwnerReplay {
  if (params.definitionId !== null) return ownerReplay(context);
  return params.createId === undefined
    ? createReplay('core.pipeline.definition.upsert', context)
    : {
        createId: params.createId.toLowerCase(),
        callerChosen: true,
        ...ownerReplay(context),
      };
}

export function pipelineDefinitionOwnerKey(
  clientInstanceId: string,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update(
      ['pipeline-definition-owner', clientInstanceId, idempotencyKey].join(
        '\0',
      ),
    )
    .digest('hex');
}

function ownerReplay(context: CanopyHandlerContext): {
  readonly ownerKey?: string;
} {
  const key = context.metadata.idempotencyKey;
  return key === undefined
    ? {}
    : {
        ownerKey: pipelineDefinitionOwnerKey(
          context.caller.clientInstanceId,
          key,
        ),
      };
}

function writeCaller(
  context: CanopyHandlerContext,
): PipelineDefinitionWriteCaller {
  return {
    clientInstanceId: context.caller.clientInstanceId,
    ...(context.caller.interfaceKind === 'cli' && { ownerOptional: true }),
  };
}

async function restoreDefinition(
  host: CorePipelineDefinitionHost,
  receipt: PipelineDefinitionReplayReceipt,
  signal: AbortSignal,
  scope: CanopyWorkspaceScope = {},
  replay?: { readonly ownerKey?: string },
  markWrite?: () => void,
): Promise<PipelineDefinition> {
  if (receipt.kind !== 'definition' && receipt.kind !== 'enablement')
    throw receiptMismatch();
  if (receipt.checksum === undefined) throw receiptMismatch();
  const service = await host.load();
  if (receipt.kind === 'enablement') {
    await service.resumeEnablement(receipt, replay, signal, scope, () => {
      signal.throwIfAborted();
      markWrite?.();
    });
  }
  const definition = await service.get(receipt.definitionId, scope, signal);
  if (
    definition.revision !== receipt.revision ||
    definition.checksum !== receipt.checksum ||
    (receipt.enabled !== undefined && definition.enabled !== receipt.enabled)
  )
    throw receiptMismatch();
  return definition;
}

function definitionReceipt(
  definition: PipelineDefinition,
  sourceDefinitionId?: string,
  remoteVersion?: string,
): PipelineDefinitionReplayReceipt {
  return {
    kind: 'definition',
    definitionId: definition.definitionId,
    revision: definition.revision,
    checksum: definition.checksum,
    enabled: definition.enabled,
    ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
    ...(remoteVersion === undefined ? {} : { remoteVersion }),
  };
}

const contentTarget = (definitionId: string): string =>
  `definition:${definitionId}`;
const linkTarget = (definitionId: string): string => `link:${definitionId}`;
const remoteTarget = (remoteId: string): string => `remote:${remoteId}`;

function linkRecord(link: unknown): string {
  return JSON.stringify(parseShareRemoteMetadata(link) ?? null);
}

function linkedTo(
  links: ReadonlyMap<string, PipelineDefinitionRemoteLink>,
  remoteId: string,
): { definitionId: string; sharedAt: string }[] {
  return Array.from(links)
    .filter(([, link]) => link.remoteId === remoteId)
    .map(([definitionId, link]) => ({ definitionId, sharedAt: link.sharedAt }))
    .sort((a, b) => (a.definitionId < b.definitionId ? -1 : 1));
}

function upsertIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionUpsertParams,
): ReplayIntent<PipelineDefinitionUpsertResult> | undefined {
  const { definitionId, expectedRevision } = params;
  if (definitionId === null) return undefined;
  return {
    prepare: async () => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      const revision = await service.storedRevision(definitionId);
      if (
        revision === null ||
        (expectedRevision !== null && expectedRevision !== revision)
      )
        return undefined;
      return {
        targets: [contentTarget(definitionId)],
        before: {
          revision,
          ...(service.hasOwnerEffects ? { ownerEffects: true } : {}),
        },
      };
    },
    resolve: async (before, signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      const revision = await service.storedRevision(definitionId);
      if (revision === null || typeof before.revision !== 'number')
        return 'superseded';
      if (revision === before.revision) return 'notCommitted';
      if (before.ownerEffects === true) return 'superseded';
      if (revision !== before.revision + 1) return 'superseded';
      const definition = await service.get(definitionId, params.scope, signal);
      const committed =
        definition.revision === revision &&
        definition.document === service.upsertText(params.document) &&
        definition.name === params.name &&
        definition.description === (params.description ?? '') &&
        definition.icon === (params.icon ?? '') &&
        (params.enabled === undefined || definition.enabled === params.enabled);
      return committed ? { committed: { definition } } : 'superseded';
    },
  };
}

function recordedIncarnation(
  before: Record<string, unknown>,
): PipelineDefinitionIncarnation | undefined {
  const { revision, checksum, name, description, icon, createdAt, updatedAt } =
    before;
  const stamp = (value: unknown): value is string | null =>
    value === null || typeof value === 'string';
  if (
    typeof revision !== 'number' ||
    typeof checksum !== 'string' ||
    typeof name !== 'string' ||
    typeof description !== 'string' ||
    typeof icon !== 'string' ||
    !stamp(createdAt) ||
    !stamp(updatedAt)
  )
    return undefined;
  return { revision, checksum, name, description, icon, createdAt, updatedAt };
}

function deleteIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionDeleteParams,
): ReplayIntent<PipelineDefinitionDeleteResult> & {
  expected(): PipelineDefinitionIncarnation | undefined;
} {
  const { definitionId, expectedRevision } = params;
  let expected: PipelineDefinitionIncarnation | undefined;
  return {
    expected: () => expected,
    prepare: async (signal, recorded) => {
      const service = await host.load();
      const incarnation = service.storedIncarnation
        ? await service
            .storedIncarnation(definitionId, signal)
            .catch((error: unknown) => {
              if (
                error instanceof CanopyOperationError &&
                error.payload.kind === 'unavailable'
              )
                return undefined;
              throw error;
            })
        : undefined;
      const revision =
        incarnation !== undefined
          ? (incarnation?.revision ?? null)
          : await service.storedRevision(definitionId);
      if (
        revision === null ||
        (expectedRevision !== null && expectedRevision !== revision)
      )
        return undefined;
      if (recorded !== undefined) {
        const before = recordedIncarnation(recorded);
        if (
          !incarnation ||
          before === undefined ||
          !samePipelineDefinitionIncarnation(incarnation, before)
        )
          return undefined;
      }
      expected = incarnation ?? undefined;
      return {
        targets: [contentTarget(definitionId), linkTarget(definitionId)],
        before: {
          revision,
          ...(incarnation
            ? {
                checksum: incarnation.checksum,
                name: incarnation.name,
                description: incarnation.description,
                icon: incarnation.icon,
                createdAt: incarnation.createdAt,
                updatedAt: incarnation.updatedAt,
              }
            : {}),
          ...(service.hasOwnerEffects ? { ownerEffects: true } : {}),
        },
      };
    },
    resolve: async (before, signal) => {
      const service = await host.load();
      if (typeof before.revision !== 'number') return 'superseded';
      const recorded = recordedIncarnation(before);
      const incarnation =
        service.storedIncarnation && recorded !== undefined
          ? await service.storedIncarnation(definitionId, signal)
          : undefined;
      const revision = incarnation
        ? incarnation.revision
        : await service.storedRevision(definitionId);
      if (revision === null)
        return before.ownerEffects === true
          ? 'superseded'
          : {
              committed: {
                definitionId,
                deleted: true,
                revision: before.revision,
              },
            };
      if (
        recorded === undefined ||
        !incarnation ||
        !samePipelineDefinitionIncarnation(incarnation, recorded)
      )
        return 'superseded';
      return 'notCommitted';
    },
  };
}

function remoteSetIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionRemoteSetParams,
): ReplayIntent<PipelineDefinitionRemoteSetResult> {
  const { definitionId, remote } = params;
  return {
    prepare: async (signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      if ((await service.storedRevision(definitionId)) === null)
        return undefined;
      const link = (await service.remoteLinks(signal)).get(definitionId);
      if (link && Date.parse(link.sharedAt) > Date.parse(remote.sharedAt))
        return undefined;
      return {
        targets: [linkTarget(definitionId), remoteTarget(remote.remoteId)],
        supersedes: [linkTarget(definitionId)],
        before: { link: link ?? null },
      };
    },
    resolve: async (before, signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      const link = (await service.remoteLinks(signal)).get(definitionId);
      if (linkRecord(link) === linkRecord(remote))
        return {
          committed: {
            definition: await service.get(definitionId, params.scope, signal),
          },
        };
      return linkRecord(link) === linkRecord(before.link)
        ? 'notCommitted'
        : 'superseded';
    },
  };
}

function remoteClearIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionRemoteClearParams,
): ReplayIntent<PipelineDefinitionRemoteClearResult> {
  const { remoteId } = params;
  return {
    prepare: async (signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const linked = linkedTo(
        await (await host.load()).remoteLinks(signal),
        remoteId,
      );
      return {
        targets: [
          remoteTarget(remoteId),
          ...linked.map(({ definitionId }) => linkTarget(definitionId)),
        ],
        before: { linked },
      };
    },
    resolve: async (before, signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      if (!Array.isArray(before.linked)) return 'superseded';
      const linked = linkedTo(
        await (await host.load()).remoteLinks(signal),
        remoteId,
      );
      if (linked.length === 0 && before.linked.length > 0)
        return { committed: { cleared: before.linked.length } };
      return JSON.stringify(linked) === JSON.stringify(before.linked)
        ? 'notCommitted'
        : 'superseded';
    },
  };
}

export function createCorePipelineDefinitionHandlers(
  host: CorePipelineDefinitionHost,
): CorePipelineDefinitionHandlers {
  const ledger = createReplayLedger(host.replays, host.beforeAdmitWrite);
  const replayUpsert = ledger.cache<
    PipelineDefinitionUpsertResult,
    { readonly scope: CanopyWorkspaceScope }
  >('core.pipeline.definition.upsert', {
    receiptOf: ({ definition }) => definitionReceipt(definition),
    restore: async (receipt, signal, params, context) => ({
      definition: await restoreDefinition(
        host,
        receipt,
        signal,
        params.scope,
        ownerReplay(context),
        () => context.markDispatched?.(),
      ),
    }),
    resumeOf: upsertResumeOf,
    committedReceiptOf: upsertCommittedReceiptOf,
  });
  const replayDelete = ledger.cache<PipelineDefinitionDeleteResult>(
    'core.pipeline.definition.delete',
    {
      receiptOf: (result) => ({ kind: 'result', result: { ...result } }),
      restore: (receipt) => {
        const result =
          receipt.kind === 'result'
            ? PipelineDefinitionDeleteResultSchema.safeParse(receipt.result)
            : undefined;
        if (!result?.success) return Promise.reject(receiptMismatch());
        return Promise.resolve(result.data);
      },
      resumeOf: deleteResumeOf,
    },
  );
  const replayDuplicate = ledger.cache<
    PipelineDefinitionDuplicateResult,
    { readonly scope: CanopyWorkspaceScope }
  >('core.pipeline.definition.duplicate', {
    receiptOf: ({ definition, sourceDefinitionId }) =>
      definitionReceipt(definition, sourceDefinitionId),
    restore: async (receipt, signal, params) => {
      if (receipt.kind !== 'definition' || !receipt.sourceDefinitionId)
        throw receiptMismatch();
      return {
        definition: await restoreDefinition(
          host,
          receipt,
          signal,
          params.scope,
        ),
        sourceDefinitionId: receipt.sourceDefinitionId,
      };
    },
  });
  const replayImport = ledger.cache<
    PipelineDefinitionImportResult,
    { readonly targetScope: CanopyWorkspaceScope }
  >('core.pipeline.definition.import', {
    receiptOf: ({ definition, remoteDefinitionId, remoteVersion }) =>
      definitionReceipt(definition, remoteDefinitionId, remoteVersion),
    restore: async (receipt, signal, params, context) => {
      if (
        (receipt.kind !== 'definition' && receipt.kind !== 'enablement') ||
        !receipt.sourceDefinitionId ||
        receipt.remoteVersion === undefined
      )
        throw receiptMismatch();
      return {
        definition: await restoreDefinition(
          host,
          receipt,
          signal,
          params.targetScope,
          undefined,
          () => context.markDispatched?.(),
        ),
        remoteDefinitionId: receipt.sourceDefinitionId,
        remoteVersion: receipt.remoteVersion,
      };
    },
    resumeOf: importResumeOf,
  });
  const replaySetEnabled = ledger.cache<PipelineDefinitionSetEnabledResult>(
    'core.pipeline.definition.setEnabled',
    {
      receiptOf: (result) => ({ kind: 'result', result: { ...result } }),
      restore: (receipt) => {
        const result =
          receipt.kind === 'result'
            ? PipelineDefinitionSetEnabledResultSchema.safeParse(receipt.result)
            : undefined;
        if (!result?.success) return Promise.reject(receiptMismatch());
        return Promise.resolve(result.data);
      },
    },
  );
  const replayRemoteSet = ledger.cache<PipelineDefinitionRemoteSetResult>(
    'core.pipeline.definition.remote.set',
    {
      receiptOf: ({ definition }) => definitionReceipt(definition),
      restore: async (receipt, signal) => ({
        definition: await restoreDefinition(host, receipt, signal),
      }),
    },
  );
  const replayRemoteClear = ledger.cache<PipelineDefinitionRemoteClearResult>(
    'core.pipeline.definition.remote.clear',
    {
      receiptOf: (result) => ({ kind: 'result', result: { ...result } }),
      restore: (receipt) => {
        const result =
          receipt.kind === 'result'
            ? PipelineDefinitionRemoteClearResultSchema.safeParse(
                receipt.result,
              )
            : undefined;
        if (!result?.success) return Promise.reject(receiptMismatch());
        return Promise.resolve(result.data);
      },
    },
  );
  return {
    queries: {
      'core.pipeline.definition.list': async (
        params,
        { signal },
      ): Promise<PipelineDefinitionListResult> => {
        assertServingAuthority(host, params.scope?.authorityId);
        return (await host.load()).list(params, signal);
      },
      'core.pipeline.definition.get': async (
        params,
        { caller, signal },
      ): Promise<PipelineDefinitionGetResult> => {
        assertServingAuthority(host, params.scope?.authorityId);
        if (
          params.owner !== undefined &&
          !caller.grants.includes(PIPELINE_GRANTS.ownerRead)
        )
          throw canopyPermissionDeniedError(
            'Reading a workflow for a run owner needs the owner read grant.',
          );
        return {
          definition: await (
            await host.load()
          ).get(params.definitionId, params.scope ?? {}, signal, params.owner),
        };
      },
      'core.pipeline.definition.validate': async (
        params,
      ): Promise<PipelineDefinitionValidateResult> => {
        assertServingAuthority(host, params.scope.authorityId);
        return (await host.load()).validate(params.document, params.targetId);
      },
      'core.pipeline.definition.receipt.get': async (
        params,
        { caller },
      ): Promise<PipelineDefinitionReceiptGetResult> => {
        assertReceiptOwner(caller);
        return (await ledger.getReceipt(
          params.operation,
          params.key,
        )) as PipelineDefinitionReceiptGetResult;
      },
      'core.pipeline.definition.metadata.read': async (params, { caller }) =>
        (await localMetadataOf(host, caller)).read(
          params.definitionIds,
          params.projection,
        ),
    },
    instructions: {
      'core.pipeline.definition.upsert': (
        params,
        context,
      ): Promise<PipelineDefinitionUpsertResult> => {
        if (params.definitionId !== null && params.createId !== undefined)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'An edit names its workflow; it takes no create id.',
            retry: { kind: 'never' },
          });
        const replay = upsertReplay(params, context);
        return replayUpsert(
          context,
          params,
          async () => {
            assertServingAuthority(host, params.scope.authorityId);
            return {
              definition: await (
                await host.load()
              ).upsert(params, context.signal, replay, writeCaller(context)),
            };
          },
          upsertIntent(host, params),
        );
      },
      'core.pipeline.definition.delete': (
        params,
        context,
      ): Promise<PipelineDefinitionDeleteResult> => {
        const intent = deleteIntent(host, params);
        return replayDelete(
          context,
          params,
          async () =>
            (await host.load()).delete(
              params,
              context.signal,
              writeCaller(context),
              ownerReplay(context),
              intent.expected(),
            ),
          intent,
        );
      },
      'core.pipeline.definition.duplicate': (
        params,
        context,
      ): Promise<PipelineDefinitionDuplicateResult> => {
        const replay = createReplay(
          'core.pipeline.definition.duplicate',
          context,
        );
        return replayDuplicate(context, params, async () => {
          assertServingAuthority(host, params.scope.authorityId);
          return (await host.load()).duplicate(
            params,
            context.signal,
            replay,
            writeCaller(context),
          );
        });
      },
      'core.pipeline.definition.import': async (
        params,
        context,
      ): Promise<PipelineDefinitionImportResult> => {
        const result = await replayImport(context, params, async () => {
          assertServingAuthority(host, params.targetScope.authorityId);
          return (await host.load()).import(
            params,
            context.signal,
            ownerReplay(context),
            writeCaller(context),
          );
        });
        if (!params.prepared) return result;
        const key =
          params.ownerReceipt?.key ??
          pipelineDefinitionReplayKey(
            context.caller,
            context.metadata.idempotencyKey,
          );
        return {
          ...result,
          receiptStored:
            host.replays !== undefined &&
            ledger.isReceiptStored('core.pipeline.definition.import', key),
        };
      },
      'core.pipeline.definition.receipt.unpin': async (
        params,
        { caller },
      ): Promise<{ unpinned: boolean }> => {
        assertReceiptOwner(caller);
        return {
          unpinned: await ledger.unpinPromotedReceipt(
            params.operation,
            params.key,
          ),
        };
      },
      'core.pipeline.definition.receipt.recordRecovered': async (
        params,
        { caller },
      ): Promise<Record<string, never>> => {
        assertReceiptOwner(caller);
        await ledger.recordRecoveredReceipt({
          operation: params.operation,
          key: params.key,
          fingerprint: params.fingerprint,
          receipt: params.receipt,
          ...(params.pinnedUntilPromoted === true && {
            pinnedUntilPromoted: true,
          }),
        });
        return {};
      },
      'core.pipeline.definition.metadata.update': async (params, { caller }) =>
        (await localMetadataOf(host, caller)).update(params),
      'core.pipeline.definition.setEnabled': (
        params,
        context,
      ): Promise<PipelineDefinitionSetEnabledResult> =>
        replaySetEnabled(context, params, async () => {
          const result = await (
            await host.load()
          ).setEnabled(params, context.signal, ownerReplay(context));
          ledger.supersedeEnablement(params.definitionId);
          return result;
        }),
      'core.pipeline.definition.remote.set': (
        params,
        context,
      ): Promise<PipelineDefinitionRemoteSetResult> =>
        replayRemoteSet(
          context,
          params,
          async () => {
            assertServingAuthority(host, params.scope.authorityId);
            return {
              definition: await (
                await host.load()
              ).setRemoteLink(params, context.signal, writeCaller(context)),
            };
          },
          remoteSetIntent(host, params),
        ),
      'core.pipeline.definition.remote.clear': (
        params,
        context,
      ): Promise<PipelineDefinitionRemoteClearResult> =>
        replayRemoteClear(
          context,
          params,
          async () => {
            assertServingAuthority(host, params.scope.authorityId);
            return (await host.load()).clearRemoteLinks(
              params,
              context.signal,
              writeCaller(context),
            );
          },
          remoteClearIntent(host, params),
        ),
    },
    replays: {
      recordRecoveredReceipt: (input) => ledger.recordRecoveredReceipt(input),
      unpinPromotedReceipt: (operation, key) =>
        ledger.unpinPromotedReceipt(operation, key),
      isReceiptStored: (operation, key) =>
        ledger.isReceiptStored(operation, key),
      getReceipt: (operation, key) => ledger.getReceipt(operation, key),
    },
  };
}
