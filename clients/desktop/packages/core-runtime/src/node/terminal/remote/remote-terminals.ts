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

export type RemoteTerminalEventsFrame =
  | { kind: 'item'; item: WorkerTerminalEventsItem }
  | {
      kind: 'end';
      outcome: 'completed' | 'cancelled' | 'error';
      error: { kind: string; code?: string } | null;
    };

export class RemoteTerminalCallRefused extends Error {}

export class RemoteTerminalBusy extends Error {}

export type RemoteTerminalKillOutcome = 'closed' | 'not-sent' | 'unknown';
const MAX_PENDING_WRITE_BYTES = 1024 * 1024;
const MAX_PENDING_GUARDED_CALLS = 64;

export interface RemoteTerminalTransport {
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
  readonly persistence: TerminalPersistencePort;
  readonly resources: TerminalResourcePort;
  readonly emit: (event: WorkerTerminalEvent) => void;
  readonly log: (message: string, details: Record<string, unknown>) => void;
  readonly now?: () => number;
  readonly reattachDelaysMs?: readonly number[];
  readonly createIdempotencyKey: () => string;
  readonly recordAttribution?: (launch: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<RemoteTerminalRecordAttribution | null>;
  readonly wantsOutput?: (terminalId: string) => boolean;
}

export interface RemoteTerminalRecordAttribution {
  readonly client: WorkerTerminalRecordClient;
  readonly persistence: TerminalPersistencePort;
}

export interface RemoteTerminalLaunch {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly scope: CanopyWorkspaceScope;
  readonly cwdRootId: string;
  readonly cwdRelativePath: string;
  readonly cwd: string;
  readonly shell: ResolvedTerminalShell;
  readonly environment: TerminalEnvironment;
  readonly cols: number;
  readonly rows: number;
  readonly initialCommand?: string;
  readonly onMirrored?: () => void;
}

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
  readonly scrollback: string;
}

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

  public clear(): void {
    this.bytes = Buffer.alloc(0);
    this.end = 0;
  }

  public before(offset: number): Buffer {
    return this.bytes.subarray(
      0,
      Math.max(0, this.bytes.length - Math.max(0, this.end - offset)),
    );
  }
}

function unpersistedOutput(persisted: Buffer, window: Buffer): Buffer {
  if (persisted.length === 0) return window;
  const overlap = windowStartEndingScrollback(persisted, window);
  if (overlap > 0) return window.subarray(overlap);
  const contained = window.lastIndexOf(persisted);
  return contained >= 0
    ? window.subarray(contained + persisted.length)
    : window;
}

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
  pendingWriteBytes: number;
  writeOutcomeUnknown?: true;
  pendingGuarded: number;
  readonly scope: CanopyWorkspaceScope;
  readonly output: OutputMirror;
  readonly seededOffset: number;
  running: boolean;
  processName: string | null;
  signalOverride: string | null;
  cleanupPending: boolean;
  releaseConfirmed: boolean;
  releaseDebt?: LostTerminalRelease;
  releasing?: Promise<void>;
  readonly recorded: boolean;
  readonly persistence: TerminalPersistencePort;
  noCommandKills: number;
  heldIdle?: WorkerTerminalEvent;
  resource?: TerminalResourceHandle;
  attachment?: { close(): void };
  attaching: boolean;
  detached: boolean;
  quietTo: number;
  readers: number;
  queue: Promise<void>;
  readonly exited: Promise<void>;
  finish: () => void;
  done: boolean;
  reconnecting: boolean;
  failures: number;
  capacityRetryMs?: number;
  capacityWaits: number;
  readonly progress: Set<() => void>;
  persisted?: Buffer;
  adopting?: { exit?: () => void };
  readonly registration: number;
  readonly freshId: boolean;
  eventsLifetime: boolean;
  attachRunning?: NonNullable<WorkerTerminalAttachItem['running']>;
  attachOutputAt?: number;
  firstOutputAt?: number;
  progressSeq: number;
  pendingExit?: { exitCode: number | null; signal: string | null };
  exitDrain?: ReturnType<typeof setTimeout>;
}

interface TerminalView {
  live: boolean;
  running: boolean;
  processName: string | null;
  outputOffset: number;
  firstOutputAt?: number;
  exit?: { exitCode: number | null; signal: string | null };
}

interface EventsStream {
  readonly opened: number;
  readonly view: Map<string, TerminalView>;
  handle?: { close(): void };
  ended: boolean;
}

type StatusSource = 'pending' | 'events' | 'attach';

const REATTACH_DELAYS_MS = [100, 500, 2_000];
const KILL_EXIT_WAIT_MS = 3_000;
const REPLAY_WAIT_MS = 5_000;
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

export class RemoteTerminals {
  private readonly mirrors = new Map<string, Mirror>();
  private ending: TerminalAttachResponse | undefined;

  private shuttingDown = false;

  private readonly unreleased = new Map<string, LostTerminalRelease>();

  private readonly starts = new Set<Promise<TerminalSession>>();

  private readonly restoring = new Map<string, Promise<TerminalSession>>();

  private killing: Promise<void> | undefined;

  private statusSource: StatusSource;

  private events: EventsStream | undefined;

  private eventsRetry: ReturnType<typeof setTimeout> | undefined;

  private eventsFailures = 0;

  private registrations = 0;

  public constructor(private readonly options: RemoteTerminalsOptions) {
    this.statusSource = options.transport.events ? 'pending' : 'attach';
  }

  public has(terminalId: string): boolean {
    return this.mirrors.has(terminalId);
  }

  public inputSettled(terminalId: string): boolean {
    const mirror = this.mirrors.get(terminalId);
    return mirror?.pendingWriteBytes === 0 && !mirror.writeOutcomeUnknown;
  }

  public hasOutput(terminalId: string): boolean {
    return this.mirrors.get(terminalId)?.firstOutputAt !== undefined;
  }

  public reportsProgress(terminalId: string): boolean {
    return this.statusSource === 'events' && this.mirrors.has(terminalId);
  }

  public count(): number {
    return this.mirrors.size;
  }

  public get(terminalId: string): TerminalSession | null {
    return this.mirrors.get(terminalId)?.session ?? null;
  }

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

  public endingReplay(terminalId: string): TerminalAttachResponse | null {
    return this.ending?.session.id === terminalId ? this.ending : null;
  }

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

  public onProgress(terminalId: string, listener: () => void): () => void {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror) return () => undefined;
    mirror.progress.add(listener);
    return () => {
      mirror.progress.delete(listener);
    };
  }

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

  public outputDemandChanged(terminalId?: string): void {
    if (terminalId === undefined) {
      this.syncAttachments();
      return;
    }
    const mirror = this.mirrors.get(terminalId);
    if (mirror) this.syncAttachment(mirror);
  }

  public readsOutput(terminalId: string): boolean {
    return this.mirrors.get(terminalId)?.attachment !== undefined;
  }

  public replayText(terminalId: string): string | null {
    return this.mirrors.get(terminalId)?.output.text() ?? null;
  }

  public create(request: RemoteTerminalCreate): Promise<TerminalSession> {
    return this.starting(this.createOnce(request));
  }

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
    await this.adopt(session, request, {
      pid: created.pid,
      capacity: TERMINAL_REPLAY_BUFFER_MAX_BYTES,
      marksTruncation: false,
      seededOffset: 0,
      attribution,
      freshId: true,
    });
    return session;
  }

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
      await this.adopt(session, request, {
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
      await this.adopt(session, request, {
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
    const marker = buildRestoreMarker(request.scrollback.length > 0);
    this.options.persistence.appendTerminalOutput(
      session.projectId,
      session.worktreeId,
      session.id,
      marker,
    );
    await this.adopt(session, request, {
      pid: restored.pid,
      capacity:
        TERMINAL_RESTORED_REPLAY_MAX_BYTES - TRUNCATION_MARKER_BYTES.length,
      marksTruncation: true,
      seededOffset: restored.outputOffset,
      seed: Buffer.concat([Buffer.from(request.scrollback, 'utf8'), marker]),
      attribution: null,
    });
    return session;
  }

  public write(
    terminalId: string,
    data: string,
    canCommit?: () => boolean,
    onNotSent?: () => void,
    onSettled?: (taken: boolean) => void,
  ): void {
    const mirror = this.mirrors.get(terminalId);
    if (!mirror || data === '') {
      onSettled?.(mirror !== undefined);
      return;
    }
    const bytes = Buffer.byteLength(data, 'utf8');
    if (canCommit && mirror.pendingWriteBytes + bytes > MAX_PENDING_WRITE_BYTES)
      throw new RemoteTerminalBusy('The terminal is busy.');
    this.holdGuarded(mirror, canCommit);
    mirror.pendingWriteBytes += bytes;
    let taken = false;
    this.enqueue(
      mirror,
      'write',
      async () => {
        await this.options.transport.write(
          {
            scope: mirror.scope,
            terminalId,
            input: data,
            encoding: 'utf8',
          },
          canCommit,
        );
        taken = true;
      },
      undefined,
      canCommit,
      onNotSent,
      (outcome) => {
        if (outcome === 'unknown') mirror.writeOutcomeUnknown = true;
      },
    );
    mirror.queue = mirror.queue.then(() => {
      mirror.pendingWriteBytes -= bytes;
      onSettled?.(taken);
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

  private endedOutcome(terminalId: string): RemoteTerminalKillOutcome {
    return this.unreleased.has(terminalId) ? 'unknown' : 'closed';
  }

  public killWorktree(scope: TerminalWorktreeScope): void {
    for (const mirror of this.matching(scope))
      this.kill(mirror.session.id, TERMINAL_WORKTREE_CLEANUP_SIGNAL);
    for (const debt of this.unreleased.values())
      if (
        debt.worktree.projectId === scope.projectId &&
        debt.worktree.worktreeId === scope.worktreeId
      )
        debt.exit = cleanupExit(debt.exit, TERMINAL_WORKTREE_CLEANUP_SIGNAL);
  }

  public killAll(options?: TerminalKillAllOptions): Promise<void> {
    if (options) this.shuttingDown = true;
    if (this.killing) return this.killing;
    const mirrors = Array.from(this.mirrors.values());
    for (const mirror of mirrors) this.killFor(mirror, options);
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
        this.releaseUnreleased(() => true).catch(() => undefined),
      ]).then(() => undefined),
      KILL_EXIT_WAIT_MS,
    ).finally(() => {
      if (this.killing === killing) this.killing = undefined;
    });
    this.killing = killing;
    return killing;
  }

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
      let unsent = true;
      const notSent = (): void => {
        onFailed?.();
        if (unsent) onNotSent?.();
        onSettled?.(unsent ? 'not-sent' : 'unknown');
      };
      for (let attempt = 0; !mirror.done; attempt += 1) {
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
      onSettled?.(this.endedOutcome(mirror.session.id));
    });
    if (canCommit)
      mirror.queue = mirror.queue.then(() => {
        mirror.pendingGuarded -= 1;
      });
  }

  private async adopt(
    session: TerminalSession,
    { scope, onMirrored }: RemoteTerminalLaunch,
    window: {
      pid: unknown;
      capacity: number;
      marksTruncation: boolean;
      seededOffset: number;
      seed?: Buffer;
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
    onMirrored?.();
    mirror.persistence.registerLiveSession(session);
    if (typeof window.pid === 'number' && Number.isInteger(window.pid))
      mirror.resource = this.options.resources.register(session, window.pid);
    const view = this.events?.view.get(session.id);
    if (view && (view.live || mirror.freshId)) {
      mirror.eventsLifetime = true;
      this.reconcile(mirror, view);
    }
    this.ensureEvents();
    if (this.needsAttachment(mirror)) {
      mirror.readers += 1;
      try {
        await this.openAttachment(mirror);
        if (window.replayTo !== undefined)
          await this.replayed(mirror, window.replayTo);
      } finally {
        mirror.readers -= 1;
      }
    } else {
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

  private syncAttachment(mirror: Mirror): void {
    if (mirror.done || mirror.attaching || mirror.reconnecting) return;
    if (this.needsAttachment(mirror)) {
      if (!mirror.attachment) void this.openAttachment(mirror);
      return;
    }
    if (!mirror.attachment || mirror.pendingExit) return;
    const { attachment } = mirror;
    mirror.attachment = undefined;
    attachment.close();
    this.detach(mirror);
  }

  private detach(mirror: Mirror): void {
    mirror.detached = true;
    mirror.output.clear();
    mirror.attachRunning = undefined;
  }

  private async openAttachment(mirror: Mirror): Promise<void> {
    mirror.attaching = true;
    if (mirror.detached) {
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
          if (mirror.pendingExit) {
            this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
            return;
          }
          if (frame.error?.code === 'worker.terminal.notFound') {
            this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
            return;
          }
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
        if (!this.needsAttachment(mirror)) {
          this.detach(mirror);
          return;
        }
        try {
          const attached = await this.attach(mirror, mirror.output.endOffset);
          if (mirror.done) return;
          if (attached && mirror.attachment) return;
        } catch (error) {
          if (isGone(error)) {
            gone = true;
            break;
          }
        }
      }
      if (!gone && !mirror.done && !mirror.pendingExit)
        await this.releaseLost(mirror);
      this.finish(mirror, null, WORKER_TERMINAL_LOST_SIGNAL);
    } finally {
      mirror.reconnecting = false;
      this.notifyProgress(mirror);
      this.syncAttachment(mirror);
    }
  }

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

  private reconcile(mirror: Mirror, view: TerminalView): void {
    if (view.firstOutputAt !== undefined) this.noteFirstOutput(mirror);
    if (view.live) {
      this.applyRunning(mirror, view.running, view.processName);
      this.reportProgress(mirror, view.outputOffset);
    } else if (view.exit) {
      this.exitFromEvents(mirror, view.exit.exitCode, view.exit.signal);
    }
  }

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
        if (own)
          this.options.emit({
            type: 'interruptHint',
            payload: {
              ...this.target(own),
              ...(item.repeated === true && { repeated: true }),
            },
          });
        return;
    }
  }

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
    for (const exit of snapshot.recentExits)
      if (!view.get(exit.terminalId)?.live)
        view.set(exit.terminalId, {
          live: false,
          running: false,
          processName: null,
          outputOffset: exit.outputOffset,
          exit: { exitCode: exit.exitCode, signal: exit.signal },
        });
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

function exitSignalParams(
  mirror: Mirror,
  exitSignal: string | undefined,
): { revision?: 2; exitSignal?: string } {
  return mirror.recorded && exitSignal !== undefined
    ? { revision: WORKER_TERMINAL_RECORD_SCHEMA_REVISION, exitSignal }
    : {};
}

function cleanupExit(
  exit: { revision?: 2; exitSignal?: string },
  cleanupSignal: string,
): { revision?: 2; exitSignal?: string } {
  return exit.revision !== undefined &&
    isRestorableExitSignal(exit.exitSignal ?? null)
    ? { revision: exit.revision, exitSignal: cleanupSignal }
    : exit;
}

function recordAttributionOf(
  request: RemoteTerminalCreate | RemoteTerminalRecreate,
  createdAt: number,
): WorkerTerminalRecordAttribution {
  const managed = 'managed' in request ? request.managed : undefined;
  return {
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
