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
  PipelineDefinitionResumableWrite,
  type PipelineDefinitionCreateReplay,
  type PipelineDefinitionOwnerReplay,
  type PipelineDefinitionWriteCaller,
  type PipelineDefinitionPendingEnablement,
  type PipelineDefinitionService,
} from './definitions';

export const DAEMON_PIPELINE_DEFINITION_PLATFORMS: Readonly<
  Record<string, boolean>
> = {
  darwin: true,
  linux: true,
  // Windows spawns get the owner credential since CAN-5771 D19 (#13001), so
  // the owner session that import and the receipt ops need exists there too.
  win32: true,
};

/**
 * Whether these rows let the daemon write the pipeline definitions on
 * `platform`, the caller's own host's (CAN-7524). Kept beside the platform
 * table, apart from the daemon's composition, so Electron main and the CLI
 * ask it without loading the daemon's definitions host (CAN-9910).
 */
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
  /** Digest produced by `pipelineDefinitionReplayKey`. */
  readonly key: string;
  /** Digest produced by `pipelineDefinitionRequestFingerprint`. */
  readonly fingerprint: string;
  readonly receipt: Extract<
    PipelineDefinitionReplayReceipt,
    { kind: 'definition' }
  > & { readonly checksum: string; readonly enabled: boolean };
  /** Protects this receipt from FIFO eviction until `unpinPromotedReceipt`. */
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
  /** True only when the receipt for `(operation, key)` is durably stored in the replay store. */
  isReceiptStored(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): boolean;
  /** Reads the persisted/cached replay state for `(operation, key)` without running a write. */
  getReceipt(
    operation: PipelineDefinitionWriteOperation,
    key: string,
  ): Promise<CorePipelineDefinitionReplayLookup>;
}

export interface CorePipelineDefinitionHost {
  /** The service for this host, created on the first call. */
  load(): Promise<PipelineDefinitionService>;
  /** The authority this host serves; other `scope.authorityId`s are refused. */
  readonly authorityId: string;
  /** Keeps write receipts across restarts; without it they last the process. */
  readonly replays?: PipelineDefinitionReplayStore;
  /**
   * Optional barrier run before admitting a keyed write to the replay ledger
   * (e.g., waiting for startup install-journal recovery before a same-key
   * import retry registers an in-flight entry).
   */
  readonly beforeAdmitWrite?: (
    operation: PipelineDefinitionWriteOperation,
  ) => Promise<void>;
  /**
   * The user definitions' local metadata (CAN-9910 O3a), owner only; absent
   * where this host doesn't keep it, which answers sourceUnavailable.
   */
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

/** Committed writes a caller can replay with the same idempotency key. */
const REPLAY_LIMIT = 256;
/** Aged-out keys still refused; older ones are forgotten. */
const EXPIRED_LIMIT = 4_096;

/**
 * What a host keeps of a committed write so its key replays after a
 * restart. A definition is kept by id and revision, not by its document.
 */
export type PipelineDefinitionReplayReceipt =
  | {
      readonly kind: 'definition';
      readonly definitionId: string;
      readonly revision: number;
      /**
       * Content checksum of the committed definition. Absent only on legacy
       * pre-upgrade receipts without a sidecar entry, which fail closed.
       */
      readonly checksum?: string;
      /**
       * The enabled state the write answered with; absent for a write that
       * set none and failed before answering.
       */
      readonly enabled?: boolean;
      /** The definition a duplicate copied or an import installed. */
      readonly sourceDefinitionId?: string;
      /** The remote content hash an import installed. */
      readonly remoteVersion?: string;
    }
  | ({ readonly kind: 'enablement' } & PipelineDefinitionPendingEnablement)
  | { readonly kind: 'result'; readonly result: Record<string, unknown> }
  /**
   * A write about to run (CAN-7524), saved before it runs: the definitions it
   * touches and what they held before, so a resend whose receipt was lost
   * finds whether the write committed instead of writing again.
   */
  | {
      readonly kind: 'intent';
      readonly targets: readonly string[];
      readonly before: Record<string, unknown>;
    }
  /** An intent a later write to the same definitions overtook. */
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
  /** A digest of the caller and idempotency key. */
  readonly key: string;
  /** A digest of the request payload. */
  readonly fingerprint: string;
  readonly receipt: PipelineDefinitionReplayReceipt;
  /** Protects recovered draft-create receipts from FIFO eviction until promoted. */
  readonly pinnedUntilPromoted?: boolean;
}

export interface PipelineDefinitionReplayLedger {
  /** Oldest first within each operation. */
  readonly entries: readonly PipelineDefinitionReplayEntry[];
  /** Keys whose receipts aged out, oldest first. */
  readonly expired: readonly {
    readonly operation: PipelineDefinitionWriteOperation;
    readonly key: string;
  }[];
}

export interface PipelineDefinitionReplaySaveOptions {
  /**
   * When true, if authenticated sidecar staging fails after a write already
   * committed, persist a stripped version-1 marker in the JSON ledger before
   * rethrowing so a post-restart retry fails closed instead of duplicating.
   */
  readonly persistFallbackMarkerOnSidecarFailure?: boolean;
}

/** Where a host keeps the replay ledger across restarts. */
export interface PipelineDefinitionReplayStore {
  load(): Promise<PipelineDefinitionReplayLedger>;
  save(
    ledger: PipelineDefinitionReplayLedger,
    options?: PipelineDefinitionReplaySaveOptions,
  ): Promise<void>;
  prepareWrite?(operation: PipelineDefinitionWriteOperation): Promise<void>;
}

const REPLAY_DIGEST = /^[a-f0-9]{64}$/;

/** The 64-hex replay key for a caller and idempotency key. */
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

/** The 64-hex payload fingerprint for a definition write request. */
export function pipelineDefinitionRequestFingerprint(params: object): string {
  const payload = Object.entries(params).filter(([name]) => name !== '_meta');
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Refuses a caller without the owner receipt grant (CAN-7524, CAN-8244). */
function assertReceiptOwner(caller: CanopyHandlerContext['caller']): void {
  if (
    !PIPELINE_DEFINITION_RECEIPT_GRANTS.every((g) => caller.grants.includes(g))
  )
    throw canopyPermissionDeniedError(
      'Only the workflow definitions owner may read or keep write receipts.',
    );
}

/**
 * The owner's receipt on a keyed upsert or import, or none. Any other caller
 * that sends one is refused before the write is admitted, so nothing is
 * committed and no receipt is read or written.
 */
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
  /** The in-flight promise; omitted once a receipt settles so replays revalidate. */
  readonly result?: Promise<T>;
  /** The step a retry finishes. */
  readonly resume?: (signal: AbortSignal, onWrite?: () => void) => Promise<T>;
  /** What survives a restart: the write's intent, then its receipt. */
  readonly receipt?: PipelineDefinitionReplayReceipt;
  /** Whether the host has stored this entry's receipt. */
  readonly stored?: boolean;
}

interface ReplayHandling<T, P extends object = object> {
  readonly receiptOf: (result: T) => PipelineDefinitionReplayReceipt;
  /** Answers a receipt an earlier process stored. */
  readonly restore: (
    receipt: PipelineDefinitionReplayReceipt,
    signal: AbortSignal,
    params: P,
    context: CanopyHandlerContext,
  ) => Promise<T>;
  /** The step a retry finishes when the write committed before failing. */
  readonly resumeOf?: (error: unknown) =>
    | {
        resume: (signal: AbortSignal, onWrite?: () => void) => Promise<T>;
        receipt: PipelineDefinitionReplayReceipt;
      }
    | undefined;
  /**
   * Settled receipt to retain (non-resumably) when a write committed on disk
   * before failing with confirmed drift, preventing resends from repeating it.
   */
  readonly committedReceiptOf?: (
    error: unknown,
  ) => PipelineDefinitionReplayReceipt | undefined;
}

/**
 * How a write records its intent before it runs and, on a resend that finds
 * the intent, whether it committed (CAN-7524). Anything that can't be
 * classified reads as superseded, never as not committed.
 */
interface ReplayIntent<T> {
  /**
   * What the write touches and what it held; absent records none. An older
   * intent naming one of `supersedes` (default `targets`) is superseded.
   */
  prepare(signal: AbortSignal): Promise<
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
  /**
   * Marks every recorded intent, other than `key`'s, that touches one of
   * `targets` as superseded, for good: nothing takes a mark back. One still
   * running here keeps its answer and records its receipt if it commits.
   */
  supersedeIntents(targets: ReadonlySet<string>, key: string | undefined): void;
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
    // Only a request that set the enabled state leaves one to record, and
    // not once a newer enabled state has been recorded since its attempt,
    // even before this failure reached the ledger.
    receipt:
      receipt.kind === 'enablement' && cause.superseded()
        ? supersededReceipt(receipt)
        : receipt,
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

/**
 * A newer keyed write to the same workflow was recorded after this request,
 * so it is never run or answered again (CAN-7524).
 */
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

/**
 * Kinds a write may answer after its commit: a host fault mapped to
 * `unavailable` or `resource_exhausted`, an abort, a timeout, or the
 * `conflict` an upsert's enabled state can meet once its document is saved.
 * Fail-closed, they never free a key; a resend reads what stands.
 */
const MAYBE_COMMITTED_KINDS: ReadonlySet<CanopyErrorKind> = new Set([
  'cancelled',
  'conflict',
  'deadline_exceeded',
  'internal',
  'resource_exhausted',
  'unavailable',
]);

/** Whether a write's error says it wrote nothing (CAN-7196's reading too). */
function refused(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    !MAYBE_COMMITTED_KINDS.has(error.payload.kind) &&
    !isUnknownKeyedWriteOutcome(error.payload)
  );
}

// A write is retried with its idempotency key, never as a fresh request.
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

/**
 * Keyed replay for the definition writes: the same key and payload return
 * the first committed result, a different payload is a conflict, a failed
 * write frees its key for a retry, and a write that committed before
 * failing keeps its key so a retry finishes it. A key whose receipt has
 * aged out is refused rather than written again. With a store, receipts
 * survive a restart once stored.
 */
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
  /**
   * A later enabled state for this definition supersedes any write still
   * waiting to record its own: replaying that write is refused, never
   * resumed over the newer state.
   */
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
  let loaded: Promise<void> | undefined;
  let saving: Promise<void> = Promise.resolve();
  let recoveryQueue: Promise<void> = Promise.resolve();
  // Active recovery/unpin persistence transaction. Replay settlements wait for
  // it before mutating live maps so the persisted snapshot and live FIFO
  // eviction state stay identical.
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

  // Saves run one at a time, each writing the ledger as it then stands.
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

  // Persists a prospective recovery/unpin snapshot inside the save queue before
  // mutating live maps so neither concurrent dispatches nor earlier queued saves
  // can observe tentative evictions or uncommitted entries if persistence fails.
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
      // Track pin state separately from `Replay<T>` entries so unpinning
      // never replaces an in-flight entry or breaks settlement identity checks.
      const pinnedKeys = new Set<string>();
      // Serialize affected-key dispatches behind in-flight recovery/unpin
      // mutations (including keys facing prospective eviction) so dispatches
      // never observe tentative state before commit or rollback.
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
                  receipt: replay.receipt,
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
              replays.set(entry.key, {
                fingerprint: entry.fingerprint,
                receipt: entry.receipt,
                stored: true,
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
            entry.receipt.kind !== 'intent' &&
            entry.receipt.kind !== 'superseded' &&
            (store === undefined || entry.stored === true)
          );
        },
        getReceipt: (key: string): CorePipelineDefinitionReplayLookup => {
          const entry = replays.get(key);
          if (entry?.receipt !== undefined && entry.receipt.kind !== 'intent') {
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
        supersedeIntents: (targets, current): void => {
          for (const [key, replay] of Array.from(replays)) {
            const receipt = replay.receipt;
            if (
              key === current ||
              receipt?.kind !== 'intent' ||
              !receipt.targets.some((target) => targets.has(target))
            )
              continue;
            replays.set(key, {
              ...replay,
              receipt: { kind: 'superseded' },
              stored: false,
            });
          }
        },
      });

      const latch = createPipelineDefinitionWriteLatch();

      // A committed write is answered even when its receipt could not be
      // stored: failing it would make a caller that sends a new key per
      // attempt write again. The receipt replays in this process and is
      // stored with the next save that succeeds.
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

      // Synchronous gate check so callers re-check and register in-flight state
      // with zero intervening microtask yield once the barrier clears.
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
        /** Reports this request's own attempt reaching a write (CAN-9910). */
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
        if (previous?.receipt?.kind === 'superseded') throw receiptSuperseded();
        if (previous?.receipt?.kind === 'intent') {
          // An earlier process recorded this write but not its outcome.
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
          // A newer write may have superseded or recovered it during the read.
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
          // It never ran: run it as a first attempt, recording it again.
          previous = undefined;
        }
        let recorded: PipelineDefinitionReplayReceipt | undefined;
        // Whether the stored ledger names this key, so freeing it saves.
        const wasRecorded = replays.get(key)?.receipt?.kind === 'intent';
        if (!previous && intent) {
          const preparing = replays.get(key);
          const prepared = await intent
            .prepare(context.signal)
            .catch((error: unknown): never => {
              throw writeError(error);
            });
          for (let gate = pendingGateFor(key); gate; gate = pendingGateFor(key))
            await gate;
          context.signal.throwIfAborted();
          if (replays.get(key) !== preparing) throw receiptSuperseded();
          // A recorded write that resolved as never run, whose workflow then
          // moved so it records no intent, would run unrecorded: it never
          // runs, and its key stays refused.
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
            // A key names one request per operation, so only this
            // section's entry for it is this request's own.
            for (const section of sections)
              section.supersedeIntents(
                targets,
                section.operation === operation ? key : undefined,
              );
            const kept = replays.get(key);
            settle(key, { fingerprint, receipt: recorded });
            try {
              await save();
            } catch (error) {
              for (
                let gate = pendingGateFor(key);
                gate;
                gate = pendingGateFor(key)
              )
                await gate;
              // Nothing ran: this request's own entry goes back, unless a
              // newer write marked it meanwhile. Its marks on others stand.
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
        // A first run may write from here on, so a later abort is not
        // definite; a resume or a stored receipt's restore marks only just
        // before it writes the enabled state it still owes.
        if (!previous?.resume && !stored) wrote();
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
        // A receipt already stored stays in every snapshot while this runs.
        const pending: Replay<T> = previous?.receipt
          ? {
              fingerprint,
              result,
              receipt: previous.receipt,
              stored: previous.stored,
            }
          : recorded
            ? {
                fingerprint,
                result,
                // A newer write may have marked it superseded meanwhile.
                receipt: replays.get(key)?.receipt ?? recorded,
                stored: replays.get(key)?.stored ?? true,
              }
            : { fingerprint, result };
        const reorderedOnAdmit =
          previous !== undefined && lastKeyOf(replays) !== key;
        settle(key, pending);
        // Still this attempt's entry, though a newer intent may have marked
        // it superseded meanwhile.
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
              // The original failure is the answer; a retry stores it again.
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
              } else if (entry.receipt?.kind === 'superseded') {
                settle(key, { fingerprint, receipt: entry.receipt });
              } else if (previous) {
                const reorderedOnRestore =
                  reorderedOnAdmit || lastKeyOf(replays) !== key;
                const restored: Replay<T> = reorderedOnRestore
                  ? {
                      fingerprint: previous.fingerprint,
                      ...(previous.receipt
                        ? { receipt: previous.receipt }
                        : {}),
                      ...(previous.resume ? { resume: previous.resume } : {}),
                    }
                  : previous;
                const evicted = settle(key, restored);
                if (
                  (restored.receipt && !restored.stored) ||
                  evicted.length > 0 ||
                  reorderedOnRestore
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
                // It may have landed: a resend reads what stands.
                settle(key, {
                  fingerprint,
                  receipt: entry.receipt ?? recorded,
                  stored: entry.stored,
                });
              } else {
                replays.delete(key);
                // A refused write leaves no intent of its own behind; its marks
                // on others stand.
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
        const reorderedOnCommit =
          reorderedOnAdmit || lastKeyOf(replays) !== key;
        // Omit `result` whenever a receipt is present so every post-settlement
        // replay revalidates against the current stored definition state.
        const alreadyStoredUnchanged =
          previous !== undefined &&
          !previous.resume &&
          stored !== undefined &&
          previous.stored === true &&
          !reorderedOnCommit &&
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

      // Intent preparation can persist or supersede a receipt before dispatch.
      // Serialize it per key. Other writes join their in-flight dispatch after
      // preflight, with the final gate and map check done without yielding.
      const turns = new Map<string, Promise<void>>();
      return async (context, params, run, intent): Promise<T> => {
        context.signal.throwIfAborted();
        // Only the owner names a write's receipt (CAN-7524 with CAN-8244):
        // anyone else is refused here, before the receipts load and before
        // the write is admitted. The field stays out of the fingerprint, as
        // the owner computes it over the write alone.
        const ownerReceipt = ownerReceiptOf(context, params);
        if (ownerReceipt) {
          const fingerprintParams = { ...params } as Record<string, unknown>;
          delete fingerprintParams.ownerReceipt;
          params = fingerprintParams as P;
        }
        // The owner's key, and its pin, which the receipt is saved with.
        const ownerKey = ownerReceipt?.key;
        // prettier-ignore
        const key = ownerKey ?? pipelineDefinitionReplayKey(
          context.caller,
          context.metadata.idempotencyKey,
        );
        // Joined before admission waits, so a same-key request cancelled
        // while another attempt writes is never answered as definite.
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

/**
 * Same-key requests share whether an attempt for their key is writing
 * (CAN-9910). Each joins for its whole life, running, joining or queued, and
 * reports through `wrote` once its own attempt reaches a write. While any
 * such attempt is live, every joined request, and any that joins then, is
 * marked dispatched, so its later abort answers outcome unknown; a request
 * that overlaps no write stays definite. Marks already given stand. A key is
 * forgotten once its last request settles.
 */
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
    } catch {
      // A failing marker must not stop the others or leak the key.
    }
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
        // A settled request's callback no longer reports a write.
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

/**
 * An enablement receipt a newer enabled state has superseded: a restore then
 * finds the other enabled state and refuses.
 */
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

/**
 * The id a keyed create or copy commits under (CAN-7497), so a resend whose
 * receipt was lost finds its own definition. It digests the receipt's whole
 * scope, the operation, principal, client instance and key, never the key
 * alone: another caller's same key derives another id.
 */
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
  // A UUID-shaped id (RFC 9562 version 8), as the store's other ids are.
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return {
    createId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    ...ownerReplay(context),
  };
}

/**
 * What an upsert commits under: a create takes the id its caller chose, or
 * else the id its key derives; an edit carries only its owner key. A chosen
 * id is marked, so a definition already there is refused, never replayed.
 */
function upsertReplay(
  params: PipelineDefinitionUpsertParams,
  context: CanopyHandlerContext,
): PipelineDefinitionCreateReplay | PipelineDefinitionOwnerReplay {
  if (params.definitionId !== null) return ownerReplay(context);
  return params.createId === undefined
    ? createReplay('core.pipeline.definition.upsert', context)
    : {
        // A UUID in any case names one file on a case-insensitive disk.
        createId: params.createId.toLowerCase(),
        callerChosen: true,
        ...ownerReplay(context),
      };
}

/**
 * The key under which the app registers a routed write's owner before
 * sending it (CAN-7507): a digest of the caller's client instance and the
 * idempotency key, so the raw key never reaches the owner, and the same key
 * from another client never matches.
 */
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

/**
 * The CLI writes with no owner subscribed, as it does in process (CAN-7524,
 * option B); every other caller needs the owner to answer. The client is
 * named so the owner marks only its own clients' writes.
 */
function writeCaller(
  context: CanopyHandlerContext,
): PipelineDefinitionWriteCaller {
  return {
    clientInstanceId: context.caller.clientInstanceId,
    ...(context.caller.interfaceKind === 'cli' && { ownerOptional: true }),
  };
}

/** A definition a receipt names, unless a later write has moved it on. */
async function restoreDefinition(
  host: CorePipelineDefinitionHost,
  receipt: PipelineDefinitionReplayReceipt,
  signal: AbortSignal,
  scope: CanopyWorkspaceScope = {},
  /** The resent write's owner key, which a resumed enabled state is sent under. */
  replay?: { readonly ownerKey?: string },
  /** Marks the resend dispatched just before a resumed enabled state is written. */
  markWrite?: () => void,
): Promise<PipelineDefinition> {
  if (receipt.kind !== 'definition' && receipt.kind !== 'enablement')
    throw receiptMismatch();
  // A legacy receipt without a verified checksum fails closed without rerunning.
  if (receipt.checksum === undefined) throw receiptMismatch();
  const service = await host.load();
  if (receipt.kind === 'enablement') {
    await service.resumeEnablement(receipt, replay, signal, scope, () => {
      signal.throwIfAborted();
      markWrite?.();
    });
  }
  const definition = await service.get(receipt.definitionId, scope, signal);
  // A later write, content edit, or enablement change leaves a different state
  // than the one this key answered with.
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

// What an intent names (CAN-7524): a definition's content, its share link,
// or the remote a link write names. A newer intent supersedes an older one
// whose outcome is unknown when they share a target; a set names its remote
// but doesn't supersede by it, so only a clear of that remote does.
const contentTarget = (definitionId: string): string =>
  `definition:${definitionId}`;
const linkTarget = (definitionId: string): string => `link:${definitionId}`;
const remoteTarget = (remoteId: string): string => `remote:${remoteId}`;

/** A share link as the store keeps it, for comparing; `null` for none. */
function linkRecord(link: unknown): string {
  return JSON.stringify(parseShareRemoteMetadata(link) ?? null);
}

/** The definitions linked to `remoteId`, with when each was shared, in id order. */
function linkedTo(
  links: ReadonlyMap<string, PipelineDefinitionRemoteLink>,
  remoteId: string,
): { definitionId: string; sharedAt: string }[] {
  return Array.from(links)
    .filter(([, link]) => link.remoteId === remoteId)
    .map(([definitionId, link]) => ({ definitionId, sharedAt: link.sharedAt }))
    .sort((a, b) => (a.definitionId < b.definitionId ? -1 : 1));
}

/**
 * An edit's intent: the revision it found. Unchanged, it never ran; moved
 * on to exactly what it writes, it committed; anything else is a later write.
 */
function upsertIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionUpsertParams,
): ReplayIntent<PipelineDefinitionUpsertResult> | undefined {
  const { definitionId, expectedRevision } = params;
  if (definitionId === null) return undefined;
  return {
    prepare: async () => {
      assertServingAuthority(host, params.scope.authorityId);
      const revision = await (await host.load()).storedRevision(definitionId);
      // A write the store will refuse records nothing.
      if (
        revision === null ||
        (expectedRevision !== null && expectedRevision !== revision)
      )
        return undefined;
      return { targets: [contentTarget(definitionId)], before: { revision } };
    },
    resolve: async (before, signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      const revision = await service.storedRevision(definitionId);
      if (revision === null || typeof before.revision !== 'number')
        return 'superseded';
      if (revision === before.revision) return 'notCommitted';
      // Every write moves the revision by one, so this write's commit is
      // the next one; a later write ending on the same content is not it.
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

/** A delete's intent: the revision it found. Gone, it committed. */
function deleteIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionDeleteParams,
): ReplayIntent<PipelineDefinitionDeleteResult> {
  const { definitionId, expectedRevision } = params;
  return {
    prepare: async () => {
      const revision = await (await host.load()).storedRevision(definitionId);
      if (
        revision === null ||
        (expectedRevision !== null && expectedRevision !== revision)
      )
        return undefined;
      // A delete removes the link too.
      return {
        targets: [contentTarget(definitionId), linkTarget(definitionId)],
        before: { revision },
      };
    },
    resolve: async (before) => {
      const revision = await (await host.load()).storedRevision(definitionId);
      if (typeof before.revision !== 'number') return 'superseded';
      if (revision === null)
        return {
          committed: { definitionId, deleted: true, revision: before.revision },
        };
      return revision === before.revision ? 'notCommitted' : 'superseded';
    },
  };
}

/** A link write's intent: the link the definition had. */
function remoteSetIntent(
  host: CorePipelineDefinitionHost,
  params: PipelineDefinitionRemoteSetParams,
): ReplayIntent<PipelineDefinitionRemoteSetResult> {
  const { definitionId, remote } = params;
  return {
    prepare: async (signal) => {
      assertServingAuthority(host, params.scope.authorityId);
      const service = await host.load();
      // A read-only or unknown id is refused as the write refuses it.
      if ((await service.storedRevision(definitionId)) === null)
        return undefined;
      const link = (await service.remoteLinks(signal)).get(definitionId);
      // An older link is refused, so it records nothing.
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

/** A clear's intent: which definitions were linked to the remote, and since when. */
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

/** `core.pipeline.definition.*` handlers. */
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
        // Naming an owner bypasses the navigation context, so only a caller
        // granted owner reads may claim one.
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
      // Owner only (CAN-7524 with CAN-8244): what core keeps for a key.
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
        (await localMetadataOf(host, caller)).read(params.definitionIds),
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
        return replayUpsert(
          context,
          params,
          async () => {
            assertServingAuthority(host, params.scope.authorityId);
            return {
              definition: await (
                await host.load()
              ).upsert(
                params,
                context.signal,
                upsertReplay(params, context),
                writeCaller(context),
              ),
            };
          },
          upsertIntent(host, params),
        );
      },
      'core.pipeline.definition.delete': (
        params,
        context,
      ): Promise<PipelineDefinitionDeleteResult> =>
        replayDelete(
          context,
          params,
          async () =>
            (await host.load()).delete(
              params,
              context.signal,
              writeCaller(context),
              ownerReplay(context),
            ),
          deleteIntent(host, params),
        ),
      'core.pipeline.definition.duplicate': (
        params,
        context,
      ): Promise<PipelineDefinitionDuplicateResult> =>
        replayDuplicate(context, params, async () => {
          assertServingAuthority(host, params.scope.authorityId);
          return (await host.load()).duplicate(
            params,
            context.signal,
            createReplay('core.pipeline.definition.duplicate', context),
            writeCaller(context),
          );
        }),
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
      // Owner only (CAN-9910 O3a). Its patches set values, so a resend
      // under the same key writes nothing new.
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
          // Stored with this write's own receipt.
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
