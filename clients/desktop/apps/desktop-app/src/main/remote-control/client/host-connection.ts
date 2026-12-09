import { randomBytes } from 'node:crypto';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import type {
  CheckWorktreeRemovalAdmissionResponse,
  RemoteControlHostUpdateAction,
  RemoteHostConnectionStatus,
  RemoteHostUpdateStatus,
} from '@canopy/desktop-shared/types';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { FileSaveConflictError } from '@canopy/protocol/file-save-conflict';
import { restoreFileImageSaveError } from '@canopy/protocol/file-image-save';
import { assertLegacyWorktreeBaseRequest } from '../worktree-base-capability';
import { planImportForLegacyHost } from '../plan-import-capability';
import {
  compatibleRemoteVersions,
  describeHostVersionMismatch,
  oneWindowHostCompatible,
} from '../protocol-version';
import {
  AppAdvisorWindowParamsSchema,
  AccountProxySignInEndedParamsSchema,
  AccountProxySignInOpenParamsSchema,
  McpSignInCallbackResultSchema,
  McpSignInEndedParamsSchema,
  McpSignInOpenParamsSchema,
  DESKTOP_ONE_WINDOW_MODE,
  DialogOpenParamsSchema,
  FileReadResultSchema,
  PreviewHtmlFileResultSchema,
  HelloResultSchema,
  SessionClockReadingSchema,
  InvokeParamsSchema,
  isRemoteChannelUnavailableError,
  CoreCallResultSchema,
  RemoteOperationFailureSchema,
  REMOTE_CORE_GATE_CODES,
  REMOTE_PROTOCOL_MISMATCH_CODE,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_TRANSPORT_RESUME_VERSION,
  REMOTE_TUNNEL_VERSION,
  SessionEndedParamsSchema,
  UnknownRemoteMethodError,
  UploadPutResultSchema,
  type AppAdvisorWindowParams,
  type AppAdvisorWindowStateParams,
  type AccountProxySignInCallbackParams,
  type AccountProxySignInOpenParams,
  type McpSignInCallbackParams,
  type McpSignInCallbackResult,
  type McpSignInOpenParams,
  type DialogOpenParams,
  type DialogOpenResult,
  type HelloParams,
  type FileReadParams,
  type FileReadResult,
  type PreviewHtmlFileParams,
  type PreviewHtmlFileResult,
  type HelloResult,
  type RemoteVersion,
  type RemoteSessionEndReason,
} from '../remote-protocol';
import {
  RpcClosedError,
  RpcPeer,
  RpcPublicError,
  RpcRemoteError,
} from '../transport/rpc-peer';
import {
  PAIRED_EXPIRY_CHANNELS,
  pairedInvokeDeadlineMs,
  PAIRED_READ_DEADLINE_MS,
} from './paired-invoke-deadlines';
import { SHARED_CONTAINER_CORE_ROUTES } from './shared-container-core-routes';

/** Refused before it ran, as the host refuses a late call: safe to retry. */
function expiredCall(): RpcRemoteError {
  return new RpcRemoteError(
    'The call expired before the other computer could run it.',
    'timeout',
  );
}

/** Wall and monotonic clocks apart by more than this since a clock base mean a sleep. */
const CLOCK_BASE_DRIFT_MS = 2_000;
import { TunnelStreamMux } from '../tunnel/stream-mux';
import {
  RemoteHostUpdateTracker,
  servesHostUpdates,
  type HostUpdateAllowed,
  type LocalRelease,
} from './host-update';
import type {
  SecureSession,
  SessionCloseReason,
} from '../transport/session-manager';

export interface HostConnectionOptions {
  /** This computer's version; the host must speak the same protocol. */
  version: RemoteVersion;
  /** This computer's release, shown when one of the two needs an update. */
  release?: LocalRelease;
  /** Diagnostics kept on this computer, such as a failed update step. */
  log?: (message: string, context?: unknown) => void;
  connect: () => Promise<SecureSession>;
  /**
   * The controller profile the hello sends. Absent for the window's
   * full-tunnel session, whose hello has never sent one. A one-window
   * profile (CAN-7758) admits a host from the one-window floor
   * (`oneWindowHostCompatible`); any other session needs the exact protocol.
   */
  controllerProfile?: () => NonNullable<HelloParams['controller']>;
  /**
   * `surface` absent: every window that shows the host. `fromLiveSession`:
   * the push came over the session whose hello this connection installed,
   * including while it resumes, not a replacement still in its hello.
   */
  onPush: (
    channel: string,
    args: unknown[],
    surface: RemoteSurface | undefined,
    fromLiveSession: boolean,
  ) => void;
  /** Shows a picker for a file dialog raised by a handler on the host. */
  onDialogOpen: (params: DialogOpenParams) => Promise<DialogOpenResult>;
  /** Shows, creates or hides this computer's App Advisor window for the host. */
  onAppAdvisorWindow: (
    params: AppAdvisorWindowParams,
  ) => Promise<AppAdvisorWindowStateParams>;
  onStatusChange: () => void;
  /**
   * Called after a dropped session is replaced by a new handshake. A session
   * that resumes after a relay drop lost nothing, so this is not called.
   */
  onReconnected: () => void;
  /**
   * Opens an account proxy sign-in page the host asked for and listens for
   * its redirect here. Without it this computer answers that it does not
   * serve the method, as releases before it do.
   */
  onAccountProxySignInOpen?: (
    params: AccountProxySignInOpenParams,
  ) => Promise<void>;
  /** The host stopped waiting for that sign-in. */
  onAccountProxySignInEnded?: (state: string) => void;
  /**
   * Opens an MCP sign-in page the host asked for and catches its redirect
   * here (CAN-7788). Without it this computer answers that it does not
   * serve the method.
   */
  onMcpSignInOpen?: (params: McpSignInOpenParams) => Promise<void>;
  /** The host stopped waiting for that MCP sign-in. */
  onMcpSignInEnded?: (state: string) => void;
  /**
   * The open session closed, with its close reason, or the connection was
   * released (`released`).
   */
  onSessionEnded?: (reason: SessionCloseReason | 'released') => void;
  /**
   * Whether to offer web preview in the next hello (CAN-8742): the
   * `canopy-remote-web-preview` flag. A host that accepts it answers
   * `features.webPreview`, and the session then carries tunnel streams.
   * Without it the hello never offers web preview.
   */
  webPreview?: () => boolean;
  /**
   * The open session's tunnel streams (`tunnels`) may have changed: a
   * session finished its hello, with or without web preview, or the one
   * carrying streams closed.
   */
  onTunnelsChange?: () => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

/** An MCP sign-in start this computer sent, while it is in flight. */
interface McpSignInStart {
  readonly rpc: RpcPeer;
  readonly expiresAt: number;
}

/** The longest a start admits its open: the window's own sign-in wait. */
const MCP_SIGN_IN_START_TTL_MS = 120_000;

/** Shown when the host predates MCP sign-in from a paired computer. */
export const MCP_SIGN_IN_HOST_OUTDATED_MESSAGE =
  'Update that computer to sign in from here.';

const ENDED_MESSAGES: Record<RemoteSessionEndReason, string> = {
  disconnected: 'The other computer ended this session.',
  revoked: 'The other computer no longer allows this computer to control it.',
};

/** Requests held to one session; see `RemoteHostConnection.pinSession`. */
export interface PinnedHostSession {
  /** Whether that session is still this connection's open one. */
  readonly active: boolean;
  readFile: (params: FileReadParams) => Promise<FileReadResult>;
  /** Asks the host to serve an HTML file to this computer's preview (CAN-8743). */
  serveHtmlFile: (
    params: PreviewHtmlFileParams,
  ) => Promise<PreviewHtmlFileResult>;
  invoke: (channel: string, args: unknown[]) => Promise<unknown>;
}

/** The connection was released while a session was being set up. */
class HostConnectionReleasedError extends Error {
  constructor() {
    super('The connection was closed.');
    classifyError(this, 'external.state_changed');
  }
}

/**
 * This computer's control connection to one paired computer. Kept warm while
 * a window shows that computer, re-established with backoff after drops.
 */
export class RemoteHostConnection {
  private rpc: RpcPeer | null = null;
  /** The session still waiting for hello; release() closes it at once. */
  private pendingRpc: RpcPeer | null = null;
  private connecting: Promise<RpcPeer> | null = null;
  private wanted = false;
  /** Bumped by release(), so a connect that was under way is abandoned. */
  private generation = 0;
  /**
   * Set when the host ended the session on purpose or speaks another protocol; no
   * retries until reopened.
   */
  private endedMessage: string | null = null;
  private hadSession = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private statusValue: RemoteHostConnectionStatus = 'idle';
  private errorValue: string | null = null;
  private helloValue: HelloResult | null = null;
  /** MCP sign-in starts in flight, each admitting one open (CAN-7788). */
  /** Keyed by the id each start sends and its open echoes. */
  private readonly mcpSignInStarts = new Map<string, McpSignInStart>();
  /**
   * The host's session clock as of a reading, and when this computer took
   * it: the base a paired call's deadline is stamped from (CAN-9276).
   */
  private clockBase: {
    reading: number;
    generation: number;
    at: number;
    /** The wall clock then, to tell when this computer's monotonic clock paused. */
    wall: number;
  } | null = null;
  private clockRefresh: Promise<void> | null = null;
  private suspensionCount = 0;
  /**
   * The answer of the last host this computer could not use for its
   * version, until a compatible hello or release. One of the two needs an
   * update; the answer says which and on what version.
   */
  private incompatibleHelloValue: HelloResult | null = null;
  /**
   * A session kept open on a protocol mismatch only for the host's
   * `core.update.*` operations, so this computer can update it (CAN-5899).
   * Never `rpc`: nothing else is sent over it.
   */
  private updateRpc: RpcPeer | null = null;
  /** Follows the host's update while the two can't connect. */
  private updateTracker: RemoteHostUpdateTracker | null = null;
  /** Why the open update session can't serve calls. */
  private mismatchMessage: string | null = null;
  /** An update this computer can't drive over a session, such as its own. */
  private staticUpdate: RemoteHostUpdateStatus | null = null;
  /** The open session's tunnel streams, when its hello negotiated them. */
  private tunnelMux: { rpc: RpcPeer; mux: TunnelStreamMux } | null = null;

  constructor(private readonly options: HostConnectionOptions) {}

  /** How many times the open session has suspended; a resume never lowers it. */
  get suspensions(): number {
    return this.suspensionCount;
  }

  get status(): RemoteHostConnectionStatus {
    return this.statusValue;
  }

  get error(): string | null {
    return this.errorValue;
  }

  /** The host ended the session or is incompatible; no retries until reopened. */
  get ended(): boolean {
    return this.endedMessage !== null;
  }

  get hostInfo(): HelloResult | null {
    return this.helloValue;
  }

  /** The hello of a host refused for its version; see `update`. */
  get incompatibleHostInfo(): HelloResult | null {
    return this.incompatibleHelloValue;
  }

  /**
   * Whether the session `hostInfo` came from is still open, so a call made
   * now goes out on it rather than on a replacement that `ensure()` opens.
   */
  get hasOpenSession(): boolean {
    return this.rpc !== null && !this.rpc.isClosed;
  }

  /**
   * The open session's tunnel streams, for web preview. Null unless this
   * computer offered web preview and the host accepted it in the hello of
   * the session open now; a session that resumes after a relay drop keeps
   * them, a replacement negotiates again.
   */
  get tunnels(): TunnelStreamMux | null {
    return this.tunnelMux?.mux ?? null;
  }

  /** One of the two computers needs an update before they can connect. */
  get update(): RemoteHostUpdateStatus | null {
    return this.updateTracker?.status ?? this.staticUpdate;
  }

  /** Runs an update step on the host while the two can't connect. */
  async updateHost(
    action: RemoteControlHostUpdateAction,
    /** Checked before each write the step sends; see `HostUpdateAllowed`. */
    allowed?: HostUpdateAllowed,
  ): Promise<void> {
    const tracker = this.updateTracker;
    if (!tracker || !this.updateSessionOpen()) {
      throw classifyError(
        new Error("The other computer isn't waiting for an update."),
        'external.state_changed',
      );
    }
    switch (action) {
      case 'update':
        // Steps take as long as the download; progress and failures reach
        // the window through the status.
        void tracker.update(allowed).catch((error: unknown) => {
          this.options.log?.('Remote host update step failed', {
            message: error instanceof Error ? error.message : String(error),
          });
        });
        return;
      case 'restart-now':
        return tracker.restartNow(allowed);
      case 'cancel':
        return tracker.cancel(allowed);
    }
  }

  keepConnected(): void {
    this.wanted = true;
    // Opening the computer again is the user's choice to reconnect; the next
    // hello says again which computer needs an update, if either does. The
    // last update status stays until that hello replaces it, so a window
    // keeps its notice (and Reconnect) while the computer answers (CAN-7770).
    this.endedMessage = null;
    // The session kept for updates stays; Reconnect reads the host again.
    if (this.updateSessionOpen()) {
      this.updateTracker?.refresh();
      return;
    }
    void this.ensure().catch(() => undefined);
  }

  /**
   * Retries at once instead of waiting out the backoff; called when the
   * relay is back or the host comes online, so recovery follows the network
   * rather than the retry timer.
   */
  retryNow(): void {
    if (
      !this.wanted ||
      this.endedMessage !== null ||
      (this.rpc && !this.rpc.isClosed) ||
      this.updateSessionOpen() ||
      this.connecting
    ) {
      return;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.attempt = 0;
    void this.ensure().catch(() => undefined);
  }

  release(): void {
    this.wanted = false;
    this.generation += 1;
    this.connecting = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const rpc = this.rpc;
    this.rpc = null;
    this.dropTunnels();
    rpc?.close('closed');
    this.pendingRpc?.close('closed');
    this.pendingRpc = null;
    this.closeUpdateSession();
    this.staticUpdate = null;
    this.incompatibleHelloValue = null;
    this.hadSession = false;
    this.options.onSessionEnded?.('released');
    this.setStatus('idle', null);
  }

  ensure(): Promise<RpcPeer> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    if (this.connecting) return this.connecting;
    if (this.updateSessionOpen()) {
      return Promise.reject(
        classifyError(
          new Error(
            this.mismatchMessage ?? 'The other computer needs an update.',
          ),
          'external.state_changed',
        ),
      );
    }
    if (this.endedMessage !== null) {
      return Promise.reject(
        classifyError(new Error(this.endedMessage), 'external.state_changed'),
      );
    }
    this.setStatus('connecting', null);
    const generation = this.generation;
    const connecting = this.open(generation);
    this.connecting = connecting;
    void connecting.then(
      () => {
        if (this.connecting === connecting) this.connecting = null;
      },
      (error: unknown) => {
        if (this.connecting === connecting) this.connecting = null;
        if (generation !== this.generation) return;
        this.setStatus(
          'error',
          error instanceof Error ? error.message : 'Could not connect.',
        );
        this.scheduleRetry();
      },
    );
    return connecting;
  }

  async invoke(
    channel: string,
    args: unknown[],
    surface: RemoteSurface = 'main',
  ): Promise<unknown> {
    const rpc = await this.ensure();
    return this.invokeOn(rpc, channel, args, surface);
  }

  /**
   * Calls `channel` on the session open now, dispatched before this returns,
   * so a caller's checks in the same turn still hold when it goes out. It
   * never reconnects: without an open session it rejects.
   */
  invokeOnOpenSession(
    channel: string,
    args: unknown[],
    timeoutMs: number | null = null,
  ): Promise<unknown> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed)
      return Promise.reject(new RpcClosedError('closed'));
    return this.invokeOn(rpc, channel, args, 'main', timeoutMs);
  }

  /** Sends on the session open now, in this turn; dropped without one. */
  postOnOpenSession(channel: string, args: unknown[]): void {
    const rpc = this.rpc;
    if (rpc && !rpc.isClosed)
      rpc.notify(REMOTE_EVENTS.ipcSend, { channel, args });
  }

  // Runs synchronously up to the request, so it is dispatched in the turn
  // the caller called it.
  private async invokeOn(
    rpc: RpcPeer,
    channel: string,
    args: unknown[],
    surface: RemoteSurface,
    timeoutMs: number | null = null,
  ): Promise<unknown> {
    // A host released before CAN-7788 refuses MCP sign-ins from here.
    if (
      channel === MCP_SERVER_CHANNELS.START_OAUTH_LOGIN &&
      this.helloValue?.features?.mcpSignIn !== true
    )
      throw classifyError(
        new Error(MCP_SIGN_IN_HOST_OUTDATED_MESSAGE),
        'external.state_changed',
      );
    const exact = this.helloValue?.features?.exactWorktreeBaseBranch === true;
    if (!exact) assertLegacyWorktreeBaseRequest(channel, args[0]);
    const signIn =
      channel === MCP_SERVER_CHANNELS.START_OAUTH_LOGIN
        ? this.expectMcpSignIn(rpc)
        : null;
    let sent =
      signIn && typeof args[0] === 'object' && args[0] !== null
        ? [{ ...args[0], mcpSignInStartId: signIn }, ...args.slice(1)]
        : args;
    if (
      channel === IPC_CHANNELS.trackedPlansImport &&
      this.helloValue?.features?.planImportInstruction !== true
    ) {
      const legacy = planImportForLegacyHost(args[0]);
      if ('reply' in legacy) return legacy.reply;
      sent = [legacy.forward, ...args.slice(1)];
    }
    // A host that lists the operation serves it, so it gets the call over
    // core and every refusal reaches the window (CAN-8398 2a).
    // shortcut: a host that doesn't list it (an older one) still gets the
    // bridge channel, which has no deadline; drop this when CAN-8398 retires
    // the bridge here.
    const route = SHARED_CONTAINER_CORE_ROUTES.get(channel);
    if (route && this.helloValue?.coreOperations?.[route.operation] === 1)
      return this.callSharedContainerCore(
        rpc,
        route,
        sent,
        timeoutMs ??
          pairedInvokeDeadlineMs(channel, sent) ??
          PAIRED_READ_DEADLINE_MS,
      );
    // No deadline by default: local IPC has none, and a dropped session
    // rejects. A paired window's calls pass one (CAN-8536), and it travels on
    // the host's session clock where the host keeps one (CAN-9276).
    const expiry = PAIRED_EXPIRY_CHANNELS.has(channel)
      ? this.expiryIn(rpc, timeoutMs)
      : undefined;
    try {
      const result = await rpc.request(
        REMOTE_METHODS.invoke,
        {
          channel,
          args: sent,
          ...(surface !== 'main' && { surface }),
          ...(expiry && { expiry }),
        },
        { timeoutMs },
      );
      if (
        exact &&
        (channel === IPC_CHANNELS.homeListBranchTargets ||
          channel === IPC_CHANNELS.worktreeListBranches) &&
        result &&
        typeof result === 'object'
      )
        return { ...result, exactWorktreeBaseBranch: true };
      return result;
    } catch (error) {
      // A refused expiry may be on a clock generation the host left: read
      // its clock again for the next call.
      if (expiry && error instanceof RpcRemoteError && error.code === 'timeout')
        this.refreshClock(rpc);
      // The host bridge already carries Electron's named rejection in the
      // existing RPC message. Restore that identity before this computer's
      // IPC wraps it again; no wire change or message-copy matching is needed.
      if (
        channel === IPC_CHANNELS.fileSaveContent &&
        error instanceof RpcRemoteError
      ) {
        const imageSaveError = restoreFileImageSaveError(error);
        if (imageSaveError) throw imageSaveError;
        const conflict =
          /^Error invoking remote method 'file:save-content': FileSaveConflictError: ([\s\S]*)$/.exec(
            error.message,
          );
        if (conflict) throw new FileSaveConflictError(conflict[1]);
      }
      // A host release without this read-only pre-check keeps the earlier
      // removal order: its own archive admission, where present, still runs.
      if (
        channel === IPC_CHANNELS.worktreeCheckRemovalAdmission &&
        isRemoteChannelUnavailableError(error)
      ) {
        const unchecked: CheckWorktreeRemovalAdmissionResponse = {
          status: 'unchecked',
        };
        return unchecked;
      }
      throw error;
    } finally {
      if (signIn) this.mcpSignInStarts.delete(signIn);
    }
  }

  /**
   * Admits one `mcp.oauth.sign-in.open` on `rpc` carrying the returned id,
   * while this sign-in start is in flight there (CAN-7788).
   */
  private expectMcpSignIn(rpc: RpcPeer): string {
    const id = randomBytes(16).toString('base64url');
    this.mcpSignInStarts.set(id, {
      rpc,
      expiresAt: Date.now() + MCP_SIGN_IN_START_TTL_MS,
    });
    return id;
  }

  /** Takes the start an open from the host answers, once. */
  private takeMcpSignInStart(rpc: RpcPeer, id: string): boolean {
    const start = this.mcpSignInStarts.get(id);
    if (start?.rpc !== rpc || Date.now() > start.expiresAt) return false;
    return this.mcpSignInStarts.delete(id);
  }

  /**
   * An expiry `budgetMs` from now on the host's session clock: its reading
   * plus the time since, so the two wall clocks needn't agree. This
   * computer's monotonic clock pauses while it sleeps, so a base the wall
   * clock has moved away from is stale: no expiry, and the clock is read
   * again.
   */
  private expiryIn(
    rpc: RpcPeer,
    budgetMs: number | null,
  ): { generation: number; at: number } | undefined {
    const base = this.clockBase;
    if (!base) return undefined;
    if (
      Math.abs(Date.now() - base.wall - (performance.now() - base.at)) >
      CLOCK_BASE_DRIFT_MS
    ) {
      this.refreshClock(rpc);
      return undefined;
    }
    return budgetMs === null
      ? undefined
      : {
          generation: base.generation,
          at: base.reading + (performance.now() - base.at) + budgetMs,
        };
  }

  /**
   * A shared-container channel as the core operation the host serves for it
   * (CAN-8398 2a). One deadline covers the call, its clock reads and the
   * wait for the host: a stale clock is read again and the call resent once
   * over core with only the time left, and a call out of time is refused as
   * a timeout the caller may retry. A late or stale call never goes to the
   * channel, which has no deadline.
   */
  private async callSharedContainerCore(
    rpc: RpcPeer,
    route: NonNullable<ReturnType<typeof SHARED_CONTAINER_CORE_ROUTES.get>>,
    args: unknown[],
    budgetMs: number,
  ): Promise<unknown> {
    const deadline = performance.now() + budgetMs;
    const left = (): number => deadline - performance.now();
    for (let attempt = 0; ; attempt += 1) {
      let expiry = left() > 0 ? this.expiryIn(rpc, left()) : undefined;
      if (!expiry && left() > 0) {
        await this.clockSettledWithin(left());
        expiry = left() > 0 ? this.expiryIn(rpc, left()) : undefined;
      }
      if (!expiry) throw expiredCall();
      const answer = CoreCallResultSchema.parse(
        await rpc.request(
          REMOTE_METHODS.coreCall,
          {
            operation: route.operation,
            version: 1,
            params: route.params(args),
            expiry,
          },
          // Like every paired call's (CAN-8536), this timer pauses while the
          // session is suspended; the host's expiry still bounds delivery.
          { timeoutMs: Math.ceil(left()) },
        ),
      );
      if (answer.ok) return route.reply(answer.result);
      const { kind, code, message, retry } = answer.error;
      if (code === REMOTE_CORE_GATE_CODES.staleClock && attempt === 0) {
        this.refreshClock(rpc);
        await this.clockSettledWithin(left());
        continue;
      }
      // Refused at the gate, so it never ran.
      if (
        code === REMOTE_CORE_GATE_CODES.staleClock ||
        code === REMOTE_CORE_GATE_CODES.deliveryExpired
      )
        throw expiredCall();
      // The host's refusal, as the bridge passed its refusals on: its text,
      // which only declared operation errors carry, and its retry advice.
      const advice = RemoteOperationFailureSchema.safeParse({
        status: kind,
        retry,
      });
      throw new RpcRemoteError(
        message,
        undefined,
        undefined,
        advice.success ? advice.data : undefined,
      );
    }
  }

  private refreshClock(rpc: RpcPeer): void {
    if (this.clockRefresh) return;
    const read = (): Promise<void> => {
      const since = this.suspensionCount;
      return rpc.request(REMOTE_METHODS.sessionClock, {}).then(
        (reading) => {
          if (this.rpc !== rpc) return;
          // A reply that waited out a suspension was read before it: timed
          // from its late arrival, it would put the host's clock behind by
          // the outage. It is read again instead (CAN-9335).
          if (this.suspensionCount !== since) return read();
          const parsed = SessionClockReadingSchema.safeParse(reading);
          if (parsed.success)
            this.clockBase = {
              ...parsed.data,
              at: performance.now(),
              wall: Date.now(),
            };
        },
        () => undefined,
      );
    };
    this.clockRefresh = read().finally(() => {
      this.clockRefresh = null;
    });
  }

  /** Settles once a clock read under way has, so a call stamps the new one. */
  clockSettled(): Promise<void> {
    return this.clockRefresh ?? Promise.resolve();
  }

  /** As clockSettled, but no longer than `ms`: a call's deadline still holds. */
  private async clockSettledWithin(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.clockSettled(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, ms));
      }),
    ]);
    clearTimeout(timer);
  }

  post(
    channel: string,
    args: unknown[],
    surface: RemoteSurface = 'main',
  ): void {
    void this.ensure().then(
      (rpc) =>
        rpc.notify(
          REMOTE_EVENTS.ipcSend,
          surface === 'main' ? { channel, args } : { channel, args, surface },
        ),
      () => undefined,
    );
  }

  /** Tells the host about its App Advisor window here, while connected. */
  reportAppAdvisorWindowState(state: AppAdvisorWindowStateParams): void {
    if (this.rpc && !this.rpc.isClosed) {
      this.rpc.notify(REMOTE_EVENTS.appAdvisorWindowState, state);
    }
  }

  /**
   * Sends the redirect an account proxy sign-in caught here to the host, on
   * the session that is open now; it never reconnects for it.
   */
  async sendAccountProxySignInCallback(
    callback: AccountProxySignInCallbackParams,
  ): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed) throw new RpcClosedError('closed');
    await rpc.request(REMOTE_METHODS.accountProxySignInCallback, callback);
  }

  /**
   * Sends the redirect an MCP sign-in caught here to the host, on the
   * session that is open now (CAN-7788); it never reconnects for it, since
   * only the session that started the sign-in may finish it.
   */
  async sendMcpSignInCallback(
    callback: McpSignInCallbackParams,
  ): Promise<McpSignInCallbackResult> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed) throw new RpcClosedError('closed');
    return McpSignInCallbackResultSchema.parse(
      await rpc.request(REMOTE_METHODS.mcpSignInCallback, callback),
    );
  }

  /** Stores a file on the host; returns its path there. */
  async upload(fileName: string, bytes: Uint8Array): Promise<string> {
    const rpc = await this.ensure();
    const { path } = UploadPutResultSchema.parse(
      await rpc.request(
        REMOTE_METHODS.uploadPut,
        { fileName, bytes },
        // Large files take a while; a dropped session still rejects.
        { timeoutMs: null },
      ),
    );
    return path;
  }

  /**
   * Holds a transfer of several requests, such as copying a file part by
   * part, to the session that is open now. It never reconnects: once that
   * session closes or this connection is released, every request fails and
   * `active` turns false.
   */
  async pinSession(): Promise<PinnedHostSession> {
    const generation = this.generation;
    const rpc = await this.ensure();
    const isActive = (): boolean =>
      generation === this.generation && this.rpc === rpc && !rpc.isClosed;
    const request = (
      method: string,
      params: unknown,
      options: { timeoutMs?: number | null } = {},
    ): Promise<unknown> =>
      isActive()
        ? rpc.request(method, params, options)
        : Promise.reject(new RpcClosedError('closed'));
    return {
      get active(): boolean {
        return isActive();
      },
      readFile: async (params: FileReadParams): Promise<FileReadResult> =>
        FileReadResultSchema.parse(
          await request(REMOTE_METHODS.fileRead, params),
        ),
      serveHtmlFile: async (
        params: PreviewHtmlFileParams,
      ): Promise<PreviewHtmlFileResult> =>
        PreviewHtmlFileResultSchema.parse(
          await request(REMOTE_METHODS.previewHtmlFile, params),
        ),
      invoke: (channel: string, args: unknown[]): Promise<unknown> =>
        // No deadline, as for any tunneled call.
        request(REMOTE_METHODS.invoke, { channel, args }, { timeoutMs: null }),
    };
  }

  private async open(generation: number): Promise<RpcPeer> {
    const session = await this.options.connect();
    if (generation !== this.generation) {
      session.close('closed');
      throw new HostConnectionReleasedError();
    }
    const rpc = new RpcPeer(session, {
      onRequest: (method: string, params: unknown): Promise<unknown> => {
        if (method === REMOTE_METHODS.dialogOpen) {
          return this.options.onDialogOpen(
            DialogOpenParamsSchema.parse(params),
          );
        }
        if (method === REMOTE_METHODS.appAdvisorWindow) {
          return this.options.onAppAdvisorWindow(
            AppAdvisorWindowParamsSchema.parse(params),
          );
        }
        const openSignIn = this.options.onAccountProxySignInOpen;
        if (method === REMOTE_METHODS.accountProxySignInOpen && openSignIn) {
          return openSignIn(
            AccountProxySignInOpenParamsSchema.parse(params),
          ).then(() => ({ opened: true }));
        }
        const openMcpSignIn = this.options.onMcpSignInOpen;
        if (method === REMOTE_METHODS.mcpSignInOpen && openMcpSignIn) {
          const page = McpSignInOpenParamsSchema.parse(params);
          // Only a sign-in this computer started on this session opens.
          if (!this.takeMcpSignInStart(rpc, page.startId))
            return Promise.reject(
              new RpcPublicError('This computer did not start that sign-in.'),
            );
          return openMcpSignIn(page).then(() => ({ opened: true }));
        }
        return Promise.reject(new UnknownRemoteMethodError(method));
      },
      onEvent: (name: string, payload: unknown): void => {
        if (name === REMOTE_EVENTS.ended) {
          const ended = SessionEndedParamsSchema.safeParse(payload);
          if (ended.success) {
            this.endedMessage = ENDED_MESSAGES[ended.data.reason];
            // Ended on purpose: that, not an earlier version answer, is why.
            this.incompatibleHelloValue = null;
          }
          return;
        }
        if (name.startsWith('tunnel.')) {
          // Only the session whose hello negotiated streams carries them.
          if (this.tunnelMux?.rpc === rpc)
            this.tunnelMux.mux.handleEvent(name, payload);
          return;
        }
        if (name === REMOTE_EVENTS.coreEvent) {
          if (this.updateRpc === rpc) this.updateTracker?.handleEvent(payload);
          return;
        }
        if (name === REMOTE_EVENTS.mcpSignInEnded) {
          const ended = McpSignInEndedParamsSchema.safeParse(payload);
          if (ended.success) this.options.onMcpSignInEnded?.(ended.data.state);
          return;
        }
        if (name === REMOTE_EVENTS.accountProxySignInEnded) {
          const ended = AccountProxySignInEndedParamsSchema.safeParse(payload);
          if (ended.success) {
            this.options.onAccountProxySignInEnded?.(ended.data.state);
          }
          return;
        }
        if (name !== REMOTE_EVENTS.push) return;
        const parsed = InvokeParamsSchema.safeParse(payload);
        if (parsed.success) {
          this.options.onPush(
            parsed.data.channel,
            parsed.data.args,
            parsed.data.surface,
            this.rpc === rpc,
          );
        }
      },
    });
    rpc.onClose((reason) => this.handleDropped(rpc, reason));
    // A resumable session rides out a relay drop: show it as connecting
    // meanwhile, and keep the window, since nothing was lost.
    session.onStateChange((state) => {
      if (this.rpc !== rpc) return;
      if (state !== 'active') this.suspensionCount += 1;
      this.setStatus(state === 'active' ? 'connected' : 'connecting', null);
    });
    this.pendingRpc = rpc;
    let hello: HelloResult;
    // Set when the session stays open for the host's updates.
    let keep = false;
    try {
      const controller = this.options.controllerProfile?.();
      const params: HelloParams = {
        version: this.options.version,
        ...(controller ? { controller } : {}),
        exactWorktreeBaseBranch: true,
        // Its core calls beyond updates carry an expiry (CAN-4182).
        expiries: true,
        // It sends a channel over core when the host lists the operation
        // (SHARED_CONTAINER_CORE_ROUTES), so the host refuses the channel.
        coreCalls: true,
        transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
        ...(this.options.webPreview?.() === true
          ? { webPreview: { version: REMOTE_TUNNEL_VERSION } }
          : {}),
      };
      hello = HelloResultSchema.parse(
        await rpc
          .request(REMOTE_METHODS.hello, params, { timeoutMs: 15_000 })
          .catch((error: unknown) => {
            if (
              error instanceof RpcRemoteError &&
              error.code === REMOTE_PROTOCOL_MISMATCH_CODE &&
              generation === this.generation
            ) {
              this.endedMessage = error.message;
            }
            throw error;
          }),
      );
      if (generation !== this.generation) {
        throw new HostConnectionReleasedError();
      }
      const compatible =
        hello.version !== undefined &&
        (controller?.mode === DESKTOP_ONE_WINDOW_MODE
          ? oneWindowHostCompatible(hello, this.options.version)
          : compatibleRemoteVersions(hello.version, this.options.version));
      if (!compatible) {
        // Another protocol would read this computer's calls differently;
        // reopening the computer, after updating, tries again.
        const message = describeHostVersionMismatch(
          hello.name,
          hello.appVersion,
          hello.version ?? null,
          this.options.version,
        );
        this.incompatibleHelloValue = hello;
        keep = this.handleMismatch(rpc, hello, message);
        throw classifyError(new Error(message), 'external.state_changed');
      }
      // Hosts released before session resume answer without it.
      session.setResumeNegotiated(
        (hello.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION,
      );
      // It may have closed after answering, before this resumed; its close
      // was ignored because it was not published yet, so retry from here.
      if (rpc.isClosed) {
        throw classifyError(
          new Error('The connection to the other computer closed.'),
          'external.state_changed',
        );
      }
    } catch (error) {
      // Never leave a session open that nothing will use.
      if (!keep) rpc.close('closed');
      throw error;
    } finally {
      if (this.pendingRpc === rpc) this.pendingRpc = null;
    }
    this.helloValue = hello;
    // Timed from when the hello arrived: the host read its clock before it
    // answered, so the estimate trails the host's clock by the reply's trip
    // and an error only shortens a budget.
    this.clockBase = hello.clock
      ? { ...hello.clock, at: performance.now(), wall: Date.now() }
      : null;
    this.incompatibleHelloValue = null;
    this.rpc = rpc;
    this.attempt = 0;
    this.installTunnels(rpc, session, hello);
    // A host that came back compatible after an update shows a window that
    // could not load, so it reloads as after any reconnect.
    const updated = this.updateTracker !== null || this.staticUpdate !== null;
    this.closeUpdateSession();
    this.staticUpdate = null;
    const reconnected = this.hadSession || updated;
    this.hadSession = true;
    this.setStatus(
      session.state === 'active' ? 'connected' : 'connecting',
      null,
    );
    if (reconnected) this.options.onReconnected();
    return rpc;
  }

  /**
   * Decides what a protocol mismatch leaves open. A host on the older
   * protocol that serves `core.update.*` keeps this session for its updates;
   * otherwise the session closes and nothing retries until reopened.
   * Returns whether the session stays open.
   */
  private handleMismatch(
    rpc: RpcPeer,
    hello: HelloResult,
    message: string,
  ): boolean {
    const host = hello.version ?? null;
    const hostIsOlder =
      host === null ||
      host.protocolVersion < this.options.version.protocolVersion;
    const local = this.options.release ?? {
      flavor: 'stable',
      displayVersion: this.options.version.appVersion,
    };
    this.staticUpdate = null;
    if (
      !hostIsOlder ||
      (hello.platform === 'win32' && servesHostUpdates(hello))
    ) {
      // This computer updates itself through its own updater. Windows hosts
      // wait until their silent install and relaunch is proven.
      this.staticUpdate = {
        target: hostIsOlder ? 'host' : 'this-computer',
        hostVersion: hello.appVersion,
        localVersion: local.displayVersion,
        hostFlavor: null,
        localFlavor: local.flavor,
        phase: hostIsOlder ? 'unavailable' : 'ready',
        reason: hostIsOlder ? 'windows-host' : null,
        progress: null,
        detail: null,
        waitingForChats: false,
        requestedBy: null,
        canCancel: false,
      };
      this.closeUpdateSession();
      this.endedMessage = message;
      return false;
    }
    if (!servesHostUpdates(hello)) {
      this.closeUpdateSession();
      this.endedMessage = message;
      return false;
    }
    // The tracker carries on across sessions, so it can tell a host that
    // came back from its restart on the old version.
    if (this.updateRpc !== rpc) this.updateRpc?.close('closed');
    this.mismatchMessage = message;
    this.updateRpc = rpc;
    this.attempt = 0;
    this.updateTracker ??= new RemoteHostUpdateTracker({
      local,
      onChange: (): void => this.options.onStatusChange(),
    });
    this.updateTracker.attach(rpc, hello);
    return true;
  }

  private updateSessionOpen(): boolean {
    return this.updateRpc !== null && !this.updateRpc.isClosed;
  }

  /** Ends update mode: its session, its tracker and its restart timer. */
  private closeUpdateSession(): void {
    const rpc = this.updateRpc;
    this.updateRpc = null;
    this.mismatchMessage = null;
    this.updateTracker?.dispose();
    this.updateTracker = null;
    rpc?.close('closed');
  }

  /**
   * Starts carrying tunnel streams on a session whose hello negotiated web
   * preview, with the stream limit and window the host advertised. Every
   * stream closes with the session.
   */
  private installTunnels(
    rpc: RpcPeer,
    session: SecureSession,
    hello: HelloResult,
  ): void {
    this.dropTunnels();
    const feature = hello.features?.webPreview;
    if (
      this.options.webPreview === undefined ||
      feature === undefined ||
      feature.version < REMOTE_TUNNEL_VERSION
    ) {
      // Said even when nothing changed here: a session that opened without
      // web preview closes a preview the last one carried.
      this.options.onTunnelsChange?.();
      return;
    }
    const mux = new TunnelStreamMux({
      role: 'controller',
      transport: {
        notify: (name, payload, options): boolean =>
          rpc.notify(name, payload, options),
        request: (method, params, options): Promise<unknown> =>
          rpc.request(method, params, options),
        heldBytes: (): number => session.heldBytes,
        onHeldBytesReleased: (listener): (() => void) =>
          session.onHeldBytesReleased(listener),
      },
      initialWindowBytes: feature.initialWindowBytes,
      maxStreams: feature.maxStreams,
    });
    this.tunnelMux = { rpc, mux };
    this.options.onTunnelsChange?.();
  }

  private dropTunnels(): void {
    const entry = this.tunnelMux;
    if (!entry) return;
    this.tunnelMux = null;
    entry.mux.close();
    this.options.onTunnelsChange?.();
  }

  private handleDropped(rpc: RpcPeer, reason: SessionCloseReason): void {
    if (this.updateRpc === rpc) {
      this.handleUpdateSessionDropped(reason);
      return;
    }
    if (this.rpc !== rpc) return;
    this.rpc = null;
    this.dropTunnels();
    this.options.onSessionEnded?.(reason);
    if (!this.wanted) {
      this.setStatus('idle', null);
      return;
    }
    if (this.endedMessage !== null) {
      this.setStatus('error', this.endedMessage);
      return;
    }
    this.setStatus('connecting', null);
    this.scheduleRetry();
  }

  /**
   * The session kept for the host's updates closed: the host is restarting
   * to install, or the network dropped. Either way it reconnects, and the
   * host's next hello says whether it can now be controlled.
   */
  private handleUpdateSessionDropped(reason: SessionCloseReason): void {
    this.updateRpc = null;
    this.updateTracker?.sessionClosed();
    this.options.onSessionEnded?.(reason);
    if (!this.wanted) {
      this.setStatus('idle', null);
      return;
    }
    if (this.endedMessage !== null) {
      // The host ended the session on purpose; nothing is updating.
      this.closeUpdateSession();
      this.setStatus('error', this.endedMessage);
      return;
    }
    this.setStatus('connecting', null);
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (
      !this.wanted ||
      this.retryTimer ||
      this.endedMessage !== null ||
      this.updateSessionOpen()
    )
      return;
    const min = this.options.minRetryDelayMs ?? 1_000;
    const max = this.options.maxRetryDelayMs ?? 15_000;
    const base = Math.min(max, min * 2 ** this.attempt);
    // Jitter, so controllers that lost a host together do not retry in step.
    const delay = base / 2 + Math.random() * (base / 2);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) void this.ensure().catch(() => undefined);
    }, delay);
    this.retryTimer.unref?.();
  }

  private setStatus(
    status: RemoteHostConnectionStatus,
    error: string | null,
  ): void {
    if (this.statusValue === status && this.errorValue === error) return;
    this.statusValue = status;
    this.errorValue = error;
    this.options.onStatusChange();
  }
}
