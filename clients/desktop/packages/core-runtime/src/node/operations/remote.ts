import { randomUUID } from 'node:crypto';

import {
  CanopyErrorPayloadSchema,
  OPERATION_LEDGER_ERROR_CODES,
  OPERATION_LEDGER_LIMITS,
  OperationLedgerErrorSchema,
  isTerminalOperationStatus,
  isUnknownKeyedWriteOutcome,
  type CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  type CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  type CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
  type CanopySchemaInput,
  type CanopySchemaOutput,
  type CanopyStreamCursor,
  type DelegationRecord,
  type OperationRecord,
  type OperationRestartClass,
} from '@canopy/protocol/canopy-core';

import {
  OperationLedgerError,
  OperationLedgerOutcomeUnknownError,
  OperationLedgerRefusedError,
} from './ledger/errors';
import type {
  OperationLedgerEvent,
  OperationNonTerminalStatus,
} from './ledger/ledger';
import {
  OperationCancelRefusedError,
  type OperationCancelOutcome,
  type OperationOwnerCancelAnswer,
  type OperationCancelRequest,
  type OperationDomain,
  type OperationEventListener,
  type OperationRecovery,
  type OperationService,
  type OperationServicePort,
} from './service';

/*
 * The operation service of an owner whose ledger another process holds
 * (CAN-6986 L3): Electron main, when the daemon holds the ledger. Each call
 * is one `core.operationLedger.*` operation on the owner connection, and
 * the domains' own cancellation and recovery run here, where the domains
 * are. Nothing falls back in process: a call that cannot reach the ledger
 * fails as an unavailable ledger.
 */

type Queries = typeof CORE_OPERATION_LEDGER_QUERY_DEFINITIONS;
type Instructions = typeof CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS;
type Events =
  (typeof CORE_OPERATION_LEDGER_STREAM_DEFINITIONS)['core.operationLedger.events'];
type QueryName = Extract<keyof Queries, string>;
type InstructionName = Extract<keyof Instructions, string>;

export type OperationLedgerEventFrame =
  | {
      kind: 'item';
      cursor: CanopyStreamCursor;
      item: CanopySchemaOutput<Events['item']>;
    }
  | {
      kind: 'end';
      cursor: CanopyStreamCursor;
      outcome: 'completed' | 'cancelled' | 'error';
      error: CanopyErrorPayload | null;
    };

/**
 * The calls the remote service makes, which the owner connection's client
 * carries and a leased peer client does not.
 */
export interface OperationLedgerTransport {
  query<N extends QueryName>(
    name: N,
    params: CanopySchemaOutput<Queries[N]['params']>,
  ): Promise<CanopySchemaOutput<Queries[N]['result']>>;
  instruction<N extends InstructionName>(
    name: N,
    params: CanopySchemaInput<Instructions[N]['params']>,
  ): Promise<CanopySchemaOutput<Instructions[N]['result']>>;
  openStream(
    name: 'core.operationLedger.events',
    params: CanopySchemaInput<Events['params']>,
  ): Promise<{
    onFrame(listener: (frame: OperationLedgerEventFrame) => void): () => void;
    close(): void;
  }>;
}

export interface RemoteOperationServiceOptions {
  /** The owner connection's client; read at each call. */
  readonly transport: () => Promise<OperationLedgerTransport>;
  readonly replaceConnection?: (
    stale: OperationLedgerTransport,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly onEventsTracking?: (state: 'lost' | 'restored') => void;
  readonly onEventRecoveryDiagnostic?: (message: string) => void;
  readonly eventRecovery?: {
    readonly initialDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly jitter?: number;
    readonly stabilityMs?: number;
    readonly sameConnectionAttempts?: number;
    readonly timeoutMs?: number;
  };
  /**
   * This owner process's run, the same for every owner session it opens,
   * so a reconnect or a restart of the ledger's process resumes the run
   * instead of failing the work still running here. A new one per process;
   * by default, one per service.
   */
  readonly ownerRun?: string;
  /** As `OperationServiceOptions.onError`. */
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * Kinds whose domain the ledger's own process runs (CAN-9909 H2 A). A
   * cancel of one records its intent here first, with this request's
   * `requestedBy`, over the owner lane as for every other kind; `deliver`
   * then has that process's domain apply it. The ledger keeps the first
   * recorded intent, so the delivering caller never replaces the requester.
   * Kinds registered here keep this process's path and refusal.
   */
  readonly ledgerDomainCancel?: {
    readonly kinds: readonly string[];
    deliver(
      operationId: string,
      request: { reason: string },
    ): Promise<{ operation: OperationRecord; outcome: OperationCancelOutcome }>;
  };
  /**
   * How long one call waits during a quit, in ms;
   * {@link REMOTE_OPERATION_QUIT_CALL_WITHIN_MS} by default.
   */
  readonly quitCallWithinMs?: number;
  /**
   * How long an admission's session must answer when the background service
   * might not be running, in ms; {@link REMOTE_OPERATION_ADMIT_WITHIN_MS} by
   * default.
   */
  readonly admitWithinMs?: number;
  /**
   * How long a live check waits for a running service's session, in ms;
   * {@link REMOTE_OPERATION_LIVE_SESSION_CEILING_MS} by default.
   */
  readonly liveSessionCeilingMs?: number;
  /**
   * Whether the background service holding the ledger runs (CAN-6986). Read
   * before each admission; without it the service is taken as running.
   */
  readonly liveness?: OwnerLivenessSignal;
}

/**
 * Whether the background service holding the ledger runs (CAN-6986):
 * `not-running` only on a real signal that it doesn't, `unconfirmed` when
 * that can't be told, `running` otherwise.
 */
export type OwnerLiveness = 'running' | 'unconfirmed' | 'not-running';

export interface OwnerLivenessSignal {
  read(): Promise<OwnerLiveness>;
  /** Calls `listener` when the answer may have changed; returns its unsubscribe. */
  onChange?(listener: () => void): () => void;
}

/**
 * How long an admission's session must answer when the background service
 * might not be running (CAN-6986), before it is refused as not running. A
 * service known to run is never cut at this bound. A connection still being
 * made keeps going for later calls.
 */
export const REMOTE_OPERATION_ADMIT_WITHIN_MS = 1_500;

/**
 * The longest a live check waits for a running service's session (CAN-6986)
 * before it is refused as late, so a session that never comes can't hold a
 * send forever.
 */
export const REMOTE_OPERATION_LIVE_SESSION_CEILING_MS = 30_000;

/** What an admission's unavailable error carries when no owner connection came. */
const OWNER_CONNECTION_LATE = Object.freeze({ ownerConnection: 'late' });

/**
 * Whether `error` is an admission refused because the owner connection
 * didn't come within its deadline (CAN-6986): nothing was sent, and the
 * person can try again once the background service runs.
 */
export function isOwnerConnectionLate(error: unknown): boolean {
  return (
    error instanceof OperationLedgerError &&
    error.underlying === OWNER_CONNECTION_LATE
  );
}

/**
 * How long one ledger call waits during a quit (CAN-6986): quit must not
 * wait on a background service that isn't answering. Unfinished work stays
 * recorded, and the next launch reconciles it.
 */
export const REMOTE_OPERATION_QUIT_CALL_WITHIN_MS = 1_500;

/** Total quit budget, excluding the two bounded checkpoint settlement writes. */
export const REMOTE_OPERATION_QUIT_BUDGET_MS = 5_000;

/** What a call a quit cut off carries (CAN-6986, the quit hang). */
const OWNER_CONNECTION_QUITTING = Object.freeze({
  ownerConnection: 'quitting',
});

const AWAITING_PAGE = 500;
const LIST_PAGE = 500;

/** A remote failure as the in-process ledger would raise it. */
function fromRemote(error: unknown, sent?: string): unknown {
  if (
    error instanceof OperationLedgerRefusedError ||
    error instanceof OperationLedgerError ||
    error instanceof OperationLedgerOutcomeUnknownError
  )
    return error;
  const raw =
    typeof error === 'object' && error !== null && 'payload' in error
      ? error.payload
      : undefined;
  const payload =
    raw === undefined ? null : OperationLedgerErrorSchema.safeParse(raw);
  const details = payload?.success ? payload.data.details : undefined;
  if (
    payload?.success &&
    payload.data.code === OPERATION_LEDGER_ERROR_CODES.unavailable &&
    details &&
    'failure' in details
  )
    return new OperationLedgerError(details.failure, payload.data.message);
  if (
    payload?.success &&
    payload.data.code === OPERATION_LEDGER_ERROR_CODES.refused &&
    details &&
    'refusal' in details
  )
    return new OperationLedgerRefusedError(
      details.refusal,
      payload.data.message,
      {
        ...(details.operationId !== undefined
          ? { operationId: details.operationId }
          : {}),
        ...(details.currentRevision !== undefined
          ? { currentRevision: details.currentRevision }
          : {}),
      },
    );
  // A sent write that the ledger itself didn't answer may have landed.
  if (sent !== undefined) {
    const answer =
      raw === undefined ? null : CanopyErrorPayloadSchema.safeParse(raw);
    if (
      !answer?.success ||
      isUnknownKeyedWriteOutcome(answer.data) ||
      isLostReply(answer.data)
    )
      return new OperationLedgerOutcomeUnknownError(sent, error);
  }
  return new OperationLedgerError(
    'STORAGE_UNAVAILABLE',
    'The operation ledger could not be reached.',
    error,
  );
}

/**
 * A reply lost after dispatch to a disconnect, a deadline or the client's
 * shutdown at capacity. Core-client keeps a same-request retry for the
 * ledger's inherent writes and rewrites it to never for the others
 * (`forDefinition`), and the shared keyed check reads either as the core's
 * own answer. The ledger's own refusals carry its codes and are read first.
 */
const LOST_REPLY_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'unavailable',
  'deadline_exceeded',
  'resource_exhausted',
]);

function isLostReply(payload: CanopyErrorPayload): boolean {
  return (
    LOST_REPLY_KINDS.has(payload.kind) &&
    !payload.code?.startsWith('core.operationLedger.')
  );
}

/** A typed reply the daemon sent, not a reply lost on the way or a cancel. */
function daemonAnswered(error: unknown): boolean {
  const raw =
    typeof error === 'object' && error !== null && 'payload' in error
      ? error.payload
      : undefined;
  const payload =
    raw === undefined ? null : CanopyErrorPayloadSchema.safeParse(raw);
  return (
    payload?.success === true &&
    payload.data.kind !== 'cancelled' &&
    !isLostReply(payload.data)
  );
}

function changedSessionError(): OperationLedgerError {
  return new OperationLedgerError(
    'STORAGE_UNAVAILABLE',
    'The operation ledger owner session changed.',
  );
}

function closedError(): OperationLedgerError {
  return new OperationLedgerError(
    'STORAGE_UNAVAILABLE',
    'The operation service is closed.',
  );
}

/** A call a quit cut off before it sent anything. */
function quittingError(): OperationLedgerError {
  return new OperationLedgerError(
    'WRITER_UNAVAILABLE',
    "The background service didn't answer before quit.",
    OWNER_CONNECTION_QUITTING,
  );
}

/** A call waiting on the owner session, which a quit can end. */
interface QuitBoundCall {
  readonly arm: (ms: number) => void;
  readonly cut: () => void;
  readonly clock?: QuitCallClock;
}

/**
 * One call's share of a quit: its session opening and its reply share one
 * per-call bound, counted from the first moment the quit bounds the call.
 */
interface QuitCallClock {
  startedAt?: number;
}

function claimOf(domain: OperationDomain): {
  domain: string;
  kinds: string[];
  restartClass: OperationRestartClass;
} {
  return {
    domain: domain.domain,
    kinds: [...domain.kinds],
    restartClass: domain.restartClass,
  };
}

interface Registration {
  readonly transport: OperationLedgerTransport;
  readonly done: Promise<SessionRun>;
  readonly controller: AbortController;
  readonly episode: EventRecoveryEpisode | null;
  registered: boolean;
}

interface EventRecoveryEpisode {
  readonly error: OperationLedgerError;
  readonly controller: AbortController;
  stale: OperationLedgerTransport;
  attempts: number;
  attempt?: AbortController;
  catchUp: boolean;
  retry?: ReturnType<typeof setTimeout>;
  stability?: ReturnType<typeof setTimeout>;
}

interface TrackedEventStream {
  readonly handle: Awaited<ReturnType<OperationLedgerTransport['openStream']>>;
  readonly subscribedAt: number;
  delivered: boolean;
  ready: boolean;
  detach?: () => void;
}

type EventStreamEnd = Extract<OperationLedgerEventFrame, { kind: 'end' }>;

/** The ledger an owner session reached, and the run it claimed there. */
interface SessionRun {
  readonly ledgerId: string;
  readonly runEpoch: string;
}

/** A pending waitForTerminal, settled from an event or a fresh read. */
interface TerminalWait {
  readonly operationId: string;
  settle(operation: OperationRecord | null): void;
  fail(error: Error): void;
}

/**
 * Where the owner's event stream opens next: `fallback` is used once if the
 * ledger refuses `cursor`; `resync` makes pending waits read their
 * operations again once the stream is subscribed.
 */
interface EventsPlan {
  readonly cursor: CanopyStreamCursor | null;
  readonly fallback: CanopyStreamCursor | null;
  readonly failures: number;
  readonly resync: boolean;
  /**
   * Set after a refused cursor: once subscribed, every subscriber reads the
   * owner's unfinished work as it is, for the events it may have missed.
   */
  readonly catchUp: boolean;
}

/** An empty or failed stream may be reopened this many times in a row. */
const EVENT_REOPENS_MAX = 3;

/** The refusal of an admission no running background service would take. */
function notRunningRefusal(): OperationLedgerError {
  return new OperationLedgerError(
    'WRITER_UNAVAILABLE',
    "The background service isn't running.",
    OWNER_CONNECTION_LATE,
  );
}

/**
 * `work`'s answer, or the ledger's unavailable error once `ms` pass without
 * it. The work itself is left to finish for later calls.
 */
function settleWithin<T>(
  work: Promise<T>,
  ms: number,
  timeout: () => Error = notRunningRefusal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeout()), ms);
    timer.unref?.();
  });
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether an owner session still answers (CAN-6986): one ledger read within
 * `within`, or the late refusal an admission would get. Any answer from the
 * daemon, a value or a typed error, is alive; only a session that can't be
 * had, a lost reply or silence is late. A cached session can outlive its
 * daemon, so anything that would trust it while health is degraded probes it
 * this way. Records nothing.
 */
export async function ownerSessionAnswering(
  transport: Promise<OperationLedgerTransport> | OperationLedgerTransport,
  within: number = REMOTE_OPERATION_ADMIT_WITHIN_MS,
): Promise<void> {
  const answered = (async (): Promise<void> => {
    const client = await transport;
    try {
      await client.query('core.operationLedger.get', {
        operationId: randomUUID(),
      });
    } catch (error) {
      if (!daemonAnswered(error)) throw error;
    }
  })();
  try {
    await settleWithin(answered, within);
  } catch (error) {
    if (isOwnerConnectionLate(error)) throw error;
    throw notRunningRefusal();
  }
}

/**
 * A failure as the ledger's writers take it: a decoded daemon failure may
 * carry the reference it was shown with, but the ledger gives each failure
 * its own and refuses one in the payload (CAN-8606).
 */
function forLedger<
  T extends { readonly status: string; readonly error?: CanopyErrorPayload },
>(value: T): T {
  if (value.error?.referenceId === undefined) return value;
  const error: CanopyErrorPayload = { ...value.error };
  delete error.referenceId;
  return { ...value, error };
}

export class RemoteOperationService implements OperationServicePort {
  private readonly domains = new Map<string, OperationDomain>();
  private readonly listeners = new Set<OperationEventListener>();
  private readonly recoveries = new Set<Promise<void>>();
  private readonly cancelDeliveries = new Map<string, Promise<unknown>>();
  private registration: Registration | null = null;
  private registrationGeneration = 0;
  private events: TrackedEventStream | null = null;
  /** The last event delivered to subscribers, kept across owner sessions. */
  private lastDelivered: CanopyStreamCursor | null = null;
  /**
   * Refuse calls while a lost stream has no usable registration.
   */
  private eventsLost: OperationLedgerError | null = null;
  private eventRecovery: EventRecoveryEpisode | null = null;
  private readonly waits = new Set<TerminalWait>();
  private closed = false;
  private quit: {
    readonly endsAt: number;
    checkpoint?: {
      delegationId?: string;
      parentOperationId?: string;
    };
  } | null = null;
  private readonly quitBound = new Set<QuitBoundCall>();
  private readonly ownerRun: string;
  /**
   * The ledger's run, as `ledgerId:claimId`, and the kinds whose awaiting
   * work this process asked its domains to recover in it.
   */
  private recovered: { run: string; kinds: Set<string> } | null = null;

  constructor(private readonly options: RemoteOperationServiceOptions) {
    this.ownerRun = options.ownerRun ?? randomUUID();
  }

  /**
   * Register a domain here, where its work runs. The owner's domains are
   * claimed at the ledger when the owner session starts; one registered
   * later joins that session's run.
   */
  registerDomain(domain: OperationDomain): void {
    if (domain.restartClass !== 'lost' && !domain.recover)
      throw new Error(
        `Operation domain ${domain.domain} is ${domain.restartClass} and needs recover().`,
      );
    for (const kind of domain.kinds) {
      const existing = this.domains.get(kind);
      if (existing)
        throw new Error(
          `Operation kind ${kind} is claimed by both ${existing.domain} and ${domain.domain}.`,
        );
    }
    for (const kind of domain.kinds) this.domains.set(kind, domain);
    const registration = this.registration;
    if (!registration) return;
    this.track(
      registration.done.then(async () => {
        // A newer session claimed every domain registered by then.
        if (this.registration !== registration) return;
        const { ledgerId, claimId } = await this.request(() =>
          registration.transport.instruction(
            'core.operationLedger.registerDomains',
            { ownerRun: this.ownerRun, domains: [claimOf(domain)] },
          ),
        );
        await this.recoverAwaiting(
          registration,
          domain.kinds,
          `${ledgerId}:${claimId}`,
        );
      }),
      'register',
    );
  }

  /**
   * Starts a quit (CAN-6986): from now on every call, including one already
   * waiting, ends within its bound. Only an admitted shutdown checkpoint
   * can settle after `budgetMs`, on the already registered connection.
   */
  beginShutdown(budgetMs = REMOTE_OPERATION_QUIT_BUDGET_MS): void {
    if (this.quit) return;
    this.quit = { endsAt: Date.now() + budgetMs };
    for (const call of this.quitBound) call.arm(this.quitWithin(call.clock));
    const end = setTimeout(() => {
      for (const call of [...this.quitBound]) call.cut();
    }, budgetMs);
    end.unref?.();
  }

  /** The owner session's ledger run started and its domains are claimed. */
  async ready(): Promise<void> {
    await this.connected();
  }

  /**
   * Whether an admission would get its session (CAN-6986), as the admission
   * would: refused at once while the background service doesn't run, made to
   * answer in time while that can't be told, and otherwise waited for. With
   * `live`, the session must also answer one ledger read in time: while the
   * service runs, the session is waited for up to a ceiling and only that
   * read is bounded. Sends no admission and records nothing, so a send can
   * check it before saving anything.
   */
  async admitting(options?: { readonly live?: boolean }): Promise<void> {
    const clock: QuitCallClock = {};
    if (!options?.live) {
      await this.session(this.admitWithin(), clock);
      return;
    }
    const liveness = await this.quitLiveness(clock);
    if (liveness === 'not-running') throw notRunningRefusal();
    if (liveness === 'running') {
      const { transport } = await settleWithin(
        this.unlessStopped(this.openSession(clock)),
        this.options.liveSessionCeilingMs ??
          REMOTE_OPERATION_LIVE_SESSION_CEILING_MS,
      );
      await this.quitProbe(transport, this.admitWithin(), clock);
      return;
    }
    await this.quitProbe(
      this.session(undefined, clock).then(({ transport }) => transport),
      this.admitWithin(),
      clock,
    );
  }

  /** The ledger's identity, as its event cursors name it. */
  async ledgerId(): Promise<string> {
    const { ledgerId } = await this.session();
    return ledgerId;
  }

  /**
   * Durable events from `cursor`, or from now when it is null, for one
   * subscriber that resumes at its own cursors. `end` receives the stream's
   * end; the returned function closes it.
   */
  async streamEvents(
    cursor: CanopyStreamCursor | null,
    deliver: (cursor: CanopyStreamCursor, event: OperationLedgerEvent) => void,
    end: (error: CanopyErrorPayload | null) => void,
  ): Promise<() => void> {
    const { transport } = await this.session();
    const stream = await this.request(() =>
      transport.openStream('core.operationLedger.events', { cursor }),
    );
    if (this.closed) {
      stream.close();
      throw closedError();
    }
    const unsubscribe = stream.onFrame((frame) => {
      if (frame.kind === 'item') deliver(frame.cursor, frame.item);
      else end(frame.error);
    });
    return (): void => {
      unsubscribe();
      stream.close();
    };
  }

  async whenReconciled(): Promise<void> {
    await this.connected();
    while (this.recoveries.size > 0)
      await Promise.allSettled(Array.from(this.recoveries));
  }

  subscribe(listener: OperationEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /**
   * A keyed admission carries a token of its own (CAN-8006). After a lost
   * reply, one receipt lookup with that token recovers it: a row this
   * attempt made is its acceptance, so exactly one caller runs the work; a
   * key another sender holds is in progress, or its recorded outcome. Any
   * other lookup, and every lost unkeyed admission, rejects as an unknown
   * outcome, so the caller decides. Nothing is sent again.
   */
  async admit(
    request: Parameters<OperationService['admit']>[0],
    options?: Parameters<OperationService['admit']>[1],
  ): ReturnType<OperationService['admit']> {
    if (!request.receipt)
      return (
        await this.instruct(
          'core.operationLedger.admit',
          { request },
          this.admitWithin(),
          options?.beforeCommit,
        )
      ).result;
    const receipt = { ...request.receipt, attemptToken: randomUUID() };
    try {
      return (
        await this.instruct(
          'core.operationLedger.admit',
          { request: { ...request, receipt } },
          this.admitWithin(),
          options?.beforeCommit,
        )
      ).result;
    } catch (error) {
      if (!(error instanceof OperationLedgerOutcomeUnknownError)) throw error;
      let lookup: Awaited<ReturnType<OperationService['lookupReceipt']>>;
      try {
        lookup = await settleWithin(
          this.lookupReceipt(request.kind, receipt),
          this.admitWithin(),
        );
      } catch {
        throw error;
      }
      if (lookup.status === 'in-progress') {
        if (!lookup.ownAttempt)
          return { status: 'in-progress', operation: lookup.operation };
        if (lookup.event)
          return {
            status: 'accepted',
            operation: lookup.operation,
            event: lookup.event,
          };
      }
      if (lookup.status === 'replay' || lookup.status === 'replay-expired')
        return lookup;
      throw error;
    }
  }

  /**
   * As the in-process admission, within the protocol's bounds: a batch
   * larger than one admission is sent in order, in bounded parts, and the
   * source's head is recorded only with the last part, so a failed part
   * leaves the head where it was and a retry answers the parts already
   * recorded as duplicates. A head beyond its bound is refused before
   * anything is sent.
   */
  async admitInitiatedRuns(
    batch: Parameters<OperationService['admitInitiatedRuns']>[0],
    options: Parameters<OperationService['admitInitiatedRuns']>[1] = {},
  ): ReturnType<OperationService['admitInitiatedRuns']> {
    if (
      batch.head &&
      batch.head.value.length > OPERATION_LEDGER_LIMITS.headValueMax
    )
      throw new OperationLedgerRefusedError(
        'invalid-state',
        "The source's state is longer than the ledger records.",
      );
    const runs = batch.runs.map((run) => ({
      request: run.request,
      ...(run.finishAs ? { finishAs: forLedger(run.finishAs) } : {}),
    }));
    const size = OPERATION_LEDGER_LIMITS.admissionRunsMax;
    const outcomes: Awaited<
      ReturnType<OperationService['admitInitiatedRuns']>
    > = [];
    for (let start = 0; start === 0 || start < runs.length; start += size) {
      const last = start + size >= runs.length;
      const part = await this.instruct(
        'core.operationLedger.admitInitiatedRuns',
        {
          ...(last && batch.head ? { head: batch.head } : {}),
          runs: runs.slice(start, start + size),
        },
        undefined,
        // The owner's ledger is in another process: the last in-process
        // check runs once the connection is ready, right before each part
        // is sent.
        options.beforeCommit,
      );
      outcomes.push(...part.outcomes);
    }
    return outcomes;
  }

  admitFinished(
    request: Parameters<OperationService['admitFinished']>[0],
    terminal: Parameters<OperationService['admitFinished']>[1],
  ): ReturnType<OperationService['admitFinished']> {
    return this.instruct('core.operationLedger.admitFinished', {
      request,
      terminal: forLedger(terminal),
    });
  }

  async finishCancelled(
    operationId: string,
    intent?: Parameters<OperationService['finishCancelled']>[1],
  ): Promise<void> {
    await this.instruct('core.operationLedger.finishCancelled', {
      operationId,
      ...(intent ? { intent } : {}),
    });
  }

  async placeInProcessWorker(
    target: Parameters<OperationService['placeInProcessWorker']>[0],
    terms: Parameters<OperationService['placeInProcessWorker']>[1],
  ): ReturnType<OperationService['placeInProcessWorker']> {
    return (
      await this.instruct('core.operationLedger.placeInProcessWorker', {
        target,
        terms,
      })
    ).lease;
  }

  async acceptDispatch(
    request: Parameters<OperationService['acceptDispatch']>[0],
    dispatch: Parameters<OperationService['acceptDispatch']>[1],
  ): ReturnType<OperationService['acceptDispatch']> {
    const accepted = await this.instruct(
      'core.operationLedger.acceptDispatch',
      {
        request,
        dispatch,
      },
    );
    if (
      this.quit &&
      request.kind === 'worker.pipeline.recovery.checkpoint' &&
      accepted.result.status === 'accepted'
    ) {
      this.quit.checkpoint ??= {
        delegationId: accepted.delegation.delegationId,
        parentOperationId: request.parentOperationId,
      };
    }
    return accepted;
  }

  markDispatched(
    delegationId: string,
  ): ReturnType<OperationService['markDispatched']> {
    return this.instruct('core.operationLedger.markDispatched', {
      delegationId,
    });
  }

  async markDelegation(
    delegationId: string,
    state: 'reconciling' | 'unreachable',
  ): Promise<DelegationRecord> {
    return (
      await this.instruct('core.operationLedger.markDelegation', {
        delegationId,
        state,
      })
    ).delegation;
  }

  settleDispatch(
    delegationId: string,
    settlement: Parameters<OperationService['settleDispatch']>[1],
  ): ReturnType<OperationService['settleDispatch']> {
    return this.settleInstruction(
      'core.operationLedger.settleDispatch',
      { delegationId, settlement: forLedger(settlement) },
      'delegationId',
      delegationId,
    );
  }

  async get(operationId: string): Promise<OperationRecord | null> {
    return (await this.read('core.operationLedger.get', { operationId }))
      .operation;
  }

  async lookupReceipt(
    kind: string,
    receipt: Parameters<OperationService['lookupReceipt']>[1],
  ): ReturnType<OperationService['lookupReceipt']> {
    const { lookup } = await this.read('core.operationLedger.lookupReceipt', {
      kind,
      receipt,
    });
    switch (lookup.status) {
      case 'none':
      case 'key-reused':
        return { status: lookup.status };
      case 'in-progress':
        return {
          status: 'in-progress',
          operation: lookup.operation,
          ownAttempt: lookup.ownAttempt ?? false,
          ...(lookup.event ? { event: lookup.event } : {}),
        };
      default:
        return { status: lookup.status, operation: lookup.operation };
    }
  }

  async statusBeforeRestart(
    operationId: string,
  ): ReturnType<OperationService['statusBeforeRestart']> {
    return (
      await this.read('core.operationLedger.statusBeforeRestart', {
        operationId,
      })
    ).status;
  }

  async sourceHead(source: string, subject: string): Promise<string | null> {
    return (
      await this.read('core.operationLedger.sourceHead', { source, subject })
    ).value;
  }

  async getDelegation(delegationId: string): Promise<DelegationRecord | null> {
    return (
      await this.read('core.operationLedger.getDelegation', { delegationId })
    ).delegation;
  }

  /** A parent's dispatches, oldest first, read page by page. */
  async listDelegations(
    parentOperationId: string,
  ): Promise<DelegationRecord[]> {
    const delegations: DelegationRecord[] = [];
    let after: string | null = null;
    do {
      const page: CanopySchemaOutput<
        Queries['core.operationLedger.listDelegations']['result']
      > = await this.read('core.operationLedger.listDelegations', {
        parentOperationId,
        limit: OPERATION_LEDGER_LIMITS.delegationsPageMax,
        ...(after === null ? {} : { after }),
      });
      delegations.push(...page.delegations);
      after = page.next;
    } while (after !== null);
    return delegations;
  }

  list(
    query: Parameters<OperationService['list']>[0],
  ): ReturnType<OperationService['list']> {
    return this.read('core.operationLedger.list', {
      ...(query.scope ? { scope: query.scope } : {}),
      ...(query.statuses ? { statuses: [...query.statuses] } : {}),
      ...(query.kinds ? { kinds: [...query.kinds] } : {}),
      ...(query.parentOperationId !== undefined
        ? { parentOperationId: query.parentOperationId }
        : {}),
      limit: query.limit,
      ...(query.after ? { after: query.after } : {}),
    });
  }

  async transition(
    operationId: string,
    status: OperationNonTerminalStatus,
  ): Promise<OperationRecord> {
    return (
      await this.instruct('core.operationLedger.transition', {
        operationId,
        status,
      })
    ).operation;
  }

  async reportProgress(
    operationId: string,
    progress: number,
  ): Promise<OperationRecord> {
    return (
      await this.instruct('core.operationLedger.reportProgress', {
        operationId,
        progress,
      })
    ).operation;
  }

  async finish(
    operationId: string,
    terminal: Parameters<OperationService['finish']>[1],
  ): Promise<OperationRecord> {
    const send = async (): Promise<OperationRecord> =>
      (
        await this.instruct('core.operationLedger.finish', {
          operationId,
          terminal: forLedger(terminal),
        })
      ).operation;
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof OperationLedgerOutcomeUnknownError)) throw error;
      return this.settleUnknownFinish(operationId, terminal, send, error);
    }
  }

  /**
   * As the in-process `finishOrRecord`: the ledger's process retries the
   * write and records a second failure. A call that cannot reach it goes
   * to `onError` here; a refusal resolves null. Never rejects.
   */
  finishOrRecord(
    operationId: string,
    terminal: Parameters<OperationService['finish']>[1],
  ): Promise<OperationRecord | null> {
    return this.orRecord('finish', async () => {
      const send = async (): Promise<OperationRecord | null> =>
        (
          await this.settleInstruction(
            'core.operationLedger.finishOrRecord',
            { operationId, terminal: forLedger(terminal) },
            'parentOperationId',
            operationId,
          )
        ).operation;
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof OperationLedgerOutcomeUnknownError)) throw error;
        return this.settleUnknownFinish(operationId, terminal, send, error);
      }
    });
  }

  /** As {@link finishOrRecord}, for `transitionOrRecord`. */
  transitionOrRecord(
    operationId: string,
    status: OperationNonTerminalStatus,
  ): Promise<OperationRecord | null> {
    return this.orRecord('transition', async () => {
      const { operation } = await this.instruct(
        'core.operationLedger.transitionOrRecord',
        { operationId, status },
      );
      return operation;
    });
  }

  /**
   * Cancel unfinished work, as the in-process service does: the ledger
   * records the intent first, then the owning domain here applies its
   * rules; a refusal withdraws the intent. Unfinished children are
   * cancelled through their own domains.
   */
  async cancel(
    operationId: string,
    request: OperationCancelRequest & { expectedRevision?: number },
  ): Promise<{ operation: OperationRecord; outcome: OperationCancelOutcome }> {
    const current = await this.get(operationId);
    if (!current)
      throw new OperationLedgerRefusedError(
        'not-found',
        'This operation does not exist.',
        { operationId },
      );
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== current.revision
    )
      throw new OperationLedgerRefusedError(
        'revision-conflict',
        'This operation changed since it was read.',
        { operationId, currentRevision: current.revision },
      );
    if (isTerminalOperationStatus(current.status))
      return { operation: current, outcome: 'already-terminal' };
    const domain = this.domains.get(current.kind);
    const ledgerDomain = this.options.ledgerDomainCancel;
    if (!domain && ledgerDomain?.kinds.includes(current.kind))
      return this.serializeCancel(
        operationId,
        async (): Promise<{
          operation: OperationRecord;
          outcome: OperationCancelOutcome;
        }> => {
          const intent = await this.instruct(
            'core.operationLedger.cancelIntent',
            {
              operationId,
              reason: request.reason,
              requestedBy: request.requestedBy,
              ...(request.expectedRevision !== undefined
                ? { expectedRevision: request.expectedRevision }
                : {}),
            },
          );
          if (intent.outcome === 'already-terminal')
            return { operation: intent.operation, outcome: 'already-terminal' };
          return ledgerDomain.deliver(operationId, { reason: request.reason });
        },
      );
    if (!domain)
      throw new OperationLedgerRefusedError(
        'invalid-state',
        'Nothing running here can cancel this operation.',
        { operationId, kind: current.kind },
      );
    const delivered = await this.serializeCancel(operationId, async () => {
      const intent = await this.instruct('core.operationLedger.cancelIntent', {
        operationId,
        reason: request.reason,
        requestedBy: request.requestedBy,
        ...(request.expectedRevision !== undefined
          ? { expectedRevision: request.expectedRevision }
          : {}),
      });
      if (intent.outcome === 'already-terminal') return null;
      return this.cancelThroughDomain(intent.operation, domain, request);
    });
    if (delivered === null)
      return {
        operation: (await this.get(operationId)) ?? current,
        outcome: 'already-terminal',
      };
    await this.cancelChildren(operationId, {
      reason: request.reason,
      requestedBy: request.requestedBy,
    });
    const operation = (await this.get(operationId)) ?? current;
    return {
      operation,
      outcome:
        isTerminalOperationStatus(operation.status) &&
        operation.status !== 'cancelled'
          ? 'already-terminal'
          : delivered,
    };
  }

  /**
   * Records a public cancel's requester before the ledger's process admits
   * it (CAN-9907), for a kind this process's path cancels: a domain here or
   * a {@link RemoteOperationServiceOptions.ledgerDomainCancel} kind. The
   * ledger keeps the first recorded intent, so the requester stays what it
   * was when this process admitted the cancel, whoever delivers it. Resolves
   * null, writing nothing, for missing, finished or other kinds' work, a
   * stale `expectedRevision`, or a refused write: the ledger's process
   * answers those as it answers any cancel. `fresh` says this call wrote
   * the intent (none was recorded before); `owner` says a domain here runs
   * the kind, so the ledger's process asks this process to stop it.
   */
  async recordCancelRequest(
    operationId: string,
    request: OperationCancelRequest & { expectedRevision?: number },
  ): Promise<{
    operation: OperationRecord;
    outcome: 'recorded';
    fresh: boolean;
    owner: boolean;
  } | null> {
    const current = await this.get(operationId);
    if (
      !current ||
      isTerminalOperationStatus(current.status) ||
      (request.expectedRevision !== undefined &&
        request.expectedRevision !== current.revision) ||
      !(
        this.domains.has(current.kind) ||
        this.options.ledgerDomainCancel?.kinds.includes(current.kind)
      )
    )
      return null;
    let intent: CanopySchemaOutput<
      Instructions['core.operationLedger.cancelIntent']['result']
    >;
    try {
      intent = await this.instruct('core.operationLedger.cancelIntent', {
        operationId,
        reason: request.reason,
        requestedBy: request.requestedBy,
        ...(request.expectedRevision !== undefined
          ? { expectedRevision: request.expectedRevision }
          : {}),
      });
    } catch (error) {
      if (error instanceof OperationLedgerRefusedError) return null;
      throw error;
    }
    return intent.outcome === 'recorded'
      ? {
          operation: intent.operation,
          outcome: 'recorded',
          // Whether this call wrote it, as the ledger answers atomically; a
          // concurrent caller's kept intent is never this call's.
          fresh: intent.created === true,
          owner: this.domains.has(current.kind),
        }
      : null;
  }

  /**
   * Withdraws an intent {@link recordCancelRequest} wrote for a cancel the
   * ledger's process then refused before any domain heard it (CAN-9907), so
   * a cancel the caller saw refused never takes effect at the next restart.
   */
  async withdrawCancelRequest(operationId: string): Promise<void> {
    await this.instruct('core.operationLedger.withdrawCancelIntent', {
      operationId,
    });
  }

  /**
   * Applies a cancel the ledger's process delivered for work a domain here
   * runs (CAN-9907, `owner.operation.cancel`). That process admitted it and
   * recorded the intent and records the outcome, so this writes nothing:
   * the domain's rules answer, and a kind no domain here runs, or work of
   * another kind or missing, is `unknown`. A domain's unexpected failure
   * rejects, which the ledger's process takes as no answer.
   */
  async answerOwnerCancel(request: {
    readonly operationId: string;
    readonly kind: string;
    readonly reason: string;
    readonly requestedBy: string;
  }): Promise<OperationOwnerCancelAnswer> {
    const domain = this.domains.get(request.kind);
    if (!domain) return { outcome: 'unknown' };
    return this.serializeCancel(
      request.operationId,
      async (): Promise<OperationOwnerCancelAnswer> => {
        const operation = await this.get(request.operationId);
        if (!operation || operation.kind !== request.kind)
          return { outcome: 'unknown' };
        // Finished while the request crossed: nothing to stop.
        if (isTerminalOperationStatus(operation.status))
          return { outcome: 'requested' };
        try {
          return {
            outcome: await domain.cancel(operation, {
              reason: request.reason,
              requestedBy: request.requestedBy,
            }),
          };
        } catch (error) {
          if (error instanceof OperationCancelRefusedError)
            return {
              outcome: 'refused',
              message: error.message.slice(0, 1_024),
            };
          throw error;
        }
      },
    );
  }

  /**
   * Resolves with the operation once it finishes. The signal only stops the
   * wait: an aborted wait leaves the operation as it is.
   */
  async waitForTerminal(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<OperationRecord> {
    await this.connected();
    return new Promise<OperationRecord>((resolve, reject) => {
      let settled = false;
      const finish = (operation: OperationRecord): void => {
        if (settled) return;
        settled = true;
        stop();
        resolve(operation);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        stop();
        reject(error);
      };
      const onAbort = (): void => {
        fail(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('The wait was aborted.'),
        );
      };
      const settle = (operation: OperationRecord | null): void => {
        if (!operation)
          fail(
            new OperationLedgerRefusedError(
              'not-found',
              'This operation does not exist.',
              { operationId },
            ),
          );
        else if (isTerminalOperationStatus(operation.status)) finish(operation);
      };
      const wait: TerminalWait = { operationId, settle, fail };
      this.waits.add(wait);
      const unsubscribe = this.subscribe((event) => {
        if (
          event.operation.operationId === operationId &&
          isTerminalOperationStatus(event.operation.status)
        )
          finish(event.operation);
      });
      const stop = (): void => {
        this.waits.delete(wait);
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      // Read after subscribing, so a change between the two is not missed.
      this.get(operationId).then(settle, (error: unknown) => {
        fail(
          error instanceof Error
            ? error
            : new Error('The operation could not be read.'),
        );
      });
    });
  }

  /** Stop using the ledger. Its work stays recorded where it is held. */
  close(): void {
    this.closed = true;
    this.listeners.clear();
    const episode = this.eventRecovery;
    this.eventRecovery = null;
    if (episode) {
      clearTimeout(episode.retry);
      clearTimeout(episode.stability);
      episode.attempt?.abort();
      episode.controller.abort();
    }
    if (this.registration) this.dropRegistration(this.registration);
  }

  /**
   * The owner connection's client, with this session's domains claimed. A
   * new client is a new owner session: its domains are claimed again and
   * the ledger starts a new run.
   */
  private async connected(
    within?: number,
    clock?: QuitCallClock,
  ): Promise<OperationLedgerTransport> {
    return (await this.session(within, clock)).transport;
  }

  private admitWithin(): number {
    return this.options.admitWithinMs ?? REMOTE_OPERATION_ADMIT_WITHIN_MS;
  }

  /**
   * With `within`, an admission's session (CAN-6986): refused at once while
   * the background service doesn't run, before anything is sent; made to
   * answer within `within` while that can't be told; and otherwise waited
   * for as any call, never cut at `within`, refused only if the service is
   * seen to stop meanwhile.
   */
  private async session(
    within?: number,
    clock?: QuitCallClock,
  ): Promise<SessionRun & { transport: OperationLedgerTransport }> {
    if (within === undefined) return this.openSession(clock);
    const liveness = await this.quitLiveness(clock);
    if (liveness === 'not-running') throw notRunningRefusal();
    const opening = this.openSession(clock);
    if (liveness === 'running') return this.unlessStopped(opening);
    await this.quitProbe(
      opening.then(({ transport }) => transport),
      within,
      clock,
    );
    return opening;
  }

  /**
   * The owner-session probe before an admission, which a quit bounds
   * (CAN-6986): once the quit's budget is spent it sends nothing.
   */
  private quitProbe(
    transport: Promise<OperationLedgerTransport> | OperationLedgerTransport,
    within: number,
    clock?: QuitCallClock,
  ): Promise<void> {
    if (this.quitSpent()) {
      void Promise.resolve(transport).catch(() => undefined);
      return Promise.reject(quittingError());
    }
    return this.quitBounded(
      ownerSessionAnswering(transport, within),
      quittingError,
      clock,
    );
  }

  /** The liveness read before an admission, which a quit bounds (CAN-6986). */
  private quitLiveness(clock?: QuitCallClock): Promise<OwnerLiveness> {
    if (this.quitSpent()) return Promise.reject(quittingError());
    return this.quitBounded(this.liveness(), quittingError, clock);
  }

  private async liveness(): Promise<OwnerLiveness> {
    const { liveness } = this.options;
    if (!liveness) return 'running';
    try {
      return await liveness.read();
    } catch {
      return 'unconfirmed';
    }
  }

  /** `work`'s answer, or the refusal once the service is seen not running. */
  private unlessStopped<T>(work: Promise<T>): Promise<T> {
    const onChange = this.options.liveness?.onChange?.bind(
      this.options.liveness,
    );
    if (!onChange) return work;
    let stop = (): void => undefined;
    const stopped = new Promise<never>((_, reject) => {
      stop = onChange(() => {
        void this.liveness().then((now) => {
          if (now === 'not-running') reject(notRunningRefusal());
        });
      });
    });
    stopped.catch(() => undefined);
    work.catch(() => undefined);
    return Promise.race([work, stopped]).finally(() => stop());
  }

  /** The session's opening, which a quit bounds (CAN-6986). */
  private openSession(
    clock?: QuitCallClock,
  ): Promise<SessionRun & { transport: OperationLedgerTransport }> {
    // Once a quit's budget is spent, no new connection or registration starts.
    if (this.quitSpent()) return Promise.reject(quittingError());
    return this.quitBounded(this.connectSession(), quittingError, clock);
  }

  private async connectSession(): Promise<
    SessionRun & { transport: OperationLedgerTransport }
  > {
    if (this.closed) throw closedError();
    const observed = this.registration;
    const generation = this.registrationGeneration;
    const episode = this.eventRecovery;
    let transport: OperationLedgerTransport;
    try {
      const lookup = this.options.transport();
      transport = await (episode
        ? this.withEventDeadline(
            lookup,
            episode.controller.signal,
            this.eventsLost && !observed ? 0 : undefined,
          )
        : lookup);
    } catch (error) {
      if (this.closed) throw closedError();
      if (this.registration && this.registration !== observed)
        return this.awaitRegistration(this.registration);
      throw this.eventsLost ?? fromRemote(error);
    }
    if (this.closed) throw closedError();
    if (this.quitSpent()) throw quittingError();
    const current = this.registration;
    if (current && (current.transport === transport || current !== observed))
      return this.awaitRegistration(current);
    if (generation !== this.registrationGeneration)
      throw this.eventsLost ?? changedSessionError();
    if (this.eventsLost && transport === this.eventRecovery?.stale)
      throw this.eventsLost;
    return this.awaitRegistration(this.beginRegistration(transport));
  }

  private async awaitRegistration(
    registration: Registration,
  ): Promise<SessionRun & { transport: OperationLedgerTransport }> {
    try {
      const run = await registration.done;
      if (this.closed) throw closedError();
      if (this.registration !== registration) throw changedSessionError();
      if (this.eventsLost) throw this.eventsLost;
      return { transport: registration.transport, ...run };
    } catch (error) {
      if (this.closed) throw closedError();
      if (this.registration && this.registration !== registration)
        return this.awaitRegistration(this.registration);
      throw this.eventsLost ?? error;
    }
  }

  private beginRegistration(transport: OperationLedgerTransport): Registration {
    if (this.registration) this.dropRegistration(this.registration);
    const episode = this.eventRecovery;
    if (episode) {
      clearTimeout(episode.retry);
      episode.retry = undefined;
      episode.stale = transport;
    }
    const controller = new AbortController();
    const done = Promise.resolve().then(async (): Promise<SessionRun> => {
      const work = this.register(registration);
      const run = await (episode
        ? this.withEventDeadline(work, controller.signal)
        : work);
      if (this.registration === registration && episode && !this.events?.ready)
        throw episode.error;
      return run;
    });
    const registration: Registration = {
      transport,
      controller,
      episode,
      done,
      registered: false,
    };
    this.registration = registration;
    this.registrationGeneration += 1;
    episode?.attempt?.abort();
    void done.then(
      () => {
        if (this.registration !== registration) return;
        registration.registered = true;
        if (episode && this.events)
          this.acceptRecoveryStream(registration, this.events);
      },
      (error: unknown) => {
        if (this.registration !== registration) return;
        if (episode) this.failEventRecovery(registration, episode, error);
        else this.dropRegistration(registration);
      },
    );
    return registration;
  }

  private dropRegistration(registration: Registration): void {
    this.registration = null;
    clearTimeout(registration.episode?.stability);
    if (registration.episode) registration.episode.stability = undefined;
    registration.controller.abort();
    this.stopEvents();
  }

  private async register(registration: Registration): Promise<SessionRun> {
    if (this.closed) throw closedError();
    const { transport, episode } = registration;
    if (this.registration !== registration) throw closedError();
    const domains = Array.from(new Set(this.domains.values()), claimOf);
    const { ledgerId, eventsHead, runEpoch, claimId } = await this.request(() =>
      transport.instruction('core.operationLedger.registerDomains', {
        ownerRun: this.ownerRun,
        domains,
      }),
    );
    if (this.closed) throw closedError();
    const run = { ledgerId, runEpoch };
    // A newer session claimed the domains while this one registered.
    if (this.registration !== registration) return run;
    // The events resume from the last one delivered, when it is this
    // ledger's, and otherwise from the head read before the registration
    // changed anything, so its reconciliation reaches subscribers. Waits
    // read their operations again once the stream listens: a session may
    // reach another ledger, where a waited operation does not exist.
    const head = { daemonEpoch: ledgerId, sequence: eventsHead };
    const last = this.lastDelivered;
    await this.openEvents(registration, {
      cursor: last?.daemonEpoch === ledgerId ? last : head,
      fallback: head,
      failures: 0,
      resync: true,
      catchUp: episode?.catchUp ?? false,
    });
    if (this.registration !== registration) return run;
    // Kinds already recovered in the ledger's run are not asked again; one
    // whose recovery an earlier session did not reach is asked now.
    await this.recoverAwaiting(
      registration,
      domains.flatMap(({ kinds }) => kinds),
      `${ledgerId}:${claimId}`,
    );
    return run;
  }

  /**
   * Durable events from the ledger, delivered to subscribers in order and
   * once each. An ended stream reopens from the last delivered event while
   * its session is current. A cursor the ledger no longer holds falls back
   * once to `fallback`, then to the current position, and pending waits
   * read their operations again only after the replacement stream is
   * subscribed, so a change is either in that read or arrives as an event;
   * a wait settles once either way. A stream that ends or fails to open
   * without delivering anything is reopened at most EVENT_REOPENS_MAX
   * times in a row; then the ledger answers unavailable.
   */
  private async openEvents(
    registration: Registration,
    plan: EventsPlan,
  ): Promise<void> {
    const { transport, controller, episode } = registration;
    let stream: TrackedEventStream;
    try {
      const opening = transport.openStream('core.operationLedger.events', {
        cursor: plan.cursor,
      });
      try {
        const handle = await this.withEventDeadline(opening, controller.signal);
        stream = {
          handle,
          subscribedAt: performance.now(),
          delivered: false,
          ready: false,
        };
      } catch (error) {
        void opening.then(
          (handle) => handle.close(),
          () => undefined,
        );
        throw error;
      }
    } catch (error) {
      if (this.registration !== registration) return;
      this.reportEventsError(fromRemote(error));
      const stale =
        typeof error === 'object' &&
        error !== null &&
        'payload' in error &&
        CanopyErrorPayloadSchema.safeParse(error.payload).data?.code ===
          OPERATION_LEDGER_ERROR_CODES.snapshotRequired;
      await this.reopenEvents(registration, plan, {
        delivered: false,
        stale,
      });
      return;
    }
    if (this.registration !== registration) {
      stream.handle.close();
      return;
    }
    this.events = stream;
    let bufferedEnd: EventStreamEnd | undefined;
    let subscribing = true;
    stream.detach = stream.handle.onFrame((frame) => {
      if (
        this.events !== stream ||
        this.registration !== registration ||
        bufferedEnd
      )
        return;
      if (frame.kind === 'item') {
        stream.delivered = true;
        this.deliver(frame.cursor, frame.item);
        this.acceptRecoveryStream(registration, stream);
        return;
      }
      if (subscribing) bufferedEnd = frame;
      else
        this.track(
          this.eventStreamEnded(registration, stream, plan, frame),
          'events',
        );
    });
    subscribing = false;
    if (this.events !== stream || this.registration !== registration) {
      stream.detach();
      return;
    }
    if (bufferedEnd) {
      await this.eventStreamEnded(registration, stream, plan, bufferedEnd);
      return;
    }
    if (plan.catchUp) {
      const catchUp = this.catchUp(registration, stream);
      if (episode && this.eventRecovery === episode) {
        await this.withEventDeadline(catchUp, controller.signal);
        if (this.events !== stream || this.registration !== registration)
          return;
        episode.catchUp = false;
      } else this.track(catchUp, 'events');
    }
    stream.ready = true;
    if (plan.resync && (!episode || this.eventRecovery !== episode))
      this.resyncWaits();
    this.acceptRecoveryStream(registration, stream);
  }

  private async eventStreamEnded(
    registration: Registration,
    stream: TrackedEventStream,
    plan: EventsPlan,
    frame: EventStreamEnd,
  ): Promise<void> {
    this.events = null;
    stream.detach?.();
    if (frame.error)
      this.reportEventsError(
        new OperationLedgerError('STORAGE_UNAVAILABLE', frame.error.message),
      );
    const stale =
      frame.error?.code === OPERATION_LEDGER_ERROR_CODES.snapshotRequired;
    const next = stream.ready
      ? { ...plan, resync: false, catchUp: false }
      : plan;
    try {
      await this.reopenEvents(registration, next, {
        delivered: stream.delivered,
        stale,
      });
    } catch (error) {
      const episode = registration.episode;
      if (
        this.registration === registration &&
        episode &&
        this.eventRecovery === episode
      )
        this.failEventRecovery(registration, episode, error);
      else throw error;
    }
  }

  /**
   * After a refused cursor, events between it and the replacement stream
   * may be missed. Every subscriber reads the owner's unfinished work, in
   * accept order, as a `reconciled` event of its state at the head read
   * before each page. These move no cursor, and a subscriber reading them
   * again changes nothing. Work that finished in the gap is not read again.
   */
  private async catchUp(
    registration: Registration,
    stream: TrackedEventStream,
  ): Promise<void> {
    const { transport } = registration;
    const kinds = Array.from(this.domains.keys());
    if (kinds.length === 0) return;
    let after: number | undefined;
    do {
      const query = {
        kinds,
        limit: LIST_PAGE,
        ...(after === undefined ? {} : { after }),
      };
      const page = await this.request(() =>
        transport.query('core.operationLedger.listUnfinished', query),
      );
      if (this.registration !== registration || this.events !== stream) return;
      for (const operation of page.items)
        this.publish({
          sequence: page.eventsHead,
          event: 'reconciled',
          previousStatus: operation.status,
          occurredAt: operation.updatedAt,
          operation,
        });
      after = page.next ?? undefined;
    } while (after !== undefined);
  }

  private async reopenEvents(
    registration: Registration,
    plan: EventsPlan,
    ended: { delivered: boolean; stale: boolean },
  ): Promise<void> {
    if (this.registration !== registration) return;
    const failures = ended.delivered ? 0 : plan.failures + 1;
    const episode = registration.episode;
    if (episode && this.eventRecovery === episode) {
      clearTimeout(episode.stability);
      episode.stability = undefined;
      this.eventsLost = episode.error;
      if (ended.stale) episode.catchUp = true;
      if (
        !ended.stale ||
        (plan.cursor === null && plan.fallback === null) ||
        failures > EVENT_REOPENS_MAX
      ) {
        this.failEventRecovery(
          registration,
          episode,
          new Error('The recovery stream did not stay subscribed.'),
        );
        return;
      }
    }
    if (failures > EVENT_REOPENS_MAX) {
      this.loseEvents(registration, plan.catchUp || ended.stale);
      return;
    }
    if (ended.stale) {
      // Events after the refused cursor may be missed: waits read again,
      // and subscribers catch up, once the replacement stream is subscribed.
      this.lastDelivered = null;
      await this.openEvents(registration, {
        cursor: plan.fallback,
        fallback: null,
        failures,
        resync: true,
        catchUp: true,
      });
      return;
    }
    await this.openEvents(registration, {
      cursor: this.lastDelivered ?? plan.cursor,
      fallback: plan.fallback,
      failures,
      resync: plan.resync,
      catchUp: plan.catchUp,
    });
  }

  /** Publish an event once: a resumed stream may repeat delivered ones. */
  private deliver(
    cursor: CanopyStreamCursor,
    event: OperationLedgerEvent,
  ): void {
    const last = this.lastDelivered;
    if (
      last &&
      last.daemonEpoch === cursor.daemonEpoch &&
      cursor.sequence <= last.sequence
    )
      return;
    this.lastDelivered = cursor;
    this.publish(event);
  }

  /** Read each waited operation again, after events may have been missed. */
  private resyncWaits(): void {
    for (const wait of Array.from(this.waits))
      this.get(wait.operationId).then(
        (operation) => {
          wait.settle(operation);
        },
        () => undefined,
      );
  }

  /** The events can't be resumed: the ledger answers unavailable. */
  private loseEvents(registration: Registration, catchUp: boolean): void {
    const lost = new OperationLedgerError(
      'STORAGE_UNAVAILABLE',
      "The operation ledger's events could not be resumed; operations can't be tracked until the owner connection is made again.",
    );
    const episode: EventRecoveryEpisode = {
      error: lost,
      controller: new AbortController(),
      stale: registration.transport,
      attempts: 0,
      catchUp,
    };
    this.eventRecovery = episode;
    this.refuseTracking(lost);
    this.dropRegistration(registration);
    this.reportEventsError(lost);
    if (this.eventRecovery === episode) this.notifyTracking('lost');
    this.scheduleEventRecovery(episode);
  }

  private refuseTracking(error: OperationLedgerError): void {
    this.eventsLost = error;
    for (const wait of Array.from(this.waits)) wait.fail(error);
  }

  private failEventRecovery(
    registration: Registration,
    episode: EventRecoveryEpisode,
    error: unknown,
  ): void {
    this.refuseTracking(episode.error);
    this.dropRegistration(registration);
    this.reportEventsError(error, 'event recovery');
    this.scheduleEventRecovery(episode);
  }

  private scheduleEventRecovery(episode: EventRecoveryEpisode): void {
    if (this.quit) return;
    if (
      this.eventRecovery !== episode ||
      episode.retry ||
      episode.attempt ||
      this.registration
    )
      return;
    const config = this.options.eventRecovery;
    const initial = config?.initialDelayMs ?? 1_000;
    const max = Math.min(config?.maxDelayMs ?? 60_000, 60_000);
    const jitter = config?.jitter ?? 0.2;
    const delay = Math.min(
      max,
      initial *
        2 ** Math.min(episode.attempts, 16) *
        (1 + jitter * (2 * Math.random() - 1)),
    );
    episode.retry = setTimeout(() => {
      episode.retry = undefined;
      void this.attemptEventRecovery(episode);
    }, delay);
    episode.retry.unref?.();
    this.eventRecoveryDiagnostic(
      `Operation tracking retry in ${Math.round(delay)} ms`,
    );
  }

  private async attemptEventRecovery(
    episode: EventRecoveryEpisode,
  ): Promise<void> {
    if (this.quit) return;
    if (this.eventRecovery !== episode || this.registration || episode.attempt)
      return;
    const attempt = new AbortController();
    episode.attempt = attempt;
    episode.attempts = Math.min(episode.attempts + 1, Number.MAX_SAFE_INTEGER);
    const { signal } = attempt;
    const generation = this.registrationGeneration;
    const isCurrentAttempt = (): boolean =>
      this.eventRecovery === episode &&
      !this.registration &&
      this.registrationGeneration === generation;
    try {
      let transport = await this.withEventDeadline(
        this.options.transport(),
        signal,
      );
      if (!isCurrentAttempt()) return;
      const replace = this.options.replaceConnection;
      const escalate =
        replace &&
        transport === episode.stale &&
        episode.attempts >
          (this.options.eventRecovery?.sameConnectionAttempts ?? 2);
      this.eventRecoveryDiagnostic(
        `Operation tracking recovery attempt ${episode.attempts} (${escalate ? 'replace connection' : 'register on available connection'})`,
      );
      if (!isCurrentAttempt()) return;
      if (replace && escalate) {
        await this.withEventDeadline(replace(transport, signal), signal);
        if (!isCurrentAttempt()) return;
        transport = await this.withEventDeadline(
          this.options.transport(),
          signal,
        );
        if (!isCurrentAttempt()) return;
      }
      this.beginRegistration(transport);
    } catch (error) {
      if (isCurrentAttempt())
        this.reportEventsError(error, 'event recovery attempt');
    } finally {
      attempt.abort();
      episode.attempt = undefined;
      this.scheduleEventRecovery(episode);
    }
  }

  private acceptRecoveryStream(
    registration: Registration,
    stream: TrackedEventStream,
  ): void {
    const episode = registration.episode;
    if (
      !episode ||
      this.eventRecovery !== episode ||
      this.registration !== registration ||
      this.events !== stream ||
      !registration.registered ||
      !stream.ready
    )
      return;
    if (this.eventsLost) {
      this.eventsLost = null;
      this.resyncWaits();
    }
    const remaining =
      (this.options.eventRecovery?.stabilityMs ?? 10_000) -
      (performance.now() - stream.subscribedAt);
    if (stream.delivered || remaining <= 0)
      this.restoreEvents(episode, registration, stream);
    else if (!episode.stability) {
      episode.stability = setTimeout(
        () => this.restoreEvents(episode, registration, stream),
        remaining,
      );
      episode.stability.unref?.();
    }
  }

  private restoreEvents(
    episode: EventRecoveryEpisode,
    registration: Registration,
    stream: TrackedEventStream,
  ): void {
    if (
      this.eventRecovery !== episode ||
      this.registration !== registration ||
      this.events !== stream
    )
      return;
    this.eventRecovery = null;
    clearTimeout(episode.stability);
    this.eventRecoveryDiagnostic('Operation tracking restored');
    if (!this.closed) this.notifyTracking('restored');
  }

  private async withEventDeadline<T>(
    work: Promise<T>,
    signal: AbortSignal,
    timeoutMs = this.options.eventRecovery?.timeoutMs ??
      REMOTE_OPERATION_LIVE_SESSION_CEILING_MS,
  ): Promise<T> {
    let dispose = (): void => undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(closedError());
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        () =>
          reject(
            new OperationLedgerError(
              'STORAGE_UNAVAILABLE',
              'Operation tracking recovery timed out.',
            ),
          ),
        timeoutMs,
      );
      timer.unref?.();
      dispose = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      dispose();
    }
  }

  private reportEventsError(error: unknown, context = 'events'): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      return;
    }
  }

  private eventRecoveryDiagnostic(message: string): void {
    try {
      this.options.onEventRecoveryDiagnostic?.(message);
    } catch {
      return;
    }
  }

  private notifyTracking(state: 'lost' | 'restored'): void {
    try {
      this.options.onEventsTracking?.(state);
    } catch (error) {
      this.reportEventsError(error, 'event recovery observer');
    }
  }

  /** Whether `transport` is still this open service's owner session. */
  private isCurrent(transport: OperationLedgerTransport): boolean {
    return !this.closed && this.registration?.transport === transport;
  }

  /** Detached first, so the end it causes is not taken for a failure. */
  private stopEvents(): void {
    const events = this.events;
    this.events = null;
    events?.detach?.();
    events?.handle.close();
  }

  /**
   * Find the work a registration left awaiting this owner's recovery, page
   * by page in accept order, and recover it here in that order, as the
   * in-process service does. Read on the registering connection, which the
   * session's calls wait for.
   */
  private async recoverAwaiting(
    registration: Registration,
    kinds: readonly string[],
    run: string,
  ): Promise<void> {
    const { transport } = registration;
    const recoverable = kinds.filter((kind) => {
      const domain = this.domains.get(kind);
      return domain?.recover !== undefined && domain.restartClass !== 'lost';
    });
    if (recoverable.length === 0) return;
    const awaiting: OperationRecord[] = [];
    let after: number | undefined;
    do {
      const query = {
        kinds: recoverable,
        limit: AWAITING_PAGE,
        ...(after === undefined ? {} : { after }),
      };
      const page = await this.request(() =>
        transport.query('core.operationLedger.listUnfinished', query),
      );
      if (this.registration !== registration) return;
      for (const operation of page.items)
        if (
          operation.status === 'paused' &&
          (operation.restart?.disposition === 'awaiting-resume' ||
            operation.restart?.disposition === 'awaiting-reattach')
        )
          awaiting.push(operation);
      after = page.next ?? undefined;
    } while (after !== undefined);
    if (this.registration !== registration) return;
    if (this.recovered?.run !== run) this.recovered = { run, kinds: new Set() };
    const recovered = this.recovered.kinds;
    const asked = recoverable.filter((kind) => !recovered.has(kind));
    for (const kind of asked) recovered.add(kind);
    this.recoverAll(awaiting.filter(({ kind }) => asked.includes(kind)));
  }

  private recoverAll(awaiting: readonly OperationRecord[]): void {
    for (const operation of awaiting) {
      const domain = this.domains.get(operation.kind);
      const restartClass = operation.restart?.class;
      if (
        !domain?.recover ||
        (restartClass !== 'resumable' && restartClass !== 'reattachable')
      )
        continue;
      const { operationId } = operation;
      const recover = domain.recover.bind(domain);
      this.track(
        (async (): Promise<void> => {
          const recorded = await this.recordRecovery(
            operationId,
            restartClass,
            await recover(operation),
          );
          const cancellation = recorded?.cancellation;
          if (
            recorded &&
            cancellation &&
            !isTerminalOperationStatus(recorded.status)
          )
            await this.serializeCancel(operationId, () =>
              this.cancelThroughDomain(recorded, domain, {
                reason: cancellation.reason,
                requestedBy: cancellation.requestedBy,
              }),
            );
        })(),
        'recover',
      );
    }
  }

  /**
   * Record a domain's answer on the current owner session, fenced to its
   * run: the domain answered for work running in this process, whichever
   * session asked. A session replaced while it sends records it again on
   * the new one. Nothing is recorded once the service closed.
   */
  private async recordRecovery(
    operationId: string,
    restartClass: 'resumable' | 'reattachable',
    recovery: OperationRecovery,
  ): Promise<OperationRecord | null> {
    for (;;) {
      if (this.closed) return null;
      let transport: OperationLedgerTransport;
      let operation: OperationRecord | null;
      try {
        const session = await this.session();
        transport = session.transport;
        ({ operation } = await this.request(() =>
          session.transport.instruction('core.operationLedger.recordRecovery', {
            operationId,
            restartClass,
            recovery: forLedger(recovery),
            runEpoch: session.runEpoch,
          }),
        ));
      } catch (error) {
        // As the in-process service records nothing once its ledger closed.
        if (this.closed) return null;
        throw error;
      }
      if (operation || this.closed || this.isCurrent(transport))
        return operation;
    }
  }

  private async cancelThroughDomain(
    operation: OperationRecord,
    domain: OperationDomain,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'> {
    let disposition: 'cancelled' | 'requested';
    try {
      disposition = await domain.cancel(operation, request);
    } catch (error) {
      if (error instanceof OperationCancelRefusedError) {
        await this.instruct('core.operationLedger.withdrawCancelIntent', {
          operationId: operation.operationId,
        });
        throw new OperationLedgerRefusedError('invalid-state', error.message, {
          operationId: operation.operationId,
        });
      }
      // The domain failed unexpectedly; the recorded intent stays, so a
      // restart cancels the work instead of resuming it.
      throw error;
    }
    if (disposition === 'cancelled')
      await this.finishCancelled(operation.operationId);
    return disposition;
  }

  private async cancelChildren(
    operationId: string,
    request: OperationCancelRequest,
  ): Promise<void> {
    // In accept order, as the in-process service cancels them.
    const children: OperationRecord[] = [];
    let after: number | undefined;
    do {
      const query = {
        parentOperationId: operationId,
        limit: LIST_PAGE,
        ...(after === undefined ? {} : { after }),
      };
      const page = await this.read(
        'core.operationLedger.listUnfinished',
        query,
      );
      children.push(...page.items);
      after = page.next ?? undefined;
    } while (after !== undefined);
    const results = await Promise.allSettled(
      children.map((child) => this.cancel(child.operationId, request)),
    );
    for (const result of results)
      if (result.status === 'rejected')
        this.options.onError?.(result.reason, 'cancel-child');
  }

  private async serializeCancel<T>(
    operationId: string,
    deliver: () => Promise<T>,
  ): Promise<T> {
    const previous = this.cancelDeliveries.get(operationId);
    const delivery = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(deliver);
    const settled = delivery.catch(() => undefined);
    this.cancelDeliveries.set(operationId, settled);
    try {
      return await delivery;
    } finally {
      if (this.cancelDeliveries.get(operationId) === settled)
        this.cancelDeliveries.delete(operationId);
    }
  }

  private async settleUnknownFinish<T extends OperationRecord | null>(
    operationId: string,
    terminal: Parameters<OperationService['finish']>[1],
    send: () => Promise<T>,
    unknown: OperationLedgerOutcomeUnknownError,
  ): Promise<T | OperationRecord> {
    // During a quit the outcome stays unknown for the next launch to reconcile.
    if (this.quit) throw unknown;
    const current = await this.recover(() => this.get(operationId), unknown);
    if (!current || !isTerminalOperationStatus(current.status)) return send();
    if (current.status === terminal.status) return current;
    throw new OperationLedgerRefusedError(
      'invalid-state',
      `Operation ${operationId} already finished as ${current.status}.`,
      { operationId },
    );
  }

  /**
   * A read that settles a lost reply. The reply is usually lost because the
   * connection went down, so the read fails too; then the write stays
   * unknown, never "nothing recorded".
   */
  private async recover<T>(
    read: () => Promise<T>,
    unknown: OperationLedgerOutcomeUnknownError,
  ): Promise<T> {
    try {
      return await read();
    } catch {
      throw unknown;
    }
  }

  private async orRecord(
    context: 'finish' | 'transition',
    write: () => Promise<OperationRecord | null>,
  ): Promise<OperationRecord | null> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof OperationLedgerRefusedError || this.closed)
        return null;
      try {
        this.options.onError?.(error, context);
      } catch {
        // Callers do not await this; a failing observer changes nothing.
      }
      return null;
    }
  }

  private track(work: Promise<void>, context: string): void {
    const tracked = work
      .catch((error: unknown) => {
        this.reportEventsError(error, context);
      })
      .finally(() => {
        this.recoveries.delete(tracked);
      });
    this.recoveries.add(tracked);
  }

  private publish(event: OperationLedgerEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        this.reportEventsError(error, 'listener');
      }
    }
  }

  private async read<N extends QueryName>(
    name: N,
    params: CanopySchemaOutput<Queries[N]['params']>,
  ): Promise<CanopySchemaOutput<Queries[N]['result']>> {
    const clock: QuitCallClock = {};
    const transport = await this.connected(undefined, clock);
    return this.request(() => transport.query(name, params), undefined, clock);
  }

  // Draining starts and pausing workflows can outlast the ordinary quit
  // budget. Reserve one per-call bound each for this dispatch and its
  // parent. Never reopen a session or extend the deadline for other work.
  private async settleInstruction<
    N extends
      | 'core.operationLedger.settleDispatch'
      | 'core.operationLedger.finishOrRecord',
  >(
    name: N,
    params: CanopySchemaInput<Instructions[N]['params']>,
    key: 'delegationId' | 'parentOperationId',
    id: string,
  ): Promise<CanopySchemaOutput<Instructions[N]['result']>> {
    const checkpoint = this.quit?.checkpoint;
    if (!checkpoint || checkpoint[key] !== id)
      return this.instruct(name, params);
    delete checkpoint[key];
    if (!this.registration?.registered || this.eventsLost)
      throw quittingError();
    try {
      return await settleWithin(
        this.registration.transport.instruction(name, params),
        this.options.quitCallWithinMs ?? REMOTE_OPERATION_QUIT_CALL_WITHIN_MS,
        () =>
          new OperationLedgerOutcomeUnknownError(
            name,
            OWNER_CONNECTION_QUITTING,
          ),
      );
    } catch (error) {
      throw fromRemote(error, name);
    }
  }

  private async instruct<N extends InstructionName>(
    name: N,
    params: CanopySchemaInput<Instructions[N]['params']>,
    within?: number,
    /**
     * Runs once the connection is ready, right before the request is sent;
     * a throw sends nothing.
     */
    beforeSend?: () => void,
  ): Promise<CanopySchemaOutput<Instructions[N]['result']>> {
    const clock: QuitCallClock = {};
    const transport = await this.connected(within, clock);
    beforeSend?.();
    return this.request(() => transport.instruction(name, params), name, clock);
  }

  private async request<T>(
    call: () => Promise<T>,
    sent?: string,
    clock?: QuitCallClock,
  ): Promise<T> {
    // Past a quit's budget nothing more is sent.
    if (this.quitSpent()) throw quittingError();
    try {
      return await this.quitBounded(
        call(),
        () =>
          // A write already sent may have landed.
          sent === undefined
            ? quittingError()
            : new OperationLedgerOutcomeUnknownError(
                sent,
                OWNER_CONNECTION_QUITTING,
              ),
        clock,
      );
    } catch (error) {
      throw fromRemote(error, sent);
    }
  }

  /** Whether a quit began and its budget is spent. */
  private quitSpent(): boolean {
    return this.quit !== null && this.quit.endsAt <= Date.now();
  }

  /**
   * How long a call may still wait in the quit, if one began. With `clock`,
   * the call's phases share one per-call bound from its first bounded moment.
   */
  private quitWithin(clock?: QuitCallClock): number {
    if (!this.quit) return Infinity;
    const now = Date.now();
    let perCall =
      this.options.quitCallWithinMs ?? REMOTE_OPERATION_QUIT_CALL_WITHIN_MS;
    if (clock) {
      clock.startedAt ??= now;
      perCall -= now - clock.startedAt;
    }
    return Math.max(0, Math.min(perCall, this.quit.endsAt - now));
  }

  /**
   * `work`, which a quit ends with `cutOff()`'s error once its bound passes,
   * including a call that was already waiting when the quit began. The work
   * itself is left to finish; nothing waits on it.
   */
  private quitBounded<T>(
    work: Promise<T>,
    cutOff: () => Error,
    clock?: QuitCallClock,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let end: (error: Error) => void = () => undefined;
    const cut = new Promise<never>((_, reject) => {
      end = reject;
    });
    cut.catch(() => undefined);
    work.catch(() => undefined);
    const call: QuitBoundCall = {
      arm: (ms) => {
        clearTimeout(timer);
        timer = setTimeout(call.cut, ms);
        timer.unref?.();
      },
      cut: () => end(cutOff()),
      clock,
    };
    this.quitBound.add(call);
    if (this.quit) call.arm(this.quitWithin(clock));
    return Promise.race([work, cut]).finally(() => {
      clearTimeout(timer);
      this.quitBound.delete(call);
    });
  }
}
