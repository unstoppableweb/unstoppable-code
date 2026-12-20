import { randomUUID } from 'node:crypto';
import { WORKER_TERMINAL_LOST_SIGNAL } from '@canopy/protocol/canopy-core';
import {
  TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
  TERMINAL_WORKTREE_CLEANUP_SIGNAL,
} from '@canopy/protocol/terminal';
import type { SpawnFailureDetails } from '../../../runtime/errors';
import { isRestorableExitSignal } from '../engine';
import type { TerminalRecordRegistration } from '../record/authority';
import {
  isTerminalHostMessage,
  type TerminalHostMessage,
  type TerminalHostError,
  type TerminalHostEvent,
  type TerminalHostExit,
  type TerminalHostInputMessage,
  type TerminalHostItem,
  type TerminalHostReport,
  type TerminalHostLaunch,
  type TerminalHostRequest,
  type TerminalHostTerminal,
} from './protocol';

/** A launched terminal host, as the execution host port reports it. */
export interface TerminalHostProcess {
  /** Why the host never started, set before its `exit` (CAN-7113). */
  readonly startFailure?: SpawnFailureDetails | undefined;
  postMessage(message: TerminalHostInputMessage): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export interface TerminalHostAttachmentSink {
  item(item: TerminalHostItem, attachmentId: string): void;
  end(outcome: 'completed' | 'cancelled', offset: number): void;
}

export interface TerminalHostSupervisorOptions {
  /** Starts a new terminal host process. */
  readonly launch: () => TerminalHostProcess;
  /** Bounds every request but `release` and `stop`; a host past it is stopped. */
  readonly requestTimeoutMs?: number;
  /**
   * How long a host with no terminals, attachments or requests stays up
   * before it stops; the next request starts another. Default 5 s.
   */
  readonly idleStopMs?: number;
  /**
   * Records ownership of a terminal's PTY process group as soon as its PID is
   * known, adopting spawn-time `(pid, startTime)` members when provided so
   * fallback signaling can verify process identity even after leader exit.
   */
  readonly ownProcessGroup?: (
    pid: number,
    members?: ReadonlyArray<readonly [number, string]>,
  ) => void;
  /**
   * Releases ownership of a terminal's PTY process group once confirmed gone
   * without fallback signaling.
   */
  readonly releaseProcessGroup?: (pid: number) => void;
  /**
   * Ends a terminal's PTY process group that outlived its host. Each PTY is
   * its own session, so ending the host's tree does not reach it.
   */
  readonly killProcessGroup?: (pid: number) => void;
  /** Host platform (`'win32'` retires the host on cancelled-create release). */
  readonly platform?: NodeJS.Platform;
  /** Observes each host that ended, with the terminals it took with it. */
  readonly onHostExit?: (report: {
    readonly code: number;
    readonly lost: readonly string[];
    readonly expected: boolean;
  }) => void;
}

/** A host request that failed, typed by the host or by its supervisor. */
export class TerminalHostRequestError extends Error {
  public constructor(
    public readonly error: TerminalHostError,
    /** The host's spawn failure, when it never started (CAN-7113). */
    public readonly startFailure?: SpawnFailureDetails,
  ) {
    super(error.message);
    this.name = 'TerminalHostRequestError';
  }
}

/** A request its caller aborted before the host answered it. */
const abortedRequest = (): TerminalHostRequestError =>
  new TerminalHostRequestError({
    code: 'unavailable',
    message: 'The terminal host request was aborted.',
  });

const failedRequest = (message: string): TerminalHostRequestError =>
  new TerminalHostRequestError({ code: 'failed', message });
const keyOf = (id: string, lt?: number): string => `${id}\u0000${lt ?? 0}`;
const createdOf = (v: unknown): TerminalHostTerminal | undefined =>
  isHostTerminal(v)
    ? v
    : isRecord(v) && v.recreated === true && isHostTerminal(v.terminal)
      ? v.terminal
      : undefined;

const REQUEST_TIMEOUT_MS = 15_000;
const IDLE_STOP_MS = 5_000;
const MAX_EARLY_EXITS = 64;
const MAX_RECENT_EXITS = 256;
// Matches DEFAULT_MAX_LIVE_TERMINALS so timed-out creates never evict PIDs.
const MAX_ADMITTED_CREATES = 128;
const CANCELLED_RELEASE_RETRY_DELAYS_MS = [50, 150] as const;
// `release` drains a process tree for up to 5 s; `stop` waits 3 s for exits.
const SLOW_REQUEST_TIMEOUT_MS = 30_000;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  readonly terminalId?: string;
  /** A recreate restore that can still register a replacement lifetime. */
  readonly recreate?: true;
}

/** A PTY exit; the host's own exits confirm their final output offset. */
type RetainedExit = TerminalHostExit & { outputOffset?: number };

interface AttachmentRoute {
  readonly terminalId: string;
  lifetimeId: number;
  awaitingReply: boolean;
  /** At most one exit held until the attach reply supplies its lifetime. */
  pendingExit?: { lifetimeId: number; exit: RetainedExit };
  readonly sink: TerminalHostAttachmentSink;
  offset: number;
}

interface LiveHost {
  readonly process: TerminalHostProcess;
  readonly pending: Map<number, Pending>;
  /** Each live terminal's PTY pid, kept so a host fault cannot orphan it. */
  readonly terminals: Map<string, number | null>;
  readonly lifetimes: Map<string, number>;
  /** Local authority handles never cross the host's structured-clone channel. */
  readonly registrations: Map<string, TerminalRecordRegistration>;
  readonly acknowledgedExitSignals: Map<string, string>;
  /**
   * Exits that arrived with, or before, the response that registers their
   * terminal: announced once it is registered, never as a live terminal.
   */
  readonly early: Map<string, TerminalHostEvent>;
  /** Reports received before create/restore installs its attribution. */
  readonly earlyReports: Map<string, TerminalHostReport[]>;
  openings: number;
  /** Counts exits; each terminal's latest is kept, so a reply can tell. */
  exitCount: number;
  readonly exits: Map<string, number>;
  readonly attachments: Map<string, AttachmentRoute>;
  /** Final exits retained only while that lifetime has open attachments. */
  readonly attachmentExits: Map<string, RetainedExit>;
  readonly ownedPids: Map<string, number | null>;
  /** Lifetimes cancelled during create and hidden/suppressed until drained or host exit. */
  readonly cancelledLifetimes: Set<string>;
  /** Bounded retry timers for failed cancelled-create releases. */
  readonly cleanupTimers: Set<ReturnType<typeof setTimeout>>;
  /** PIDs declared to `ownProcessGroup` on this host. */
  readonly declaredPids: Set<number>;
  /** PIDs currently handed to `killProcessGroup` on this host. */
  readonly signaledPids: Set<number>;
  /** Lifetimes (`id\0lifetime`) already signaled on this host (single-signal per lifetime). */
  readonly signaledKeys: Set<string>;
  inFlightCreates: number;
  readonly releasing: Map<
    string,
    { p: Promise<boolean>; n: number; ok: boolean }
  >;
  readonly timedOutOpenings: Map<number, string | undefined>;
  exited: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validGroupMembers(
  value: unknown,
): ReadonlyArray<readonly [number, string]> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const members: Array<readonly [number, string]> = [];
  for (const entry of value as unknown[]) {
    if (members.length >= 1_024) break;
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [pid, start] = entry as unknown[];
    if (
      typeof pid === 'number' &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof start === 'string' &&
      start.length > 0 &&
      start.length <= 64
    )
      members.push([pid, start]);
  }
  return members.length > 0 ? members : undefined;
}

function isHostTerminal(value: unknown): value is TerminalHostTerminal {
  return (
    isRecord(value) &&
    isRecord(value.session) &&
    typeof value.session.id === 'string' &&
    typeof value.cols === 'number' &&
    typeof value.rows === 'number' &&
    typeof value.outputOffset === 'number' &&
    typeof value.running === 'boolean'
  );
}

function hostTerminal(value: unknown): TerminalHostTerminal {
  if (!isHostTerminal(value))
    throw new TerminalHostRequestError({
      code: 'failed',
      message: 'The terminal host returned an invalid terminal.',
    });
  return value;
}

/**
 * Supervises the terminal host process (CAN-5088): starts it on first use,
 * routes requests, attachment items and events, and restarts it on the next
 * request after it ends. A host that ends under its terminals reports each of
 * them lost: an `exit` event precedes each open attachment's exit item and
 * completion, so no client waits on output that will never come. That item
 * carries the PTY's known exit, else its acknowledged exit reason, else
 * {@link WORKER_TERMINAL_LOST_SIGNAL}. It is truncated unless the host's own
 * exit confirmed that the attachment received every byte. These lost exits
 * carry no output offset: the host's final offset is unknown. A lost
 * terminal is gone from this worker; restoring it recreates it.
 */
export class TerminalHostSupervisor {
  private host: LiveHost | null = null;
  private readonly retiring = new Set<LiveHost>();

  private stopped = false;

  private nextId = 1;

  private readonly listeners = new Set<
    (
      event: TerminalHostEvent,
      registration: TerminalRecordRegistration | undefined,
    ) => void
  >();

  private readonly reporters = new Set<
    (
      report: TerminalHostReport,
      registration: TerminalRecordRegistration | undefined,
    ) => void
  >();

  private readonly platform: NodeJS.Platform | undefined;

  public constructor(private readonly options: TerminalHostSupervisorOptions) {
    this.platform = options.platform;
  }

  /** Whether a terminal is live in the current host. */
  public isLive(terminalId: string): boolean {
    return this.host?.terminals.has(terminalId) ?? false;
  }

  /**
   * Exits to record before shutdown fences an unconfirmed host drain. The
   * host never confirmed them, so they carry no output offset.
   */
  public pendingRecordExits(): ReadonlyArray<{
    registration: TerminalRecordRegistration;
    exitCode: number | null;
    signal: string | null;
  }> {
    const host = this.host;
    return [...this.retiring, ...(host ? [host] : [])].flatMap((h) =>
      [...h.registrations].map(([key, registration]) => ({
        registration,
        ...this.exitFor(h, key),
      })),
    );
  }

  public onEvent(
    listener: (
      event: TerminalHostEvent,
      registration: TerminalRecordRegistration | undefined,
    ) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Observes the host's output reports (CAN-7051), in the order the host
   * sent them; a terminal's bytes precede its `exit` event.
   */
  public onReport(
    listener: (
      report: TerminalHostReport,
      registration: TerminalRecordRegistration | undefined,
    ) => void,
  ): () => void {
    this.reporters.add(listener);
    return () => {
      this.reporters.delete(listener);
    };
  }

  /** `initialize` records the terminal before held reports and exits arrive. */
  public async create(
    launch: TerminalHostLaunch,
    cols: number,
    rows: number,
    initialize?: (
      terminal: TerminalHostTerminal,
    ) => TerminalRecordRegistration | void,
    signal?: AbortSignal,
  ): Promise<TerminalHostTerminal> {
    if (signal?.aborted) throw abortedRequest();
    const host = this.current();
    const since = host.exitCount;
    host.openings += 1;
    try {
      const terminal = hostTerminal(
        await this.request({ op: 'create', launch, cols, rows }, host, signal),
      );
      const key = keyOf(terminal.session.id, terminal.lifetimeId);
      if (signal?.aborted || host.cancelledLifetimes.has(key))
        await this.releaseCancelledCreate(host, terminal);
      this.register(
        host,
        terminal,
        since,
        initialize
          ? (): TerminalRecordRegistration | void => initialize(terminal)
          : undefined,
      );
      return terminal;
    } finally {
      this.finishOpening(host);
    }
  }

  private ownPid(
    host: LiveHost,
    pid: number | null,
    fresh = false,
    members?: ReadonlyArray<readonly [number, string]>,
  ): void {
    if (host.exited || pid === null || pid <= 0) return;
    const hasProof = members !== undefined && members.length > 0;
    if (fresh && (hasProof || !this.pidInUse(host, pid))) {
      host.signaledPids.delete(pid);
      host.declaredPids.delete(pid);
    }
    if (hasProof) {
      host.declaredPids.add(pid);
      this.options.ownProcessGroup?.(pid, members);
      return;
    }
    if (host.declaredPids.has(pid)) return;
    host.declaredPids.add(pid);
    this.options.ownProcessGroup?.(pid);
  }

  private pidInUse(host: LiveHost, pid: number): boolean {
    for (const live of host.terminals.values()) if (live === pid) return true;
    for (const owned of host.ownedPids.values()) if (owned === pid) return true;
    return false;
  }

  private releasePidIfUnused(host: LiveHost, pid: number | null): void {
    if (pid === null || pid <= 0 || !host.declaredPids.has(pid)) return;
    if (host.signaledPids.has(pid) || this.pidInUse(host, pid)) return;
    host.declaredPids.delete(pid);
    this.options.releaseProcessGroup?.(pid);
  }

  private reapLifetime(
    host: LiveHost,
    key: string,
    pid: number | null,
    members?: ReadonlyArray<readonly [number, string]>,
  ): void {
    if (pid === null || pid <= 0 || host.signaledKeys.has(key)) return;
    host.signaledKeys.add(key);
    if (!host.exited) this.ownPid(host, pid, false, members);
    host.signaledPids.add(pid);
    this.options.killProcessGroup?.(pid);
  }

  private claimCancelledCreate(
    host: LiveHost,
    terminal: TerminalHostTerminal,
  ): string {
    const id = terminal.session.id;
    const lt = terminal.lifetimeId ?? 0;
    const key = keyOf(id, lt);
    host.cancelledLifetimes.add(key);
    host.earlyReports.delete(key);
    host.early.delete(key);
    host.lifetimes.set(id, lt);
    host.ownedPids.set(key, terminal.pid);
    this.ownPid(
      host,
      terminal.pid,
      false,
      validGroupMembers(terminal.processGroupMembers),
    );
    return key;
  }

  private clearCancelledCreate(
    host: LiveHost,
    key: string,
    pid: number | null,
    releaseGroup: boolean,
  ): void {
    host.ownedPids.delete(key);
    host.cancelledLifetimes.delete(key);
    host.early.delete(key);
    if (releaseGroup) this.releasePidIfUnused(host, pid);
  }

  private async releaseCancelledCreate(
    host: LiveHost,
    terminal: TerminalHostTerminal,
  ): Promise<never> {
    const id = terminal.session.id;
    const lost = 'The terminal host stopped before confirming release.';
    // Check host.exited before claiming PID ownership so a continuation after
    // ended() never re-owns a PID whose verified SIGKILL is already pending.
    if (host.exited) throw failedRequest(lost);
    const key = this.claimCancelledCreate(host, terminal);
    if (this.host !== host || this.retiring.has(host)) {
      this.retireHost(host);
      throw failedRequest(lost);
    }
    let released: unknown;
    try {
      released = await this.send(
        {
          op: 'release',
          terminalId: id,
          signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
        },
        host,
        SLOW_REQUEST_TIMEOUT_MS,
        undefined,
        undefined,
        key,
      );
    } catch (error) {
      if (host.exited) throw failedRequest(lost);
      if (this.host !== host || this.retiring.has(host)) this.retireHost(host);
      else this.scheduleCancelledCleanupRetry(host, terminal, key, 0);
      const msg = error instanceof Error ? error.message : String(error);
      throw failedRequest(`Failed to release cancelled terminal: ${msg}`);
    }
    if (released === true) {
      // On Windows, reparented descendants can survive taskkill /t inside the
      // host Job Object; retain cancellation ownership and retire the host.
      if (this.platform === 'win32' && !host.exited) this.retireHost(host);
      // On POSIX, release drains the leader's process group, not escaped
      // descendant groups; reserve 'unavailable' strictly for confirmed no-spawn.
      throw failedRequest(
        'Cancelled terminal spawned before cancel; drain completed.',
      );
    }
    if (host.exited || this.retiring.has(host)) throw failedRequest(lost);
    // Leader exited before drainOwned ran: keep cancellation ownership/filter
    // until host exit and retire the host (required on Windows for Job Object
    // teardown and on POSIX when verified group proof cannot confirm drain).
    this.reapLifetime(
      host,
      key,
      terminal.pid,
      validGroupMembers(terminal.processGroupMembers),
    );
    this.retireHost(host);
    throw failedRequest('Cancelled terminal exited before confirmed drain.');
  }

  private scheduleCancelledCleanupRetry(
    host: LiveHost,
    terminal: TerminalHostTerminal,
    key: string,
    attempt: number,
  ): void {
    if (
      host.exited ||
      this.retiring.has(host) ||
      this.host !== host ||
      !host.cancelledLifetimes.has(key)
    )
      return;
    const delay = CANCELLED_RELEASE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      // Keep discovery filter and PID ownership until host exit; detach host now.
      this.reapLifetime(
        host,
        key,
        terminal.pid,
        validGroupMembers(terminal.processGroupMembers),
      );
      this.retireHost(host);
      return;
    }
    const timer = setTimeout(() => {
      host.cleanupTimers.delete(timer);
      if (
        host.exited ||
        this.retiring.has(host) ||
        this.host !== host ||
        !host.cancelledLifetimes.has(key)
      )
        return;
      void this.send(
        {
          op: 'release',
          terminalId: terminal.session.id,
          signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
        },
        host,
        SLOW_REQUEST_TIMEOUT_MS,
        undefined,
        undefined,
        key,
      ).then(
        (released) => {
          if (released === true) {
            if (this.platform === 'win32' && !host.exited)
              this.retireHost(host);
            else this.scheduleIdleStop(host);
            return;
          }
          if (host.exited || this.retiring.has(host)) return;
          this.reapLifetime(
            host,
            key,
            terminal.pid,
            validGroupMembers(terminal.processGroupMembers),
          );
          this.retireHost(host);
        },
        () => {
          if (host.exited) return;
          if (this.retiring.has(host) || this.host !== host)
            this.retireHost(host);
          else
            this.scheduleCancelledCleanupRetry(
              host,
              terminal,
              key,
              attempt + 1,
            );
        },
      );
    }, delay);
    timer.unref?.();
    host.cleanupTimers.add(timer);
  }

  private owns(h: LiveHost, id: string): boolean {
    return (
      h.terminals.has(id) ||
      [...h.ownedPids.keys()].some((k) => k.startsWith(`${id}\u0000`)) ||
      [...h.pending.values()].some((x) => x.terminalId === id) ||
      [...h.timedOutOpenings.values()].includes(id)
    );
  }
  private finishRelease(h: LiveHost, key: string, ok: boolean): void {
    const e = h.releasing.get(key);
    if (!e) return;
    if (ok) e.ok = true;
    if (--e.n > 0) return;
    h.releasing.delete(key);
    if (e.ok || !this.retiring.has(h)) {
      const pid = h.ownedPids.get(key) ?? null;
      h.ownedPids.delete(key);
      this.releasePidIfUnused(h, pid);
    }
  }
  private failRelease(h: LiveHost, req: TerminalHostRequest, k?: string): void {
    if (!k || h.exited) return;
    const same =
      req.op === 'release' &&
      h.terminals.has(req.terminalId) &&
      keyOf(req.terminalId, h.lifetimes.get(req.terminalId)) === k;
    if (same) this.finishRelease(h, k, false);
    else this.retireHost(h);
  }
  private retireHost(h: LiveHost): void {
    if (this.host === h) this.host = null;
    for (const timer of h.cleanupTimers) clearTimeout(timer);
    h.cleanupTimers.clear();
    if (!h.exited) this.retiring.add(h);
    h.process.kill();
  }

  /** `initialize` records a recreation before held reports and exits arrive. */
  public async restore(
    request: Extract<TerminalHostRequest, { op: 'restore' }>,
    initialize?: (
      terminal: TerminalHostTerminal,
      recreated: boolean,
    ) => TerminalRecordRegistration | void,
  ): Promise<{ terminal: TerminalHostTerminal; recreated: boolean }> {
    if (
      [...this.retiring].some((h) => this.owns(h, request.terminalId)) ||
      (this.host !== null &&
        [...this.host.cancelledLifetimes].some((k) =>
          k.startsWith(`${request.terminalId}\u0000`),
        ))
    )
      throw failedRequest('The terminal host is stopping before restore.');
    const host = this.current();
    const since = host.exitCount;
    host.openings += 1;
    try {
      const value = await this.request(request, host);
      if (!isRecord(value) || typeof value.recreated !== 'boolean')
        throw new TerminalHostRequestError({
          code: 'failed',
          message: 'The terminal host returned an invalid restore.',
        });
      const terminal = hostTerminal(value.terminal);
      const recreated = value.recreated;
      this.register(
        host,
        terminal,
        since,
        initialize
          ? (): TerminalRecordRegistration | void =>
              initialize(terminal, recreated)
          : undefined,
      );
      return { terminal, recreated };
    } finally {
      this.finishOpening(host);
    }
  }

  private finishOpening(host: LiveHost): void {
    host.openings -= 1;
    // Only reports belonging to unresolved creates/restores can still be used.
    if (host.openings === 0) {
      host.earlyReports.clear();
      this.pruneEarlyExits(host);
      // No unresolved reply can still compare an exited lifetime.
      for (const id of host.lifetimes.keys()) {
        if (!host.terminals.has(id)) host.lifetimes.delete(id);
      }
      if (host.acknowledgedExitSignals.size > 0) {
        const liveKeys = new Set(
          [...host.terminals.keys()].map(
            (id) => `${id}\u0000${host.lifetimes.get(id) ?? 0}`,
          ),
        );
        for (const key of host.acknowledgedExitSignals.keys()) {
          if (!liveKeys.has(key)) host.acknowledgedExitSignals.delete(key);
        }
      }
    }
    this.scheduleIdleStop(host);
  }

  private pruneEarlyExits(host: LiveHost): void {
    // An unresolved opening may still need any of these exits after its bytes.
    if (host.openings > 0) return;
    for (const id of host.early.keys()) {
      if (host.early.size <= MAX_EARLY_EXITS) break;
      host.early.delete(id);
    }
  }

  /**
   * Tracks a terminal its reply returned, unless it exited since the
   * request was sent (`since`, the host's exit count then).
   */
  private register(
    host: LiveHost,
    terminal: TerminalHostTerminal,
    since: number,
    initialize?: () => TerminalRecordRegistration | void,
  ): void {
    const id = terminal.session.id;
    const lifetime = terminal.lifetimeId ?? 0;
    const key = `${id}\u0000${lifetime}`;
    // A retiring host keeps tracking what it answered until the PTY's or the
    // host's exit, detached from public liveness; it keeps the PGID claim.
    const lost = host.exited;
    if (!lost && this.host === host && !host.releasing.has(key))
      host.ownedPids.delete(key);
    // A later restore's reply can resolve first; never re-attribute backwards.
    if ((host.lifetimes.get(id) ?? 0) > lifetime) return;
    const same = host.lifetimes.get(id) === lifetime;
    const alreadyLive = !host.exited && same && host.terminals.has(id);
    const alreadyExited = same && !host.terminals.has(id);
    host.lifetimes.set(id, lifetime);
    const exit = host.early.get(key);
    // Pending replies retain known exits, not permission to announce them twice.
    if (
      alreadyExited ||
      (!exit && !lost && (host.exits.get(key) ?? 0) > since)
    ) {
      if (!lost && !this.retiring.has(host))
        this.releasePidIfUnused(host, terminal.pid);
      initialize?.();
      this.scheduleIdleStop(host);
      return;
    }
    if (!exit && !lost) host.terminals.set(id, terminal.pid);
    else if (!lost && !this.retiring.has(host))
      this.releasePidIfUnused(host, terminal.pid);
    // No observer sees these bytes until the caller has installed attribution.
    const registration = initialize?.();
    if (
      registration !== undefined &&
      (!alreadyLive || !host.registrations.has(key))
    )
      host.registrations.set(key, registration);
    const reports = host.earlyReports.get(key) ?? [];
    host.earlyReports.delete(key);
    for (const report of reports) this.report(host, report);
    if (!exit && (!lost || alreadyLive)) return;
    // An initializer already recorded it: its exit must precede a subsequent
    // recreation of this id, not arrive later and exit the new lifetime.
    // Callers without one retain the after-response announcement contract.
    host.early.delete(key);
    // Without the host's own exit, its final output offset is unknown.
    const ended: TerminalHostEvent = exit ?? {
      type: 'exit',
      terminalId: id,
      lifetimeId: terminal.lifetimeId,
      ...this.exitFor(host, key),
    };
    const announce = (): void => this.emit(host, ended);
    if (initialize) announce();
    else setTimeout(announce, 0);
    this.scheduleIdleStop(host);
  }

  /**
   * An abort answers the caller at once; input already posted still reaches
   * the terminal, as it would from a caller that stopped waiting.
   */
  public async write(
    terminalId: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<TerminalHostTerminal> {
    return hostTerminal(
      await this.request({ op: 'write', terminalId, data }, undefined, signal),
    );
  }

  public async resize(
    terminalId: string,
    cols: number,
    rows: number,
    signal?: AbortSignal,
  ): Promise<TerminalHostTerminal> {
    return hostTerminal(
      await this.request(
        { op: 'resize', terminalId, cols, rows },
        undefined,
        signal,
      ),
    );
  }

  /** `signal` is the exit reason the terminal reports (CAN-7051). */
  public async kill(
    terminalId: string,
    signal?: string,
  ): Promise<TerminalHostTerminal> {
    return hostTerminal(
      await this.request({
        op: 'kill',
        terminalId,
        ...(signal !== undefined && { signal }),
      }),
    );
  }

  /**
   * Stops the terminal's process tree and waits until it is gone. `abort`
   * refuses a release not yet sent; once sent it finishes, so its exit reason
   * is always recorded.
   */
  public async release(
    terminalId: string,
    signal?: string,
    abort?: AbortSignal,
  ): Promise<boolean> {
    const host = this.host;
    const retired = [...this.retiring].some((h) => this.owns(h, terminalId));
    const pre = `${terminalId}\u0000`;
    // An unconfirmed lifetime settles only once no retiring host still
    // claims its group; another lifetime's `true` never masks it.
    const settle = (rs: boolean[]): boolean => {
      if (
        !rs.every(Boolean) &&
        [...this.retiring].some((h) =>
          [...h.ownedPids.keys()].some((k) => k.startsWith(pre)),
        )
      )
        throw failedRequest('The terminal host stopped before release.');
      return rs.some(Boolean);
    };
    const live = host?.terminals.has(terminalId) ?? false;
    const active =
      !retired && host
        ? [...host.releasing]
            .filter(([k]) => k.startsWith(pre))
            .map(([, v]) => v.p)
        : [];
    if (!retired && (!host || !this.owns(host, terminalId))) return false;
    if (abort?.aborted) throw abortedRequest();
    if (this.stopped)
      throw new TerminalHostRequestError({
        code: 'unavailable',
        message: 'The terminal host is shutting down.',
      });
    // A pending recreate can register a replacement no joined drain covers.
    if (
      !retired &&
      host &&
      !live &&
      [...host.pending.values()].some(
        (x) => x.recreate && x.terminalId === terminalId,
      )
    )
      throw failedRequest('The terminal is being restored before release.');
    if (!retired && host && !live && active.length > 0)
      return Promise.all(active).then(settle);
    if (retired || !host || !live)
      throw failedRequest('The terminal host is stopping before release.');
    const key = keyOf(terminalId, host.lifetimes.get(terminalId));
    const cur = host.releasing.get(key);
    const e = cur ?? { p: Promise.resolve(false), n: 0, ok: false };
    e.n += 1;
    host.releasing.set(key, e);
    if (!host.ownedPids.has(key))
      host.ownedPids.set(key, host.terminals.get(terminalId) ?? null);
    const p = this.send(
      { op: 'release', terminalId, ...(signal !== undefined && { signal }) },
      host,
      SLOW_REQUEST_TIMEOUT_MS,
      undefined,
      key,
    ).then((v) => v === true);
    const combined = cur ? Promise.all([cur.p, p]).then(([a, b]) => a || b) : p;
    e.p = combined;
    combined.catch(() => undefined);
    return Promise.all([combined, ...active]).then(settle);
  }

  public async list(signal?: AbortSignal): Promise<TerminalHostTerminal[]> {
    const host = this.host;
    if (!host) return [];
    let value: unknown;
    try {
      value = await this.request({ op: 'list' }, host, signal);
    } catch (error) {
      if (
        !signal?.aborted &&
        (host.exited || this.host !== host || this.retiring.has(host))
      )
        return [];
      throw error;
    }
    if (host.exited || this.host !== host || this.retiring.has(host)) return [];
    const cancelled = host.cancelledLifetimes;
    return Array.isArray(value)
      ? value
          .map(hostTerminal)
          .filter((t) => !cancelled.has(keyOf(t.session.id, t.lifetimeId)))
      : [];
  }

  /**
   * Opens an attachment in the current host. Items and the end arrive on
   * `sink`, in order; a host that ends delivers a lost exit item first.
   */
  public async attach(
    request: {
      terminalId: string;
      fromOffset: number;
      maxReplayBytes?: number;
    },
    sink: TerminalHostAttachmentSink,
  ): Promise<{ attachmentId: string; terminal: TerminalHostTerminal }> {
    const host = this.current();
    const attachmentId = randomUUID();
    host.attachments.set(attachmentId, {
      terminalId: request.terminalId,
      lifetimeId: host.lifetimes.get(request.terminalId) ?? 0,
      awaitingReply: true,
      sink,
      offset: request.fromOffset,
    });
    try {
      const terminal = hostTerminal(
        await this.request({ op: 'attach', attachmentId, ...request }, host),
      );
      return { attachmentId, terminal };
    } catch (error) {
      this.removeAttachment(host, attachmentId);
      throw error;
    }
  }

  /** Returns credit for every item delivered up to `offset`. */
  public acknowledge(attachmentId: string, offset: number): void {
    const host = this.host;
    if (!host?.attachments.has(attachmentId)) return;
    this.request({ op: 'acknowledge', attachmentId, offset }, host).catch(
      () => undefined,
    );
  }

  /** Ends one attachment; its terminal and other attachments are unaffected. */
  public detach(attachmentId: string): void {
    const host = this.host;
    if (!host?.attachments.has(attachmentId)) return;
    this.request({ op: 'detach', attachmentId }, host).catch(() => undefined);
  }

  /**
   * Kills every terminal, waits for their exits, then stops the host. Later
   * requests are refused. Aborting ends the stop request and its exit wait;
   * the host is still killed, but its drain is then unconfirmed.
   */
  public async stop(signal?: AbortSignal): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const host = this.host;
    const hosts = [...this.retiring, ...(host && !host.exited ? [host] : [])];
    if (!hosts.length) return;
    const exited = Promise.all(
      hosts.map(
        (h) => new Promise<void>((r) => void h.process.on('exit', () => r())),
      ),
    );
    try {
      if (host && !host.exited)
        await this.send({ op: 'stop' }, host, SLOW_REQUEST_TIMEOUT_MS, signal);
    } catch {
      // The host is stopped below whatever it answered.
    }
    // Retired first, so a PTY exit its kept output delivers keeps its claim.
    for (const h of hosts) if (!h.exited) this.retireHost(h);
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        signal?.removeEventListener('abort', done);
        resolve();
      };
      signal?.addEventListener('abort', done, { once: true });
      void exited.then(done);
    });
  }

  private current(): LiveHost {
    if (this.stopped)
      throw new TerminalHostRequestError({
        code: 'unavailable',
        message: 'The terminal host is shutting down.',
      });
    if (this.host && !this.host.exited) return this.host;
    const process = this.options.launch();
    const host: LiveHost = {
      process,
      pending: new Map(),
      terminals: new Map(),
      lifetimes: new Map(),
      registrations: new Map(),
      acknowledgedExitSignals: new Map(),
      early: new Map(),
      earlyReports: new Map(),
      openings: 0,
      exitCount: 0,
      exits: new Map(),
      attachments: new Map(),
      attachmentExits: new Map(),
      ownedPids: new Map(),
      cancelledLifetimes: new Set(),
      cleanupTimers: new Set(),
      declaredPids: new Set(),
      signaledPids: new Set(),
      signaledKeys: new Set(),
      inFlightCreates: 0,
      releasing: new Map(),
      timedOutOpenings: new Map(),
      exited: false,
    };
    this.host = host;
    process.on('message', (message) => this.receive(host, message));
    process.on('exit', (code) => this.ended(host, code));
    return host;
  }

  private request(
    request: TerminalHostRequest,
    host: LiveHost = this.current(),
    signal?: AbortSignal,
  ): Promise<unknown> {
    const slow = request.op === 'release' || request.op === 'stop';
    return this.send(
      request,
      host,
      slow
        ? SLOW_REQUEST_TIMEOUT_MS
        : (this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS),
      signal,
    );
  }

  private send(
    request: TerminalHostRequest,
    host: LiveHost,
    timeoutMs: number,
    signal?: AbortSignal,
    releaseKey?: string,
    cancelledReleaseKey?: string,
  ): Promise<unknown> {
    if (host.exited || this.retiring.has(host))
      return Promise.reject(
        new TerminalHostRequestError({
          code: 'unavailable',
          message: 'The terminal host stopped.',
        }),
      );
    if (
      request.op === 'create' &&
      host.inFlightCreates + host.timedOutOpenings.size >= MAX_ADMITTED_CREATES
    )
      return Promise.reject(
        new TerminalHostRequestError({
          code: 'capacity',
          message: 'Too many in-flight terminal create requests.',
        }),
      );
    const id = this.nextId++;
    const lifetime =
      request.op === 'kill' || request.op === 'release'
        ? host.lifetimes.get(request.terminalId)
        : undefined;
    if (host.idleTimer !== undefined) {
      clearTimeout(host.idleTimer);
      host.idleTimer = undefined;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        if (request.op === 'create') host.inFlightCreates -= 1;
        clearTimeout(timer);
        host.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      let posted = false;
      let createAborted = false;
      const onAbort = (): void => {
        if (!posted || request.op === 'stop') {
          fail(abortedRequest());
          return;
        }
        if (request.op === 'create') {
          createAborted = true;
          signal?.removeEventListener('abort', onAbort);
          try {
            host.process.postMessage({ kind: 'cancel', id });
          } catch {
            // Host already closed; exit handler or timeout fails closed.
          }
          return;
        }
        // The caller is answered now, but the request stays pending, so its
        // timeout still ends a host that stopped answering.
        signal?.removeEventListener('abort', onAbort);
        reject(abortedRequest());
      };
      const timer = setTimeout(() => {
        if (request.op === 'create') host.timedOutOpenings.set(id, undefined);
        else if (request.op === 'restore' && request.recreate)
          host.timedOutOpenings.set(id, request.terminalId);
        fail(
          request.op === 'create'
            ? failedRequest('The terminal host did not answer create.')
            : new TerminalHostRequestError({
                code: 'unavailable',
                message: 'The terminal host did not answer.',
              }),
        );
        // A host that stops answering is faulted: end it, and its terminals.
        this.retireHost(host);
      }, timeoutMs);
      if (request.op === 'create') host.inFlightCreates += 1;
      host.pending.set(id, {
        ...(request.op === 'release'
          ? { terminalId: request.terminalId }
          : request.op === 'restore' && request.recreate
            ? { terminalId: request.terminalId, recreate: true as const }
            : {}),
        resolve: (value): void => {
          if (request.op === 'attach' && isHostTerminal(value)) {
            const route = host.attachments.get(request.attachmentId);
            if (route && value.session.id === route.terminalId) {
              const previousKey = `${route.terminalId}\u0000${route.lifetimeId}`;
              // Bind before another message can end the host in this turn.
              route.lifetimeId = value.lifetimeId ?? 0;
              route.awaitingReply = false;
              const pendingExit = route.pendingExit;
              route.pendingExit = undefined;
              this.pruneAttachmentExit(host, previousKey);
              const key = `${route.terminalId}\u0000${route.lifetimeId}`;
              const early = host.early.get(key);
              const exit =
                pendingExit?.lifetimeId === route.lifetimeId
                  ? pendingExit.exit
                  : early?.type === 'exit'
                    ? early
                    : undefined;
              if (exit)
                this.retainAttachmentExit(
                  host,
                  route.terminalId,
                  route.lifetimeId,
                  exit,
                );
            }
          }
          if (request.op === 'list' && Array.isArray(value)) {
            const cancelled = host.cancelledLifetimes;
            const filtered = value.filter(
              (item) =>
                !isHostTerminal(item) ||
                !cancelled.has(keyOf(item.session.id, item.lifetimeId)),
            );
            cleanup();
            resolve(filtered);
            return;
          }
          // Capture the acknowledgement before another message can end the host.
          this.acknowledgeExitSignal(host, request, value, lifetime);
          if (releaseKey) this.finishRelease(host, releaseKey, value === true);
          if (
            cancelledReleaseKey &&
            request.op === 'release' &&
            value === true &&
            this.platform !== 'win32'
          ) {
            const pid = host.ownedPids.get(cancelledReleaseKey) ?? null;
            this.clearCancelledCreate(host, cancelledReleaseKey, pid, true);
          }
          const t =
            request.op === 'create' || request.op === 'restore'
              ? createdOf(value)
              : undefined;
          if (t) {
            this.ownPid(
              host,
              t.pid,
              true,
              validGroupMembers(t.processGroupMembers),
            );
            host.ownedPids.set(keyOf(t.session.id, t.lifetimeId), t.pid);
            if (request.op === 'create' && (createAborted || signal?.aborted))
              this.claimCancelledCreate(host, t);
          }
          cleanup();
          resolve(value);
        },
        reject: (err): void => {
          this.failRelease(host, request, releaseKey);
          const lostCreate =
            request.op === 'create' &&
            posted &&
            host.exited &&
            !host.process.startFailure &&
            err instanceof TerminalHostRequestError &&
            err.error.code === 'unavailable';
          fail(
            lostCreate
              ? failedRequest('The terminal host stopped during create.')
              : err,
          );
        },
        timer,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        // Never sent, so no reply re-arms the idle stop cleared above.
        this.scheduleIdleStop(host);
        return;
      }
      try {
        posted = true;
        host.process.postMessage({ kind: 'request', id, request });
      } catch (error) {
        this.failRelease(host, request, releaseKey);
        const msg =
          error instanceof Error ? error.message : 'The terminal host stopped.';
        fail(
          request.op === 'create' && createAborted
            ? failedRequest(msg)
            : new TerminalHostRequestError({
                code: 'unavailable',
                message: msg,
              }),
        );
      }
    });
  }

  private acknowledgeExitSignal(
    host: LiveHost,
    request: TerminalHostRequest,
    value: unknown,
    lifetime: number | undefined,
  ): void {
    if (request.op !== 'kill' && request.op !== 'release') return;
    if (request.op === 'kill') {
      if (!isHostTerminal(value) || value.session.id !== request.terminalId)
        return;
      lifetime = value.lifetimeId ?? 0;
      const currentLifetime = host.lifetimes.get(request.terminalId);
      // A kill can be acknowledged before create/restore installs its reply.
      if (currentLifetime !== undefined && currentLifetime > lifetime) return;
      if (
        host.openings === 0 &&
        (currentLifetime !== lifetime ||
          !host.terminals.has(request.terminalId))
      )
        return;
    } else if (value !== true) return;
    if (
      lifetime === undefined ||
      (request.op === 'release' &&
        (host.lifetimes.get(request.terminalId) !== lifetime ||
          !host.terminals.has(request.terminalId)))
    )
      return;
    const key = `${request.terminalId}\u0000${lifetime}`;
    const current = host.acknowledgedExitSignals.get(key) ?? null;
    // Ranked as the engine ranks a kill's and a release's reasons.
    if (request.op === 'kill') {
      if (
        request.signal &&
        (current === null ||
          isRestorableExitSignal(current) ||
          !isRestorableExitSignal(request.signal))
      )
        host.acknowledgedExitSignals.set(key, request.signal);
    } else if (
      !request.signal ||
      current === null ||
      (isRestorableExitSignal(current) &&
        !isRestorableExitSignal(request.signal))
    ) {
      host.acknowledgedExitSignals.set(
        key,
        request.signal || TERMINAL_WORKTREE_CLEANUP_SIGNAL,
      );
    }
  }

  private receive(host: LiveHost, message: unknown): void {
    if (host.exited || !isTerminalHostMessage(message)) return;
    const retiring = this.retiring.has(host);
    this.handle(host, message);
    if (!host.exited && retiring) host.process.kill();
    this.scheduleIdleStop(host);
  }

  /**
   * Stops a host that holds nothing: no terminal, attachment or request. It
   * leaves the current slot first, so a request meanwhile starts another.
   */
  private scheduleIdleStop(host: LiveHost): void {
    if (
      host.exited ||
      this.retiring.has(host) ||
      host.idleTimer !== undefined ||
      this.host !== host ||
      host.openings > 0 ||
      host.terminals.size > 0 ||
      host.ownedPids.size > 0 ||
      host.cancelledLifetimes.size > 0 ||
      host.timedOutOpenings.size > 0 ||
      host.cleanupTimers.size > 0 ||
      host.attachments.size > 0 ||
      host.pending.size > 0
    )
      return;
    const timer = setTimeout(() => {
      host.idleTimer = undefined;
      if (
        host.exited ||
        this.retiring.has(host) ||
        this.host !== host ||
        host.openings > 0 ||
        host.terminals.size > 0 ||
        host.ownedPids.size > 0 ||
        host.cancelledLifetimes.size > 0 ||
        host.timedOutOpenings.size > 0 ||
        host.cleanupTimers.size > 0 ||
        host.attachments.size > 0 ||
        host.pending.size > 0
      )
        return;
      this.retireHost(host);
    }, this.options.idleStopMs ?? IDLE_STOP_MS);
    timer.unref?.();
    host.idleTimer = timer;
  }

  private handle(host: LiveHost, message: TerminalHostMessage): void {
    switch (message.kind) {
      case 'ready':
        return;
      case 'response': {
        const pending = host.pending.get(message.id);
        if (!pending) {
          if (host.timedOutOpenings.delete(message.id) && message.ok) {
            const t = createdOf(message.value);
            if (t) {
              const members = validGroupMembers(t.processGroupMembers);
              this.ownPid(host, t.pid, true, members);
              const key = this.claimCancelledCreate(host, t);
              this.reapLifetime(host, key, t.pid, members);
              if (!this.retiring.has(host)) this.retireHost(host);
            }
          }
          return;
        }
        host.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(new TerminalHostRequestError(message.error));
        return;
      }
      case 'item': {
        const route = host.attachments.get(message.attachmentId);
        if (!route) return;
        route.offset = message.item.toOffset;
        route.sink.item(message.item, message.attachmentId);
        return;
      }
      case 'end': {
        const route = host.attachments.get(message.attachmentId);
        if (!route) return;
        this.removeAttachment(host, message.attachmentId);
        route.sink.end(message.outcome, message.offset);
        return;
      }
      case 'report': {
        const { terminalId } = message.report;
        const lifetime = message.report.lifetimeId ?? 0;
        const key = `${terminalId}\u0000${lifetime}`;
        if (host.cancelledLifetimes.has(key)) return;
        if (
          (!host.terminals.has(terminalId) ||
            host.lifetimes.get(terminalId) !== lifetime) &&
          host.openings > 0
        ) {
          const reports = host.earlyReports.get(key) ?? [];
          reports.push(message.report);
          host.earlyReports.set(key, reports);
          return;
        }
        if ((host.lifetimes.get(terminalId) ?? 0) !== lifetime) return;
        this.report(host, message.report);
        return;
      }
      case 'event': {
        const { event } = message;
        const lifetime = event.lifetimeId ?? 0;
        const key = `${event.terminalId}\u0000${lifetime}`;
        if (host.cancelledLifetimes.has(key)) return;
        let livePid: number | null | undefined;
        if (event.type === 'exit') {
          livePid = host.terminals.get(event.terminalId);
          this.retainAttachmentExit(host, event.terminalId, lifetime, event);
          // A resolved opening can register after the last attachment drains.
          if (host.openings > 0) host.early.set(key, event);
          host.exitCount += 1;
          host.exits.delete(key);
          host.exits.set(key, host.exitCount);
          for (const id of host.exits.keys()) {
            if (host.exits.size <= MAX_RECENT_EXITS) break;
            host.exits.delete(id);
          }
        }
        if (
          event.type === 'exit' &&
          (host.lifetimes.get(event.terminalId) !== lifetime ||
            !host.terminals.delete(event.terminalId))
        ) {
          host.early.set(key, event);
          // Exits of terminals no request registers are kept briefly only.
          this.pruneEarlyExits(host);
          return;
        }
        if (event.type === 'exit' && this.retiring.has(host))
          host.ownedPids.set(key, host.ownedPids.get(key) ?? livePid ?? null);
        else if (event.type === 'exit')
          this.releasePidIfUnused(host, livePid ?? null);
        if ((host.lifetimes.get(event.terminalId) ?? 0) !== lifetime) return;
        if (event.type === 'exit' && host.openings === 0)
          host.lifetimes.delete(event.terminalId);
        this.emit(host, event);
        return;
      }
    }
  }

  private ended(host: LiveHost, code: number): void {
    if (host.exited) return;
    host.exited = true;
    this.retiring.delete(host);
    for (const timer of host.cleanupTimers) clearTimeout(timer);
    host.cleanupTimers.clear();
    if (host.idleTimer !== undefined) clearTimeout(host.idleTimer);
    if (this.host === host) this.host = null;
    for (const pending of host.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new TerminalHostRequestError(
          {
            code: 'unavailable',
            message: 'The terminal host stopped.',
          },
          host.process.startFailure,
        ),
      );
    }
    host.pending.clear();
    const lost = [...host.terminals.keys()];
    const exits = new Map<string, TerminalHostExit>();
    for (const key of host.attachmentExits.keys())
      exits.set(key, this.exitFor(host, key));
    for (const terminalId of lost) {
      const key = `${terminalId}\u0000${host.lifetimes.get(terminalId) ?? 0}`;
      exits.set(key, this.exitFor(host, key));
    }
    for (const [terminalId, pid] of host.terminals)
      this.reapLifetime(
        host,
        keyOf(terminalId, host.lifetimes.get(terminalId)),
        pid,
      );
    for (const [key, pid] of host.ownedPids) this.reapLifetime(host, key, pid);
    for (const pid of host.declaredPids)
      if (!host.signaledPids.has(pid)) this.options.releaseProcessGroup?.(pid);
    host.declaredPids.clear();
    host.signaledPids.clear();
    host.signaledKeys.clear();
    host.inFlightCreates = 0;
    host.terminals.clear();
    host.ownedPids.clear();
    host.cancelledLifetimes.clear();
    host.releasing.clear();
    host.timedOutOpenings.clear();
    // No output offset: the host never confirmed these lifetimes' final output.
    for (const terminalId of lost)
      this.emit(host, {
        type: 'exit',
        terminalId,
        lifetimeId: host.lifetimes.get(terminalId),
        ...this.exitFor(
          host,
          `${terminalId}\u0000${host.lifetimes.get(terminalId) ?? 0}`,
        ),
      });
    host.registrations.clear();
    for (const [attachmentId, route] of host.attachments) {
      const key = `${route.terminalId}\u0000${route.lifetimeId}`;
      const confirmedOffset = host.attachmentExits.get(key)?.outputOffset;
      route.sink.item(
        {
          terminalId: route.terminalId,
          fromOffset: route.offset,
          toOffset: route.offset,
          data: new Uint8Array(0),
          // Only the host's own exit can confirm that no output was lost.
          truncatedBefore:
            confirmedOffset === undefined || confirmedOffset > route.offset,
          exit: exits.get(key) ?? this.exitFor(host, key),
        },
        attachmentId,
      );
      route.sink.end('completed', route.offset);
    }
    host.attachments.clear();
    host.attachmentExits.clear();
    // Already-resolved create/restore replies still need their lifetime's reason.
    if (host.openings === 0) host.acknowledgedExitSignals.clear();
    this.options.onHostExit?.({ code, lost, expected: this.stopped });
  }

  private exitFor(host: LiveHost, key: string): TerminalHostExit {
    const known = host.attachmentExits.get(key);
    if (known) return { exitCode: known.exitCode, signal: known.signal };
    return {
      exitCode: null,
      signal:
        host.acknowledgedExitSignals.get(key) ?? WORKER_TERMINAL_LOST_SIGNAL,
    };
  }

  private retainAttachmentExit(
    host: LiveHost,
    terminalId: string,
    lifetimeId: number,
    exit: RetainedExit,
  ): void {
    const known: RetainedExit = {
      exitCode: exit.exitCode,
      signal: exit.signal,
      ...(exit.outputOffset !== undefined && {
        outputOffset: exit.outputOffset,
      }),
    };
    let retained = false;
    for (const route of host.attachments.values()) {
      if (route.terminalId !== terminalId) continue;
      if (
        route.awaitingReply &&
        (route.pendingExit?.lifetimeId ?? -1) <= lifetimeId
      )
        route.pendingExit = { lifetimeId, exit: known };
      if (route.lifetimeId === lifetimeId) retained = true;
    }
    if (retained)
      host.attachmentExits.set(`${terminalId}\u0000${lifetimeId}`, known);
  }

  private pruneAttachmentExit(host: LiveHost, key: string): void {
    if (!host.attachmentExits.has(key)) return;
    for (const route of host.attachments.values()) {
      if (`${route.terminalId}\u0000${route.lifetimeId}` === key) return;
    }
    host.attachmentExits.delete(key);
  }

  private removeAttachment(host: LiveHost, attachmentId: string): void {
    const route = host.attachments.get(attachmentId);
    if (!route) return;
    host.attachments.delete(attachmentId);
    this.pruneAttachmentExit(
      host,
      `${route.terminalId}\u0000${route.lifetimeId}`,
    );
  }

  private report(host: LiveHost, report: TerminalHostReport): void {
    const key = `${report.terminalId}\u0000${report.lifetimeId ?? 0}`;
    const registration = host.registrations.get(key);
    for (const listener of this.reporters) listener(report, registration);
  }

  private emit(host: LiveHost, event: TerminalHostEvent): void {
    const key = `${event.terminalId}\u0000${event.lifetimeId ?? 0}`;
    const registration = host.registrations.get(key);
    if (event.type === 'exit') {
      host.registrations.delete(key);
      host.acknowledgedExitSignals.delete(key);
    }
    for (const listener of this.listeners) listener(event, registration);
  }
}
