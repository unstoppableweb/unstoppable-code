import { createHash } from 'node:crypto';
import {
  PipelineDefinitionDeleteResultSchema,
  PipelineDefinitionRemoteClearResultSchema,
  PipelineDefinitionSetEnabledResultSchema,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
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
  type CanopyErrorKind,
  type PipelineDefinitionUpsertResult,
  type PipelineDefinitionGetResult,
  type PipelineDefinitionListResult,
  type PipelineDefinitionValidateResult,
} from '@canopy/protocol/canopy-core';
import { parseShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  pipelineDefinitionError,
  PipelineDefinitionResumableWrite,
  type PipelineDefinitionCreateReplay,
  type PipelineDefinitionOwnerReplay,
  type PipelineDefinitionPendingEnablement,
  type PipelineDefinitionService,
} from './definitions';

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
    'core.pipeline.definition.remote.set': CanopyInstructionHandler<
      'core.pipeline.definition.remote.set',
      CanopyHandlerContext
    >;
    'core.pipeline.definition.remote.clear': CanopyInstructionHandler<
      'core.pipeline.definition.remote.clear',
      CanopyHandlerContext
    >;
  };
}

export interface CorePipelineDefinitionHost {
  /** The service for this host, created on the first call. */
  load(): Promise<PipelineDefinitionService>;
  /** The authority this host serves; other `scope.authorityId`s are refused. */
  readonly authorityId: string;
  /** Keeps write receipts across restarts; without it they last the process. */
  readonly replays?: PipelineDefinitionReplayStore;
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

/** Where a host keeps the replay ledger across restarts. */
export interface PipelineDefinitionReplayStore {
  load(): Promise<PipelineDefinitionReplayLedger>;
  save(ledger: PipelineDefinitionReplayLedger): Promise<void>;
}

interface Replay<T> {
  readonly fingerprint: string;
  /** The committed result in this process. */
  readonly result?: Promise<T>;
  /** The step a retry finishes. */
  readonly resume?: () => Promise<T>;
  /** What survives a restart: the write's intent, then its receipt. */
  readonly receipt?: PipelineDefinitionReplayReceipt;
  /** Whether the host has stored this entry's receipt. */
  readonly stored?: boolean;
}

interface ReplayHandling<T> {
  readonly receiptOf: (result: T) => PipelineDefinitionReplayReceipt;
  /** Answers a receipt an earlier process stored. */
  readonly restore: (
    receipt: PipelineDefinitionReplayReceipt,
    signal: AbortSignal,
  ) => Promise<T>;
  /** The step a retry finishes when the write committed before failing. */
  readonly resumeOf?: (error: unknown) =>
    | {
        resume: () => Promise<T>;
        receipt: PipelineDefinitionReplayReceipt;
      }
    | undefined;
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

type ReplayCache<T> = (
  context: CanopyHandlerContext,
  params: object,
  run: () => Promise<T>,
  intent?: ReplayIntent<T>,
) => Promise<T>;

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
}

function upsertResumeOf(error: unknown):
  | {
      resume: () => Promise<PipelineDefinitionUpsertResult>;
      receipt: PipelineDefinitionReplayReceipt;
    }
  | undefined {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  if (!(cause instanceof PipelineDefinitionResumableWrite)) return undefined;
  const { definitionId, revision, enabled } = cause.pending;
  const receipt: PipelineDefinitionReplayReceipt =
    enabled === undefined
      ? { kind: 'definition', definitionId, revision }
      : { kind: 'enablement', definitionId, revision, enabled };
  return {
    resume: async (): Promise<PipelineDefinitionUpsertResult> => ({
      definition: await cause.resume(),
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
function createReplayLedger(store: PipelineDefinitionReplayStore | undefined): {
  cache<T>(
    operation: PipelineDefinitionWriteOperation,
    handling: ReplayHandling<T>,
  ): ReplayCache<T>;
  /**
   * A later enabled state for this definition supersedes any write still
   * waiting to record its own: replaying that write is refused, never
   * resumed over the newer state.
   */
  supersedeEnablement(definitionId: string): void;
} {
  const sections: ReplaySection[] = [];
  let loaded: Promise<void> | undefined;
  let saving: Promise<void> = Promise.resolve();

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
      store.save({
        entries: sections.flatMap((section) => section.snapshot().entries),
        expired: sections.flatMap((section) => section.snapshot().expired),
      });
    const next = saving.then(write, write);
    saving = next.catch((): void => undefined);
    return next;
  };

  return {
    supersedeEnablement(definitionId: string): void {
      for (const section of sections) section.supersedeEnablement(definitionId);
    },
    cache<T>(
      operation: PipelineDefinitionWriteOperation,
      handling: ReplayHandling<T>,
    ): ReplayCache<T> {
      const replays = new Map<string, Replay<T>>();
      const expired = new Set<string>();
      sections.push({
        operation,
        restore: (ledger): void => {
          for (const entry of ledger.expired)
            if (entry.operation === operation) expired.add(entry.key);
          for (const entry of ledger.entries)
            if (entry.operation === operation)
              replays.set(entry.key, {
                fingerprint: entry.fingerprint,
                receipt: entry.receipt,
                stored: true,
              });
        },
        snapshot: () => ({
          entries: Array.from(replays).flatMap(([key, replay]) =>
            replay.receipt
              ? [
                  {
                    operation,
                    key,
                    fingerprint: replay.fingerprint,
                    receipt: replay.receipt,
                  },
                ]
              : [],
          ),
          expired: Array.from(expired, (key) => ({ operation, key })),
        }),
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

      const settle = (key: string, replay: Replay<T>): void => {
        replays.delete(key);
        replays.set(key, replay);
        while (replays.size > REPLAY_LIMIT) {
          const oldest = replays.keys().next().value;
          if (oldest === undefined) break;
          replays.delete(oldest);
          expired.add(oldest);
        }
        while (expired.size > EXPIRED_LIMIT) {
          const oldest = expired.values().next().value;
          if (oldest === undefined) break;
          expired.delete(oldest);
        }
      };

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

      const answer = async (
        key: string,
        context: CanopyHandlerContext,
        params: object,
        run: () => Promise<T>,
        intent: ReplayIntent<T> | undefined,
      ): Promise<T> => {
        if (expired.has(key)) throw replayExpired();
        const payload = Object.entries(params).filter(
          ([name]) => name !== '_meta',
        );
        const fingerprint = createHash('sha256')
          .update(JSON.stringify(payload))
          .digest('hex');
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
        if (previous?.receipt?.kind === 'superseded') throw receiptSuperseded();
        if (previous?.receipt?.kind === 'intent') {
          // An earlier process recorded this write but not its outcome.
          const resolution = intent
            ? await intent
                .resolve(previous.receipt.before, context.signal)
                .catch((error: unknown): never => {
                  throw writeError(error);
                })
            : 'superseded';
          // A newer write may have marked it while that read was in flight:
          // the mark is final, so it is never answered over.
          if (
            resolution === 'superseded' ||
            replays.get(key)?.receipt?.kind === 'superseded'
          )
            throw receiptSuperseded();
          if (resolution !== 'notCommitted') {
            const answered: Replay<T> = {
              fingerprint,
              result: Promise.resolve(resolution.committed),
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
          const prepared = await intent
            .prepare(context.signal)
            .catch((error: unknown): never => {
              throw writeError(error);
            });
          // A newer write recorded while this resolved or prepared
          // supersedes it: never settle over that mark.
          if (replays.get(key)?.receipt?.kind === 'superseded')
            throw receiptSuperseded();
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
              // Nothing ran: this request's own entry goes back, unless a
              // newer write marked it meanwhile. Its marks on others stand.
              if (replays.get(key)?.receipt?.kind !== 'superseded') {
                if (kept) settle(key, kept);
                else replays.delete(key);
              }
              await save().catch((): void => undefined);
              throw receiptUnavailable(error);
            }
            // Marked by a newer write while its intent saved: it never runs.
            if (replays.get(key)?.receipt?.kind === 'superseded')
              throw receiptSuperseded();
          }
        }
        const stored = previous?.receipt;
        const result = previous?.resume
          ? previous.resume()
          : stored
            ? handling.restore(stored, context.signal)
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
          const entry = own();
          if (entry) {
            const resumable = handling.resumeOf?.(error);
            if (resumable) {
              settle(key, { fingerprint, ...resumable });
              // The original failure is the answer; a retry stores it again.
              await save().catch((): void => undefined);
            } else if (previous) {
              settle(key, previous);
              if (previous.receipt) await save().catch((): void => undefined);
            } else if (recorded && !refused(error)) {
              // It may have landed: a resend reads what stands.
              settle(key, {
                fingerprint,
                receipt: entry.receipt ?? recorded,
                stored: entry.stored,
              });
            } else if (entry.receipt?.kind === 'superseded') {
              // A newer write has passed it: the key stays refused, so a
              // resend never runs this request after that write.
              settle(key, { fingerprint, receipt: entry.receipt });
            } else {
              replays.delete(key);
              // A refused write leaves no intent of its own behind; its marks
              // on others stand.
              if (recorded || wasRecorded)
                await save().catch((): void => undefined);
            }
          }
          throw writeError(error);
        }
        const committed: Replay<T> = {
          fingerprint,
          result,
          receipt: handling.receiptOf(value),
        };
        if (own()) settle(key, committed);
        return acknowledge(key, committed, value);
      };

      // Calls with one key take turns here: a resend waits for the first
      // attempt to settle, as it waited on its answer before, and never
      // runs beside it.
      const turns = new Map<string, Promise<void>>();

      return async (context, params, run, intent): Promise<T> => {
        await load();
        const key = createHash('sha256')
          .update(
            [
              context.caller.principalId,
              context.caller.clientInstanceId,
              context.metadata.idempotencyKey ?? '',
            ].join('\0'),
          )
          .digest('hex');
        const prior = turns.get(key);
        const turn = (async (): Promise<T> => {
          if (prior) await prior;
          return answer(key, context, params, run, intent);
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
      };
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

/** A definition a receipt names, unless a later write has moved it on. */
async function restoreDefinition(
  host: CorePipelineDefinitionHost,
  receipt: PipelineDefinitionReplayReceipt,
  signal: AbortSignal,
): Promise<PipelineDefinition> {
  if (receipt.kind !== 'definition' && receipt.kind !== 'enablement')
    throw receiptMismatch();
  const service = await host.load();
  if (receipt.kind === 'enablement') await service.resumeEnablement(receipt);
  const definition = await service.get(receipt.definitionId, {}, signal);
  // A later write or enablement change leaves a different state than the
  // one this key answered with.
  if (
    definition.revision !== receipt.revision ||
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
  const ledger = createReplayLedger(host.replays);
  const replayUpsert = ledger.cache<PipelineDefinitionUpsertResult>(
    'core.pipeline.definition.upsert',
    {
      receiptOf: ({ definition }) => definitionReceipt(definition),
      restore: async (receipt, signal) => ({
        definition: await restoreDefinition(host, receipt, signal),
      }),
      resumeOf: upsertResumeOf,
    },
  );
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
  const replayDuplicate = ledger.cache<PipelineDefinitionDuplicateResult>(
    'core.pipeline.definition.duplicate',
    {
      receiptOf: ({ definition, sourceDefinitionId }) =>
        definitionReceipt(definition, sourceDefinitionId),
      restore: async (receipt, signal) => {
        if (receipt.kind !== 'definition' || !receipt.sourceDefinitionId)
          throw receiptMismatch();
        return {
          definition: await restoreDefinition(host, receipt, signal),
          sourceDefinitionId: receipt.sourceDefinitionId,
        };
      },
    },
  );
  const replayImport = ledger.cache<PipelineDefinitionImportResult>(
    'core.pipeline.definition.import',
    {
      receiptOf: ({ definition, remoteDefinitionId, remoteVersion }) =>
        definitionReceipt(definition, remoteDefinitionId, remoteVersion),
      restore: async (receipt, signal) => {
        if (
          receipt.kind !== 'definition' ||
          !receipt.sourceDefinitionId ||
          receipt.remoteVersion === undefined
        )
          throw receiptMismatch();
        return {
          definition: await restoreDefinition(host, receipt, signal),
          remoteDefinitionId: receipt.sourceDefinitionId,
          remoteVersion: receipt.remoteVersion,
        };
      },
    },
  );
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
              ).upsert(params, context.signal, upsertReplay(params, context)),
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
          async () => (await host.load()).delete(params, context.signal),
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
          );
        }),
      'core.pipeline.definition.import': (
        params,
        context,
      ): Promise<PipelineDefinitionImportResult> =>
        replayImport(context, params, async () => {
          assertServingAuthority(host, params.targetScope.authorityId);
          return (await host.load()).import(
            params,
            context.signal,
            ownerReplay(context),
          );
        }),
      'core.pipeline.definition.setEnabled': (
        params,
        context,
      ): Promise<PipelineDefinitionSetEnabledResult> =>
        replaySetEnabled(context, params, async () => {
          const result = await (await host.load()).setEnabled(params);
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
              ).setRemoteLink(params, context.signal),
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
            return (await host.load()).clearRemoteLinks(params, context.signal);
          },
          remoteClearIntent(host, params),
        ),
    },
  };
}
