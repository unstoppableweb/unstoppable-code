import { randomBytes } from 'node:crypto';
import {
  buildCanonicalResourceUrl,
  buildOAuthDiscoveryHeaders,
  createCodeVerifier,
  createPkceChallenge,
  parseDiscoveredPublicHttpsUrl,
  parseHttpUrl,
  type TokenRequestConfig,
} from '@canopy/mcp-oauth-core';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { McpServerSecretsUnavailableError } from '../catalog/mcp-server-repository';
import { McpOAuthTokenStoreUnavailableError } from './errors';
import { truncateMcpOAuthText } from './text';
import type {
  McpOAuthTokenAuthority,
  McpOAuthWriteFence,
} from './token-authority';
import {
  MCP_OAUTH_HTTP_TIMEOUT_MS,
  requestMcpOAuthToken,
  type McpOAuthTokenClient,
  type McpOAuthTokenFailureSource,
  type McpOAuthTokenTransport,
} from './token-client';

export const MCP_OAUTH_CALLBACK_TTL_MS = 10 * 60_000;
export const MCP_OAUTH_MAX_START_MS = 2 * 60_000;

export interface McpOAuthSignInConfig extends TokenRequestConfig {
  readonly authorizationUrl: string;
  readonly authorizationUrlRequiresPublicAddress: boolean;
  readonly scopes: readonly string[];
  readonly audience?: string;
  readonly resource: string;
  readonly issuerBinding?: {
    readonly issuer: string;
    readonly required: boolean;
  };
}

export type McpOAuthProbeRequirement = 'oauth' | 'none';

export interface McpOAuthConnectPreCheck {
  readonly needsNoSignIn: boolean;
  readonly requirement?: McpOAuthProbeRequirement;
}

export type McpOAuthDeviceVerification =
  | { readonly status: 'ready'; readonly usedAuthorization: boolean }
  | { readonly status: 'failed' }
  | {
      readonly status: 'needs_sign_in';
      readonly rejectedOAuthTokenRevision?: string;
    };

export interface McpOAuthSignInPorts {
  readonly authority: McpOAuthTokenAuthority;
  readonly tokens: McpOAuthTokenClient;
  readonly transport: McpOAuthTokenTransport;
  resolveConfig(
    definition: McpServerDefinitionData,
    redirectUri: string,
    discoveryHeaders: Record<string, string>,
    signal: AbortSignal,
  ): Promise<McpOAuthSignInConfig>;
  connectNeedsNoSignIn?(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal: AbortSignal,
    options?: { readonly preCheck?: boolean },
  ): Promise<McpOAuthConnectPreCheck>;
  verifyDeviceTools?(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal: AbortSignal,
  ): Promise<McpOAuthDeviceVerification>;
  pageCarriesCredentials(page: URL): boolean;
  readonly remoteCopy: {
    readonly signInFailed: string;
    readonly forcedSignInRefused: string;
    readonly pageCarriesCredentials: string;
  };
  reportFailure?(error: unknown, source: McpOAuthTokenFailureSource): void;
  readonly now?: () => number;
  readonly newFlowId?: () => string;
  readonly newCodeVerifier?: () => string;
}

export interface McpOAuthKeyedConfigurationFence {
  isCurrent(): Promise<boolean>;
  withServerLock<T>(run: () => Promise<T>): Promise<T>;
}

interface McpOAuthSignInStartFields {
  readonly definition: McpServerDefinitionData;
  readonly config: McpServerConfigData;
  readonly proxyPort: number;
  readonly remote?: McpOAuthRemoteSession;
  readonly rejectedOAuthTokenRevision?: string;
  readonly startDeadlineMs?: number;
}

export type McpOAuthSignInStart = McpOAuthSignInStartFields &
  (
    | {
        readonly force?: boolean;
        readonly keyed?: undefined;
        readonly preCheck?: boolean;
      }
    | {
        readonly force?: false;
        readonly preCheck?: undefined;
        readonly keyed: {
          readonly configuration?: McpOAuthKeyedConfigurationFence;
        };
      }
  );

export type McpOAuthSignInStartResult =
  | {
      readonly status: 'completed';
      readonly completion?: 'already_authorized' | 'no_auth_required';
      readonly probe?: McpOAuthProbeRequirement;
    }
  | {
      readonly status: 'started';
      readonly flowId: string;
      readonly authorizationUrl: string;
      readonly redirectUri: string;
      readonly probe?: McpOAuthProbeRequirement;
    };

export interface McpOAuthRemoteSession {
  readonly session: string;
}

export interface McpOAuthSignInCallback {
  readonly code?: string | null;
  readonly error?: string | null;
  readonly errorDescription?: string | null;
  readonly iss?: string | null;
}

export interface McpOAuthSignInCompletion {
  readonly success: boolean;
  readonly message: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly serverId?: string;
  readonly configId?: string;
}

export class McpOAuthSignInRefusedError extends Error {
  constructor(
    readonly reason:
      | 'configuration_changed'
      | 'grant_changed'
      | 'cancelled'
      | 'expired'
      | 'verification_failed'
      | 'invalid_callback_port'
      | 'remote_forced_over_working'
      | 'remote_page_carries_credentials'
      | 'remote_session_mismatch',
    message: string = SIGN_IN_REFUSED_TEXT[reason],
  ) {
    super(message);
    this.name = 'McpOAuthSignInRefusedError';
  }
}

const SIGN_IN_REFUSED_TEXT: Record<
  McpOAuthSignInRefusedError['reason'],
  string
> = {
  configuration_changed:
    'The server configuration changed. Test the connection again.',
  grant_changed: 'The sign-in changed. Test the connection again.',
  cancelled: 'Sign-in was canceled.',
  expired: 'Sign-in was cancelled or expired.',
  verification_failed: 'Could not test the server connection.',
  invalid_callback_port:
    'OAuth callback port must be an integer from 1 to 65535.',
  remote_forced_over_working: 'Sign-in was refused.',
  remote_page_carries_credentials: 'Sign-in was refused.',
  remote_session_mismatch: 'Sign-in was refused.',
};

const ISSUER_MISMATCH_MESSAGE =
  'Login came back from a different service. Connect again.';
const STATE_INVALID_MESSAGE = 'OAuth login state expired or invalid.';
const CANCELED_MESSAGE = 'Login was canceled.';
const GOOGLE_AUTHORIZATION_ORIGIN = 'https://accounts.google.com';

interface SignInFlow {
  readonly serverId: string;
  readonly configId: string;
  readonly keyed: boolean;
  readonly remote: McpOAuthRemoteSession | null;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly upstreamUrl: string;
  readonly oauth: McpOAuthSignInConfig;
  readonly initialGrantIdentity?: string;
  readonly configuration?: McpOAuthKeyedConfigurationFence;
}

type StartOutcome =
  | {
      readonly status: 'completed';
      readonly completion?: 'already_authorized' | 'no_auth_required';
    }
  | {
      readonly status: 'started';
      readonly authorizationUrl: string;
      readonly flow: SignInFlow;
    };

type AttemptSlot = Map<string, SignInAttempt>;

interface AttemptRegistry {
  readonly current: AttemptSlot;
  readonly keyed: AttemptSlot;
  readonly byFlow: Map<string, SignInAttempt>;
  readonly now: () => number;
}

type SignInResult = Pick<
  McpOAuthSignInCompletion,
  'success' | 'message' | 'status'
>;

const CANCELLED: SignInResult = {
  success: false,
  message: CANCELED_MESSAGE,
  status: 'cancelled',
};
const COMPLETED: SignInResult = {
  success: true,
  message: 'OAuth login completed.',
  status: 'completed',
};
const SAVE_REFUSED: SignInResult = {
  success: false,
  message: CANCELED_MESSAGE,
  status: 'failed',
};

type AttemptPhase = 'starting' | 'pending' | 'processing' | 'done';

class SignInAttempt {
  readonly key: string;
  readonly flowId: string;
  readonly settled: Promise<void>;
  private readonly registry: AttemptRegistry;
  private phase: AttemptPhase = 'starting';
  private stopped: 'cancelled' | 'expired' | undefined;
  private writing = false;
  private result: SignInResult | undefined;
  private deadlineMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly slots = new Set<AttemptSlot>();
  private flow: SignInFlow | undefined;
  private readonly abort = new AbortController();
  private resolveSettled: () => void = () => undefined;

  constructor(
    registry: AttemptRegistry,
    key: string,
    flowId: string,
    startDeadlineMs: number,
  ) {
    this.registry = registry;
    this.key = key;
    this.flowId = flowId;
    this.deadlineMs = startDeadlineMs;
    this.settled = new Promise<void>((resolve) => {
      this.resolveSettled = resolve;
    });
    this.arm();
  }

  isLive(): boolean {
    return (
      this.phase !== 'done' &&
      this.stopped === undefined &&
      this.registry.now() < this.deadlineMs
    );
  }

  refusal(): McpOAuthSignInRefusedError {
    return new McpOAuthSignInRefusedError(
      this.registry.now() >= this.deadlineMs
        ? 'expired'
        : (this.stopped ?? 'cancelled'),
    );
  }

  check(): void {
    if (!this.isLive()) throw this.refusal();
  }

  step<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check();
    return call(this.abort.signal);
  }

  until<T>(body: Promise<T>): Promise<T> {
    return Promise.race([
      body,
      this.settled.then((): never => {
        throw this.refusal();
      }),
    ]);
  }

  stop(reason: 'cancelled' | 'expired'): void {
    if (this.phase === 'done') return;
    this.stopped ??= reason;
    this.abort.abort();
    if (!this.writing) this.finish();
  }

  takeSlot(slot: AttemptSlot): void {
    const previous = slot.get(this.key);
    slot.set(this.key, this);
    this.slots.add(slot);
    if (previous !== this) previous?.stop('cancelled');
  }

  register(flow: SignInFlow): void {
    this.flow = flow;
    this.phase = 'pending';
    this.deadlineMs = this.registry.now() + MCP_OAUTH_CALLBACK_TTL_MS;
    this.arm();
    this.registry.byFlow.set(this.flowId, this);
  }

  remoteSession(): McpOAuthRemoteSession | null | undefined {
    return this.flow?.remote;
  }

  beginCallback(): SignInFlow | undefined {
    if (this.phase !== 'pending' || !this.isLive()) return undefined;
    this.phase = 'processing';
    this.arm();
    return this.flow;
  }

  decide(result: SignInResult): void {
    this.result ??= this.isLive() ? result : CANCELLED;
  }

  outcome(): SignInResult {
    return this.result ?? CANCELLED;
  }

  async write<T>(
    phase: 'starting' | 'processing',
    commits: boolean,
    run: (fence: McpOAuthWriteFence) => Promise<T>,
  ): Promise<T> {
    this.check();
    let inFlight = false;
    const land = (accepted: boolean): void => {
      if (!inFlight) return;
      inFlight = false;
      this.writing = false;
      if (accepted && commits) {
        this.result ??= COMPLETED;
        this.finish();
      } else if (this.stopped !== undefined) this.finish();
    };
    const fence: McpOAuthWriteFence = {
      admit: (): boolean => {
        if (this.writing || this.phase !== phase || !this.isLive())
          return false;
        inFlight = true;
        this.writing = true;
        return true;
      },
      settle: land,
    };
    try {
      return await run(fence);
    } finally {
      land(false);
    }
  }

  finish(): void {
    if (this.phase === 'done') return;
    this.phase = 'done';
    this.result ??= CANCELLED;
    this.flow = undefined;
    this.abort.abort();
    for (const slot of this.slots)
      if (slot.get(this.key) === this) slot.delete(this.key);
    this.slots.clear();
    if (
      this.result.status === 'completed' &&
      this.registry.byFlow.get(this.flowId) === this
    )
      this.arm();
    else this.unregister();
    this.resolveSettled();
  }

  pruneIfExpired(now: number): void {
    if (now >= this.deadlineMs) this.expire();
  }

  private expire(): void {
    if (this.phase === 'done') this.unregister();
    else this.stop('expired');
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!Number.isFinite(this.deadlineMs)) return;
    this.timer = setTimeout(
      () => this.expire(),
      Math.max(0, this.deadlineMs - this.registry.now()),
    );
    this.timer.unref();
  }

  private unregister(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.registry.byFlow.get(this.flowId) === this)
      this.registry.byFlow.delete(this.flowId);
  }
}

async function configurationStillCurrent(
  configuration: McpOAuthKeyedConfigurationFence,
): Promise<boolean> {
  try {
    return await configuration.isCurrent();
  } catch (error) {
    if (error instanceof McpServerSecretsUnavailableError) throw error;
    return false;
  }
}

function attemptKey(serverId: string, configId: string): string {
  return JSON.stringify([serverId, configId]);
}

function buildProxyRedirectUri(port: number): string {
  return `http://127.0.0.1:${String(port)}/oauth/callback`;
}

function buildVendorRedirectUri(port: number): string {
  return `http://localhost:${String(port)}/callback`;
}

function isResponseFromFlowIssuer(
  binding: McpOAuthSignInConfig['issuerBinding'],
  iss: string | null | undefined,
): boolean {
  if (!binding) return true;
  if (iss === null || iss === undefined) return !binding.required;
  return iss === binding.issuer;
}

export class McpOAuthSignInFlows {
  private readonly ports: McpOAuthSignInPorts;
  private readonly now: () => number;
  private readonly newFlowId: () => string;
  private readonly newCodeVerifier: () => string;
  private readonly registry: AttemptRegistry;

  constructor(ports: McpOAuthSignInPorts) {
    this.ports = ports;
    this.now = ports.now ?? ((): number => Date.now());
    this.newFlowId =
      ports.newFlowId ?? ((): string => randomBytes(16).toString('base64url'));
    this.newCodeVerifier = ports.newCodeVerifier ?? createCodeVerifier;
    this.registry = {
      current: new Map(),
      keyed: new Map(),
      byFlow: new Map(),
      now: this.now,
    };
  }

  async start(input: McpOAuthSignInStart): Promise<McpOAuthSignInStartResult> {
    const force: boolean | undefined = input.force;
    if (input.keyed !== undefined && force)
      throw new RangeError('A keyed sign-in start cannot be forced.');
    const deadline = input.startDeadlineMs;
    if (
      deadline === undefined
        ? input.keyed !== undefined
        : !Number.isSafeInteger(deadline) ||
          deadline > this.now() + MCP_OAUTH_MAX_START_MS
    )
      throw new RangeError(
        'The sign-in start deadline must be a time at most two minutes ahead.',
      );
    if (deadline !== undefined && deadline <= this.now())
      throw new McpOAuthSignInRefusedError('expired');
    const attempt = new SignInAttempt(
      this.registry,
      attemptKey(input.definition.id, input.config.id),
      this.newFlowId(),
      deadline ?? Number.POSITIVE_INFINITY,
    );
    if (input.keyed) attempt.takeSlot(this.registry.keyed);
    let outcome: StartOutcome;
    const found: { probe?: McpOAuthProbeRequirement } = {};
    try {
      outcome = await attempt.until(this.startBody(input, attempt, found));
      attempt.check();
    } catch (error) {
      const refusal = attempt.isLive() ? error : attempt.refusal();
      attempt.finish();
      throw refusal;
    }
    const probe = found.probe !== undefined ? { probe: found.probe } : {};
    if (outcome.status === 'completed') {
      attempt.finish();
      return outcome.completion
        ? { status: 'completed', completion: outcome.completion, ...probe }
        : { status: 'completed', ...probe };
    }
    attempt.register(outcome.flow);
    return {
      status: 'started',
      flowId: attempt.flowId,
      authorizationUrl: outcome.authorizationUrl,
      redirectUri: outcome.flow.redirectUri,
      ...probe,
    };
  }

  private async startBody(
    input: McpOAuthSignInStart,
    attempt: SignInAttempt,
    found: { probe?: McpOAuthProbeRequirement },
  ): Promise<StartOutcome> {
    const outcome = await this.startAttempt(input, attempt, found);
    await this.assertKeyedBinding(
      attempt,
      input,
      outcome.status === 'started' ? outcome.flow : undefined,
    );
    return outcome;
  }

  private async startAttempt(
    input: McpOAuthSignInStart,
    attempt: SignInAttempt,
    found: { probe?: McpOAuthProbeRequirement },
  ): Promise<StartOutcome> {
    const { authority, tokens } = this.ports;
    const keyed = input.keyed !== undefined;
    attempt.check();
    const withHttpTimeout = (signal: AbortSignal): AbortSignal =>
      AbortSignal.any([signal, AbortSignal.timeout(MCP_OAUTH_HTTP_TIMEOUT_MS)]);
    let rejectedRevision = input.rejectedOAuthTokenRevision;
    const verifyDeviceTools = this.ports.verifyDeviceTools?.bind(this.ports);
    const connectNeedsNoSignIn = this.ports.connectNeedsNoSignIn?.bind(
      this.ports,
    );
    if (keyed && verifyDeviceTools && rejectedRevision === undefined) {
      const verification = await attempt.step((signal) =>
        verifyDeviceTools(
          input.definition,
          input.config,
          withHttpTimeout(signal),
        ),
      );
      if (verification.status === 'ready')
        return {
          status: 'completed',
          completion: verification.usedAuthorization
            ? 'already_authorized'
            : 'no_auth_required',
        };
      if (verification.status === 'failed')
        throw new McpOAuthSignInRefusedError('verification_failed');
      rejectedRevision = verification.rejectedOAuthTokenRevision;
    } else if (!keyed && connectNeedsNoSignIn) {
      const preCheck = await attempt.step((signal) =>
        connectNeedsNoSignIn(
          input.definition,
          input.config,
          withHttpTimeout(signal),
          input.preCheck ? { preCheck: true } : undefined,
        ),
      );
      if (preCheck.requirement !== undefined)
        found.probe = preCheck.requirement;
      if (preCheck.needsNoSignIn) return { status: 'completed' };
    }

    let initialGrantIdentity: string | undefined;
    if (rejectedRevision !== undefined) {
      const current = await attempt.step(() =>
        authority.credentialIdentity(input.definition.id, input.config.id),
      );
      if (current.revision !== rejectedRevision)
        throw new McpOAuthSignInRefusedError('grant_changed');
      initialGrantIdentity = current.grantIdentity;
    }
    attempt.check();
    attempt.takeSlot(this.registry.current);
    const definition: McpServerDefinitionData = input.definition.oauth
      ? input.definition
      : { ...input.definition, oauth: { usePkce: true } };

    if (
      input.force &&
      input.remote &&
      tokens.usableSnapshot(
        await attempt.step(() =>
          authority.read(definition.id, input.config.id),
        ),
        definition,
      )
    )
      throw new McpOAuthSignInRefusedError(
        'remote_forced_over_working',
        this.ports.remoteCopy.forcedSignInRefused,
      );
    if (input.force && !input.remote) {
      await attempt.write('starting', false, (fence) =>
        authority.clear(definition.id, input.config.id, { fence }),
      );
      attempt.check();
    } else if (rejectedRevision === undefined) {
      let existingToken: string | null = null;
      try {
        existingToken = await attempt.step((signal) =>
          tokens.getValidAccessToken(
            definition,
            input.config,
            signal,
            undefined,
            {
              preserveMismatchedBinding: keyed,
            },
          ),
        );
      } catch (error) {
        if (
          error instanceof McpOAuthSignInRefusedError ||
          error instanceof McpOAuthTokenStoreUnavailableError
        )
          throw error;
      }
      if (existingToken)
        return keyed
          ? { status: 'completed', completion: 'already_authorized' }
          : { status: 'completed' };
    }
    if (keyed && rejectedRevision === undefined) {
      const current = await attempt.step(() =>
        authority.read(definition.id, input.config.id),
      );
      if (tokens.usableSnapshot(current, definition))
        return { status: 'completed', completion: 'already_authorized' };
      initialGrantIdentity = current?.grantIdentity ?? 'missing';
    }
    attempt.check();
    this.prune();

    const declaredCallbackPort = definition.oauth?.callbackPort;
    const usesVendorRedirect =
      declaredCallbackPort !== undefined &&
      definition.oauth?.vendorRegisteredRedirect === true;
    const callbackPort = declaredCallbackPort ?? input.proxyPort;
    if (
      !Number.isInteger(callbackPort) ||
      callbackPort < 1 ||
      callbackPort > 65_535
    )
      throw new McpOAuthSignInRefusedError('invalid_callback_port');
    const redirectUri = usesVendorRedirect
      ? buildVendorRedirectUri(callbackPort)
      : buildProxyRedirectUri(callbackPort);
    const oauth = await attempt.step((signal) =>
      this.ports.resolveConfig(
        definition,
        redirectUri,
        buildOAuthDiscoveryHeaders(definition, input.config),
        withHttpTimeout(signal),
      ),
    );
    const authorizationUrl = parseHttpUrl(
      oauth.authorizationUrl,
      'OAuth authorization URL',
    );
    const codeVerifier = this.newCodeVerifier();
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('client_id', oauth.clientId);
    authorizationUrl.searchParams.set('redirect_uri', redirectUri);
    authorizationUrl.searchParams.set('state', attempt.flowId);
    authorizationUrl.searchParams.set('resource', oauth.resource);
    if (oauth.scopes.length > 0)
      authorizationUrl.searchParams.set('scope', oauth.scopes.join(' '));
    if (oauth.audience)
      authorizationUrl.searchParams.set('audience', oauth.audience);
    if (authorizationUrl.origin === GOOGLE_AUTHORIZATION_ORIGIN) {
      authorizationUrl.searchParams.set('access_type', 'offline');
      authorizationUrl.searchParams.set('prompt', 'consent');
    }
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    authorizationUrl.searchParams.set(
      'code_challenge',
      await attempt.step(() => createPkceChallenge(codeVerifier)),
    );
    if (
      input.remote &&
      [authorizationUrl, new URL(oauth.tokenUrl)].some((url) =>
        this.ports.pageCarriesCredentials(url),
      )
    )
      throw new McpOAuthSignInRefusedError(
        'remote_page_carries_credentials',
        this.ports.remoteCopy.pageCarriesCredentials,
      );
    const flow: SignInFlow = {
      serverId: definition.id,
      configId: input.config.id,
      keyed,
      remote: input.remote ? { session: input.remote.session } : null,
      codeVerifier,
      redirectUri,
      upstreamUrl: buildCanonicalResourceUrl(definition.url ?? ''),
      oauth,
      ...(initialGrantIdentity !== undefined ? { initialGrantIdentity } : {}),
      ...(input.keyed?.configuration
        ? { configuration: input.keyed.configuration }
        : {}),
    };
    await this.assertKeyedBinding(attempt, input, flow);
    const url = authorizationUrl.toString();
    if (oauth.authorizationUrlRequiresPublicAddress)
      await attempt.step(() =>
        this.ports.transport.resolvePublicAddresses(
          parseDiscoveredPublicHttpsUrl(url, 'OAuth authorization endpoint'),
          'OAuth authorization endpoint',
        ),
      );
    return { status: 'started', authorizationUrl: url, flow };
  }

  private async assertKeyedBinding(
    attempt: SignInAttempt,
    input: McpOAuthSignInStart,
    flow: SignInFlow | undefined,
  ): Promise<void> {
    if (!input.keyed) return;
    if (flow) {
      const current = await attempt.step(() =>
        this.ports.authority.credentialIdentity(flow.serverId, flow.configId),
      );
      if (current.grantIdentity !== flow.initialGrantIdentity)
        throw new McpOAuthSignInRefusedError('grant_changed');
    }
    const { configuration } = input.keyed;
    if (
      configuration &&
      !(await attempt.step(() => configurationStillCurrent(configuration)))
    )
      throw new McpOAuthSignInRefusedError('configuration_changed');
  }

  async complete(
    flowId: string,
    callback: McpOAuthSignInCallback,
    via?: McpOAuthRemoteSession,
  ): Promise<McpOAuthSignInCompletion> {
    this.prune();
    const attempt = this.registry.byFlow.get(flowId);
    const session = attempt?.remoteSession();
    if (
      session !== undefined &&
      (session?.session ?? null) !== (via?.session ?? null)
    )
      throw new McpOAuthSignInRefusedError(
        'remote_session_mismatch',
        this.ports.remoteCopy.signInFailed,
      );
    const flow = attempt?.beginCallback();
    if (!attempt || !flow)
      return {
        success: false,
        message: STATE_INVALID_MESSAGE,
        status: 'failed',
      };
    try {
      await attempt.until(this.completeCallback(attempt, flow, callback));
    } catch (error) {
      attempt.decide({
        success: false,
        message: this.failureMessage(flow, error),
        status: 'failed',
      });
    }
    attempt.finish();
    const outcome = attempt.outcome();
    return {
      ...outcome,
      message: truncateMcpOAuthText(outcome.message),
      serverId: flow.serverId,
      configId: flow.configId,
    };
  }

  private async completeCallback(
    attempt: SignInAttempt,
    flow: SignInFlow,
    callback: McpOAuthSignInCallback,
  ): Promise<void> {
    if (callback.error) {
      const message = callback.errorDescription
        ? `${callback.error}: ${callback.errorDescription}`
        : callback.error;
      attempt.decide({
        success: false,
        message,
        status: callback.error === 'access_denied' ? 'cancelled' : 'failed',
      });
      await this.recordCallbackError(attempt, flow, message);
      return;
    }
    const failed = async (message: string): Promise<void> => {
      attempt.decide({ success: false, message, status: 'failed' });
      await this.recordCallbackError(attempt, flow, message);
    };
    if (!callback.code) {
      await failed('OAuth callback is missing code.');
      return;
    }
    if (!isResponseFromFlowIssuer(flow.oauth.issuerBinding, callback.iss)) {
      await failed(ISSUER_MISMATCH_MESSAGE);
      return;
    }
    await this.exchangeAndCommit(attempt, flow, callback.code);
  }

  settled(flowId: string): Promise<void> | undefined {
    return this.registry.byFlow.get(flowId)?.settled;
  }

  async cancel(
    flowId: string,
  ): Promise<{ status: McpOAuthSignInCompletion['status'] | 'unknown' }> {
    this.prune();
    const attempt = this.registry.byFlow.get(flowId);
    if (!attempt) return { status: 'unknown' };
    attempt.stop('cancelled');
    await attempt.settled;
    return { status: attempt.outcome().status };
  }

  private async exchangeAndCommit(
    attempt: SignInAttempt,
    flow: SignInFlow,
    code: string,
  ): Promise<void> {
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.redirectUri,
      });
      body.set('resource', flow.oauth.resource);
      body.set('code_verifier', flow.codeVerifier);
      const token = await attempt.step((signal) =>
        requestMcpOAuthToken(
          this.ports.transport,
          flow.oauth,
          body,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(MCP_OAUTH_HTTP_TIMEOUT_MS),
          ]),
          { abortAddressLookup: true },
        ),
      );
      const save = (fence: McpOAuthWriteFence): Promise<string | undefined> =>
        this.ports.authority.save(
          {
            serverId: flow.serverId,
            configId: flow.configId,
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            upstreamUrl: flow.upstreamUrl,
            clientId: flow.oauth.clientId,
            authorizationUrl: flow.oauth.authorizationUrl,
            tokenUrl: flow.oauth.tokenUrl,
            tokenUrlRequiresPublicAddress:
              flow.oauth.tokenUrlRequiresPublicAddress,
            tokenEndpointAuthMethod: flow.oauth.tokenEndpointAuthMethod,
            resource: flow.oauth.resource,
            tokenType: token.tokenType,
            scope: token.scope,
            expiresAt: token.expiresAt,
            updatedAt: new Date(this.now()).toISOString(),
          },
          {
            fence,
            ...(flow.initialGrantIdentity !== undefined
              ? {
                  guard: {
                    kind: 'grant' as const,
                    identity: flow.initialGrantIdentity,
                  },
                }
              : {}),
          },
        );
      const { configuration } = flow;
      const saving: { put?: Promise<unknown> } = {};
      const commit = async (): Promise<void> => {
        if (
          configuration &&
          !(await attempt.step(() => configurationStillCurrent(configuration)))
        )
          return;
        saving.put = attempt.write('processing', true, save);
        await saving.put;
      };
      try {
        await (configuration
          ? attempt.step(() => configuration.withServerLock(commit))
          : commit());
      } finally {
        await saving.put?.catch(() => undefined);
      }
      attempt.decide(SAVE_REFUSED);
    } catch (error: unknown) {
      if (attempt.outcome().status === 'completed') return;
      if (!attempt.isLive()) {
        if (error instanceof McpOAuthTokenStoreUnavailableError)
          this.ports.reportFailure?.(error, 'mcp.oauth.exchange');
        return;
      }
      const message = this.failureMessage(flow, error);
      attempt.decide({ success: false, message, status: 'failed' });
      this.ports.reportFailure?.(error, 'mcp.oauth.exchange');
      await this.recordCallbackError(attempt, flow, message);
    }
  }

  private failureMessage(flow: SignInFlow, error: unknown): string {
    if (flow.remote) return this.ports.remoteCopy.signInFailed;
    return error instanceof Error
      ? error.message
      : 'OAuth token exchange failed.';
  }

  private async recordCallbackError(
    attempt: SignInAttempt,
    flow: SignInFlow,
    message: string,
  ): Promise<void> {
    if (flow.keyed) return;
    try {
      await attempt.write('processing', false, (fence) =>
        this.ports.authority.recordError(
          flow.serverId,
          flow.configId,
          message,
          { upstreamUrl: flow.upstreamUrl },
          fence,
        ),
      );
    } catch {}
  }

  private prune(): void {
    const now = this.now();
    for (const attempt of Array.from(this.registry.byFlow.values()))
      attempt.pruneIfExpired(now);
  }
}
