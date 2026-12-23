// Browser-safe: protocol values plus transport types only.
import {
  isCanopyLostReply,
  isCanopyPreWriteRefusal,
} from '@canopy/core-transport/lost-reply';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
  markCanopyInvalidResult,
} from './outcome';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import {
  CANOPY_HOST_EXECUTION_MEMBER,
  CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES,
  CANOPY_JSON_RPC_VERSION,
  CANOPY_LEGACY_SAME_REQUEST_OVERLOAD_OPERATIONS,
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CANOPY_OVERLOAD_MESSAGE,
  CanopyOperationNameSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  CORE_CLIENT_LEASE_EVICTED,
  CORE_ERROR_REFERENCE_CAPABILITY,
  WORKER_GIT_BRANCH_LIST_CANCEL,
  CORE_CATALOG_ENTRY_IMPORT_CANCEL,
  CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL,
  CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL,
  CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL,
  CORE_SUMMARY_REGENERATE_CANCEL,
  CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
  CORE_WORKSPACE_ITEM_IMPORT_CANCEL,
  CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL,
  CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL,
  CORE_WORKTREE_SUMMARY_REFRESH_CANCEL,
  CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL,
  CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL,
  CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
  WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION,
  CoreClientLeaseEvictedSchema,
  canopyErrorSchemaDeclaresCode,
  composeCanopyOperationEnvelopes,
  safeParseCanopySchema,
  type CanopyErrorPayload,
  type CanopyInstructionDefinition,
  type CanopyInstructionDefinitionMap,
  type CanopyJsonRpcErrorResponse,
  type CanopyJsonRpcMessage,
  type CanopyJsonRpcNotification,
  type CanopyJsonRpcRequest,
  type CanopyJsonRpcSuccessResponse,
  type CanopyOperationEnvelopes,
  type CanopyQueryDefinition,
  type CanopyQueryDefinitionMap,
  type CanopyRetryDirective,
  type CanopySchema,
  type CanopyStreamCursor,
  type CanopyStreamDefinition,
  type CanopyStreamDefinitionMap,
  type CoreClientLeaseEvicted,
} from '@canopy/protocol/canopy-core';

import { AbandonedIds } from './abandoned-ids';
import {
  CANOPY_CLIENT_PROTOCOL_VERSIONS,
  CanopyClientError,
  MAX_ERROR_MESSAGE_LENGTH,
  decodeCanopyClientResponseError,
  toCanopyClientError,
} from './errors';
import {
  acceptCanopyInitializeResult,
  buildCanopyInitializeParams,
  toCanopyInitializeError,
  type CanopyAcceptedInitialize,
} from './handshake';
import { PendingFrames } from './pending-frames';
import {
  ByteBudget,
  CONNECTION_BUDGET_BYTES,
  StreamBudget,
  TERMINAL_RESERVATION_BYTES,
  encodedSize,
} from './stream-budget';
import type {
  CanopyClient,
  CanopyClientDefinitions,
  CanopyClientOptions,
  CanopyClientStreamFrame,
  CanopyClientStreamHandle,
  CanopyClientStreamOptions,
  CanopyServerIdentity,
} from './types';

type Definition =
  | CanopyQueryDefinition
  | CanopyInstructionDefinition
  | CanopyStreamDefinition;
type Frame = CanopyClientStreamFrame<unknown, unknown>;
type StreamHandle = CanopyClientStreamHandle<unknown, unknown>;
type Response = CanopyJsonRpcSuccessResponse | CanopyJsonRpcErrorResponse;
type WideDefinitions = CanopyClientDefinitions<
  CanopyQueryDefinitionMap,
  CanopyInstructionDefinitionMap,
  CanopyStreamDefinitionMap
>;
type WideClient = CanopyClient<
  CanopyQueryDefinitionMap,
  CanopyInstructionDefinitionMap,
  CanopyStreamDefinitionMap
>;
interface CallOptions {
  readonly markDispatched?: () => void;
  readonly metadata?: object;
  readonly signal?: AbortSignal;
  readonly execution?: object;
  readonly headers?: Readonly<Record<string, string>>;
  /** Internal: sent as the transport's `background`. */
  readonly background?: boolean;
  /** Sent as the transport's `keepalive`. */
  readonly keepalive?: boolean;
}
interface PendingCall {
  respond(response: Response): void;
  fail(error: CanopyClientError): void;
}
interface RequestSpec<T> {
  readonly markDispatched?: () => void;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as the transport's `background`. */
  readonly background?: boolean;
  /** Sent as the transport's `keepalive`. */
  readonly keepalive?: boolean;
  readonly deadlineAt?: number;
  readonly definition?: Definition;
  accept(response: Response): T;
  /** The call `id` was given up before its reply: abort or deadline. */
  abandoned?(id: number): void;
}

const INITIALIZE = 'core.runtime.initialize';
const UNSUBSCRIBE = 'core.events.unsubscribe';
// Late replies to abandoned calls are matched exactly. Contiguous ids share a
// range; a core that fragments them past this bound closes the session rather
// than letting the client forget an id or accept a stray reply.
const MAX_ABANDONED_RANGES = 1_024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Matches the in-process dispatcher's per-stream bound.
const MAX_BUFFERED_STREAM_ITEMS = 1_024;
// Refused opens stay routable until their remote end; past either bound the
// session fails closed rather than forget an id the core may still reuse.
const MAX_REFUSED_STREAMS = 1_024;
const MAX_REFUSED_ID_BYTES = 1024 * 1024;
// Locally ended streams the core still serves; the oldest past it is
// forgotten, and its frames are then only held while an open waits.
const MAX_ORPHANED_STREAMS = 1_024;
// Subscriptions already asked to be dropped, so a resent end asks no more.
const MAX_ASKED_UNSUBSCRIBES = 1_024;
const OUTCOME_UNKNOWN_GRACE_MS = 250;

function clientError(
  kind: CanopyErrorPayload['kind'],
  message: string,
  retry: CanopyRetryDirective = { kind: 'never' },
): CanopyClientError {
  return new CanopyClientError({
    kind,
    message: message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
    retry,
  });
}

const cancelled = (): CanopyClientError =>
  clientError('cancelled', 'The operation was cancelled.');
const deadlineExceeded = (): CanopyClientError =>
  clientError('deadline_exceeded', 'The request deadline passed.', {
    kind: 'same_request',
  });
const outcomeUnknown = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'unavailable',
    message: 'The outcome is unknown.',
    code: CANOPY_OUTCOME_UNKNOWN_CODE,
    retry: { kind: 'never' },
  });
const tracksOutcomeUnknown = (d: Definition | undefined): boolean =>
  d?.kind === 'instruction' &&
  d.idempotency !== 'keyed' &&
  canopyErrorSchemaDeclaresCode(d.error, CANOPY_OUTCOME_UNKNOWN_CODE);

const streamBufferExhausted = (): CanopyClientError =>
  clientError('resource_exhausted', 'Stream buffer capacity exceeded.', {
    kind: 'after_refresh',
    resource: 'stream',
  });

/** A call lost to disconnect or deadline may have run; retry follows idempotency. */
function forDefinition(
  error: CanopyClientError,
  definition: Definition | undefined,
): CanopyClientError {
  const { payload } = error;
  if (
    !definition ||
    definition.idempotency === 'inherent' ||
    payload.retry.kind !== 'same_request'
  )
    return error;
  return new CanopyClientError({
    ...payload,
    retry:
      definition.idempotency === 'keyed'
        ? { ...payload.retry, kind: 'same_idempotency_key' }
        : { kind: 'never' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownDefinition<D extends Definition>(
  map: Readonly<Record<string, D>>,
  name: string,
): D | undefined {
  return Object.prototype.hasOwnProperty.call(map, name)
    ? map[name]
    : undefined;
}

function onDeadline(deadlineAt: number, fire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const remaining = deadlineAt - Date.now();
    timer = setTimeout(
      remaining > MAX_TIMER_DELAY_MS ? arm : fire,
      Math.max(0, Math.min(remaining, MAX_TIMER_DELAY_MS)),
    );
  };
  arm();
  return () => clearTimeout(timer);
}

/** Close must not wait on a send the transport never settles. */
function untilSettledOrAborted(
  promise: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const settle = (): void => {
      signal.removeEventListener('abort', settle);
      resolve();
    };
    signal.addEventListener('abort', settle, { once: true });
    void promise.then(settle);
  });
}

/** A locally generated end; only `cancelled` is not an error. */
function endFrame(error: CanopyClientError, cursor: CanopyStreamCursor): Frame {
  const { kind } = error.payload;
  return {
    kind: 'end',
    cursor,
    outcome: kind === 'cancelled' ? 'cancelled' : 'error',
    error: error.payload,
  };
}

interface StreamSpec {
  readonly name: string;
  readonly definition: CanopyStreamDefinition;
  readonly notification: CanopySchema;
  readonly options: CanopyClientStreamOptions<Frame>;
  readonly deadlineAt?: number;
  /** Holds the terminal reservation from admission. */
  readonly budget: StreamBudget;
  /**
   * Removes the stream from its session's routing table. `orphaned`: it ended
   * locally, so the core may still send its frames.
   */
  readonly forget: (orphaned: boolean) => void;
  /** Observes a listener that threw; never throws itself. */
  readonly listenerFailed: (error: unknown) => void;
}

/** A stream opened by the core but refused locally; its frames are dropped. */
type RefusedStream = Pick<StreamSpec, 'name' | 'definition' | 'notification'>;

/** Whether `message` is a valid end frame of `route`'s stream. */
function validEnd(
  route: RefusedStream,
  message: CanopyJsonRpcNotification,
): boolean {
  if (
    message.method !== `${route.name}.end` ||
    !safeParseCanopySchema(route.notification, message).success
  )
    return false;
  const fields = Object.fromEntries(
    Object.entries(message.params).filter(([key]) => key !== 'subscriptionId'),
  );
  const end = safeParseCanopySchema(route.definition.end, fields);
  if (!end.success || !isRecord(end.data)) return false;
  const { cursor, outcome, error } = end.data;
  return CanopyStreamEndSchema.safeParse({ cursor, outcome, error }).success;
}

/** A buffered frame and the bytes it holds against both budgets. */
interface Entry {
  readonly frame: Frame;
  readonly bytes: number;
}

/**
 * One subscription on one connection. The receive loop never waits on it:
 * undelivered frames are bounded by count and encoded bytes, and listener
 * errors are contained. Close, abort, and deadline end it locally and later
 * frames are dropped. When the definitions list `core.events.unsubscribe`,
 * the core is asked to drop the subscription (CAN-5970, CAN-6194); a core that
 * does not serve it answers an error, ignored, and runs its handler until its
 * own end. An end frame from the core asks the same once, so the core can drop
 * the row it kept to send that frame again (CAN-4181).
 */
class ClientStream {
  readonly handle: StreamHandle;
  private readonly queue: Entry[] = [];
  private readonly listeners = new Set<(frame: Frame) => void>();
  private readonly waiters: (() => void)[] = [];
  private consumption: 'pull' | 'push' | null = null;
  /** An end is queued; its reservation became that end's charge. */
  private ended = false;
  /** The end was consumed or cancelled; nothing more is delivered. */
  private settled = false;
  private draining = false;
  private delivered: CanopyStreamCursor;
  private readonly releaseDeadline: () => void = () => {};
  private readonly onAbort = (): void => this.cancel(cancelled());

  /** `cursor` starts at the accepted cursor or a local-only sentinel. */
  constructor(
    private readonly spec: StreamSpec,
    private cursor: CanopyStreamCursor,
    opened: Pick<StreamHandle, 'requestId' | 'openResult'>,
  ) {
    this.delivered = cursor;
    const { onFrame, signal } = spec.options;
    if (onFrame) {
      this.consumption = 'push';
      this.listeners.add(onFrame);
    }
    signal?.addEventListener('abort', this.onAbort, { once: true });
    if (spec.deadlineAt !== undefined)
      this.releaseDeadline = onDeadline(spec.deadlineAt, () =>
        this.cancel(deadlineExceeded()),
      );
    this.handle = {
      ...opened,
      frames: {
        [Symbol.asyncIterator]: (): AsyncIterator<Frame> => this.iterate(),
      },
      onFrame: (listener): (() => void) => this.subscribe(listener),
      close: (): void =>
        this.cancel(clientError('cancelled', 'The stream was closed.')),
    };
  }

  receive(message: CanopyJsonRpcNotification): void {
    const { name, definition, notification, budget } = this.spec;
    const malformed = (): void =>
      this.terminate(
        clientError('internal', `The core sent a malformed ${name} frame.`),
      );
    if (!safeParseCanopySchema(notification, message).success)
      return malformed();
    const { params } = message;
    if (message.method === `${name}.end`) {
      const fields = Object.fromEntries(
        Object.entries(params).filter(([key]) => key !== 'subscriptionId'),
      );
      const parsed = safeParseCanopySchema(definition.end, fields);
      const end: Record<string, unknown> =
        parsed.success && isRecord(parsed.data) ? parsed.data : {};
      const base = CanopyStreamEndSchema.safeParse({
        cursor: end.cursor,
        outcome: end.outcome,
        error: end.error,
      });
      if (!base.success) return malformed();
      const frame: Frame = { ...end, ...base.data, kind: 'end' };
      return this.finish(frame, encodedSize(message), false);
    }
    const item = safeParseCanopySchema(definition.item, params.item);
    const cursor = CanopyStreamCursorSchema.safeParse(params.cursor);
    if (!item.success || !cursor.success) return malformed();
    const bytes = encodedSize(message);
    // Ends at the last accepted item, so a resume from its cursor skips nothing.
    if (this.queue.length >= MAX_BUFFERED_STREAM_ITEMS || !budget.admit(bytes))
      return this.terminate(streamBufferExhausted());
    this.cursor = cursor.data;
    const frame: Frame = { kind: 'item', cursor: cursor.data, item: item.data };
    this.append({ frame, bytes });
  }

  /**
   * Ends locally at the last accepted cursor after any queued frames; only
   * `cancelled` is not an error.
   */
  terminate(error: CanopyClientError): void {
    const frame = endFrame(error, this.cursor);
    this.finish(frame, encodedSize(frame), true);
  }

  /**
   * Close, abort, and deadline discard every unread frame, even a queued end,
   * and release all charges at once: unlike the in-process queue, so a
   * cancelled handle nobody drains cannot starve its siblings. The one
   * uncharged end is at the last delivered cursor.
   */
  private cancel(error: CanopyClientError): void {
    if (this.settled) return;
    this.settle();
    const { budget } = this.spec;
    if (!this.ended) budget.release(TERMINAL_RESERVATION_BYTES);
    this.ended = true;
    this.spec.forget(true);
    this.queue.splice(0).forEach(({ bytes }) => budget.release(bytes));
    this.append({ frame: endFrame(error, this.delivered), bytes: 0 });
  }

  /**
   * Converts the reservation into the end's charge. An end that does not fit
   * becomes `resource_exhausted` at the last accepted cursor, which the
   * reservation always holds. Abort and deadline stay armed until it is read.
   */
  private finish(frame: Frame, bytes: number, orphaned: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.spec.forget(orphaned);
    const { budget } = this.spec;
    if (budget.admit(bytes, TERMINAL_RESERVATION_BYTES))
      return this.append({ frame, bytes });
    const exhausted = endFrame(streamBufferExhausted(), this.cursor);
    const size = encodedSize(exhausted);
    const held = budget.admit(size, TERMINAL_RESERVATION_BYTES);
    this.append({
      frame: exhausted,
      bytes: held ? size : TERMINAL_RESERVATION_BYTES,
    });
  }

  private append(entry: Entry): void {
    this.queue.push(entry);
    this.waiters.splice(0).forEach((wake) => wake());
    this.drain();
  }

  /** Releases the next frame's charge as it is delivered. */
  private next(): Frame | undefined {
    const entry = this.queue.shift();
    if (!entry) return undefined;
    const { frame, bytes } = entry;
    this.spec.budget.release(bytes);
    this.delivered = frame.cursor;
    if (frame.kind === 'end') this.settle();
    return frame;
  }

  private settle(): void {
    this.settled = true;
    this.releaseDeadline();
    this.spec.options.signal?.removeEventListener('abort', this.onAbort);
  }

  private drain(): void {
    // A listener that re-enters (close, subscribe) is served by the outer loop.
    if (this.draining) return;
    this.draining = true;
    try {
      for (
        let frame = this.listeners.size ? this.next() : undefined;
        frame;
        frame = this.listeners.size ? this.next() : undefined
      )
        for (const listener of Array.from(this.listeners))
          try {
            listener(frame);
          } catch (error) {
            // A failing consumer must not stop the receive loop or its siblings.
            this.spec.listenerFailed(error);
          }
    } finally {
      this.draining = false;
    }
  }

  private subscribe(listener: (frame: Frame) => void): () => void {
    if (this.consumption === 'pull')
      throw clientError(
        'failed_precondition',
        'Stream frames are consumed by the frames iterator.',
      );
    this.consumption = 'push';
    this.listeners.add(listener);
    this.drain();
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Leaving early keeps the subscription live and bounded, as in process; a
   * later iterator resumes in order. Only `close()` or an end releases it.
   */
  private async *iterate(): AsyncGenerator<Frame, void, undefined> {
    if (this.consumption === 'push')
      throw clientError(
        'failed_precondition',
        'Stream frames are consumed by onFrame listeners.',
      );
    this.consumption = 'pull';
    for (;;) {
      const frame = this.next();
      if (frame) {
        yield frame;
        if (frame.kind === 'end') return;
      } else if (this.ended) return;
      else await new Promise<void>((wake) => this.waiters.push(wake));
    }
  }
}

class ClientSession {
  readonly done: Promise<void>;
  accepted: CanopyAcceptedInitialize | null = null;
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly abandoned = new AbandonedIds();
  private readonly envelopes = new Map<string, CanopyOperationEnvelopes>();
  private readonly streams = new Map<string, ClientStream>();
  private readonly refused = new Map<string, RefusedStream>();
  private readonly early = new PendingFrames();
  /** Locally ended subscriptions awaiting the core's end, by stream name. */
  private readonly orphans = new Map<string, string>();
  /** Stream opens given up before their reply, by request id. */
  private readonly abandonedOpens = new Map<number, string>();
  /** Subscriptions asked to be dropped, oldest first. */
  private readonly asked = new Set<string>();
  private refusedIdBytes = 0;
  private readonly budget = new ByteBudget(CONNECTION_BUDGET_BYTES);
  private closeReason: CanopyClientError | null = null;
  readonly leaseEvictions = new Set<(event: CoreClientLeaseEvicted) => void>();
  /**
   * Whether this connection announced it decodes failure references
   * (CAN-8606). A reference any other connection receives is dropped, so
   * only a host that asked for references gets them.
   */
  errorReferences = false;

  constructor(
    private readonly connection: CanopyFramedConnection,
    private readonly definitions: WideDefinitions,
    private readonly onListenerError?: (error: unknown) => void,
  ) {
    this.done = this.receiveLoop();
  }

  /** Hands a listener's failure to the host; a failing hook is contained. */
  readonly listenerFailed = (error: unknown): void => {
    try {
      this.onListenerError?.(error);
    } catch {
      // Observing a failure must not stop the receive loop either.
    }
  };

  request<T>(
    method: string,
    params: Record<string, unknown>,
    spec: RequestSpec<T>,
  ): Promise<T> {
    const local = (error: CanopyClientError): CanopyClientError =>
      forDefinition(error, spec.definition);
    const name = CanopyOperationNameSchema.safeParse(method);
    if (!name.success)
      return Promise.reject(
        clientError('invalid_argument', `Invalid method ${method}.`),
      );
    if (this.closeReason) return Promise.reject(local(this.closeReason));
    if (spec.signal?.aborted) return Promise.reject(cancelled());
    if (spec.deadlineAt !== undefined && spec.deadlineAt <= Date.now())
      return Promise.reject(local(deadlineExceeded()));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      // Opted-in keyed instructions may commit after local cancellation.
      const sameKeyOnAbandon =
        spec.definition?.kind === 'instruction' &&
        spec.definition.idempotency === 'keyed' &&
        spec.definition.abandonedRetry === 'same_idempotency_key';
      const tracksUnknown = tracksOutcomeUnknown(spec.definition);
      const preClosed = this.connection.signal.aborted;
      let handoff: 'before' | 'checking' | 'sent' | 'refused' = 'before';
      const mayHaveSent = (): boolean =>
        tracksUnknown &&
        !preClosed &&
        handoff !== 'checking' &&
        handoff !== 'refused';
      const interrupted = (error: CanopyClientError): CanopyClientError =>
        error.payload.kind === 'cancelled' && sameKeyOnAbandon
          ? clientError(
              'unavailable',
              'The response was abandoned; the operation may have completed. Retry with the same idempotency key.',
              { kind: 'same_idempotency_key' },
            )
          : mayHaveSent()
            ? outcomeUnknown()
            : local(error);
      let releaseDeadline = (): void => {};
      const release = (): void => {
        releaseDeadline();
        spec.signal?.removeEventListener('abort', onAbort);
      };
      // CAN-9912: the cancel a revision-2 branch list waits on the core for.
      let draining: CanopyClientError | null = null;
      // CAN-9912: a rollback retired without the core's answer may still be
      // moving files, so it never reports the cancel as settled.
      let unacknowledged: CanopyClientError | null = null;
      const abandon = (error: CanopyClientError, expired = false): void => {
        if (!this.pending.has(id)) return;
        // Keep the connection and sibling requests alive. Only this revision
        // admits remote-default effects and understands their cancellation.
        // CAN-9912: a Cowork rollback drains the same way, so an aborted
        // caller never settles while the core may still remove files.
        const drainCancel =
          method === 'worker.git.branch.list' &&
          this.accepted?.manifest.schemaRevisions?.get(method) ===
            WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION
            ? WORKER_GIT_BRANCH_LIST_CANCEL
            : method === 'core.workspace.item.rollbackPromoted' &&
                this.accepted?.manifest.has('operations', method)
              ? CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL
              : method === 'core.summary.regenerate' &&
                  this.accepted?.manifest.has('operations', method)
                ? CORE_SUMMARY_REGENERATE_CANCEL
                : method === 'core.worktree.summary.refresh' &&
                    this.accepted?.manifest.has('operations', method)
                  ? CORE_WORKTREE_SUMMARY_REFRESH_CANCEL
                  : method === 'core.pullRequest.commitMessages.generate' &&
                      this.accepted?.manifest.has('operations', method)
                    ? CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL
                    : method === 'core.worktree.branchNaming.run' &&
                        this.accepted?.manifest.has('operations', method)
                      ? CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL
                      : undefined;
        if (!draining && drainCancel !== undefined) {
          void this.sendCancel(drainCancel, id).catch((failure: unknown) =>
            this.failClosed(toCanopyClientError(failure)),
          );
          if (!expired) {
            // Settle once the core answers this id. It answers after the
            // handler ends, so the cancel has reached it, each write it
            // started has drained, and none can start later. The deadline
            // still bounds the wait, and connection loss still settles it.
            draining = error;
            if (
              drainCancel === CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL ||
              drainCancel === CORE_SUMMARY_REGENERATE_CANCEL ||
              drainCancel === CORE_WORKTREE_SUMMARY_REFRESH_CANCEL ||
              drainCancel === CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL
            )
              unacknowledged = new CanopyOutcomeUnknownError();
            this.pending.set(id, {
              respond: () => {
                release();
                reject(error);
              },
              fail: () => {
                release();
                reject(unacknowledged ?? error);
              },
            });
            spec.signal?.removeEventListener('abort', onAbort);
            spec.abandoned?.(id);
            return;
          }
        }
        // CAN-9199: a revision-2 search is told to stop scanning. A read has
        // no writes to drain, so the call settles now; the core's late answer
        // is retired as abandoned, and a lost cancel never fails the
        // connection (the core's own limits bound the scan).
        if (
          !draining &&
          method === 'core.chat.transcript.search' &&
          this.accepted?.manifest.schemaRevisions?.get(method) ===
            CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION
        )
          void this.sendCancel(CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL, id).catch(
            () => undefined,
          );
        // CAN-9912: a revision-2 import is told to start no further copy, so
        // its later sources are `notAttempted`. A copy in progress completes
        // and the key replays it, so the call settles now; a lost cancel never
        // fails the connection.
        if (
          !draining &&
          method === 'core.workspace.item.import' &&
          (this.accepted?.manifest.schemaRevisions?.get(method) ?? 0) >=
            CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION
        )
          void this.sendCancel(CORE_WORKSPACE_ITEM_IMPORT_CANCEL, id).catch(
            () => undefined,
          );
        // CAN-9911: abort an in-flight collection entry import on the daemon so
        // pending downloads stop before writing to disk.
        if (
          !draining &&
          method === 'core.catalog.entry.import' &&
          this.accepted?.manifest.has('operations', method)
        )
          void this.sendCancel(CORE_CATALOG_ENTRY_IMPORT_CANCEL, id).catch(
            () => undefined,
          );
        // CAN-9912: an abandoned discovery is told to stop its provider. A
        // read has nothing to drain, so the call settles now; a lost cancel
        // never fails the connection (the core's own timeout bounds it).
        // CAN-10598: so is a gateway re-probe, which then never sends the key.
        const discoveryCancel =
          method === 'core.workspace.homeEnvironment.discover'
            ? CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL
            : method === 'core.workspace.worktreeEnvironment.discover'
              ? CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL
              : method === 'core.integration.modelGateway.credential.probe'
                ? CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL
                : undefined;
        if (
          !draining &&
          discoveryCancel !== undefined &&
          this.accepted?.manifest.has('operations', method)
        )
          void this.sendCancel(discoveryCancel, id).catch(() => undefined);
        // Expired or not opted in: a late answer is retired as abandoned.
        this.pending.delete(id);
        this.rememberAbandoned(id);
        if (!draining) spec.abandoned?.(id);
        release();
        reject(unacknowledged ?? draining ?? error);
      };
      const onAbort = (): void => abandon(interrupted(cancelled()));
      // Registered before sending, so no reply can outrun its call.
      this.pending.set(id, {
        respond: (response) => {
          release();
          try {
            resolve(spec.accept(response));
          } catch (error) {
            reject(toCanopyClientError(error));
          }
        },
        fail: (error) => {
          release();
          reject(interrupted(error));
        },
      });
      spec.signal?.addEventListener('abort', onAbort, { once: true });
      if (spec.deadlineAt !== undefined)
        releaseDeadline = onDeadline(
          spec.deadlineAt + (tracksUnknown ? OUTCOME_UNKNOWN_GRACE_MS : 0),
          () => abandon(interrupted(deadlineExceeded()), true),
        );
      const handleSendFailure = (error: unknown): void => {
        const failure = toCanopyClientError(error);
        if (isCanopyPreWriteRefusal(error)) {
          if (!this.pending.delete(id)) return;
          release();
          reject(local(failure));
          return;
        }
        // A cancelled send may have delivered the request before failing.
        // Keep its id routable so a late reply cannot poison the session.
        if (
          (sameKeyOnAbandon && failure.payload.kind === 'cancelled') ||
          mayHaveSent()
        )
          return abandon(interrupted(failure));
        if (!this.pending.delete(id)) return;
        release();
        reject(local(failure));
      };
      let sending: Promise<void>;
      try {
        sending = this.connection.send(
          {
            jsonrpc: CANOPY_JSON_RPC_VERSION,
            id,
            method: name.data,
            params,
          },
          spec.markDispatched === undefined &&
            !tracksUnknown &&
            spec.headers === undefined &&
            spec.background === undefined &&
            spec.keepalive === undefined
            ? undefined
            : {
                ...(spec.markDispatched === undefined && !tracksUnknown
                  ? {}
                  : {
                      beforeWrite: (): void => {
                        handoff = 'checking';
                        try {
                          if (spec.signal?.aborted || !this.pending.has(id))
                            throw cancelled();
                          spec.markDispatched?.();
                          if (spec.signal?.aborted || !this.pending.has(id))
                            throw cancelled();
                        } catch (error) {
                          handoff = 'refused';
                          throw error;
                        }
                        handoff = 'sent';
                      },
                    }),
                ...(spec.headers === undefined
                  ? {}
                  : { headers: spec.headers }),
                ...(spec.background === undefined
                  ? {}
                  : { background: spec.background }),
                ...(spec.keepalive === undefined
                  ? {}
                  : { keepalive: spec.keepalive }),
              },
        );
      } catch (error) {
        handleSendFailure(error);
        return;
      }
      void sending.catch(handleSendFailure);
    });
  }

  async call(
    kind: 'query' | 'instruction',
    name: string,
    params: unknown,
    options: CallOptions,
  ): Promise<unknown> {
    const definition =
      kind === 'query'
        ? ownDefinition(this.definitions.queries, name)
        : ownDefinition(this.definitions.instructions, name);
    const prepared = this.prepare(kind, definition, name, params, options);
    return this.request(name, prepared.params, {
      ...prepared,
      markDispatched: options.markDispatched,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.background === undefined
        ? {}
        : { background: options.background }),
      ...(options.keepalive === undefined
        ? {}
        : { keepalive: options.keepalive }),
      accept: (response) => {
        if ('error' in response)
          throw this.responseError(name, prepared.definition, response);
        const result = safeParseCanopySchema(
          prepared.definition.result,
          response.result,
        );
        if (!result.success)
          throw markCanopyInvalidResult(
            clientError('internal', `${name} returned an invalid result.`),
          );
        return result.data;
      },
    });
  }

  async openStream(
    name: string,
    params: unknown,
    options: CanopyClientStreamOptions<Frame>,
  ): Promise<StreamHandle> {
    const definition = ownDefinition(this.definitions.streams, name);
    const prepared = this.prepare('stream', definition, name, params, options);
    const { notification } = prepared.envelopes;
    const { openResult } = prepared.definition;
    if (!notification || !openResult)
      throw clientError('internal', `${name} has an incomplete definition.`);
    const pending = this.early.begin();
    // Runs inside the receive loop: the stream is routable before the next
    // frame, after the frames that outran this reply.
    const accept = (response: Response): StreamHandle => {
      if ('error' in response)
        throw this.responseError(name, prepared.definition, response);
      const parsed = safeParseCanopySchema(openResult, response.result);
      const opened: Record<string, unknown> =
        parsed.success && isRecord(parsed.data) ? parsed.data : {};
      const { subscriptionId } = opened;
      const accepted = CanopyStreamCursorSchema.nullish().safeParse(
        opened.acceptedCursor,
      );
      if (typeof subscriptionId !== 'string' || !accepted.success)
        throw clientError(
          'internal',
          `${name} returned an invalid open result.`,
        );
      // An error or invalid reply settles below, dropping them once no open
      // waits.
      const early = this.early.settle(pending, subscriptionId);
      if (
        this.streams.has(subscriptionId) ||
        this.refused.has(subscriptionId)
      ) {
        const reused = clientError(
          'internal',
          'The core reused an active stream subscription.',
        );
        this.failClosed(reused);
        throw reused;
      }
      // Reserved before any listener or timer exists, so refusal leaks nothing.
      const budget = StreamBudget.open(this.budget);
      if (!budget) {
        const route = { name, definition: prepared.definition, notification };
        const retained = this.retainRefused(subscriptionId, route);
        // A held end frees the id it would otherwise keep.
        if (retained)
          early.forEach((message) => this.dropRefused(subscriptionId, message));
        const exhausted = clientError(
          'resource_exhausted',
          retained
            ? 'Stream buffer capacity on this connection is exhausted.'
            : 'Too many refused streams are awaiting their end.',
          { kind: 'after_refresh', resource: 'stream' },
        );
        if (!retained) this.failClosed(exhausted);
        throw exhausted;
      }
      const acceptedCursor = accepted.data ?? null;
      const daemonEpoch = this.accepted?.identity.daemonEpoch ?? '';
      // A local-only "nothing observed" sentinel; never sent as a resume cursor.
      const cursor = acceptedCursor ?? { daemonEpoch, sequence: 0 };
      const stream = new ClientStream(
        {
          ...prepared,
          name,
          notification,
          options,
          budget,
          listenerFailed: this.listenerFailed,
          forget: (orphaned): void => {
            if (this.streams.get(subscriptionId) !== stream) return;
            this.streams.delete(subscriptionId);
            if (orphaned) this.orphan(subscriptionId, name);
            // The core ended it and its end frame is here: the core may drop
            // what it kept to send that frame again.
            else this.unsubscribe(subscriptionId);
          },
        },
        cursor,
        {
          requestId: String(response.id),
          openResult: { subscriptionId, acceptedCursor },
        },
      );
      // The core may reuse an orphaned id; the new stream takes it.
      this.orphans.delete(subscriptionId);
      this.streams.set(subscriptionId, stream);
      // Ends at its accepted cursor, so a resume from it skips nothing.
      if (pending.overflowed) stream.terminate(streamBufferExhausted());
      else
        for (const message of early) {
          // Routing stops at an end, as it does for frames off the wire.
          if (this.streams.get(subscriptionId) !== stream) break;
          stream.receive(message);
        }
      return stream.handle;
    };
    const opening = this.request(name, prepared.params, {
      ...prepared,
      accept,
      // Its late reply names a subscription the core serves: an orphan.
      abandoned: (id) => {
        this.abandonedOpens.set(id, name);
        const oldest = this.abandonedOpens.keys().next().value;
        if (
          this.abandonedOpens.size > MAX_ORPHANED_STREAMS &&
          oldest !== undefined
        )
          this.abandonedOpens.delete(oldest);
      },
    });
    // Releases an open whose reply is an error, never comes, or never
    // registers. A side chain, so the handle resolves on the same turn.
    const settle = (): unknown => this.early.settle(pending);
    opening.then(settle, settle);
    return opening;
  }

  close(reason?: CanopyClientError): Promise<void> {
    this.shutdown(reason ?? clientError('cancelled', 'The client was closed.'));
    this.connection.close(reason?.payload);
    return this.done;
  }

  /** Local gates and validation; failures never reach the wire. */
  private prepare<D extends Definition>(
    kind: 'query' | 'instruction' | 'stream',
    definition: D | undefined,
    name: string,
    params: unknown,
    options: CallOptions,
  ): {
    definition: D;
    envelopes: CanopyOperationEnvelopes;
    params: Record<string, unknown>;
    deadlineAt?: number;
    signal?: AbortSignal;
  } {
    if (this.closeReason) throw forDefinition(this.closeReason, definition);
    const manifestKind = kind === 'stream' ? 'streams' : 'operations';
    // Unsubscribe is sent unlisted too: every web core serves it (CAN-6194),
    // and an older core's method-not-found is ignored.
    const listed =
      this.accepted !== null &&
      (name === UNSUBSCRIBE || this.accepted.manifest.has(manifestKind, name));
    if (!definition || !listed)
      throw clientError(
        'capability_unavailable',
        `${name} is not available on this connection.`,
      );
    const cacheKey = `${kind}:${name}`;
    let envelopes = this.envelopes.get(cacheKey);
    if (!envelopes) {
      try {
        envelopes = composeCanopyOperationEnvelopes(name, definition);
      } catch {
        throw clientError('internal', `${name} has an incomplete definition.`);
      }
      this.envelopes.set(cacheKey, envelopes);
    }
    // `_execution` comes only from the typed option, never from params.
    const wireParams =
      isRecord(params) &&
      !Object.prototype.hasOwnProperty.call(
        params,
        CANOPY_HOST_EXECUTION_MEMBER,
      )
        ? {
            ...params,
            ...(options.metadata === undefined
              ? {}
              : { _meta: options.metadata }),
            ...(options.execution === undefined
              ? {}
              : { [CANOPY_HOST_EXECUTION_MEMBER]: options.execution }),
          }
        : null;
    const request = { jsonrpc: '2.0', id: 0, method: name, params: wireParams };
    if (!wireParams || !envelopes.request.safeParse(request).success)
      throw clientError(
        'invalid_argument',
        `Invalid ${name} parameters or request metadata.`,
      );
    // Read from the validated wire params: `_meta` may come from either source.
    const meta = wireParams._meta;
    const deadline =
      isRecord(meta) && typeof meta.deadlineAt === 'string'
        ? Date.parse(meta.deadlineAt)
        : undefined;
    return {
      definition,
      envelopes,
      params: wireParams,
      deadlineAt: deadline,
      signal: options.signal,
    };
  }

  /**
   * An error response's error. One the binding made up for a reply it lost
   * is a lost call, retried as the operation's idempotency allows, whatever
   * errors the operation declares (CAN-6940).
   */
  private responseError(
    name: string,
    definition: Definition,
    response: CanopyJsonRpcErrorResponse,
  ): CanopyClientError {
    return isCanopyLostReply(response)
      ? tracksOutcomeUnknown(definition)
        ? outcomeUnknown()
        : forDefinition(this.decodeError(response.error), definition)
      : markCanopyAnswer(this.operationError(name, definition, response.error));
  }

  /**
   * Sends a cancel notification. A binding that throws synchronously rejects
   * the returned promise instead, so the caller's abort handling always runs
   * to the end and its own failure policy applies.
   */
  private async sendCancel(
    method:
      | typeof WORKER_GIT_BRANCH_LIST_CANCEL
      | typeof CORE_CATALOG_ENTRY_IMPORT_CANCEL
      | typeof CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL
      | typeof CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL
      | typeof CORE_WORKSPACE_ITEM_IMPORT_CANCEL
      | typeof CORE_SUMMARY_REGENERATE_CANCEL
      | typeof CORE_WORKTREE_SUMMARY_REFRESH_CANCEL
      | typeof CORE_PULL_REQUEST_COMMIT_MESSAGES_GENERATE_CANCEL
      | typeof CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL
      | typeof CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL
      | typeof CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL
      | typeof CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL,
    requestId: number,
  ): Promise<void> {
    await this.connection.send({
      jsonrpc: CANOPY_JSON_RPC_VERSION,
      method,
      params: { requestId },
    });
  }

  /** A reply's error, without a reference this connection did not ask for. */
  private decodeError(error: unknown): CanopyClientError {
    const decoded = decodeCanopyClientResponseError(error);
    if (this.errorReferences || decoded.payload.referenceId === undefined)
      return decoded;
    const payload: CanopyErrorPayload = { ...decoded.payload };
    delete payload.referenceId;
    return new CanopyClientError(payload);
  }

  /** Errors outside the operation's declared schema fail closed as `internal`. */
  private operationError(
    name: string,
    definition: Definition,
    error: unknown,
  ): CanopyClientError {
    const d = this.decodeError(error);
    const tracked = tracksOutcomeUnknown(definition);
    const notAdmitted = d.payload.code === CANOPY_NOT_ADMITTED_CODE;
    let err =
      d.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
        ? new CanopyClientError({
            ...d.payload,
            kind: 'unavailable',
            retry: { kind: 'never' },
          })
        : d;
    const ok = (p: CanopyErrorPayload): boolean =>
      safeParseCanopySchema(definition.error, p).success;
    if (!ok(err.payload)) {
      const rest: CanopyErrorPayload = { ...err.payload };
      delete rest.code;
      if (!notAdmitted || !tracked || !ok(rest))
        return clientError(
          'internal',
          'The core returned an undeclared error.',
        );
      err = new CanopyClientError(rest);
    }
    if (
      tracked &&
      !notAdmitted &&
      (err.payload.retry.kind === 'same_request' ||
        err.payload.retry.kind === 'same_idempotency_key')
    )
      return outcomeUnknown();
    if (
      definition.kind === 'instruction' &&
      definition.idempotency === 'keyed' &&
      !notAdmitted &&
      err.payload.retry.kind === 'same_request'
    ) {
      const declaresOu = canopyErrorSchemaDeclaresCode(
        definition.error,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      );
      const isLegacyUnkeyedOverload =
        !declaresOu &&
        CANOPY_LEGACY_SAME_REQUEST_OVERLOAD_OPERATIONS.has(name) &&
        err.payload.kind === 'resource_exhausted' &&
        err.payload.code === undefined &&
        err.payload.message === CANOPY_OVERLOAD_MESSAGE;
      if (!isLegacyUnkeyedOverload) {
        const sameKey: CanopyErrorPayload = {
          ...err.payload,
          retry: { ...err.payload.retry, kind: 'same_idempotency_key' },
        };
        if (ok(sameKey)) return new CanopyClientError(sameKey);
        if (declaresOu) return outcomeUnknown();
        const neverRetry: CanopyErrorPayload = {
          ...err.payload,
          retry: { kind: 'never' },
        };
        if (ok(neverRetry)) return new CanopyClientError(neverRetry);
        return clientError(
          'internal',
          'The core returned an undeclared error.',
        );
      }
    }
    return err;
  }

  private async receiveLoop(): Promise<void> {
    let reply: Promise<void> | null = null;
    while (!this.closeReason) {
      let message: CanopyJsonRpcMessage;
      try {
        message = await this.connection.receive();
      } catch (error) {
        return this.shutdown(toCanopyClientError(error));
      }
      if (this.closeReason) return;
      if (!('method' in message)) {
        this.onResponse(message);
        continue;
      }
      if (!('id' in message)) {
        if (message.method === CORE_CLIENT_LEASE_EVICTED) {
          const parsed = CoreClientLeaseEvictedSchema.safeParse(message.params);
          if (!parsed.success)
            return this.failClosed(
              clientError('internal', 'Invalid lease eviction notification.'),
            );
          this.leaseEvictions.forEach((listener) => {
            try {
              listener(parsed.data);
            } catch (error) {
              // Isolate lifecycle observers.
              this.listenerFailed(error);
            }
          });
          continue;
        }
        // Unknown or locally ended subscriptions are never answered; their
        // frames are held while an open waits for its reply, else dropped,
        // and an unknown one's end asks the core once to drop it.
        const { subscriptionId } = message.params;
        if (typeof subscriptionId !== 'string') continue;
        const stream = this.streams.get(subscriptionId);
        if (stream) stream.receive(message);
        else if (this.refused.has(subscriptionId))
          this.dropRefused(subscriptionId, message);
        else if (this.orphans.has(subscriptionId)) {
          // Dropped, never held: no open claims them. Any end frees the id;
          // a stray one only lets later frames be held, never delivered.
          if (message.method === `${this.orphans.get(subscriptionId)}.end`)
            this.orphans.delete(subscriptionId);
        } else if (!this.early.hold(subscriptionId, message))
          this.dropUnknownEnd(subscriptionId, message);
        continue;
      }
      // One reply in flight: a core that stops draining stops being read.
      if (reply) await untilSettledOrAborted(reply, this.signal);
      if (this.closeReason) return;
      reply = this.replyMethodNotFound(message.id);
    }
  }

  /** A subscription the core may still serve that nothing here reads. */
  private orphan(subscriptionId: string, name: string): void {
    this.orphans.set(subscriptionId, name);
    this.unsubscribe(subscriptionId);
    const oldest = this.orphans.keys().next().value;
    if (this.orphans.size > MAX_ORPHANED_STREAMS && oldest !== undefined)
      this.orphans.delete(oldest);
  }

  /**
   * Asks the core once to drop a subscription; any answer is final. Refused
   * locally, never sent, unless the definitions list it. A later turn,
   * outside the receive loop.
   */
  private unsubscribe(subscriptionId: string): void {
    this.asked.delete(subscriptionId);
    this.asked.add(subscriptionId);
    const oldest = this.asked.values().next().value;
    if (this.asked.size > MAX_ASKED_UNSUBSCRIBES && oldest !== undefined)
      this.asked.delete(oldest);
    void Promise.resolve()
      // Cleanup the app never asked for: sent as background.
      .then(() =>
        this.call(
          'instruction',
          UNSUBSCRIBE,
          { subscriptionId },
          { background: true },
        ),
      )
      .catch(() => {});
  }

  /** False when retaining the id would pass a bound. */
  private retainRefused(subscriptionId: string, route: RefusedStream): boolean {
    const bytes = this.refusedIdBytes + encodedSize(subscriptionId);
    if (
      this.refused.size >= MAX_REFUSED_STREAMS ||
      bytes > MAX_REFUSED_ID_BYTES
    )
      return false;
    this.refused.set(subscriptionId, route);
    this.refusedIdBytes = bytes;
    return true;
  }

  /**
   * Drops a refused stream's frames; only its valid end frees the id, and
   * then the core is asked once to drop what it kept to send that end again.
   */
  private dropRefused(
    subscriptionId: string,
    message: CanopyJsonRpcNotification,
  ): void {
    const route = this.refused.get(subscriptionId);
    if (!route || !validEnd(route, message)) return;
    this.refused.delete(subscriptionId);
    this.refusedIdBytes -= encodedSize(subscriptionId);
    this.unsubscribe(subscriptionId);
  }

  /**
   * A valid end of a subscription this client never learned, with no open
   * waiting that could claim it: the core committed an open whose reply was
   * lost. The core is asked once to drop it, as for a stream that ended here.
   * shortcut: such an end held for a waiting open is dropped unasked, and the
   * core's next resend of it asks; upgrade if waiting opens hide them.
   */
  private dropUnknownEnd(
    subscriptionId: string,
    message: CanopyJsonRpcNotification,
  ): void {
    const name = message.method.slice(0, -'.end'.length);
    const definition = ownDefinition(this.definitions.streams, name);
    // Only a stream this connection opened has composed its envelopes.
    const notification = this.envelopes.get(`stream:${name}`)?.notification;
    if (
      !message.method.endsWith('.end') ||
      !definition ||
      !notification ||
      this.asked.has(subscriptionId) ||
      !validEnd({ name, definition, notification }, message)
    )
      return;
    this.unsubscribe(subscriptionId);
  }

  /**
   * This client serves no methods; answer as any JSON-RPC peer would. The
   * constant message keeps an arbitrarily long method name off the wire.
   */
  private replyMethodNotFound(id: CanopyJsonRpcRequest['id']): Promise<void> {
    return this.connection
      .send({
        jsonrpc: CANOPY_JSON_RPC_VERSION,
        id,
        error: {
          code: CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES.methodNotFound,
          message: 'Method not found.',
        },
      })
      .catch(() => {});
  }

  private onResponse(response: Response): void {
    const { id } = response;
    if (typeof id === 'number') {
      const call = this.pending.get(id);
      if (call) {
        this.pending.delete(id);
        return call.respond(response);
      }
      // Taking an interior id splits its range, so the bound is checked here too.
      if (this.abandoned.take(id)) {
        const name = this.abandonedOpens.get(id);
        this.abandonedOpens.delete(id);
        const result = 'result' in response ? response.result : undefined;
        const subscriptionId = isRecord(result) && result.subscriptionId;
        if (name && typeof subscriptionId === 'string')
          this.orphan(subscriptionId, name);
        return this.boundAbandoned();
      }
    }
    this.failClosed(
      clientError(
        'internal',
        'The core sent a response to no outstanding request.',
      ),
    );
  }

  private rememberAbandoned(id: number): void {
    this.abandoned.add(id);
    this.boundAbandoned();
  }

  private boundAbandoned(): void {
    if (this.abandoned.rangeCount <= MAX_ABANDONED_RANGES) return;
    this.failClosed(
      clientError(
        'resource_exhausted',
        'Too many cancelled requests are awaiting late replies.',
        { kind: 'same_request' },
      ),
    );
  }

  private failClosed(error: CanopyClientError): void {
    this.shutdown(error);
    this.connection.close(error.payload);
  }

  private shutdown(reason: CanopyClientError): void {
    if (this.closeReason) return;
    this.closeReason = reason;
    this.controller.abort(reason);
    const calls = Array.from(this.pending.values());
    this.pending.clear();
    calls.forEach((call) => call.fail(reason));
    const streams = Array.from(this.streams.values());
    this.streams.clear();
    streams.forEach((stream) => stream.terminate(reason));
    this.refused.clear();
    this.early.clear();
    this.orphans.clear();
    this.abandonedOpens.clear();
    this.leaseEvictions.clear();
    this.refusedIdBytes = 0;
  }
}

const SERVER_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** A challenge the daemon will answer, or null: a failing identity leaves the connection unproven. */
function serverChallengeOf(
  serverIdentity: CanopyServerIdentity | undefined,
): string | null {
  if (serverIdentity === undefined) return null;
  try {
    const challenge = serverIdentity.challenge();
    return SERVER_CHALLENGE.test(challenge) ? challenge : null;
  } catch {
    return null;
  }
}

function serverProofVerifies(
  serverIdentity: CanopyServerIdentity,
  connectionId: string,
  challenge: string,
  proof: string,
): boolean {
  try {
    return serverIdentity.verify(connectionId, challenge, proof) === true;
  } catch {
    return false;
  }
}

/**
 * Connects a typed facade over an authenticated framed connection: runs
 * `core.runtime.initialize`, then correlates queries, instructions, and
 * stream opens and frames on one receive loop. The client owns the
 * connection; a failed handshake closes it.
 */
export function createCanopyClient<
  Q extends CanopyQueryDefinitionMap,
  I extends CanopyInstructionDefinitionMap = Record<never, never>,
  S extends CanopyStreamDefinitionMap = Record<never, never>,
>(options: CanopyClientOptions<Q, I, S>): Promise<CanopyClient<Q, I, S>>;
export async function createCanopyClient(
  options: CanopyClientOptions<
    CanopyQueryDefinitionMap,
    CanopyInstructionDefinitionMap,
    CanopyStreamDefinitionMap
  >,
): Promise<WideClient> {
  const { connection, signal } = options;
  const protocolVersions =
    options.protocolVersions ?? CANOPY_CLIENT_PROTOCOL_VERSIONS;
  const session = new ClientSession(
    connection,
    options.definitions,
    options.onListenerError,
  );
  let serverChallenge: string | null = null;
  try {
    if (signal?.aborted) throw cancelled();
    signal?.addEventListener('abort', () => void session.close(cancelled()), {
      once: true,
      signal: session.signal,
    });
    session.errorReferences = (options.clientCapabilities ?? []).includes(
      CORE_ERROR_REFERENCE_CAPABILITY,
    );
    serverChallenge = serverChallengeOf(options.serverIdentity);
    const params = buildCanopyInitializeParams({
      clientName: options.clientName,
      clientVersion: options.clientVersion,
      protocolVersions,
      clientCapabilities: options.clientCapabilities ?? [],
      ...(connection.maxMessageBytes !== undefined && {
        maxMessageBytes: connection.maxMessageBytes,
      }),
      ...(options.ownerProof && {
        ownerProof: options.ownerProof(connection.connectionId),
      }),
      ...(options.desktopPeerProof && {
        desktopPeerProof: options.desktopPeerProof(connection.connectionId),
      }),
      ...(serverChallenge !== null && { serverChallenge }),
      ...(options.windowTicket && { windowTicket: options.windowTicket }),
    });
    session.accepted = await session.request(INITIALIZE, params, {
      signal,
      accept: (response) => {
        if ('error' in response)
          throw toCanopyInitializeError(
            decodeCanopyClientResponseError(response.error),
            protocolVersions,
          );
        return acceptCanopyInitializeResult(response.result, {
          protocolVersions,
          connectionId: connection.connectionId,
        });
      },
    });
  } catch (error) {
    const failure = toCanopyClientError(error);
    await session.close(failure);
    throw failure;
  }
  const {
    runtime,
    identity,
    manifest,
    peerMaxMessageBytes,
    principal,
    serverProof,
  } = session.accepted;
  if (peerMaxMessageBytes !== null)
    connection.allowPeerMessageBytes?.(peerMaxMessageBytes);
  const { serverIdentity } = options;
  const serverProven =
    serverIdentity !== undefined &&
    serverChallenge !== null &&
    serverProof !== null &&
    serverProofVerifies(
      serverIdentity,
      connection.connectionId,
      serverChallenge,
      serverProof,
    );
  return {
    connection,
    runtime,
    identity,
    manifest,
    ...(principal === null ? {} : { principal }),
    serverProven,
    sealForProvenServer: async (
      family,
      generation,
      material,
    ): Promise<string> => {
      if (!serverProven || serverIdentity === undefined)
        throw new Error('The daemon did not prove its spawn secret.');
      return serverIdentity.seal(family, generation, material);
    },
    signal: session.signal,
    onLeaseEvicted: (listener) => {
      session.leaseEvictions.add(listener);
      return () => void session.leaseEvictions.delete(listener);
    },
    query: (name, params, callOptions = {}) =>
      session.call('query', name, params, callOptions),
    instruction: (name, params, callOptions = {}) =>
      session.call('instruction', name, params, callOptions),
    openStream: (name, params, streamOptions = {}) =>
      session.openStream(name, params, streamOptions),
    close: () => session.close(),
  };
}
