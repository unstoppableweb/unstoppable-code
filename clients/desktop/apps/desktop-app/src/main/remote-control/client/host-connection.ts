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
import { CommandOutputDecoder } from '../command-output';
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
  expiryOnHostClock,
  InvokeParamsSchema,
  isRemoteChannelUnavailableError,
  REMOTE_PROTOCOL_MISMATCH_CODE,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  requestsCodexPersistentEffort,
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
  type SessionClockBase,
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
import { PAIRED_EXPIRY_CHANNELS } from './paired-invoke-deadlines';
import { TunnelStreamMux } from '@canopy/core-runtime/node/loopback-tunnel';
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
  version: RemoteVersion;
  release?: LocalRelease;
  log?: (message: string, context?: unknown) => void;
  connect: () => Promise<SecureSession>;
  controllerProfile?: () => NonNullable<HelloParams['controller']>;
  onPush: (
    channel: string,
    args: unknown[],
    surface: RemoteSurface | undefined,
    fromLiveSession: boolean,
  ) => void;
  onDialogOpen: (params: DialogOpenParams) => Promise<DialogOpenResult>;
  onAppAdvisorWindow: (
    params: AppAdvisorWindowParams,
  ) => Promise<AppAdvisorWindowStateParams>;
  onStatusChange: () => void;
  onReconnected: () => void;
  onAccountProxySignInOpen?: (
    params: AccountProxySignInOpenParams,
  ) => Promise<void>;
  onAccountProxySignInEnded?: (state: string) => void;
  onMcpSignInOpen?: (params: McpSignInOpenParams) => Promise<void>;
  onMcpSignInEnded?: (state: string) => void;
  onSessionEnded?: (reason: SessionCloseReason | 'released') => void;
  webPreview?: () => boolean;
  onTunnelsChange?: () => void;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

interface McpSignInStart {
  readonly rpc: RpcPeer;
  readonly expiresAt: number;
}

const MCP_SIGN_IN_START_TTL_MS = 120_000;

export const MCP_SIGN_IN_HOST_OUTDATED_MESSAGE =
  'Update that computer to sign in from here.';

const ENDED_MESSAGES: Record<RemoteSessionEndReason, string> = {
  disconnected: 'The other computer ended this session.',
  revoked: 'The other computer no longer allows this computer to control it.',
};

export interface PinnedHostSession {
  readonly active: boolean;
  readFile: (params: FileReadParams) => Promise<FileReadResult>;
  serveHtmlFile: (
    params: PreviewHtmlFileParams,
  ) => Promise<PreviewHtmlFileResult>;
  invoke: (channel: string, args: unknown[]) => Promise<unknown>;
}

class HostConnectionReleasedError extends Error {
  constructor() {
    super('The connection was closed.');
    classifyError(this, 'external.state_changed');
  }
}

export class RemoteHostConnection {
  private rpc: RpcPeer | null = null;
  private pendingRpc: RpcPeer | null = null;
  private connecting: Promise<RpcPeer> | null = null;
  private wanted = false;
  private generation = 0;
  private endedMessage: string | null = null;
  private hadSession = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private statusValue: RemoteHostConnectionStatus = 'idle';
  private errorValue: string | null = null;
  private helloValue: HelloResult | null = null;
  private readonly mcpSignInStarts = new Map<string, McpSignInStart>();
  private clockBase: SessionClockBase | null = null;
  private clockRefresh: Promise<void> | null = null;
  private suspensionCount = 0;
  private incompatibleHelloValue: HelloResult | null = null;
  private updateRpc: RpcPeer | null = null;
  private updateTracker: RemoteHostUpdateTracker | null = null;
  private mismatchMessage: string | null = null;
  private staticUpdate: RemoteHostUpdateStatus | null = null;
  private tunnelMux: { rpc: RpcPeer; mux: TunnelStreamMux } | null = null;

  constructor(private readonly options: HostConnectionOptions) {}

  get suspensions(): number {
    return this.suspensionCount;
  }

  get status(): RemoteHostConnectionStatus {
    return this.statusValue;
  }

  get error(): string | null {
    return this.errorValue;
  }

  get ended(): boolean {
    return this.endedMessage !== null;
  }

  get hostInfo(): HelloResult | null {
    return this.helloValue;
  }

  get incompatibleHostInfo(): HelloResult | null {
    return this.incompatibleHelloValue;
  }

  get hasOpenSession(): boolean {
    return this.rpc !== null && !this.rpc.isClosed;
  }

  get tunnels(): TunnelStreamMux | null {
    return this.tunnelMux?.mux ?? null;
  }

  get update(): RemoteHostUpdateStatus | null {
    return this.updateTracker?.status ?? this.staticUpdate;
  }

  async updateHost(
    action: RemoteControlHostUpdateAction,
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
    this.endedMessage = null;
    if (this.updateSessionOpen()) {
      this.updateTracker?.refresh();
      return;
    }
    void this.ensure().catch(() => undefined);
  }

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

  private async invokeOn(
    rpc: RpcPeer,
    channel: string,
    args: unknown[],
    surface: RemoteSurface,
    timeoutMs: number | null = null,
  ): Promise<unknown> {
    if (
      this.helloValue?.features?.codexPersistentEffort !== true &&
      requestsCodexPersistentEffort(channel, args[0])
    )
      throw new Error('Update the paired computer to use Persistent effort.');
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
      if (expiry && error instanceof RpcRemoteError && error.code === 'timeout')
        this.refreshClock(rpc);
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

  private expectMcpSignIn(rpc: RpcPeer): string {
    const id = randomBytes(16).toString('base64url');
    this.mcpSignInStarts.set(id, {
      rpc,
      expiresAt: Date.now() + MCP_SIGN_IN_START_TTL_MS,
    });
    return id;
  }

  private takeMcpSignInStart(rpc: RpcPeer, id: string): boolean {
    const start = this.mcpSignInStarts.get(id);
    if (start?.rpc !== rpc || Date.now() > start.expiresAt) return false;
    return this.mcpSignInStarts.delete(id);
  }

  private expiryIn(
    rpc: RpcPeer,
    budgetMs: number | null,
  ): { generation: number; at: number } | undefined {
    const base = this.clockBase;
    if (!base) return undefined;
    const expiry = expiryOnHostClock(base, budgetMs ?? 0, {
      monotonic: performance.now(),
      wall: Date.now(),
    });
    if (!expiry) {
      this.refreshClock(rpc);
      return undefined;
    }
    return budgetMs === null ? undefined : expiry;
  }

  private refreshClock(rpc: RpcPeer): void {
    if (this.clockRefresh) return;
    const read = (): Promise<void> => {
      const since = this.suspensionCount;
      return rpc.request(REMOTE_METHODS.sessionClock, {}).then(
        (reading) => {
          if (this.rpc !== rpc) return;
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

  clockSettled(): Promise<void> {
    return this.clockRefresh ?? Promise.resolve();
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

  reportAppAdvisorWindowState(state: AppAdvisorWindowStateParams): void {
    if (this.rpc && !this.rpc.isClosed) {
      this.rpc.notify(REMOTE_EVENTS.appAdvisorWindowState, state);
    }
  }

  async sendAccountProxySignInCallback(
    callback: AccountProxySignInCallbackParams,
  ): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed) throw new RpcClosedError('closed');
    await rpc.request(REMOTE_METHODS.accountProxySignInCallback, callback);
  }

  async sendMcpSignInCallback(
    callback: McpSignInCallbackParams,
  ): Promise<McpSignInCallbackResult> {
    const rpc = this.rpc;
    if (!rpc || rpc.isClosed) throw new RpcClosedError('closed');
    return McpSignInCallbackResultSchema.parse(
      await rpc.request(REMOTE_METHODS.mcpSignInCallback, callback),
    );
  }

  async upload(fileName: string, bytes: Uint8Array): Promise<string> {
    const rpc = await this.ensure();
    const { path } = UploadPutResultSchema.parse(
      await rpc.request(
        REMOTE_METHODS.uploadPut,
        { fileName, bytes },
        { timeoutMs: null },
      ),
    );
    return path;
  }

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
        request(REMOTE_METHODS.invoke, { channel, args }, { timeoutMs: null }),
    };
  }

  private async open(generation: number): Promise<RpcPeer> {
    const session = await this.options.connect();
    if (generation !== this.generation) {
      session.close('closed');
      throw new HostConnectionReleasedError();
    }
    let commandOutput: CommandOutputDecoder | undefined =
      new CommandOutputDecoder();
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
            this.incompatibleHelloValue = null;
          }
          return;
        }
        if (name.startsWith('tunnel.')) {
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
        if (!parsed.success) return;
        const { channel, surface, args } = parsed.data;
        const restored =
          channel === IPC_CHANNELS.chatStateChanged && commandOutput
            ? commandOutput.decode(args, surface)
            : args;
        if (restored === null) {
          rpc.close('transport_error');
          return;
        }
        this.options.onPush(channel, restored, surface, this.rpc === rpc);
      },
    });
    rpc.onClose((reason) => this.handleDropped(rpc, reason));
    session.onStateChange((state) => {
      if (this.rpc !== rpc) return;
      if (state !== 'active') this.suspensionCount += 1;
      this.setStatus(state === 'active' ? 'connected' : 'connecting', null);
    });
    this.pendingRpc = rpc;
    let hello: HelloResult;
    let keep = false;
    try {
      const controller = this.options.controllerProfile?.();
      const params: HelloParams = {
        version: this.options.version,
        ...(controller ? { controller } : {}),
        exactWorktreeBaseBranch: true,
        queuedHookStatus: true,
        codexPersistentEffort: true,
        issueSnapshotKinds: true,
        chatStateOutputAppends: true,
        expiries: true,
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
      if (hello.features?.chatStateOutputAppends !== true)
        commandOutput = undefined;
      session.setResumeNegotiated(
        (hello.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION,
      );
      if (rpc.isClosed) {
        throw classifyError(
          new Error('The connection to the other computer closed.'),
          'external.state_changed',
        );
      }
    } catch (error) {
      if (!keep) rpc.close('closed');
      throw error;
    } finally {
      if (this.pendingRpc === rpc) this.pendingRpc = null;
    }
    this.helloValue = hello;
    this.clockBase = hello.clock
      ? { ...hello.clock, at: performance.now(), wall: Date.now() }
      : null;
    this.incompatibleHelloValue = null;
    this.rpc = rpc;
    this.attempt = 0;
    this.installTunnels(rpc, session, hello);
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

  private closeUpdateSession(): void {
    const rpc = this.updateRpc;
    this.updateRpc = null;
    this.mismatchMessage = null;
    this.updateTracker?.dispose();
    this.updateTracker = null;
    rpc?.close('closed');
  }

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

  private handleUpdateSessionDropped(reason: SessionCloseReason): void {
    this.updateRpc = null;
    this.updateTracker?.sessionClosed();
    this.options.onSessionEnded?.(reason);
    if (!this.wanted) {
      this.setStatus('idle', null);
      return;
    }
    if (this.endedMessage !== null) {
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
