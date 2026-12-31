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
import { McpOAuthTokenStoreUnavailableError } from './errors';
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

/** How long a started sign-in waits for its callback, as main's `MCP_OAUTH_CALLBACK_TTL_MS`. */
export const MCP_OAUTH_CALLBACK_TTL_MS = 10 * 60_000;
/** The latest start deadline a caller may set, as main's receipts admit. */
export const MCP_OAUTH_MAX_START_MS = 2 * 60_000;

/** What discovery settles for one sign-in, as main's `ResolvedMcpOAuthConfig`. */
export interface McpOAuthSignInConfig extends TokenRequestConfig {
  readonly authorizationUrl: string;
  readonly authorizationUrlRequiresPublicAddress: boolean;
  readonly scopes: readonly string[];
  readonly audience?: string;
  readonly resource: string;
  /** The authorization server a response must come from; `required` when it advertises RFC 9207 `iss`. */
  readonly issuerBinding?: {
    readonly issuer: string;
    readonly required: boolean;
  };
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
  /** The refresh client, for the renewal a start tries first. */
  readonly tokens: McpOAuthTokenClient;
  /** The token exchange and the authorization endpoint's address check. */
  readonly transport: McpOAuthTokenTransport;
  /**
   * Discovery, then a configured client, a Client ID Metadata Document or
   * dynamic registration (main's `resolveMcpOAuthConfig`). A port for now;
   * slice 2 moves main's discovery behind it.
   */
  resolveConfig(
    definition: McpServerDefinitionData,
    redirectUri: string,
    discoveryHeaders: Record<string, string>,
    signal: AbortSignal,
  ): Promise<McpOAuthSignInConfig>;
  /** The non-keyed pre-check (main's `connectNeedsNoSignIn`): the server needs no sign-in now. */
  connectNeedsNoSignIn?(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** The keyed pre-check probe (main's `verifyDeviceTools`); moves in slice 2. */
  verifyDeviceTools?(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal: AbortSignal,
  ): Promise<McpOAuthDeviceVerification>;
  /** Main's `signInPageCarriesCredentials`, for a page another computer opens. */
  pageCarriesCredentials(page: URL): boolean;
  /**
   * Main's fixed remote sign-in copy (remote-sign-in.ts), passed in so one
   * copy of each string exists. A remote failure never shows provider text.
   */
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

/**
 * A keyed attempt's configuration check and the server's repository lock,
 * supplied together: a callback rechecks the configuration and saves inside
 * the lock, as main's `commitCredential` inside `withServerMutation`, so no
 * configuration change lands between the check and the save.
 */
export interface McpOAuthKeyedConfigurationFence {
  /** False once the configuration changed; a check that throws reads as changed. */
  isCurrent(): Promise<boolean>;
  /** The server lock, then the token queue. */
  withServerLock<T>(run: () => Promise<T>): Promise<T>;
}

interface McpOAuthSignInStartFields {
  readonly definition: McpServerDefinitionData;
  readonly config: McpServerConfigData;
  /** The proxy port, the callback port unless the definition declares one. */
  readonly proxyPort: number;
  /** Another computer opens the page and catches the redirect (CAN-7788). */
  readonly remote?: boolean;
  readonly rejectedOAuthTokenRevision?: string;
  /**
   * Epoch ms by which the start must return, at most
   * `MCP_OAUTH_MAX_START_MS` ahead (main's receipt deadline). Required for
   * a keyed start; a non-keyed one without it has no start deadline, as in
   * main. A started flow then waits `MCP_OAUTH_CALLBACK_TTL_MS` for its
   * callback.
   */
  readonly startDeadlineMs?: number;
}

/**
 * A keyed start is never forced, as in main's keyed IPC schema: the forced
 * clear would drop the grant the keyed start is fenced to.
 */
export type McpOAuthSignInStart = McpOAuthSignInStartFields &
  (
    | { readonly force?: boolean; readonly keyed?: undefined }
    | {
        readonly force?: false;
        /** A keyed attempt (CAN-4126): fenced to its grant, refused once its configuration changes. */
        readonly keyed: {
          readonly configuration?: McpOAuthKeyedConfigurationFence;
        };
      }
  );

export type McpOAuthSignInStartResult =
  | {
      readonly status: 'completed';
      readonly completion?: 'already_authorized' | 'no_auth_required';
    }
  | {
      readonly status: 'started';
      readonly flowId: string;
      readonly authorizationUrl: string;
      readonly redirectUri: string;
    };

/** The redirect's query, as main's listener or the remote relay received it. */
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

/** Why a start was refused before any page opened; main maps each to its copy. */
export class McpOAuthSignInRefusedError extends Error {
  constructor(
    readonly reason:
      | 'configuration_changed'
      | 'grant_changed'
      /** A newer start or a cancel ended the attempt. */
      | 'cancelled'
      /** The start deadline passed before the flow started. */
      | 'expired'
      | 'verification_failed'
      | 'invalid_callback_port'
      /** CAN-9385: another computer can't replace a working sign-in. */
      | 'remote_forced_over_working'
      /** The page, or its token endpoint, would carry this server's secrets to another computer. */
      | 'remote_page_carries_credentials',
    message: string = SIGN_IN_REFUSED_TEXT[reason],
  ) {
    super(message);
    this.name = 'McpOAuthSignInRefusedError';
  }
}

/** Main's texts for the same refusals; the remote ones come from `remoteCopy`. */
const SIGN_IN_REFUSED_TEXT: Record<
  McpOAuthSignInRefusedError['reason'],
  string
> = {
  configuration_changed:
    'The server configuration changed. Test the connection again.',
  grant_changed: 'The sign-in changed. Test the connection again.',
  cancelled: 'Sign-in was canceled.',
  // Main's attempt registry text for the same check (oauth-attempts.ts).
  expired: 'Sign-in was cancelled or expired.',
  verification_failed: 'Could not test the server connection.',
  invalid_callback_port:
    'OAuth callback port must be an integer from 1 to 65535.',
  remote_forced_over_working: 'Sign-in was refused.',
  remote_page_carries_credentials: 'Sign-in was refused.',
};

const ISSUER_MISMATCH_MESSAGE =
  'Login came back from a different service. Connect again.';
const STATE_INVALID_MESSAGE = 'OAuth login state expired or invalid.';
const CANCELED_MESSAGE = 'Login was canceled.';
const GOOGLE_AUTHORIZATION_ORIGIN = 'https://accounts.google.com';

/** What a started flow keeps for its callback. */
interface SignInFlow {
  readonly serverId: string;
  readonly configId: string;
  readonly keyed: boolean;
  readonly remote: boolean;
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

/** One attempt per target; taking it ends the attempt it replaces. */
type AttemptSlot = Map<string, SignInAttempt>;

/** Where attempts register. */
interface AttemptRegistry {
  /** Main's `latestAttempts`: the attempt that owns the target's flow. */
  readonly current: AttemptSlot;
  /** The target's newest keyed start, which ends older keyed starts from its first step. */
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
/** A save refused while live (a keyed configuration or grant change), as main's receipt. */
const SAVE_REFUSED: SignInResult = {
  success: false,
  message: CANCELED_MESSAGE,
  status: 'failed',
};

type AttemptPhase = 'starting' | 'pending' | 'processing' | 'done';

/**
 * One sign-in attempt, with one owner per fact: `phase` (moved by
 * `register`, `beginCallback` and `finish`), `stopped` (only `stop`),
 * `writing` (only `write`) and `result` (first writer wins, as main's
 * receipt `settle`). Live while not done, not stopped and before its
 * deadline: the start deadline (none for a non-keyed start without one)
 * until the flow starts, then the callback TTL, as main's `presenting()`
 * resets its receipt.
 *
 * The entry points race their body against `settled`, so every wait before
 * a vault write is admitted ends with the attempt. A put the vault admitted
 * is never raced: `settled` waits for its answer.
 */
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

  /** Why a dead attempt stopped. */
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

  /** A port call: it starts only while live and gets the attempt's signal. */
  step<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check();
    return call(this.abort.signal);
  }

  /** Settles with `body`, or rejects with the refusal once the attempt finishes. */
  until<T>(body: Promise<T>): Promise<T> {
    return Promise.race([
      body,
      this.settled.then((): never => {
        throw this.refusal();
      }),
    ]);
  }

  /** Ends the attempt; one with an admitted put in flight finishes when the vault answers. */
  stop(reason: 'cancelled' | 'expired'): void {
    if (this.phase === 'done') return;
    this.stopped ??= reason;
    this.abort.abort();
    if (!this.writing) this.finish();
  }

  /** Takes the target's place in `slot` and ends the attempt it replaces. */
  takeSlot(slot: AttemptSlot): void {
    const previous = slot.get(this.key);
    slot.set(this.key, this);
    this.slots.add(slot);
    if (previous !== this) previous?.stop('cancelled');
  }

  /** The start returned `started`: wait for the callback. Same tick as the exit check. */
  register(flow: SignInFlow): void {
    this.flow = flow;
    this.phase = 'pending';
    this.deadlineMs = this.registry.now() + MCP_OAUTH_CALLBACK_TTL_MS;
    this.arm();
    this.registry.byFlow.set(this.flowId, this);
  }

  /** Claims the callback; undefined unless the flow is pending and live. */
  beginCallback(): SignInFlow | undefined {
    if (this.phase !== 'pending' || !this.isLive()) return undefined;
    this.phase = 'processing';
    // The clock can move while the flow waits.
    this.arm();
    return this.flow;
  }

  /** Records the callback's result unless it has one; an attempt no longer live is cancelled. */
  decide(result: SignInResult): void {
    this.result ??= this.isLive() ? result : CANCELLED;
  }

  outcome(): SignInResult {
    return this.result ?? CANCELLED;
  }

  /**
   * One vault write, admitted at the vault's instant of acceptance only
   * while the attempt is live in `phase` and no other put is in flight. An
   * accepted commit completes the attempt; a conflict or an outage ends the
   * put in flight at once, and an attempt stopped meanwhile then finishes.
   */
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
      // An outage leaves the put unsettled.
      land(false);
    }
  }

  /**
   * Ends the attempt once and drops its flow (verifier and client). A
   * completed flow keeps only its outcome until its deadline, so a late
   * cancel still reports completed.
   */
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

  /** Drops a flow whose deadline passed. */
  pruneIfExpired(now: number): void {
    if (now >= this.deadlineMs) this.expire();
  }

  /** A live attempt stops; a completed one drops its outcome. */
  private expire(): void {
    if (this.phase === 'done') this.unregister();
    else this.stop('expired');
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    // `setTimeout(Infinity)` fires at once.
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

/** A check that throws reads as changed, as main's `refreshReceipt`. */
async function configurationStillCurrent(
  configuration: McpOAuthKeyedConfigurationFence,
): Promise<boolean> {
  try {
    return await configuration.isCurrent();
  } catch {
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

/**
 * The daemon side of an MCP sign-in (CAN-10239 slice 1b, inert; r2 §1): the
 * attempt and its state, the verifier, the resolved config, the grant fence,
 * the exchange and the commit. Electron main keeps the receipts, listeners,
 * the browser, the remote relay, the settled event and the Codex refresh,
 * and hands each redirect's query to `complete`.
 *
 * Liveness is checked at the exits: `start` returns `completed` or `started`
 * only while its attempt is live in that tick, and every vault write the
 * flow causes is admitted through the attempt's fence at the vault's instant
 * of acceptance. That put is the one linearization point between commit and
 * cancel: an attempt that dies after it reports completed, where main rolls
 * the write back. Renewal writes during a start belong to the refresh
 * client and are not fenced, as in main.
 *
 * Any start takes the target's flow where main's `latestAttempts.set`
 * does, once its probe found sign-in needed. A keyed start also ends an
 * older keyed start from its first step (main admits a newer keyed receipt
 * only once the older one is dead), but no non-keyed flow before that
 * point. Either ends the attempt it replaces; one with an admitted put in
 * flight ends when the vault answers.
 */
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
    // The type rules this out; untyped callers are refused before any slot
    // or port, so the grant survives.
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
    // Before it can supersede anything.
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
    try {
      outcome = await attempt.until(this.startBody(input, attempt));
      // The exit gate: no await between this check and the result.
      attempt.check();
    } catch (error) {
      const refusal = attempt.isLive() ? error : attempt.refusal();
      attempt.finish();
      throw refusal;
    }
    if (outcome.status === 'completed') {
      attempt.finish();
      return outcome.completion
        ? { status: 'completed', completion: outcome.completion }
        : { status: 'completed' };
    }
    attempt.register(outcome.flow);
    return {
      status: 'started',
      flowId: attempt.flowId,
      authorizationUrl: outcome.authorizationUrl,
      redirectUri: outcome.flow.redirectUri,
    };
  }

  private async startBody(
    input: McpOAuthSignInStart,
    attempt: SignInAttempt,
  ): Promise<StartOutcome> {
    const outcome = await this.startAttempt(input, attempt);
    // Every keyed result, after the last other await (main's
    // `refreshReceipt` once the start returns).
    await this.assertKeyedBinding(
      attempt,
      input,
      outcome.status === 'started' ? outcome.flow : undefined,
    );
    return outcome;
  }

  /** Every port call here goes through `attempt.step`. */
  private async startAttempt(
    input: McpOAuthSignInStart,
    attempt: SignInAttempt,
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
    } else if (
      !keyed &&
      connectNeedsNoSignIn &&
      (await attempt.step((signal) =>
        connectNeedsNoSignIn(
          input.definition,
          input.config,
          withHttpTimeout(signal),
        ),
      ))
    )
      return { status: 'completed' };

    let initialGrantIdentity: string | undefined;
    // A newer grant won the race with the failed probe: let verification
    // judge it, without overwriting its credential.
    if (rejectedRevision !== undefined) {
      const current = await attempt.step(() =>
        authority.credentialIdentity(input.definition.id, input.config.id),
      );
      if (current.revision !== rejectedRevision)
        throw new McpOAuthSignInRefusedError('grant_changed');
      initialGrantIdentity = current.grantIdentity;
    }
    attempt.check();
    // Main's `latestAttempts.set`: here a start replaces the target's flow.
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
      // Main clears before the page opens, so a sign-in that never finishes
      // leaves the user signed out; the fence only stops a dead attempt.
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
        if (error instanceof McpOAuthSignInRefusedError) throw error;
        // Renewal only spares an explicit sign-in; a temporary failure must
        // not keep the browser from authorizing.
      }
      if (existingToken)
        return keyed
          ? { status: 'completed', completion: 'already_authorized' }
          : { status: 'completed' };
    }
    // Renewal can rotate the token or record a rejected refresh: fence the
    // callback to the grant observed after it.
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
    // Google issues a refresh token only for offline access with fresh
    // consent; scoped to its origin so no other provider sees it.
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
      remote: input.remote === true,
      codeVerifier,
      redirectUri,
      upstreamUrl: buildCanonicalResourceUrl(definition.url ?? ''),
      oauth,
      ...(initialGrantIdentity !== undefined ? { initialGrantIdentity } : {}),
      ...(input.keyed?.configuration
        ? { configuration: input.keyed.configuration }
        : {}),
    };
    // Where main checks; `start` checks again after the lookup.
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

  /**
   * A keyed result stands only on the configuration it is fenced to, and a
   * started flow also on its grant. The configuration is read last.
   */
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

  /** Completes a flow from its redirect. A flow completes at most once. */
  async complete(
    flowId: string,
    callback: McpOAuthSignInCallback,
  ): Promise<McpOAuthSignInCompletion> {
    this.prune();
    const attempt = this.registry.byFlow.get(flowId);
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
    // One outcome per attempt, as `cancel` reports it.
    return {
      ...attempt.outcome(),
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
    // Bind the response to the flow's server before the code and verifier
    // are sent anywhere.
    if (!isResponseFromFlowIssuer(flow.oauth.issuerBinding, callback.iss)) {
      await failed(ISSUER_MISMATCH_MESSAGE);
      return;
    }
    await this.exchangeAndCommit(attempt, flow, callback.code);
  }

  /**
   * Cancels a flow and aborts its exchange, and reports the attempt's one
   * outcome: `completed` when the commit won the race, `failed` when the
   * callback had already failed, otherwise `cancelled`. An admitted put is
   * waited for. An unknown flow reports `unknown`.
   */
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
      // An authorization-code exchange can be another principal: never pair
      // its access token with the previous grant's refresh token.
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
            // The grant, not the record revision: as in main, a proxy's
            // invalidation or a recorded error while the page is open must
            // not refuse the sign-in that repairs it. Computed, never stored.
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
        // A lock that settles before its commit must not end the attempt
        // while the put is in flight: the vault's answer decides it.
        await saving.put?.catch(() => undefined);
      }
      // A no-op once the save committed.
      attempt.decide(SAVE_REFUSED);
    } catch (error: unknown) {
      // The server lock can throw after the put was accepted.
      if (attempt.outcome().status === 'completed') return;
      if (!attempt.isLive()) {
        // A cancel, a newer start or the deadline ended it: not a token
        // endpoint failure, unless an admitted put hit an outage.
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

  /** A remote failure never shows provider text. */
  private failureMessage(flow: SignInFlow, error: unknown): string {
    if (flow.remote) return this.ports.remoteCopy.signInFailed;
    return error instanceof Error
      ? error.message
      : 'OAuth token exchange failed.';
  }

  /** Keyed attempts report their own failures; only a non-keyed one writes `lastError`. */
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
    } catch {
      // The callback page still answers; the status read reports the store's state.
    }
  }

  private prune(): void {
    const now = this.now();
    for (const attempt of Array.from(this.registry.byFlow.values()))
      attempt.pruneIfExpired(now);
  }
}
