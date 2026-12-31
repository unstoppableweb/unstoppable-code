import {
  TERMINAL_REPLAY_BUFFER_MAX_BYTES,
  TERMINAL_RESTORED_REPLAY_MAX_BYTES,
  TRUNCATION_MARKER_BYTES,
  buildRestoreMarker,
  exitEndsNoCommand,
  isRestorableExitSignal,
} from '../engine';
import type {
  TerminalEnvironment,
  TerminalKillAllOptions,
  TerminalPersistencePort,
  TerminalResourceHandle,
  TerminalResourcePort,
  TerminalWorktreeScope,
  WorkerTerminalEvent,
} from '../ports';
import type { ResolvedTerminalShell } from '../shells';
import {
  WORKER_TERMINAL_EVENTS_MAX_RECENT_EXITS,
  WORKER_TERMINAL_EVENTS_MAX_TERMINALS,
  WORKER_TERMINAL_LOST_SIGNAL,
  WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  type WorkerTerminalRecordAttribution,
  type WorkerTerminalRecordClient,
  type CanopyWorkspaceScope,
  type WorkerTerminal,
  type WorkerTerminalAttachItem,
  type WorkerTerminalAttachParams,
  type WorkerTerminalCreateParams,
  type WorkerTerminalCreateResult,
  type WorkerTerminalEventsItem,
  type WorkerTerminalEventsParams,
  type WorkerTerminalKillParams,
  type WorkerTerminalReleaseParams,
  type WorkerTerminalReleaseResult,
  type WorkerTerminalResizeParams,
  type WorkerTerminalRestoreParams,
  type WorkerTerminalRestoreResult,
  type WorkerTerminalWriteParams,
  type WorkerTerminalWriteResult,
} from '@canopy/protocol/canopy-core';
import {
  TERMINAL_WORKTREE_CLEANUP_SIGNAL,
  type TerminalAttachResponse,
  type TerminalKind,
  type TerminalSession,
} from '@canopy/protocol/terminal';

/** One frame of a `worker.terminal.attach` stream, as the client delivers it. */
export type RemoteTerminalFrame =
  | { kind: 'item'; item: WorkerTerminalAttachItem }
  | {
      kind: 'end';
      outcome: 'completed' | 'cancelled' | 'error';
      error: {
        kind: string;
        code?: string;
        retry?: { kind: string; delayMs?: number };
      } | null;
    };

/** One frame of a `worker.terminal.events` stream, as the client delivers it. */
export type RemoteTerminalEventsFrame =
  | { kind: 'item'; item: WorkerTerminalEventsItem }
  | {
      kind: 'end';
      outcome: 'completed' | 'cancelled' | 'error';
      error: { kind: string; code?: string } | null;
    };

/**
 * The `worker.terminal.*` calls remote terminals make, over whatever session
 * is current. Each call resolves that session itself, so a reconnect is
 * invisible here; a rejection carries the client's typed error.
 */
/** A guarded call its caller's authority refused at send time: nothing went. */
export class RemoteTerminalCallRefused extends Error {}

/** A guarded write refused because its shell already holds this much queued. */
export class RemoteTerminalBusy extends Error {}

/**
 * How a queued close ended (CAN-9478): it ran, or the shell was already gone;
 * it never reached the shell; or it may have run before it failed.
 */
export type RemoteTerminalKillOutcome = 'closed' | 'not-sent' | 'unknown';
const MAX_PENDING_WRITE_BYTES = 1024 * 1024;
/** Calls a guarded caller may hold queued for one shell (CAN-9247). */
const MAX_PENDING_GUARDED_CALLS = 64;

export interface RemoteTerminalTransport {
  /**
   * Opens `worker.terminal.events` on the current session (CAN-8071), or
   * resolves `null` when that session does not serve it: its terminals'
   * status then comes from their attachments, as before.
   */
  events?(
    params: WorkerTerminalEventsParams,
    onFrame: (frame: RemoteTerminalEventsFrame) => void,
  ): Promise<{ close(): void } | null>;
  create(
    params: WorkerTerminalCreateParams,
  ): Promise<WorkerTerminalCreateResult>;
  restore(
    params: WorkerTerminalRestoreParams,
  ): Promise<WorkerTerminalRestoreResult>;
  /**
   * `canSend`, when given, is asked once the session is open, just before the
   * call goes; a refusal rejects with {@link RemoteTerminalCallRefused}.
   */
  write(
    params: WorkerTerminalWriteParams,
    canSend?: () => boolean,
  ): Promise<WorkerTerminalWriteResult>;
  resize(
    params: WorkerTerminalResizeParams,
    canSend?: () => boolean,
  ): Promise<WorkerTerminal>;
  kill(
    params: WorkerTerminalKillParams,
    canSend?: () => boolean,
  ): Promise<WorkerTerminal>;
  release(
    params: WorkerTerminalReleaseParams,
  ): Promise<WorkerTerminalReleaseResult>;
  attach(
    params: WorkerTerminalAttachParams,
    onFrame: (frame: RemoteTerminalFrame) => void,
  ): Promise<{ close(): void }>;
}

export interface RemoteTerminalsOptions {
  readonly transport: RemoteTerminalTransport;
  /** The client's terminal state; the worker keeps none (CAN-5092 places it). */
  readonly persistence: TerminalPersistencePort;
  /** Execution accounting for each terminal's process tree (CAN-4135). */
  readonly resources: TerminalResourcePort;
  /** Every terminal event, as the in-process engine emits them. */
  readonly emit: (event: WorkerTerminalEvent) => void;
  readonly log: (message: string, details: Record<string, unknown>) => void;
  readonly now?: () => number;
  /** Reattach attempts after a stream ended without the terminal's exit. */
  readonly reattachDelaysMs?: readonly number[];
  readonly createIdempotencyKey: () => string;
  /**
   * Whether the worker's record authority keeps this worktree's record
   * (CAN-7051): when it resolves an attribution, the terminal's create or
   * restore carries it (revision 2), its exit reasons are forwarded, and its
   * client persistence is the attribution's own port, which writes nothing
   * to the record. Otherwise, today's persistence port records it.
   */
  readonly recordAttribution?: (launch: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<RemoteTerminalRecordAttribution | null>;
  /**
   * Whether a client needs this terminal's bytes from main (CAN-8072), such
   * as a Remote Control session. Omitted, every terminal is read. Asked only
   * while status comes from the events stream and the worker keeps the
   * terminal's record: otherwise its attachment stays open. Call
   * {@link RemoteTerminals.outputDemandChanged} when an answer changes.
   */
  readonly wantsOutput?: (terminalId: string) => boolean;
}

/** A terminal's record attribution, from a worker that keeps the record (CAN-7051). */
export interface RemoteTerminalRecordAttribution {
  readonly client: WorkerTerminalRecordClient;
  /** Tracks live sessions only; the worker records output and exits itself. */
  readonly persistence: TerminalPersistencePort;
}

/** Where a terminal starts on the worker, as its client resolved it. */
export interface RemoteTerminalLaunch {
  /** The client's ids; events and persistence use them. */
  readonly projectId: string;
  readonly worktreeId: string;
  /** The worker's ids for the same worktree, after alias resolution. */
  readonly scope: CanopyWorkspaceScope;
  readonly cwdRootId: string;
  readonly cwdRelativePath: string;
  /** The host directory the worker resolves the root and path to. */
  readonly cwd: string;
  readonly shell: ResolvedTerminalShell;
  readonly environment: TerminalEnvironment;
  readonly cols: number;
  readonly rows: number;
  readonly initialCommand?: string;
}

/** The managed-session fields a client mirror carries for a managed command (CAN-5097). */
export interface RemoteManagedTerminal {
  readonly kind: Exclude<TerminalKind, 'shell'>;
  readonly title: string;
  readonly focusOnSpawn?: boolean;
  readonly chatId?: string;
  readonly sessionKey?: string;
}

export interface RemoteTerminalCreate extends RemoteTerminalLaunch {
  readonly profileId?: WorkerTerminalCreateParams['profileId'];
  readonly managed?: RemoteManagedTerminal;
}

export interface RemoteTerminalRecreate extends RemoteTerminalLaunch {
  readonly terminalId: string;
  readonly createdAt: number;
  /** The persisted scrollback the restored terminal replays first. */
  readonly scrollback: string;
}

/**
 * A terminal's replay window as its client mirrors it from its attachment,
 * addressed by the worker's byte offsets.
 */
class OutputMirror {
  private bytes: Buffer = Buffer.alloc(0);

  private end = 0;

  public constructor(
    private readonly capacity: number,
    private readonly marksTruncation: boolean,
  ) {}

  public get endOffset(): number {
    return this.end;
  }

  public append(fromOffset: number, data: Buffer): void {
    // Bytes that left the worker's window before delivery: start over there.
    if (fromOffset !== this.end) {
      this.bytes = Buffer.alloc(0);
      this.end = fromOffset;
    }
    this.end += data.length;
    const combined =
      this.bytes.length === 0 ? data : Buffer.concat([this.bytes, data]);
    this.bytes =
      combined.length <= this.capacity
        ? combined
        : Buffer.from(combined.subarray(combined.length - this.capacity));
  }

  public replay(): Uint8Array {
    const window =
      this.marksTruncation && this.end > this.bytes.length
        ? Buffer.concat([TRUNCATION_MARKER_BYTES, this.bytes])
        : this.bytes;
    return new Uint8Array(window);
  }

  public text(): string {
    return this.bytes.toString('utf8');
  }

  /** Holds nothing: the next attachment refills it from the worker's replay. */
  public clear(): void {
    this.bytes = Buffer.alloc(0);
    this.end = 0;
  }

  /** The bytes this window holds before `offset`. */
  public before(offset: number): Buffer {
    return this.bytes.subarray(
      0,
      Math.max(0, this.bytes.length - Math.max(0, this.end - offset)),
    );
  }
}

/**
 * The part of a live terminal's replay window that its persisted scrollback
 * lacks. Both are tails of the same output and no byte offset was persisted,
 * so they are aligned by content: usually the scrollback reaches back past
 * the window's start, and the longest start of the window that ends the
 * scrollback is what it already holds. Output repeated after that point
 * stays unpersisted. Only a scrollback that starts inside the window (it
 * dropped more old lines than the window did) is found by containment.
 */
function unpersistedOutput(persisted: Buffer, window: Buffer): Buffer {
  if (persisted.length === 0) return window;
  const overlap = windowStartEndingScrollback(persisted, window);
  if (overlap > 0) return window.subarray(overlap);
  const contained = window.lastIndexOf(persisted);
  return contained >= 0
    ? window.subarray(contained + persisted.length)
    : window;
}

/** The longest start of `window` that ends `persisted` (KMP). */
function windowStartEndingScrollback(
  persisted: Buffer,
  window: Buffer,
): number {
  const prefix = new Int32Array(window.length);
  for (let index = 1, length = 0; index < window.length; index += 1) {
    while (length > 0 && window[index] !== window[length])
      length = prefix[length - 1] ?? 0;
    if (window[index] === window[length]) length += 1;
    prefix[index] = length;
  }
  let matched = 0;
  for (const byte of persisted) {
    while (
      matched > 0 &&
      (matched === window.length || window[matched] !== byte)
    )
      matched = prefix[matched - 1] ?? 0;
    if (window[matched] === byte) matched += 1;
  }
  return matched;
}

interface LostTerminalRelease {
  readonly scope: CanopyWorkspaceScope;
  readonly worktree: TerminalWorktreeScope;
  exit: { revision?: 2; exitSignal?: string };
}

interface Mirror {
  readonly session: TerminalSession;
  /** Input queued for the daemon and not yet settled. */
  pendingWriteBytes: number;
  /** Guarded calls queued and not yet settled (CAN-9247). */
  pendingGuarded: number;
  readonly scope: CanopyWorkspaceScope;
  readonly output: OutputMirror;
  /** Output up to here was already replayed or persisted; never re-emitted. */
  readonly seededOffset: number;
  running: boolean;
  processName: string | null;
  /** Explicit kill intent or a confirmed cleanup, never a pending release. */
  signalOverride: string | null;
  cleanupPending: boolean;
  releaseConfirmed: boolean;
  releaseDebt?: LostTerminalRelease;
  releasing?: Promise<void>;
  /** The worker's record keeps this terminal (CAN-7051). */
  readonly recorded: boolean;
  /** Where this terminal's client persistence goes. */
  readonly persistence: TerminalPersistencePort;
  /** Kills and releases that end no command, not yet known to have failed. */
  noCommandKills: number;
  /** The worker's idle dropped during such a kill; reported if it fails. */
  heldIdle?: WorkerTerminalEvent;
  resource?: TerminalResourceHandle;
  attachment?: { close(): void };
  /** An attachment is opening outside a reconnect. */
  attaching: boolean;
  /**
   * Closed for lack of demand (CAN-8072): its output was dropped, and the
   * next attachment's bytes up to `quietTo` are replay, not fresh output.
   */
  detached: boolean;
  quietTo: number;
  /** Replay reads and adoptions waiting on this terminal's attachment. */
  readers: number;
  /** Writes and resizes reach the worker in order. */
  queue: Promise<void>;
  readonly exited: Promise<void>;
  finish: () => void;
  done: boolean;
  reconnecting: boolean;
  /** Reattaches since the last item arrived. */
  failures: number;
  /**
   * The worker refused the last attach for capacity, retryable after this
   * delay (CAN-8038): no failure, since a slot frees when another stream ends.
   */
  capacityRetryMs?: number;
  /** Capacity refusals since the last item arrived; grows the wait. */
  capacityWaits: number;
  /** Called after each delivery and at the end, while callers wait on replay. */
  readonly progress: Set<() => void>;
  /**
   * A live terminal adopted on restore: its persisted scrollback, until the
   * output it lacks from before `seededOffset` is persisted.
   */
  persisted?: Buffer;
  /**
   * Set while create or restore has not returned the session: an exit then
   * is announced only after its caller has the session, as an in-process
   * PTY's exit always is.
   */
  adopting?: { exit?: () => void };
  /** Its place in registration order, against an events stream's open. */
  readonly registration: number;
  /** A create's new id, so no earlier lifetime shares it. */
  readonly freshId: boolean;
  /**
   * The events stream's items for this id are this lifetime's: a recreate
   * reuses its id, so an exit or status seen before its `added` may be the
   * previous lifetime's.
   */
  eventsLifetime: boolean;
  /** The attachment's latest running state, while status comes from it. */
  attachRunning?: NonNullable<WorkerTerminalAttachItem['running']>;
  /** When main first mirrored fresh output, used only without events. */
  attachOutputAt?: number;
  firstOutputAt?: number;
  /** The last output position reported as `outputProgress`. */
  progressSeq: number;
  /** The events stream's exit, held while the attachment drains. */
  pendingExit?: { exitCode: number | null; signal: string | null };
  exitDrain?: ReturnType<typeof setTimeout>;
}

/** One terminal as the events stream last reported it. */
interface TerminalView {
  live: boolean;
  running: boolean;
  processName: string | null;
  outputOffset: number;
  firstOutputAt?: number;
  exit?: { exitCode: number | null; signal: string | null };
}

interface EventsStream {
  /** Mirrors registered before this count predate the open. */
  readonly opened: number;
  readonly view: Map<string, TerminalView>;
  handle?: { close(): void };
  ended: boolean;
}

/** Where mirrored terminals' status comes from (CAN-8071). */
type StatusSource = 'pending' | 'events' | 'attach';

const REATTACH_DELAYS_MS = [100, 500, 2_000];
const KILL_EXIT_WAIT_MS = 3_000;
const REPLAY_WAIT_MS = 5_000;
/** How long an events exit waits for the attachment's last bytes. */
const EXIT_DRAIN_MS = 2_000;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = Reflect.get(error, 'payload');
  const code: unknown =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'code')
      : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** The client reports the call as not applied and safe to send again. */
function isRetryable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const payload: unknown = Reflect.get(error, 'payload');
  const retry: unknown =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'retry')
      : undefined;
  const kind: unknown =
    typeof retry === 'object' && retry !== null
      ? Reflect.get(retry, 'kind')
      : undefined;
  return kind === 'same_request' || kind === 'after_refresh';
}

/** The daemon refused the call before running it (CAN-9237). */
function refusedBeforeRun(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    capacityRetryDelay(Reflect.get(error, 'payload')) !== undefined
  );
}

function isGone(error: unknown): boolean {
  return errorCode(error) === 'worker.terminal.notFound';
}

/** A worker with no room for the attachment now, retryable as is (CAN-8038). */
function capacityRetryDelay(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const retry: unknown = Reflect.get(payload, 'retry');
  if (
    Reflect.get(payload, 'kind') !== 'resource_exhausted' ||
    typeof retry !== 'object' ||
    retry === null ||
    Reflect.get(retry, 'kind') !== 'same_request'
  )
    return undefined;
  const delayMs: unknown = Reflect.get(retry, 'delayMs');
  return typeof delayMs === 'number' && delayMs > 0 ? delayMs : 0;
}

function payloadOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'payload')
    : undefined;
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * A client's side of the terminals it placed on a worker that holds the
 * PTYs, such as the daemon's terminal host (CAN-5088). Each one is mirrored
 * from a single attachment: its output feeds a local replay window, the same
 * events the in-process engine emits and the client's terminal state, so
 * interfaces and persistence see these terminals as they see in-process
 * ones. The client keeps writing terminal state and accounting for the
 * process tree. Once status comes from the events stream, a recorded
 * terminal's attachment stays open only while `wantsOutput` or a replay read
 * needs its bytes (CAN-8072).
 *
 * A stream that ends before the terminal's exit reattaches from the last
 * byte. A terminal the daemon no longer has, or that cannot be reached
 * again, ends as lost with the shared `connection-lost` signal, so its
 * scrollback stays and Restart recreates it.
 */
export class RemoteTerminals {
  private readonly mirrors = new Map<string, Mirror>();
  /** The terminal whose exit is being announced, as it ended (CAN-9247). */
  private ending: TerminalAttachResponse | undefined;

  /** Set by an app shutdown's kill-all: no exit after it ends a command. */
  private shuttingDown = false;

  /**
   * Terminals ended here as lost whose release the worker did not confirm:
   * worktree release and quit ask again, so none runs on untracked. Each
   * asks with the exit reason the client recorded, except that a worktree
   * release or kill replaces a restorable one.
   */
  private readonly unreleased = new Map<string, LostTerminalRelease>();

  /** Creates and restores waiting on the worker. */
  private readonly starts = new Set<Promise<TerminalSession>>();

  /** Restores in flight, so concurrent ones share one outcome and mirror. */
  private readonly restoring = new Map<string, Promise<TerminalSession>>();

  private killing: Promise<void> | undefined;

  private statusSource: StatusSource;

  /** Main's one events stream, open while it mirrors terminals. */
  private events: EventsStream | undefined;

  private eventsRetry: ReturnType<typeof setTimeout> | undefined;

  /** Opens since the last snapshot; grows the reopen delay. */
  private eventsFailures = 0;

  private registrations = 0;

  public constructor(private readonly options: RemoteTerminalsOptions) {
    this.statusSource = options.transport.events ? 'pending' : 'attach';
  }

  public has(terminalId: string): boolean {
    return this.mirrors.has(terminalId);
  }

  /** Whether a mirrored terminal has produced live output, without its bytes. */
  public hasOutput(terminalId: string): boolean {
    return this.mirrors.get(terminalId)?.firstOutputAt !== undefined;
  }

  /**
   * Whether this terminal's `outputProgress` comes from the events stream,
   * so main reads none of its bytes for a window's attention (CAN-8071).
   */
  public reportsProgress(terminalId: string): boolean {
    return this.statusSource === 'events' && this.mirrors.has(terminalId);
  }

  public count(): number {
    return this.mirrors.size;
  }

  public get(terminalId: string): TerminalSession | null {
    return this.mirrors.get(terminalId)?.session ?? null;
  }

  /** The worker scope a mirrored terminal was placed under. */
  public scopeOf(terminalId: string): CanopyWorkspaceScope | null {
    return this.mirrors.get(terminalId)?.scope ?? null;
  }

  public list(): TerminalSession[] {
    return Array.from(this.mirrors.values(), (mirror) => ({
      ...mirror.session,
      running: mirror.running,
      processName: mirror.processName,
    }));
  }

  public replay(terminalId: string): TerminalAttachResponse | null {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return null;
    return {
      session: mirror.session,
      replay: mirror.output.replay(),
      seq: mirror.output.endOffset,
    };
  }

  /**
   * A terminal's record goes before its exit is announced: while it is, an
   * exit listener reads the session and last window it ended with here.
   */
  public endingReplay(terminalId: string): TerminalAttachResponse | null {
    return this.ending?.session.id === terminalId ? this.ending : null;
  }

  /**
   * The replay, read from the worker when main dropped its bytes for lack
   * of demand (CAN-8072): an attachment opens for it and is waited on,
   * bounded, until it holds the output the events stream last reported,
   * then closes unless wanted. A window main still holds, even while it
   * reconnects, answers at once, as before.
   */
  public async readReplay(
    terminalId: string,
  ): Promise<TerminalAttachResponse | null> {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return null;
    if (!mirror.detached && mirror.output.endOffset >= mirror.quietTo)
      return this.replay(terminalId);
    const reported = Math.max(
      mirror.seededOffset,
      this.events?.view.get(terminalId)?.outputOffset ?? 0,
    );
    mirror.readers += 1;
    try {
      this.syncAttachment(mirror);
      // Bytes before `quietTo` are never output again, so the replay holds them.
      await this.replayed(
        mirror,
        Math.max(reported, mirror.quietTo),
        () => mirror.attachment !== undefined,
      );
    } finally {
      mirror.readers -= 1;
    }
    const replay = this.replay(terminalId);
    this.syncAttachment(mirror);
    return replay;
  }

  /**
   * Calls `listener` whenever the terminal's mirror takes bytes, replay
   * included, which emits no output event, until the returned stop.
   */
  public onProgress(terminalId: string, listener: () => void): () => void {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return () => undefined;
    mirror.progress.add(listener);
    return () => {
      mirror.progress.delete(listener);
    };
  }

  /**
   * Whether main's window holds the output last reported for the terminal:
   * a replay that could not finish, its attach refused or slow, leaves it
   * short (CAN-9226).
   */
  public holdsReported(terminalId: string): boolean {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return true;
    const reported = Math.max(
      mirror.seededOffset,
      mirror.quietTo,
      this.events?.view.get(terminalId)?.outputOffset ?? 0,
    );
    return (
      mirror.attachment !== undefined && mirror.output.endOffset >= reported
    );
  }

  /** Re-asks `wantsOutput` for one terminal, or for every one. */
  public outputDemandChanged(terminalId?: string): void {
    if (terminalId === undefined) {
      this.syncAttachments();
      return;
    }
    const mirror = this.mirrors.get(terminalId);
    if (mirror) this.syncAttachment(mirror);
  }

  /** Whether main holds this terminal's attachment and so emits its output. */
  public readsOutput(terminalId: string): boolean {
    return this.mirrors.get(terminalId)?.attachment !== undefined;
  }

  public replayText(terminalId: string): string | null {
    return this.mirrors.get(terminalId)?.output.text() ?? null;
  }

  public create(request: RemoteTerminalCreate): Promise<TerminalSession> {
    return this.starting(this.createOnce(request));
  }

  /** Tracks a start until it settles, so killAll reaches what it produces. */
  private starting(start: Promise<TerminalSession>): Promise<TerminalSession> {
    this.starts.add(start);
    void start.then(
      () => this.starts.delete(start),
      () => this.starts.delete(start),
    );
    return start;
  }

  private async createOnce(
    request: RemoteTerminalCreate,
  ): Promise<TerminalSession> {
    const { managed } = request;
    if (
      managed &&
      (request.profileId !== undefined || request.initialCommand !== undefined)
    )
      throw new Error('A managed command takes no profile or initial command.');
    const attribution =
      (await this.options.recordAttribution?.({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      })) ?? null;
    const createdAt = this.now();
    const created = await this.options.transport.create({
      ...(attribution && {
        revision: WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
        client: attribution.client,
        session: recordAttributionOf(request, createdAt),
      }),
      scope: request.scope,
      cwdRootId: request.cwdRootId,
      cwdRelativePath: request.cwdRelativePath,
      shell: request.shell.shell,
      args: request.shell.args,
      env: environmentParams(request.environment),
      cols: request.cols,
      rows: request.rows,
      kind: managed ? 'managed' : 'interactive',
      _meta: { idempotencyKey: this.options.createIdempotencyKey() },
      ...(request.profileId !== undefined && { profileId: request.profileId }),
      ...(request.initialCommand !== undefined && {
        initialCommand: request.initialCommand,
      }),
    });
    const session: TerminalSession = {
      id: created.terminalId,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      shell: request.shell.shell,
      shellBasename: request.shell.shellBasename,
      cwd: request.cwd,
      createdAt,
      ...(request.initialCommand !== undefined && {
        initialCommand: request.initialCommand,
      }),
      ...(managed && {
        kind: managed.kind,
        ...(managed.focusOnSpawn !== undefined && {
          focusOnSpawn: managed.focusOnSpawn,
        }),
        title: managed.title,
        ...(managed.chatId !== undefined && { chatId: managed.chatId }),
        ...(managed.sessionKey !== undefined && {
          sessionKey: managed.sessionKey,
        }),
      }),
    };
    await this.adopt(session, request.scope, {
      pid: created.pid,
      capacity: TERMINAL_REPLAY_BUFFER_MAX_BYTES,
      marksTruncation: false,
      seededOffset: 0,
      attribution,
      freshId: true,
    });
    return session;
  }

  /** Resizes a live terminal, as restoring a live terminal does. */
  public async reattach(
    terminalId: string,
    cols: number,
    rows: number,
  ): Promise<TerminalSession> {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) throw new Error(`Terminal not found: ${terminalId}`);
    await this.options.transport.restore({
      scope: mirror.scope,
      terminalId,
      restoreMode: 'reattach_if_live',
      cols,
      rows,
      _meta: { idempotencyKey: this.options.createIdempotencyKey() },
    });
    return mirror.session;
  }

  /** Restarts a persisted shell on the worker under its own id. */
  public recreate(request: RemoteTerminalRecreate): Promise<TerminalSession> {
    const mirrored = this.mirrors.get(request.terminalId);
    if (mirrored) return Promise.resolve(mirrored.session);
    const pending = this.restoring.get(request.terminalId);
    if (pending) return pending;
    const restoring = this.starting(
      this.restoreOnce(request).finally(() => {
        this.restoring.delete(request.terminalId);
      }),
    );
    this.restoring.set(request.terminalId, restoring);
    return restoring;
  }

  private async restoreOnce(
    request: RemoteTerminalRecreate,
  ): Promise<TerminalSession> {
    const attribution =
      (await this.options.recordAttribution?.({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      })) ?? null;
    const restored = await this.options.transport.restore({
      // The worker replays the record's own history; no output is carried.
      ...(attribution && {
        revision: WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
        client: attribution.client,
        session: recordAttributionOf(request, request.createdAt),
        historyFrom: 'record',
      }),
      scope: request.scope,
      terminalId: request.terminalId,
      restoreMode: 'recreate_if_exited',
      cols: request.cols,
      rows: request.rows,
      _meta: { idempotencyKey: this.options.createIdempotencyKey() },
      snapshot: {
        cwdRootId: request.cwdRootId,
        cwdRelativePath: request.cwdRelativePath,
        shell: request.shell.shell,
        args: request.shell.args,
        env: environmentParams(request.environment),
        scrollback: attribution ? '' : request.scrollback,
        ...(request.initialCommand !== undefined && {
          initialCommand: request.initialCommand,
        }),
      },
    });
    const session: TerminalSession = {
      id: request.terminalId,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      shell: request.shell.shell,
      shellBasename: request.shell.shellBasename,
      cwd: request.cwd,
      createdAt: request.createdAt,
      ...(request.initialCommand !== undefined && {
        initialCommand: request.initialCommand,
      }),
    };
    if (!restored.recreated) {
      // Still live on the worker: nothing restarted, so no marker, and its
      // replay window (with output from while no client mirrored it) is
      // read before the session is returned.
      await this.adopt(session, request.scope, {
        pid: restored.pid,
        capacity: TERMINAL_REPLAY_BUFFER_MAX_BYTES,
        marksTruncation: true,
        seededOffset: restored.outputOffset,
        replayTo: restored.outputOffset,
        ...(!attribution && {
          persisted: Buffer.from(request.scrollback, 'utf8'),
        }),
        attribution,
      });
      return session;
    }
    if (attribution) {
      // The worker's replay up to `outputOffset` is the record's history and
      // the restore marker, read before the session is returned; the worker
      // recorded the marker itself.
      await this.adopt(session, request.scope, {
        pid: restored.pid,
        capacity:
          TERMINAL_RESTORED_REPLAY_MAX_BYTES - TRUNCATION_MARKER_BYTES.length,
        marksTruncation: true,
        seededOffset: restored.outputOffset,
        replayTo: restored.outputOffset,
        attribution,
      });
      return session;
    }
    // As in process: the persisted output ends with the restore marker.
    const marker = buildRestoreMarker(request.scrollback.length > 0);
    this.options.persistence.appendTerminalOutput(
      session.projectId,
      session.worktreeId,
      session.id,
      marker,
    );
    await this.adopt(session, request.scope, {
      pid: restored.pid,
      capacity:
        TERMINAL_RESTORED_REPLAY_MAX_BYTES - TRUNCATION_MARKER_BYTES.length,
      marksTruncation: true,
      seededOffset: restored.outputOffset,
      // The worker's replay up to `outputOffset` is this same scrollback and
      // marker, so the mirror holds it before the session is returned.
      seed: Buffer.concat([Buffer.from(request.scrollback, 'utf8'), marker]),
      attribution: null,
    });
    return session;
  }

  /**
   * `canCommit`, when given, is asked again just before the call is sent.
   * `onNotSent` runs when the write is known not to have reached the shell
   * (CAN-9237); `onSettled` once it leaves the queue, sent or not.
   */
  public write(
    terminalId: string,
    data: string,
    canCommit?: () => boolean,
    onNotSent?: () => void,
    onSettled?: () => void,
  ): void {
    const mirror = this.mirrors.get(terminalId);
    // An empty write sends nothing, so it takes no place in the queue
    // (CAN-9247).
    if (!mirror || data === '') {
      onSettled?.();
      return;
    }
    // A guarded caller (another computer) may hold only so much input
    // queued while the daemon is slow; it can send again once it drains.
    const bytes = Buffer.byteLength(data, 'utf8');
    if (canCommit && mirror.pendingWriteBytes + bytes > MAX_PENDING_WRITE_BYTES)
      throw new RemoteTerminalBusy('The terminal is busy.');
    this.holdGuarded(mirror, canCommit);
    mirror.pendingWriteBytes += bytes;
    this.enqueue(
      mirror,
      'write',
      () =>
        this.options.transport.write(
          {
            scope: mirror.scope,
            terminalId,
            input: data,
            encoding: 'utf8',
          },
          canCommit,
        ),
      undefined,
      canCommit,
      onNotSent,
    );
    mirror.queue = mirror.queue.then(() => {
      mirror.pendingWriteBytes -= bytes;
      onSettled?.();
    });
  }

  public resize(
    terminalId: string,
    cols: number,
    rows: number,
    canCommit?: () => boolean,
  ): void {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return;
    this.holdGuarded(mirror, canCommit);
    this.enqueue(
      mirror,
      'resize',
      () =>
        this.options.transport.resize(
          { scope: mirror.scope, terminalId, cols, rows },
          canCommit,
        ),
      undefined,
      canCommit,
    );
  }

  /** Kills the process tree; the exit follows, under `signal` when given. */
  public kill(
    terminalId: string,
    signal?: string | null,
    canCommit?: () => boolean,
    onSettled?: (outcome: RemoteTerminalKillOutcome) => void,
  ): void {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) {
      onSettled?.(this.endedOutcome(terminalId));
      return;
    }
    this.holdGuarded(mirror, canCommit);
    // A close's reason marks how the shell ends only once the close may go:
    // a guarded one at send time, so a refused or still-queued one never does.
    let unmark: (() => void) | undefined;
    const mark = (): void => {
      if (!signal || unmark) return;
      const override = mirror.signalOverride;
      const debt = mirror.releaseDebt;
      const owed = debt && this.unreleased.get(terminalId) === debt;
      const exit = debt?.exit;
      const marked = exitSignalParams(mirror, signal);
      mirror.signalOverride = signal;
      if (debt && owed) debt.exit = marked;
      // A close that never reached the shell leaves no reason (CAN-9237),
      // unless another close has set one since.
      unmark = (): void => {
        unmark = undefined;
        if (mirror.signalOverride === signal) mirror.signalOverride = override;
        if (debt && owed && exit && debt.exit === marked) debt.exit = exit;
      };
    };
    if (!canCommit) mark();
    const sendable =
      canCommit &&
      ((): boolean => {
        if (!canCommit()) return false;
        mark();
        return true;
      });
    const endsNoCommand = exitEndsNoCommand(signal ?? null);
    if (endsNoCommand) mirror.noCommandKills += 1;
    this.enqueue(
      mirror,
      'kill',
      () =>
        this.options.transport.kill(
          {
            scope: mirror.scope,
            terminalId,
            ...exitSignalParams(mirror, signal ?? undefined),
          },
          sendable,
        ),
      () => {
        if (endsNoCommand) this.noCommandKillFailed(mirror);
      },
      canCommit,
      canCommit && ((): void => unmark?.()),
      onSettled,
    );
  }

  /**
   * An ended terminal counts as closed unless the worker may still run it:
   * a lost one whose release failed (CAN-9478).
   */
  private endedOutcome(terminalId: string): RemoteTerminalKillOutcome {
    return this.unreleased.has(terminalId) ? 'unknown' : 'closed';
  }

  /** As in process, the exits report a worktree cleanup, not a signal. */
  public killWorktree(scope: TerminalWorktreeScope): void {
    for (const mirror of this.matching(scope))
      this.kill(mirror.session.id, TERMINAL_WORKTREE_CLEANUP_SIGNAL);
    // As a kill's reason sticks to a mirror, a lost terminal's next release
    // asks as this cleanup. In place: a confirmed cleanup discharges its debt.
    for (const debt of this.unreleased.values())
      if (
        debt.worktree.projectId === scope.projectId &&
        debt.worktree.worktreeId === scope.worktreeId
      )
        debt.exit = cleanupExit(debt.exit, TERMINAL_WORKTREE_CLEANUP_SIGNAL);
  }

  /** Kills every terminal and waits, bounded, for their exits. */
  public killAll(options?: TerminalKillAllOptions): Promise<void> {
    if (options) this.shuttingDown = true;
    if (this.killing) return this.killing;
    const mirrors = Array.from(this.mirrors.values());
    for (const mirror of mirrors) this.killFor(mirror, options);
    // A terminal still starting is killed once it exists, even after this
    // bounded wait.
    const started = Array.from(this.starts, (start) =>
      start.then(
        (session) => {
          const mirror = this.mirrors.get(session.id);
          if (mirror) this.killFor(mirror, options);
          return mirror?.exited;
        },
        () => undefined,
      ),
    );
    const killing = withTimeout(
      Promise.all([
        ...mirrors.map((mirror) => mirror.exited),
        ...started,
        // Quit cannot wait on an unreachable daemon; its stop ends them.
        this.releaseUnreleased(() => true).catch(() => undefined),
      ]).then(() => undefined),
      KILL_EXIT_WAIT_MS,
    ).finally(() => {
      if (this.killing === killing) this.killing = undefined;
    });
    this.killing = killing;
    return killing;
  }

  /**
   * Revision 2 quits use the reason as the exit signal, matching main's
   * prior record stamp (CAN-7051).
   */
  private killFor(mirror: Mirror, options?: TerminalKillAllOptions): void {
    if (!mirror.recorded || !options) {
      this.kill(mirror.session.id);
      return;
    }
    const terminalId = mirror.session.id;
    this.enqueue(mirror, 'kill', () =>
      this.options.transport.kill({
        scope: mirror.scope,
        terminalId,
        ...exitSignalParams(mirror, options.reason),
      }),
    );
  }

  /** Stops the process tree and waits until it is gone. */
  public async release(terminalId: string): Promise<void> {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return;
    if (!mirror.releasing) {
      mirror.releasing = this.releaseMirror(mirror).finally(() => {
        mirror.releasing = undefined;
      });
    }
    await mirror.releasing;
  }

  private async releaseMirror(mirror: Mirror): Promise<void> {
    const terminalId = mirror.session.id;
    mirror.cleanupPending = true;
    mirror.noCommandKills += 1;
    try {
      await this.options.transport.release({
        scope: mirror.scope,
        terminalId,
        ...exitSignalParams(
          mirror,
          mirror.signalOverride ?? TERMINAL_WORKTREE_CLEANUP_SIGNAL,
        ),
      });
      mirror.signalOverride ??= TERMINAL_WORKTREE_CLEANUP_SIGNAL;
      mirror.releaseConfirmed = true;
      if (
        mirror.releaseDebt &&
        this.unreleased.get(terminalId) === mirror.releaseDebt
      )
        this.unreleased.delete(terminalId);
    } catch (error) {
      if (!isGone(error)) {
        this.noCommandKillFailed(mirror);
        throw error;
      }
      this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
    } finally {
      mirror.cleanupPending = false;
    }
    await mirror.exited;
  }

  public async releaseWorktree(scope: TerminalWorktreeScope): Promise<void> {
    const results = await Promise.allSettled([
      ...this.matching(scope).map((mirror) => this.release(mirror.session.id)),
      this.releaseUnreleased(
        ({ projectId, worktreeId }) =>
          projectId === scope.projectId && worktreeId === scope.worktreeId,
        TERMINAL_WORKTREE_CLEANUP_SIGNAL,
      ),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  /** Includes a lost terminal whose release the worker has not confirmed. */
  public hasLiveTerminals(scope: TerminalWorktreeScope): boolean {
    return (
      this.matching(scope).length > 0 ||
      Array.from(this.unreleased.values()).some(
        ({ worktree }) =>
          worktree.projectId === scope.projectId &&
          worktree.worktreeId === scope.worktreeId,
      )
    );
  }

  public runningWorktrees(): TerminalWorktreeScope[] {
    return Array.from(this.mirrors.values())
      .filter((mirror) => mirror.running)
      .map(({ session }) => ({
        projectId: session.projectId,
        worktreeId: session.worktreeId,
      }));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private matching({ projectId, worktreeId }: TerminalWorktreeScope): Mirror[] {
    return Array.from(this.mirrors.values()).filter(
      ({ session }) =>
        session.projectId === projectId && session.worktreeId === worktreeId,
    );
  }

  /**
   * A guarded caller may hold only so many calls queued for a shell, by
   * count as well as bytes: empty or tiny calls must not grow the queue
   * without bound. `enqueue` releases the place once the call settles.
   */
  private holdGuarded(mirror: Mirror, canCommit?: () => boolean): void {
    if (!canCommit) return;
    if (mirror.pendingGuarded >= MAX_PENDING_GUARDED_CALLS)
      throw new RemoteTerminalBusy('The terminal is busy.');
    mirror.pendingGuarded += 1;
  }

  private enqueue(
    mirror: Mirror,
    operation: string,
    call: () => Promise<unknown>,
    onFailed?: () => void,
    canCommit?: () => boolean,
    onNotSent?: () => void,
    onSettled?: (outcome: RemoteTerminalKillOutcome) => void,
  ): void {
    mirror.queue = mirror.queue.then(async () => {
      const delays = this.options.reattachDelaysMs ?? REATTACH_DELAYS_MS;
      // Every attempt so far was refused before it ran (CAN-9237).
      let unsent = true;
      const notSent = (): void => {
        onFailed?.();
        if (unsent) onNotSent?.();
        onSettled?.(unsent ? 'not-sent' : 'unknown');
      };
      for (let attempt = 0; !mirror.done; attempt += 1) {
        // A caller whose authority ended while the call waited, or before a
        // retry, sends nothing; the transport asks again once connected.
        if (canCommit?.() === false) {
          notSent();
          return;
        }
        try {
          await call();
          onSettled?.('closed');
          return;
        } catch (error) {
          if (error instanceof RemoteTerminalCallRefused) {
            notSent();
            return;
          }
          if (isGone(error)) {
            this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
            onSettled?.('closed');
            return;
          }
          // Only a call the client reports as not applied is sent again, in
          // order: a write has no idempotency key, so one with an unknown
          // outcome is never replayed.
          // Only the daemon's refusal before running it is known not to have
          // run: a kill's lost reply is retryable too, yet it may have run.
          if (!refusedBeforeRun(error)) unsent = false;
          const delay = delays[attempt];
          if (delay === undefined || !isRetryable(error)) {
            this.options.log('Daemon terminal call failed', {
              operation,
              terminalId: mirror.session.id,
              code: errorCode(error) ?? null,
            });
            notSent();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      // The shell ended while the call waited.
      onSettled?.(this.endedOutcome(mirror.session.id));
    });
    // The guarded caller's place, held by `holdGuarded`, frees as it settles.
    if (canCommit)
      mirror.queue = mirror.queue.then(() => {
        mirror.pendingGuarded -= 1;
      });
  }

  private async adopt(
    session: TerminalSession,
    scope: CanopyWorkspaceScope,
    window: {
      pid: unknown;
      capacity: number;
      marksTruncation: boolean;
      seededOffset: number;
      seed?: Buffer;
      /** Waits, bounded, until the mirror holds output up to this offset. */
      replayTo?: number;
      persisted?: Buffer;
      attribution: RemoteTerminalRecordAttribution | null;
      freshId?: boolean;
    },
  ): Promise<void> {
    let finish = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const mirror: Mirror = {
      session,
      scope,
      output: new OutputMirror(window.capacity, window.marksTruncation),
      seededOffset: window.seededOffset,
      running: false,
      processName: null,
      signalOverride: null,
      cleanupPending: false,
      releaseConfirmed: false,
      recorded: window.attribution !== null,
      persistence: window.attribution?.persistence ?? this.options.persistence,
      noCommandKills: 0,
      attaching: false,
      detached: false,
      quietTo: 0,
      readers: 0,
      pendingWriteBytes: 0,
      pendingGuarded: 0,
      progress: new Set(),
      queue: Promise.resolve(),
      exited,
      finish,
      done: false,
      reconnecting: false,
      failures: 0,
      capacityWaits: 0,
      ...(window.persisted && { persisted: window.persisted }),
      registration: this.registrations,
      freshId: window.freshId === true,
      eventsLifetime: window.freshId === true,
      progressSeq: window.seededOffset,
    };
    this.registrations += 1;
    if (window.seed) {
      const seed = window.seed.subarray(
        Math.max(0, window.seed.length - window.seededOffset),
      );
      mirror.output.append(window.seededOffset - seed.length, seed);
    }
    const adopting: { exit?: () => void } = {};
    mirror.adopting = adopting;
    this.mirrors.set(session.id, mirror);
    mirror.persistence.registerLiveSession(session);
    if (typeof window.pid === 'number' && Number.isInteger(window.pid))
      mirror.resource = this.options.resources.register(session, window.pid);
    // Items that arrived while create or restore was in flight.
    const view = this.events?.view.get(session.id);
    if (view && (view.live || mirror.freshId)) {
      mirror.eventsLifetime = true;
      this.reconcile(mirror, view);
    }
    this.ensureEvents();
    if (this.needsAttachment(mirror)) {
      // A reader until adopted: a first events snapshot would detach it and
      // drop the replay it waits for.
      mirror.readers += 1;
      try {
        await this.openAttachment(mirror);
        if (window.replayTo !== undefined)
          await this.replayed(mirror, window.replayTo);
      } finally {
        mirror.readers -= 1;
      }
    } else {
      // A replay read opens one later and reads the worker's own window.
      mirror.detached = true;
    }
    mirror.adopting = undefined;
    this.syncAttachment(mirror);
    const { exit } = adopting;
    if (exit) setTimeout(exit, 0);
  }

  private async replayed(
    mirror: Mirror,
    offset: number,
    attached: () => boolean = () => true,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let check = (): void => undefined;
    await new Promise<void>((resolve) => {
      check = (): void => {
        if (mirror.done || (attached() && mirror.output.endOffset >= offset))
          resolve();
      };
      mirror.progress.add(check);
      timer = setTimeout(resolve, REPLAY_WAIT_MS);
      check();
    });
    clearTimeout(timer);
    mirror.progress.delete(check);
  }

  private notifyProgress(mirror: Mirror): void {
    for (const check of Array.from(mirror.progress)) check();
  }

  /**
   * Main reads a terminal's bytes only while something needs them
   * (CAN-8072): status from its attachment (a session without the events
   * stream, or before its first snapshot), client persistence of its
   * output, a replay read or adoption, or a client `wantsOutput` names.
   */
  private needsAttachment(mirror: Mirror): boolean {
    return (
      this.statusSource !== 'events' ||
      !mirror.recorded ||
      mirror.readers > 0 ||
      (this.options.wantsOutput?.(mirror.session.id) ?? true)
    );
  }

  private syncAttachments(): void {
    for (const mirror of Array.from(this.mirrors.values()))
      this.syncAttachment(mirror);
  }

  /** Opens or closes the attachment to match `needsAttachment`. */
  private syncAttachment(mirror: Mirror): void {
    if (mirror.done || mirror.attaching || mirror.reconnecting) return;
    if (this.needsAttachment(mirror)) {
      if (!mirror.attachment) void this.openAttachment(mirror);
      return;
    }
    // An exit the events stream reported waits for its last bytes.
    if (!mirror.attachment || mirror.pendingExit) return;
    const { attachment } = mirror;
    mirror.attachment = undefined;
    attachment.close();
    this.detach(mirror);
  }

  /** No bytes are held while no attachment refreshes them. */
  private detach(mirror: Mirror): void {
    mirror.detached = true;
    mirror.output.clear();
    mirror.attachRunning = undefined;
  }

  private async openAttachment(mirror: Mirror): Promise<void> {
    mirror.attaching = true;
    if (mirror.detached) {
      // What it printed meanwhile reaches readers as replay, not as output.
      mirror.detached = false;
      mirror.quietTo = Math.max(
        mirror.quietTo,
        mirror.progressSeq,
        this.events?.view.get(mirror.session.id)?.outputOffset ?? 0,
      );
    }
    try {
      if (!(await this.attach(mirror, mirror.output.endOffset)))
        void this.reconnect(mirror);
    } catch (error) {
      if (isGone(error)) this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
      else void this.reconnect(mirror);
    } finally {
      mirror.attaching = false;
    }
    this.notifyProgress(mirror);
    this.syncAttachment(mirror);
  }

  /**
   * Attaches from `fromOffset`. Resolves false when the stream ended while it
   * opened and the terminal still needs another attachment: an end delivered
   * then cannot reconnect, since its caller is still attaching.
   */
  private async attach(mirror: Mirror, fromOffset: number): Promise<boolean> {
    const terminalId = mirror.session.id;
    let ended = false;
    let open = false;
    mirror.capacityRetryMs = undefined;
    let attachment: { close(): void };
    try {
      attachment = await this.options.transport.attach(
        { scope: mirror.scope, terminalId, fromOffset },
        (frame) => {
          // Closed for lack of demand: a later attachment owns the mirror.
          if (
            ended ||
            mirror.done ||
            (open && mirror.attachment !== attachment)
          )
            return;
          if (frame.kind === 'item') {
            this.receive(mirror, frame.item);
            return;
          }
          ended = true;
          if (open) mirror.attachment = undefined;
          if (mirror.done) return;
          // The events stream reported the exit: nothing more is coming.
          if (mirror.pendingExit) {
            this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
            return;
          }
          // The exit item closes a completed stream; anything else lost it.
          if (frame.error?.code === 'worker.terminal.notFound') {
            this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
            return;
          }
          // The daemon opens the stream, then ends it with the refusal.
          mirror.capacityRetryMs = capacityRetryDelay(frame.error);
          if (open) void this.reconnect(mirror);
        },
      );
    } catch (error) {
      mirror.capacityRetryMs = capacityRetryDelay(payloadOf(error));
      throw error;
    }
    if (ended || mirror.done) {
      attachment.close();
      return mirror.done;
    }
    open = true;
    mirror.attachment = attachment;
    return true;
  }

  /**
   * Reattaches from the last byte. Attempts count until an item arrives, so
   * a stream that keeps ending without progress ends the terminal as lost.
   * A capacity refusal never counts: the terminal is live, and the mirror
   * waits for a slot, its wait growing to the longest reattach delay, until
   * the terminal finishes (CAN-8038).
   */
  private async reconnect(mirror: Mirror): Promise<void> {
    if (mirror.reconnecting) return;
    mirror.reconnecting = true;
    const delays = this.options.reattachDelaysMs ?? REATTACH_DELAYS_MS;
    const longest = delays[delays.length - 1] ?? 0;
    let gone = false;
    try {
      for (;;) {
        const refused = mirror.capacityRetryMs;
        mirror.capacityRetryMs = undefined;
        let delay: number;
        if (refused !== undefined) {
          // The worker's delay, capped at the longest reattach delay.
          delay = Math.max(
            Math.min(refused, longest),
            delays[Math.min(mirror.capacityWaits, delays.length - 1)] ?? 0,
          );
          mirror.capacityWaits += 1;
        } else {
          if (mirror.failures >= delays.length) break;
          delay = delays[mirror.failures] ?? 0;
          mirror.failures += 1;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (mirror.done) return;
        if (mirror.pendingExit) break;
        // Unwanted now: the events stream still reports its status and loss.
        if (!this.needsAttachment(mirror)) {
          this.detach(mirror);
          return;
        }
        try {
          const attached = await this.attach(mirror, mirror.output.endOffset);
          if (mirror.done) return;
          // An end that arrived since it opened could not start another
          // reconnect while this one runs, so this one carries on.
          if (attached && mirror.attachment) return;
        } catch (error) {
          if (isGone(error)) {
            gone = true;
            break;
          }
        }
      }
      // It may still run on the worker: ask it to stop before ending it here.
      if (!gone && !mirror.done && !mirror.pendingExit)
        await this.releaseLost(mirror);
      this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
    } finally {
      mirror.reconnecting = false;
      this.notifyProgress(mirror);
      this.syncAttachment(mirror);
    }
  }

  /**
   * The worker's record ends it as the client does: lost, unless a kill
   * already named the reason; else the release would read as a cleanup,
   * which never restarts.
   */
  private async releaseLost(mirror: Mirror): Promise<void> {
    const { session, scope } = mirror;
    const exit = exitSignalParams(
      mirror,
      mirror.signalOverride ?? WORKER_TERMINAL_LOST_SIGNAL,
    );
    try {
      await this.options.transport.release({
        scope,
        terminalId: session.id,
        ...exit,
      });
    } catch (error) {
      if (isGone(error) || mirror.releaseConfirmed) return;
      // Intent can change while the failed release is in flight.
      const debt: LostTerminalRelease = {
        scope,
        worktree: {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
        },
        exit: exitSignalParams(
          mirror,
          mirror.signalOverride ?? WORKER_TERMINAL_LOST_SIGNAL,
        ),
      };
      mirror.releaseDebt = debt;
      this.unreleased.set(session.id, debt);
      this.options.log('Daemon terminal release failed after a lost stream', {
        terminalId: session.id,
        code: errorCode(error) ?? null,
      });
    }
  }

  /**
   * Asks again to release lost terminals the worker may still run. One whose
   * release fails stays tracked with its recorded reason, and the call
   * rejects with its failure. A `cleanupSignal` replaces a recorded reason
   * that is restorable, so a cleanup never ends a record restorable.
   */
  private async releaseUnreleased(
    matches: (worktree: TerminalWorktreeScope) => boolean,
    cleanupSignal?: string,
  ): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.unreleased)
        .filter(([, { worktree }]) => matches(worktree))
        .map(async ([terminalId, debt]) => {
          const { scope, exit } = debt;
          const sent =
            cleanupSignal === undefined
              ? exit
              : cleanupExit(exit, cleanupSignal);
          try {
            await this.options.transport.release({
              scope,
              terminalId,
              ...sent,
            });
          } catch (error) {
            if (!isGone(error)) throw error;
          }
          // A reason named while this was in flight is still owed.
          if (
            this.unreleased.get(terminalId) === debt &&
            (debt.exit === exit ||
              (debt.exit.revision === sent.revision &&
                debt.exit.exitSignal === sent.exitSignal))
          )
            this.unreleased.delete(terminalId);
        }),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  private receive(mirror: Mirror, item: WorkerTerminalAttachItem): void {
    const { session } = mirror;
    mirror.failures = 0;
    mirror.capacityWaits = 0;
    const data = Buffer.from(item.data, item.encoding);
    if (data.length > 0) {
      mirror.output.append(item.fromOffset, data);
      if (mirror.persisted && item.toOffset >= mirror.seededOffset) {
        // Output from while no client mirrored it, persisted once, in order.
        const missing = unpersistedOutput(
          mirror.persisted,
          mirror.output.before(mirror.seededOffset),
        );
        mirror.persisted = undefined;
        if (missing.length > 0)
          mirror.persistence.appendTerminalOutput(
            session.projectId,
            session.worktreeId,
            session.id,
            Buffer.from(missing),
          );
      }
      const freshFrom = Math.max(mirror.seededOffset, mirror.quietTo);
      if (item.toOffset > freshFrom) {
        const fresh =
          item.fromOffset >= freshFrom
            ? data
            : data.subarray(freshFrom - item.fromOffset);
        mirror.persistence.appendTerminalOutput(
          session.projectId,
          session.worktreeId,
          session.id,
          fresh,
        );
        this.options.emit({
          type: 'output',
          payload: {
            projectId: session.projectId,
            worktreeId: session.worktreeId,
            terminalId: session.id,
            data: new Uint8Array(fresh),
            seq: item.toOffset,
          },
        });
        mirror.attachOutputAt ??= this.now();
        if (this.statusSource === 'attach') this.noteFirstOutput(mirror);
      }
    }
    // With the events stream, running state is its alone: two sources
    // would reorder changes.
    if (item.running) {
      mirror.attachRunning = item.running;
      if (this.statusSource === 'attach')
        this.applyRunning(
          mirror,
          item.running.running,
          item.running.processName,
          item.running.interruptedByUser,
        );
    }
    // The attachment's own exit follows its last byte, so it still ends the
    // terminal at once; the events stream's may overtake it.
    if (item.exit) this.finish(mirror, item.exit.code, item.exit.signal);
    this.notifyProgress(mirror);
  }

  private applyRunning(
    mirror: Mirror,
    running: boolean,
    processName: string | null,
    interruptedByUser?: boolean,
  ): void {
    if (
      mirror.done ||
      (running === mirror.running && processName === mirror.processName)
    )
      return;
    const { session } = mirror;
    mirror.running = running;
    mirror.processName = processName;
    const event: WorkerTerminalEvent = {
      type: 'runningChanged',
      payload: {
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        terminalId: session.id,
        kind: session.kind ?? 'shell',
        running,
        processName,
        ...(interruptedByUser !== undefined && { interruptedByUser }),
      },
    };
    // The worker sends its own idle before the exit; after a kill that ends
    // no command, that idle is no completion either.
    mirror.heldIdle =
      running || !this.killEndsNoCommand(mirror) ? undefined : event;
    if (!mirror.heldIdle) this.options.emit(event);
  }

  private target(mirror: Mirror): {
    projectId: string;
    worktreeId: string;
    terminalId: string;
  } {
    const { session } = mirror;
    return {
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      terminalId: session.id,
    };
  }

  private noteFirstOutput(mirror: Mirror): void {
    if (mirror.done || mirror.firstOutputAt !== undefined) return;
    mirror.firstOutputAt = this.now();
    this.options.emit({ type: 'firstOutput', payload: this.target(mirror) });
  }

  private reportProgress(mirror: Mirror, seq: number): void {
    if (mirror.done || seq <= mirror.progressSeq) return;
    mirror.progressSeq = seq;
    this.options.emit({
      type: 'outputProgress',
      payload: { ...this.target(mirror), seq },
    });
  }

  /**
   * The events stream reported this lifetime's exit. It can overtake the
   * attachment's last bytes, which Remote Control and the replay still
   * need, so an open attachment has a bounded wait to deliver its own exit.
   */
  private exitFromEvents(
    mirror: Mirror,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (mirror.done || mirror.pendingExit) return;
    mirror.pendingExit = { exitCode, signal };
    if (
      !mirror.attachment &&
      !mirror.attaching &&
      !mirror.adopting &&
      !mirror.reconnecting
    ) {
      this.finish(mirror, exitCode, signal);
      return;
    }
    mirror.exitDrain = setTimeout(() => {
      this.finish(mirror, exitCode, signal);
    }, EXIT_DRAIN_MS);
  }

  /** Brings a mirror to what the events stream reports for its lifetime. */
  private reconcile(mirror: Mirror, view: TerminalView): void {
    if (view.firstOutputAt !== undefined) this.noteFirstOutput(mirror);
    if (view.live) {
      this.applyRunning(mirror, view.running, view.processName);
      this.reportProgress(mirror, view.outputOffset);
    } else if (view.exit) {
      this.exitFromEvents(mirror, view.exit.exitCode, view.exit.signal);
    }
  }

  /**
   * Opens main's events stream while it mirrors a terminal (CAN-8071). One
   * stream serves every terminal; it closes with the last mirror, so an idle
   * daemon is never held open by it.
   */
  private ensureEvents(): void {
    const { transport } = this.options;
    if (
      !transport.events ||
      this.statusSource === 'attach' ||
      this.events ||
      this.eventsRetry !== undefined ||
      this.mirrors.size === 0
    )
      return;
    const stream: EventsStream = {
      opened: this.registrations,
      view: new Map(),
      ended: false,
    };
    this.events = stream;
    transport
      .events({}, (frame) => {
        this.receiveEvents(stream, frame);
      })
      .then(
        (handle) => {
          if (handle === null) {
            if (this.events !== stream) return;
            this.events = undefined;
            this.useAttachStatus();
            return;
          }
          if (this.events !== stream || stream.ended) {
            handle.close();
            return;
          }
          stream.handle = handle;
        },
        (error: unknown) => {
          if (this.events !== stream) return;
          this.events = undefined;
          this.options.log('Daemon terminal events stream failed to open', {
            code: errorCode(error) ?? null,
          });
          this.retryEvents();
        },
      );
  }

  /**
   * The session does not serve the stream, or it keeps failing: status comes
   * from the attachments until the last mirror ends.
   */
  private useAttachStatus(): void {
    if (this.statusSource === 'attach') return;
    this.statusSource = 'attach';
    for (const mirror of Array.from(this.mirrors.values())) {
      const running = mirror.attachRunning;
      if (running)
        this.applyRunning(
          mirror,
          running.running,
          running.processName,
          running.interruptedByUser,
        );
      if (mirror.attachOutputAt !== undefined) this.noteFirstOutput(mirror);
    }
    this.syncAttachments();
  }

  private retryEvents(delayMs?: number): void {
    if (this.mirrors.size === 0 || this.eventsRetry !== undefined) return;
    const delays = this.options.reattachDelaysMs ?? REATTACH_DELAYS_MS;
    // Opens and ends without a snapshot: frozen status would be worse.
    if (delayMs === undefined && this.eventsFailures >= delays.length) {
      this.useAttachStatus();
      return;
    }
    const delay =
      delayMs ?? delays[Math.min(this.eventsFailures, delays.length - 1)] ?? 0;
    this.eventsFailures += 1;
    this.eventsRetry = setTimeout(() => {
      this.eventsRetry = undefined;
      this.ensureEvents();
    }, delay);
  }

  /** With the last mirror: the next one asks the session it then finds. */
  private closeEvents(): void {
    clearTimeout(this.eventsRetry);
    this.eventsRetry = undefined;
    this.eventsFailures = 0;
    if (this.options.transport.events) this.statusSource = 'pending';
    const stream = this.events;
    this.events = undefined;
    if (!stream) return;
    stream.ended = true;
    stream.handle?.close();
  }

  private receiveEvents(
    stream: EventsStream,
    frame: RemoteTerminalEventsFrame,
  ): void {
    if (this.events !== stream || stream.ended) return;
    if (frame.kind === 'end') {
      stream.ended = true;
      this.events = undefined;
      // A stream that fell behind reopens at once for a fresh snapshot.
      this.retryEvents(
        frame.error?.code === 'worker.terminal.snapshotRequired'
          ? 0
          : undefined,
      );
      return;
    }
    const { item } = frame;
    if (item.type === 'snapshot') {
      this.applySnapshot(stream, item);
      return;
    }
    const { view } = stream;
    const mirror = this.mirrors.get(item.terminalId);
    const own = mirror?.eventsLifetime === true ? mirror : undefined;
    switch (item.type) {
      case 'added':
        view.set(item.terminalId, {
          live: true,
          running: false,
          processName: null,
          outputOffset: 0,
        });
        if (mirror) mirror.eventsLifetime = true;
        return;
      case 'running': {
        const entry = view.get(item.terminalId);
        if (entry?.live) {
          entry.running = item.running;
          entry.processName = item.processName;
        }
        if (own)
          this.applyRunning(
            own,
            item.running,
            item.processName,
            item.interruptedByUser,
          );
        return;
      }
      case 'firstOutput': {
        const entry = view.get(item.terminalId);
        if (entry?.live) entry.firstOutputAt = item.at;
        if (!own) return;
        this.noteFirstOutput(own);
        // Its offset follows within a second; at least one byte arrived.
        this.reportProgress(
          own,
          Math.max(entry?.outputOffset ?? 0, own.progressSeq) + 1,
        );
        return;
      }
      case 'output': {
        const entry = view.get(item.terminalId);
        if (entry?.live)
          entry.outputOffset = Math.max(entry.outputOffset, item.outputOffset);
        if (own) this.reportProgress(own, item.outputOffset);
        return;
      }
      case 'exit':
        // Reinserted, so the oldest exits are the first pruned.
        view.delete(item.terminalId);
        view.set(item.terminalId, {
          live: false,
          running: false,
          processName: null,
          outputOffset: item.outputOffset,
          exit: { exitCode: item.exitCode, signal: item.signal },
        });
        this.pruneView(view);
        if (own) this.exitFromEvents(own, item.exitCode, item.signal);
        return;
      case 'interruptHint':
        // A hint only: the Claude service applies its own turn state.
        if (own)
          this.options.emit({
            type: 'interruptHint',
            payload: this.target(own),
          });
        return;
    }
  }

  /**
   * Bounds the view on a long-lived stream: an exit other clients' terminals
   * leave, or one main already ended, is only kept as the worker keeps its
   * recent exits.
   */
  private pruneView(view: Map<string, TerminalView>): void {
    let excess =
      view.size -
      WORKER_TERMINAL_EVENTS_MAX_TERMINALS -
      WORKER_TERMINAL_EVENTS_MAX_RECENT_EXITS;
    for (const [terminalId, entry] of view) {
      if (excess <= 0) return;
      if (entry.live || this.mirrors.has(terminalId)) continue;
      view.delete(terminalId);
      excess -= 1;
    }
  }

  /**
   * A snapshot replaces the stream's view. A terminal mirrored before the
   * stream opened started before the snapshot was taken, so one it lacks,
   * live or among the recent exits, is lost; a later mirror waits for its
   * own items.
   */
  private applySnapshot(
    stream: EventsStream,
    snapshot: Extract<WorkerTerminalEventsItem, { type: 'snapshot' }>,
  ): void {
    this.statusSource = 'events';
    this.eventsFailures = 0;
    const { view } = stream;
    view.clear();
    for (const terminal of snapshot.terminals)
      view.set(terminal.terminalId, {
        live: true,
        running: terminal.running,
        processName: terminal.processName,
        outputOffset: terminal.outputOffset,
        ...(terminal.firstOutputAt !== undefined && {
          firstOutputAt: terminal.firstOutputAt,
        }),
      });
    // Oldest first: a later exit of the same id replaces an earlier one.
    for (const exit of snapshot.recentExits)
      if (!view.get(exit.terminalId)?.live)
        view.set(exit.terminalId, {
          live: false,
          running: false,
          processName: null,
          outputOffset: exit.outputOffset,
          exit: { exitCode: exit.exitCode, signal: exit.signal },
        });
    // A full snapshot may omit live terminals, so an absence proves nothing.
    const complete =
      snapshot.terminals.length < WORKER_TERMINAL_EVENTS_MAX_TERMINALS;
    for (const mirror of Array.from(this.mirrors.values())) {
      const entry = view.get(mirror.session.id);
      if (mirror.registration < stream.opened) {
        mirror.eventsLifetime = true;
        if (entry) this.reconcile(mirror, entry);
        else if (complete)
          this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
      } else if (entry && (entry.live || mirror.freshId)) {
        mirror.eventsLifetime = true;
        this.reconcile(mirror, entry);
      }
    }
    // Status no longer needs the attachments: only demand keeps one open.
    this.syncAttachments();
  }

  private finish(
    mirror: Mirror,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (mirror.done) return;
    mirror.done = true;
    clearTimeout(mirror.exitDrain);
    // A loss main inferred, when the events stream already reported the exit.
    const exit =
      signal === WORKER_TERMINAL_LOST_SIGNAL && mirror.pendingExit
        ? mirror.pendingExit
        : { exitCode, signal };
    const { session } = mirror;
    const last: TerminalAttachResponse = {
      session,
      replay: mirror.output.replay(),
      seq: mirror.output.endOffset,
    };
    if (this.mirrors.get(session.id) === mirror)
      this.mirrors.delete(session.id);
    // This lifetime is over here: a recreate under its id must not read the
    // stream's live entry, whose exit may still be on its way.
    const viewed = this.events?.view.get(session.id);
    if (viewed) viewed.live = false;
    if (this.mirrors.size === 0) this.closeEvents();
    this.notifyProgress(mirror);
    mirror.attachment?.close();
    mirror.attachment = undefined;
    mirror.resource?.unregister();
    mirror.resource = undefined;
    const announce = (): void => {
      const outer = this.ending;
      this.ending = last;
      try {
        this.announceExit(
          mirror,
          exit.exitCode,
          mirror.signalOverride ??
            (mirror.cleanupPending &&
            exit.signal !== WORKER_TERMINAL_LOST_SIGNAL
              ? TERMINAL_WORKTREE_CLEANUP_SIGNAL
              : exit.signal),
          // `signal`, not the override: an override can outlive a failed kill.
          this.killEndsNoCommand(mirror) || exitEndsNoCommand(exit.signal),
        );
      } finally {
        this.ending = outer;
      }
    };
    if (mirror.adopting) mirror.adopting.exit = announce;
    else announce();
  }

  private killEndsNoCommand(mirror: Mirror): boolean {
    return this.shuttingDown || mirror.noCommandKills > 0;
  }

  /** The terminal may have outlived the kill, so a held idle was real. */
  private noCommandKillFailed(mirror: Mirror): void {
    mirror.noCommandKills -= 1;
    const held = mirror.heldIdle;
    if (!held || mirror.done || this.killEndsNoCommand(mirror)) return;
    mirror.heldIdle = undefined;
    this.options.emit(held);
  }

  private announceExit(
    mirror: Mirror,
    exitCode: number | null,
    resolvedSignal: string | null,
    endsNoCommand: boolean,
  ): void {
    const { session } = mirror;
    if ((mirror.running || mirror.processName !== null) && !endsNoCommand) {
      mirror.running = false;
      mirror.processName = null;
      this.options.emit({
        type: 'runningChanged',
        payload: {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          terminalId: session.id,
          kind: session.kind ?? 'shell',
          running: false,
          processName: null,
        },
      });
    }
    this.options.emit({
      type: 'exit',
      payload: {
        projectId: session.projectId,
        worktreeId: session.worktreeId,
        terminalId: session.id,
        kind: session.kind ?? 'shell',
        exitCode,
        signal: resolvedSignal,
      },
    });
    mirror.persistence.markTerminalExited(
      session.projectId,
      session.worktreeId,
      session.id,
      exitCode,
      resolvedSignal,
    );
    mirror.finish();
  }
}

/** A revision 2 exit reason, for a terminal the worker's record keeps. */
function exitSignalParams(
  mirror: Mirror,
  exitSignal: string | undefined,
): { revision?: 2; exitSignal?: string } {
  return mirror.recorded && exitSignal !== undefined
    ? { revision: WORKER_TERMINAL_RECORD_SCHEMA_REVISION, exitSignal }
    : {};
}

/** A deliberate close the client recorded, such as user-close, stands. */
function cleanupExit(
  exit: { revision?: 2; exitSignal?: string },
  cleanupSignal: string,
): { revision?: 2; exitSignal?: string } {
  return exit.revision !== undefined &&
    isRestorableExitSignal(exit.exitSignal ?? null)
    ? { revision: exit.revision, exitSignal: cleanupSignal }
    : exit;
}

/** The client session a revision 2 create or restore attributes. */
function recordAttributionOf(
  request: RemoteTerminalCreate | RemoteTerminalRecreate,
  createdAt: number,
): WorkerTerminalRecordAttribution {
  const managed = 'managed' in request ? request.managed : undefined;
  return {
    // Host paths, as the call's own `shell` and a restore snapshot's launch
    // inputs are: the exception WorkerTerminalRecordAttributionSchema records.
    shell: request.shell.shell,
    shellBasename: request.shell.shellBasename,
    cwd: request.cwd,
    createdAt,
    ...(request.initialCommand !== undefined && {
      initialCommand: request.initialCommand,
    }),
    ...(managed
      ? {
          kind: managed.kind,
          title: managed.title,
          ...(managed.focusOnSpawn !== undefined && {
            focusOnSpawn: managed.focusOnSpawn,
          }),
          ...(managed.chatId !== undefined && { chatId: managed.chatId }),
          ...(managed.sessionKey !== undefined && {
            sessionKey: managed.sessionKey,
          }),
        }
      : { kind: 'shell' }),
  };
}

function environmentParams(
  environment: TerminalEnvironment,
): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (value !== undefined) params[name] = value;
  return params;
}
