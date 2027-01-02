import path from 'node:path';
import type {
  AgentRequestMethod,
  AgentRequestParamsByMethod,
  AgentRequestResponsesByMethod,
  AuthenticateRequest,
  AuthenticateResponse,
  ClientConnection,
  ClientRequestContext,
  CloseSessionResponse,
  ForkSessionResponse,
  DeleteSessionResponse,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  PromptSuggestion,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/unstable';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import { acpSupportsAdditionalDirectories } from './capabilities';
import { AcpClientError } from './errors';
import { loadAcpSdk } from './sdk';
import { AcpUpdatePressure, createAcpStream } from './stream';
import type {
  AcpClient,
  AcpClientOptions,
  AcpForkSessionRequest,
  AcpResumeSessionRequest,
} from './types';

interface ActiveTurn {
  controller: AbortController;
  done: Promise<void>;
  cancel?: Promise<void>;
  acceptsSuggestions: boolean;
}

function rpcCodeOf(error: unknown): number | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'number'
    ? error.code
    : undefined;
}

const PROVIDER_MESSAGE_MAX_CHARS = 500;

const PROVIDER_MESSAGE_SCAN_CHARS = 4_000;

const JSON_RPC_BOILERPLATE =
  /^(?:Internal error|Invalid request|Invalid params|Parse error)(?::\s*|$)/;

const URL_QUERY = /(https?:\/\/[^\s?#]+)[?#][^\s]*/g;

const STACK_TRACE_START =
  /\n\s*(?:at\s|Traceback \(most recent call last\)|goroutine \d+ \[)/;

function providerMessageOf(error: unknown): string | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    rpcCodeOf(error) === undefined
  )
    return undefined;
  const message =
    'message' in error && typeof error.message === 'string'
      ? error.message.trim().replace(JSON_RPC_BOILERPLATE, '').trim()
      : '';
  const data =
    'data' in error && typeof error.data === 'object' && error.data !== null
      ? error.data
      : {};
  const details =
    'details' in data && typeof data.details === 'string' && data.details
      ? data.details
      : 'message' in data && typeof data.message === 'string'
        ? data.message
        : '';
  const text = redactSecrets(
    (message || details)
      .slice(0, PROVIDER_MESSAGE_SCAN_CHARS)
      .split(STACK_TRACE_START, 1)[0]
      .replace(URL_QUERY, '$1')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (!text) return undefined;
  const characters = Array.from(text);
  return characters.length > PROVIDER_MESSAGE_MAX_CHARS
    ? `${characters
        .slice(0, PROVIDER_MESSAGE_MAX_CHARS - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

let reservedMethodNames: ReadonlySet<string> | undefined;

function isReservedMethod(method: string): boolean {
  if (!reservedMethodNames) {
    const { AGENT_METHODS, PROTOCOL_METHODS } = loadAcpSdk();
    reservedMethodNames = new Set([
      ...Object.values(AGENT_METHODS),
      ...Object.values(PROTOCOL_METHODS),
    ]);
  }
  return reservedMethodNames.has(method);
}

function updateHandlerFailure(error: unknown): AcpClientError {
  return new AcpClientError('handler-failed', 'ACP update handler failed', {
    runtimeCause: error,
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function invalidDeadline(ms: number): boolean {
  return !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647;
}

class AcpClientConnection implements AcpClient {
  private readonly connection: ClientConnection;
  private initialization?: InitializeResponse;
  private failure?: AcpClientError;
  private invalidated = false;
  private readonly sessions = new Set<string>();
  private readonly turns = new Map<string, ActiveTurn>();
  private readonly transitioning = new Set<string>();
  private creating?: { updates: SessionNotification[]; bytes: number };
  private readonly suggestionArrivals: Array<ActiveTurn | undefined> = [];
  private readonly maxBytes: number;
  private readonly maxPendingUpdates: number;
  private readonly updatePressure = new AcpUpdatePressure();
  private readonly updateAdmissions = new Set<{
    owner: AcpClientConnection | null;
    sessionId: string;
    release: () => void;
    done: Promise<void>;
    finish: () => void;
  }>();
  private readonly timeout;

  constructor(private readonly options: AcpClientOptions) {
    this.timeout = {
      initializeMs: 5000,
      requestMs: 30_000,
      promptMs: 600_000,
      permissionMs: 300_000,
      cancelMs: 2000,
      turnCancelMs: 30_000,
      ...options.timeouts,
    };
    const maxBytes = options.maxMessageBytes ?? 8 * 1024 * 1024;
    this.maxBytes = maxBytes;
    const maxPendingUpdates = options.maxPendingUpdates ?? 64;
    this.maxPendingUpdates = maxPendingUpdates;
    const { promptMs, ...boundedTimeouts } = this.timeout;
    if (
      !Number.isSafeInteger(options.resourceGeneration) ||
      options.resourceGeneration < 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      !Number.isSafeInteger(maxPendingUpdates) ||
      maxPendingUpdates < 1 ||
      (promptMs !== null && invalidDeadline(promptMs)) ||
      Object.values(boundedTimeouts).some((ms) => invalidDeadline(ms))
    ) {
      throw new AcpClientError(
        'invalid-input',
        'Invalid ACP generation, message limit, or timeout',
      );
    }
    this.connection = loadAcpSdk()
      .client({ name: options.clientInfo.name })
      .onRequest('session/request_permission', (context) =>
        this.permission(context),
      )
      .onNotification('session/update', ({ params }): void => {
        const release = this.updatePressure.take();
        if (this.failure) {
          release();
          return;
        }
        if (params.update.sessionUpdate === 'prompt_suggestions_update') {
          release();
          this.deliverPromptSuggestions(
            params.sessionId,
            params.update.suggestions,
            this.suggestionArrivals.shift(),
          );
          return;
        }
        if (this.sessions.has(params.sessionId)) {
          const admission = this.deliverUpdate(params);
          if (admission && typeof admission.then === 'function') {
            this.observeUpdateAdmission(admission, release, params.sessionId);
          } else {
            release();
          }
        } else if (this.creating) {
          this.creating.bytes += Buffer.byteLength(JSON.stringify(params));
          if (
            this.creating.updates.length >= this.maxPendingUpdates ||
            this.creating.bytes > this.maxBytes
          ) {
            this.fail(
              new AcpClientError(
                'protocol',
                'Too many ACP updates before session creation',
              ),
            );
          } else {
            this.creating.updates.push(params);
          }
          release();
        } else {
          release();
        }
      })
      .connect(
        createAcpStream(
          options.transport,
          maxBytes,
          (error) => this.fail(error),
          this.updatePressure,
          (sessionId) =>
            this.suggestionArrivals.push(this.turns.get(sessionId)),
        ),
      );
    this.connection.signal.addEventListener(
      'abort',
      () => {
        this.fail(new AcpClientError('closed', 'ACP connection closed'));
      },
      { once: true },
    );
  }

  get closed(): Promise<void> {
    return this.connection.closed;
  }

  async initialize(): Promise<void> {
    try {
      const result = await this.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: this.options.clientInfo,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            ...(this.options.onPromptSuggestions
              ? { session: { promptSuggestions: {} } }
              : {}),
            ...(this.options.clientCapabilityMeta
              ? { _meta: structuredClone(this.options.clientCapabilityMeta) }
              : {}),
          },
        },
        undefined,
        this.timeout.initializeMs,
      );
      if (result.protocolVersion !== 1) {
        throw new AcpClientError(
          'unsupported',
          'Agent does not support ACP protocol version 1',
        );
      }
      this.initialization = structuredClone(result);
    } catch (error) {
      const failure =
        error instanceof AcpClientError
          ? error
          : new AcpClientError('protocol', 'ACP initialization failed');
      this.fail(failure);
      throw failure;
    }
  }

  getInitialization(): InitializeResponse {
    if (!this.initialization)
      throw new AcpClientError('closed', 'ACP has not initialized');
    return structuredClone(this.initialization);
  }

  supportsAdditionalDirectories(): boolean {
    return acpSupportsAdditionalDirectories(this.initialization);
  }

  async authenticate(
    params: AuthenticateRequest,
    signal?: AbortSignal,
  ): Promise<AuthenticateResponse> {
    this.ready();
    if (
      !this.initialization?.authMethods?.some(
        (method) => method.id === params.methodId,
      )
    ) {
      throw new AcpClientError(
        'unsupported',
        'Agent did not advertise this authentication method',
      );
    }
    return await this.request('authenticate', structuredClone(params), signal);
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.validateSessionParams(params);
    return this.createSession(() =>
      this.request('session/new', structuredClone(params)),
    );
  }

  async forkSession(
    params: AcpForkSessionRequest,
    signal?: AbortSignal,
  ): Promise<ForkSessionResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.sessionCapabilities?.fork != null,
      'fork',
    );
    this.validateSessionParams(params);
    this.requireSession(params.sessionId);
    this.requireStableSession(params.sessionId);
    if (this.turns.has(params.sessionId))
      throw new AcpClientError(
        'busy',
        'Stop the ACP turn before forking its session',
      );
    this.transitioning.add(params.sessionId);
    try {
      return await this.createSession(() =>
        this.request('session/fork', structuredClone(params), signal),
      );
    } finally {
      this.transitioning.delete(params.sessionId);
    }
  }

  private async createSession<T extends { sessionId: string }>(
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.creating)
      throw new AcpClientError(
        'busy',
        'ACP session creation is already pending',
      );
    const pending = { updates: new Array<SessionNotification>(), bytes: 0 };
    this.creating = pending;
    try {
      const result = await operation();
      if (this.sessions.has(result.sessionId)) {
        const failure = new AcpClientError(
          'protocol',
          'Agent reused an attached session ID',
        );
        this.fail(failure);
        throw failure;
      }
      this.sessions.add(result.sessionId);
      for (const update of pending.updates) {
        if (update.sessionId === result.sessionId) {
          const admission = this.deliverUpdate(update);
          if (admission && typeof admission.then === 'function') {
            this.observeUpdateAdmission(
              admission,
              () => undefined,
              update.sessionId,
            );
          }
        }
      }
      this.ready();
      return result;
    } finally {
      this.creating = undefined;
    }
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.loadSession === true,
      'load',
    );
    return this.attach(params, () =>
      this.request('session/load', structuredClone(params)),
    );
  }

  async resumeSession(
    params: AcpResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.sessionCapabilities?.resume !=
        null,
      'resume',
    );
    return this.attach(params, () =>
      this.request('session/resume', structuredClone(params)),
    );
  }

  async listSessions(
    params: ListSessionsRequest = {},
    signal?: AbortSignal,
  ): Promise<ListSessionsResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.sessionCapabilities?.list != null,
      'list',
    );
    return await this.request('session/list', structuredClone(params), signal);
  }

  async closeSession(sessionId: string): Promise<CloseSessionResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.sessionCapabilities?.close !=
        null,
      'close',
    );
    this.requireSession(sessionId);
    this.requireStableSession(sessionId);
    this.transitioning.add(sessionId);
    try {
      await this.cancel(sessionId);
      const result = await this.request('session/close', { sessionId });
      this.sessions.delete(sessionId);
      return result;
    } finally {
      this.transitioning.delete(sessionId);
    }
  }

  async deleteSession(sessionId: string): Promise<DeleteSessionResponse> {
    this.requireCapability(
      this.initialization?.agentCapabilities?.sessionCapabilities?.delete !=
        null,
      'delete',
    );
    this.requireSession(sessionId);
    this.requireStableSession(sessionId);
    this.transitioning.add(sessionId);
    try {
      await this.cancel(sessionId);
      const result = await this.request('session/delete', { sessionId });
      this.sessions.delete(sessionId);
      return result;
    } finally {
      this.transitioning.delete(sessionId);
    }
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
    signal?: AbortSignal,
  ): Promise<SetSessionConfigOptionResponse> {
    this.ready();
    if (this.invalidated)
      throw new AcpClientError(
        'stale-generation',
        'ACP resource profile is stale',
      );
    this.requireSession(params.sessionId);
    this.requireStableSession(params.sessionId);
    if (this.turns.has(params.sessionId))
      throw new AcpClientError(
        'busy',
        'Stop the ACP turn before changing configuration',
      );
    this.transitioning.add(params.sessionId);
    try {
      return await this.request(
        'session/set_config_option',
        structuredClone(params),
        signal,
      );
    } finally {
      this.transitioning.delete(params.sessionId);
    }
  }

  async prompt(
    params: PromptRequest,
    resourceGeneration: number,
    signal?: AbortSignal,
  ): Promise<PromptResponse> {
    this.ready();
    this.requireSession(params.sessionId);
    this.requireStableSession(params.sessionId);
    if (
      this.invalidated ||
      resourceGeneration !== this.options.resourceGeneration
    ) {
      throw new AcpClientError(
        'stale-generation',
        'ACP resource profile must be recreated before another turn',
      );
    }
    if (this.turns.has(params.sessionId))
      throw new AcpClientError(
        'busy',
        'ACP session already has an active turn',
      );
    if (signal?.aborted)
      throw new AcpClientError(
        'cancelled',
        'ACP prompt cancelled before sending',
      );
    const capabilities =
      this.initialization?.agentCapabilities?.promptCapabilities;
    for (const content of params.prompt) {
      if (
        (content.type === 'image' && !capabilities?.image) ||
        (content.type === 'audio' && !capabilities?.audio) ||
        (content.type === 'resource' && !capabilities?.embeddedContext)
      ) {
        throw new AcpClientError(
          'unsupported',
          'Agent did not advertise this prompt content type',
        );
      }
    }
    let settle = (): void => {};
    const turn: ActiveTurn = {
      controller: new AbortController(),
      done: new Promise<void>((resolve) => {
        settle = resolve;
      }),
      acceptsSuggestions: true,
    };
    this.turns.set(params.sessionId, turn);
    const abort = (): void => {
      void this.cancel(params.sessionId).catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    const { promptMs, turnCancelMs, cancelMs } = this.timeout;
    let expired = false;
    const deadline =
      promptMs === null
        ? undefined
        : setTimeout(() => {
            expired = true;
            void this.cancel(params.sessionId).catch(() => {});
          }, promptMs);
    try {
      const response = await this.request(
        'session/prompt',
        structuredClone(params),
        undefined,
        promptMs === null
          ? null
          : Math.min(promptMs + turnCancelMs + cancelMs, 2_147_483_647),
      );
      turn.acceptsSuggestions = false;
      if (expired && response.stopReason === 'cancelled') {
        throw new AcpClientError(
          'timeout',
          'ACP prompt did not settle within its deadline',
        );
      }
      await this.waitForSessionUpdateAdmissions(params.sessionId, turn);
      return response;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      turn.controller.abort();
      this.turns.delete(params.sessionId);
      settle();
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (this.failure) return Promise.resolve();
    this.requireSession(sessionId);
    const turn = this.turns.get(sessionId);
    if (!turn) return Promise.resolve();
    if (!turn.cancel) {
      turn.controller.abort();
      turn.cancel = this.bounded(
        (async (): Promise<void> => {
          await this.connection.agent.notify('session/cancel', { sessionId });
          await turn.done;
        })(),
        this.timeout.turnCancelMs,
      );
    }
    return turn.cancel;
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs: number = this.timeout.requestMs,
  ): Promise<unknown> {
    this.ready();
    if (isReservedMethod(method) || invalidDeadline(timeoutMs))
      throw new AcpClientError(
        'invalid-input',
        'Invalid ACP extension method or deadline',
      );
    if (this.invalidated)
      throw new AcpClientError(
        'stale-generation',
        'ACP resource profile is stale',
      );
    if (signal?.aborted)
      throw new AcpClientError(
        'cancelled',
        'ACP request cancelled before sending',
      );
    return await this.bounded(
      this.connection.agent.request<unknown>(method, structuredClone(params), {
        cancellationSignal: signal,
      }),
      timeoutMs,
      signal,
      method,
    );
  }

  invalidate(): void {
    this.invalidated = true;
  }

  close(): void {
    this.fail(new AcpClientError('closed', 'ACP client disposed'));
  }

  private ready(): void {
    if (this.failure) throw this.failure;
    if (!this.initialization)
      throw new AcpClientError('closed', 'ACP has not initialized');
  }

  private requireCapability(supported: boolean, operation: string): void {
    this.ready();
    if (!supported)
      throw new AcpClientError(
        'unsupported',
        `Agent did not advertise session ${operation}`,
      );
  }

  private requireSession(sessionId: string): void {
    if (!this.sessions.has(sessionId))
      throw new AcpClientError(
        'invalid-session',
        'ACP session is not attached to this connection',
      );
  }

  private requireStableSession(sessionId: string): void {
    if (this.transitioning.has(sessionId))
      throw new AcpClientError(
        'busy',
        'ACP session is being attached or closed',
      );
  }

  private deliverUpdate(update: SessionNotification): void | Promise<void> {
    if (this.failure) return;
    try {
      return this.options.onUpdate(update, this.options.resourceGeneration);
    } catch (error) {
      this.fail(updateHandlerFailure(error));
    }
  }

  private deliverPromptSuggestions(
    sessionId: string,
    suggestions: PromptSuggestion[],
    arrivalTurn: ActiveTurn | undefined,
  ): void {
    const handler = this.options.onPromptSuggestions;
    if (
      !handler ||
      !arrivalTurn?.acceptsSuggestions ||
      arrivalTurn !== this.turns.get(sessionId) ||
      this.transitioning.has(sessionId)
    )
      return;
    try {
      const result: unknown = handler(
        sessionId,
        structuredClone(suggestions),
        this.options.resourceGeneration,
      );
      if (isThenable(result)) {
        Promise.resolve(result).catch(() => undefined);
        this.fail(
          new AcpClientError(
            'handler-failed',
            'ACP prompt suggestion handler must be synchronous',
          ),
        );
      }
    } catch (error) {
      this.fail(updateHandlerFailure(error));
    }
  }

  private observeUpdateAdmission(
    admission: Promise<void>,
    release: () => void,
    sessionId: string,
  ): void {
    let finish = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const token: {
      owner: AcpClientConnection | null;
      sessionId: string;
      release: () => void;
      done: Promise<void>;
      finish: () => void;
    } = { owner: this, sessionId, release, done, finish };
    this.updateAdmissions.add(token);
    void admission.then(
      () => token.owner?.settleUpdateAdmission(token, false),
      (error: unknown) =>
        token.owner?.settleUpdateAdmission(token, true, error),
    );
  }

  private settleUpdateAdmission(
    token: {
      owner: AcpClientConnection | null;
      sessionId: string;
      release: () => void;
      done: Promise<void>;
      finish: () => void;
    },
    failed: boolean,
    error?: unknown,
  ): void {
    if (!this.updateAdmissions.delete(token)) return;
    token.owner = null;
    token.release();
    token.finish();
    if (failed) {
      this.fail(updateHandlerFailure(error));
    }
  }

  private async waitForSessionUpdateAdmissions(
    sessionId: string,
    turn: ActiveTurn,
  ): Promise<void> {
    const pending = Array.from(this.updateAdmissions)
      .filter((token) => token.sessionId === sessionId)
      .map((token) => token.done);
    if (pending.length === 0) return;
    if (turn.controller.signal.aborted)
      throw new AcpClientError('cancelled', 'ACP prompt cancelled');
    let abort = (): void => undefined;
    const cancelled = new Promise<void>((_resolve, reject): void => {
      abort = (): void =>
        reject(
          this.failure ??
            new AcpClientError('cancelled', 'ACP prompt cancelled'),
        );
      turn.controller.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([Promise.all(pending), cancelled]);
      if (this.failure) throw this.failure;
    } finally {
      turn.controller.signal.removeEventListener('abort', abort);
    }
  }

  private validateSessionParams(params: NewSessionRequest): void {
    this.ready();
    if (this.invalidated)
      throw new AcpClientError(
        'stale-generation',
        'ACP resource profile is stale',
      );
    if (
      !path.isAbsolute(params.cwd) ||
      params.additionalDirectories?.some(
        (directory) => !path.isAbsolute(directory),
      )
    ) {
      throw new AcpClientError(
        'invalid-input',
        'ACP workspace paths must be absolute',
      );
    }
    const capabilities = this.initialization?.agentCapabilities;
    if (
      params.additionalDirectories?.length &&
      !acpSupportsAdditionalDirectories(this.initialization)
    ) {
      throw new AcpClientError(
        'unsupported',
        'Agent did not advertise additional workspace roots',
      );
    }
    for (const server of params.mcpServers) {
      if (
        'type' in server &&
        ((server.type === 'http' && !capabilities?.mcpCapabilities?.http) ||
          (server.type === 'sse' && !capabilities?.mcpCapabilities?.sse) ||
          server.type === 'acp')
      ) {
        throw new AcpClientError(
          'unsupported',
          'Unsupported ACP MCP transport',
        );
      }
    }
  }

  private async attach<T>(
    params: LoadSessionRequest,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.validateSessionParams(params);
    if (this.sessions.has(params.sessionId))
      throw new AcpClientError('busy', 'ACP session is already attached');
    this.sessions.add(params.sessionId);
    this.transitioning.add(params.sessionId);
    try {
      return await operation();
    } catch (error) {
      this.sessions.delete(params.sessionId);
      throw error;
    } finally {
      this.transitioning.delete(params.sessionId);
    }
  }

  private async permission(
    context: ClientRequestContext<RequestPermissionRequest>,
  ): Promise<RequestPermissionResponse> {
    const turn = this.turns.get(context.params.sessionId);
    const handler = this.options.onPermission;
    if (
      !turn ||
      !handler ||
      this.failure ||
      turn.controller.signal.aborted ||
      context.signal.aborted
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      context.signal,
      turn.controller.signal,
      this.connection.signal,
    ]);
    const decision = await new Promise<'allow' | 'deny' | 'cancelled'>(
      (resolve) => {
        let settled = false;
        const timer = setTimeout(
          () => controller.abort(),
          this.timeout.permissionMs,
        );
        function cancel(): void {
          finish('cancelled');
        }
        function finish(value: 'allow' | 'deny' | 'cancelled'): void {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resolve(signal.aborted ? 'cancelled' : value);
          controller.abort();
        }
        signal.addEventListener('abort', cancel, { once: true });
        void Promise.resolve()
          .then(() =>
            handler({
              requestId: context.requestId,
              resourceGeneration: this.options.resourceGeneration,
              request: context.params,
              signal,
            }),
          )
          .then(finish, () => finish('cancelled'));
      },
    );
    if (
      decision === 'cancelled' ||
      this.failure ||
      context.signal.aborted ||
      turn.controller.signal.aborted
    )
      return { outcome: { outcome: 'cancelled' } };
    const kind = decision === 'allow' ? 'allow_once' : 'reject_once';
    const option = context.params.options.find((entry) => entry.kind === kind);
    return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  private request<Method extends AgentRequestMethod>(
    method: Method,
    params: AgentRequestParamsByMethod[Method],
    signal?: AbortSignal,
    timeoutMs: number | null = this.timeout.requestMs,
  ): Promise<AgentRequestResponsesByMethod[Method]> {
    if (this.failure) return Promise.reject(this.failure);
    if (signal?.aborted)
      return Promise.reject(
        new AcpClientError('cancelled', 'ACP request cancelled before sending'),
      );
    return this.bounded(
      this.connection.agent.request(method, params, {
        cancellationSignal: signal,
      }),
      timeoutMs,
      signal,
      method,
    );
  }

  private bounded<T>(
    operation: Promise<T>,
    timeoutMs: number | null,
    signal?: AbortSignal,
    method?: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const expire = (): void => {
        const error = new AcpClientError(
          signal?.aborted ? 'cancelled' : 'timeout',
          'ACP operation did not settle within its deadline',
        );
        reject(error);
        this.fail(error);
      };
      let timer: ReturnType<typeof setTimeout> | undefined =
        timeoutMs === null ? undefined : setTimeout(expire, timeoutMs);
      const cancel = (): void => {
        clearTimeout(timer);
        timer = setTimeout(expire, this.timeout.cancelMs);
      };
      const disconnect = (): void => {
        cleanup();
        reject(
          this.failure ?? new AcpClientError('closed', 'ACP connection closed'),
        );
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.connection.signal.removeEventListener('abort', disconnect);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.connection.signal.addEventListener('abort', disconnect, {
        once: true,
      });
      void operation.then(
        (result) => {
          cleanup();
          if (signal?.aborted)
            reject(new AcpClientError('cancelled', 'ACP request cancelled'));
          else resolve(result);
        },
        (error: unknown) => {
          cleanup();
          reject(
            this.failure ??
              (signal?.aborted
                ? new AcpClientError('cancelled', 'ACP request cancelled')
                : error instanceof AcpClientError
                  ? error
                  : new AcpClientError(
                      'provider',
                      "Couldn't finish this reply.",
                      {
                        method,
                        rpcCode: rpcCodeOf(error),
                        providerDetails: providerMessageOf(error),
                      },
                    )),
          );
        },
      );
      if (signal?.aborted) cancel();
      if (this.connection.signal.aborted) disconnect();
    });
  }

  private fail(error: AcpClientError): void {
    if (this.failure) return;
    this.failure = error;
    for (const token of Array.from(this.updateAdmissions)) {
      token.owner = null;
      token.release();
      token.finish();
    }
    this.updateAdmissions.clear();
    this.updatePressure.close();
    this.turns.forEach((turn) => turn.controller.abort());
    this.connection.close(error);
    try {
      this.options.transport.close();
    } catch {}
  }
}

export async function connectAcp(
  options: AcpClientOptions,
): Promise<AcpClient> {
  let connection: AcpClientConnection;
  try {
    connection = new AcpClientConnection({
      clientInfo: structuredClone(options.clientInfo),
      ...(options.clientCapabilityMeta
        ? {
            clientCapabilityMeta: structuredClone(options.clientCapabilityMeta),
          }
        : {}),
      resourceGeneration: options.resourceGeneration,
      maxMessageBytes: options.maxMessageBytes,
      maxPendingUpdates: options.maxPendingUpdates,
      onUpdate: options.onUpdate.bind(options),
      onPromptSuggestions: options.onPromptSuggestions?.bind(options),
      onPermission: options.onPermission?.bind(options),
      timeouts: { ...options.timeouts },
      transport: {
        input: options.transport.input,
        output: options.transport.output,
        close: options.transport.close.bind(options.transport),
      },
    });
  } catch (error) {
    try {
      options.transport.close();
    } catch {}
    throw error;
  }
  await connection.initialize();
  return connection;
}
