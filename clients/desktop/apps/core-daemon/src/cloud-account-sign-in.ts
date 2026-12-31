import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES,
  CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
  canopyJsonValueSchemaWithin,
  type CoreCloudAccountSignInStepParams,
  type CoreCloudAccountSignInStepResult,
} from '@canopy/protocol/canopy-core';
import {
  normalizeDesktopSignInErrorCode,
  parseDesktopSignInStepResponse,
  type DesktopSignInStepResponse,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import type { DaemonEgressPolicy } from './egress-policy';
import { daemonLinearEgressGuards } from './integration-linear-issues-search';

/**
 * CAN-9905: serves `core.integration.cloudAccount.signIn.step`, every Cloud
 * request of the desktop's sign-in. The PKCE verifier is generated here and
 * never leaves this process; so is a pending second factor's challenge. The
 * desktop keeps its loopback listener, the browser hand-off and its own
 * account record, which it commits from the token response returned here.
 */
export const CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_OPERATIONS: readonly string[] = [
  'core.integration.cloudAccount.signIn.step',
];

const DEFINITIONS = {
  'core.integration.cloudAccount.signIn.step':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.signIn.step'
    ],
};
const TokenResponseSchema = canopyJsonValueSchemaWithin(
  CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES,
);

/** The desktop's own deadline for each email, flow and second-factor request. */
export const CLOUD_SIGN_IN_STEP_TIMEOUT_MS = 30_000;
/** Bounds a code exchange; the desktop's loopback login allows 10 minutes. */
export const CLOUD_SIGN_IN_EXCHANGE_TIMEOUT_MS = 60_000;
/** A browser attempt outlives the desktop's 10-minute login by a margin. */
export const CLOUD_SIGN_IN_ATTEMPT_TTL_MS = 11 * 60_000;
export const CLOUD_SIGN_IN_TWO_FACTOR_TTL_MS = 5 * 60_000;
/** Browser attempts held at once; the oldest is dropped past it. */
const MAX_ATTEMPTS = 8;
/** Second factors held at once, each by its id; the oldest is dropped past it. */
const MAX_PENDING_TWO_FACTORS = 4;
/** The redirect the server records on codes it returns directly over HTTPS. */
const DIRECT_REDIRECT_URI = 'urn:x-desktop-auth:direct';

type Params = CoreCloudAccountSignInStepParams;
type Result = CoreCloudAccountSignInStepResult;
type Client = Extract<Params, { action: 'browser.begin' }>['client'];
type EmailRequest = Extract<Params, { action: 'email' }>['request'];

interface Attempt {
  readonly verifier: string;
  readonly redirectUri: string;
  readonly client: Client;
  readonly correlationId: string;
  readonly flowId: string | null;
  readonly expiresAt: number;
}

interface PendingTwoFactor {
  readonly challenge: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly client: Client;
  readonly correlationId: string;
  readonly expiresAt: number;
}

interface CloudAnswer {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  /** The parsed body; undefined when it was not JSON or past the cap. */
  readonly json: unknown;
  readonly oversized: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// By name: an abort reason may come from another realm.
const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, 'name') === 'AbortError';

function localOnly(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.integration.cloudAccount.localOnly',
    message,
    retry: { kind: 'never' },
  });
}

/** Reads a body up to the cap; the stream is cancelled past it. */
async function readBody(
  response: Response,
): Promise<{ readonly text: string; readonly oversized: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', oversized: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      return { text: '', oversized: true };
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), oversized: false };
}

/** A failed fetch's cause chain, outermost first, for the desktop to classify. */
function transportEvidence(
  error: unknown,
): NonNullable<Extract<Result, { outcome: 'request_failed' }>['transport']> {
  const chain: {
    name: string;
    message: string;
    code?: string;
    syscall?: string;
    errno?: number;
  }[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (chain.length < 5 && current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code: unknown = Reflect.get(current, 'code');
    const syscall: unknown = Reflect.get(current, 'syscall');
    const errno: unknown = Reflect.get(current, 'errno');
    chain.push({
      name: current.name.slice(0, 128),
      message: current.message.slice(0, 1024),
      ...(typeof code === 'string' ? { code: code.slice(0, 128) } : {}),
      ...(typeof syscall === 'string'
        ? { syscall: syscall.slice(0, 128) }
        : {}),
      ...(typeof errno === 'number' && Number.isInteger(errno)
        ? { errno }
        : {}),
    });
    current = Reflect.get(current, 'cause');
  }
  return chain;
}

function failed(
  failureClass: 'network_error' | 'http_error' | 'invalid_response',
  httpStatus: number | null,
  message: string,
  stage: 'request' | 'exchange' = 'request',
  transport?: Extract<Result, { outcome: 'request_failed' }>['transport'],
): Result {
  return {
    outcome: 'request_failed',
    stage,
    failureClass,
    httpStatus,
    message: message.slice(0, 2048),
    ...(transport ? { transport } : {}),
  };
}

function refused(step: DesktopSignInStepResponse): Result | null {
  if (!('error' in step)) return null;
  return {
    outcome: 'refused',
    error: step.error,
    ...(step.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: step.retryAfterSeconds }),
  };
}

export function createDaemonCloudAccountSignIn(options: {
  /** The daemon's Cloud; without it no sign-in step runs here. */
  readonly cloud: DaemonCloudEndpoint | null;
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly send?: typeof fetch;
  readonly now?: () => number;
}): RuntimeModule {
  const send: typeof fetch =
    options.send ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const egress = daemonLinearEgressGuards(
    options.dataRoot,
    options.egressPolicy,
  );
  const attempts = new Map<string, Attempt>();
  // Keyed by the id each two_factor_required answer issues, so a late answer
  // for an abandoned step never replaces a newer one, and a cancel or a code
  // reaches only the challenge it names.
  const pendingTwoFactors = new Map<string, PendingTwoFactor>();

  async function cloudOrRefuse(): Promise<DaemonCloudEndpoint> {
    const cloud = options.cloud;
    if (!cloud) throw localOnly('This build has no Cloud to sign in to.');
    if (await egress.isBlockedByEgress(cloud.baseUrl))
      throw localOnly('Cloud requests are blocked by the local-only profile.');
    return cloud;
  }

  const directUrl = (cloud: DaemonCloudEndpoint, path: string): string =>
    `${cloud.baseUrl}/api/v1/desktop-auth/${path}`;
  const apiUrl = (cloud: DaemonCloudEndpoint, path: string): string =>
    `${cloud.baseUrl}/api/v1/${cloud.apiNamespace}/desktop-auth/${path}`;

  /** One Cloud request: no redirect, a deadline, a capped JSON body. */
  async function request(
    url: string,
    init: {
      readonly method: 'POST' | 'DELETE';
      readonly body?: Record<string, unknown>;
      readonly bearer?: string;
    },
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CloudAnswer> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const response = await send(url, {
      method: init.method,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      redirect: 'error',
      signal: deadline,
    });
    const { text, oversized } = await readBody(response);
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      json,
      oversized,
    };
  }

  /** A transport failure as a result; the caller's own abort rethrows. */
  function transportFailure(
    error: unknown,
    signal: AbortSignal,
    fallback: string,
    stage: 'request' | 'exchange' = 'request',
  ): Result {
    if (signal.aborted) throw error;
    return failed(
      'network_error',
      null,
      error instanceof Error && !isAbortError(error) ? error.message : fallback,
      stage,
      transportEvidence(error),
    );
  }

  function prune(): void {
    const at = now();
    for (const [id, attempt] of attempts)
      if (attempt.expiresAt <= at) attempts.delete(id);
    for (const [id, pending] of pendingTwoFactors)
      if (pending.expiresAt <= at) pendingTwoFactors.delete(id);
  }

  function remember(attempt: Attempt): string {
    prune();
    while (attempts.size >= MAX_ATTEMPTS) {
      const oldest = attempts.keys().next().value;
      if (oldest === undefined) break;
      attempts.delete(oldest);
    }
    const id = randomUUID();
    attempts.set(id, attempt);
    return id;
  }

  /** Holds a second factor and answers the id that names it. */
  function holdTwoFactor(pending: PendingTwoFactor): Result {
    prune();
    while (pendingTwoFactors.size >= MAX_PENDING_TWO_FACTORS) {
      const oldest = pendingTwoFactors.keys().next().value;
      if (oldest === undefined) break;
      pendingTwoFactors.delete(oldest);
    }
    const challengeId = randomUUID();
    pendingTwoFactors.set(challengeId, pending);
    return { outcome: 'two_factor_required', challengeId };
  }

  /** Ends the named second factor on the server too (best effort). */
  async function dropTwoFactor(
    challengeId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = pendingTwoFactors.get(challengeId);
    pendingTwoFactors.delete(challengeId);
    if (!pending) return;
    let cloud: DaemonCloudEndpoint;
    try {
      cloud = await cloudOrRefuse();
    } catch {
      return;
    }
    try {
      await request(
        directUrl(cloud, 'flows/cancel'),
        {
          method: 'POST',
          body: {
            challenge: pending.challenge,
            codeVerifier: pending.verifier,
          },
        },
        CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
        signal,
      );
    } catch {
      // Best effort: the challenge also expires on its own.
    }
  }

  async function exchange(
    cloud: DaemonCloudEndpoint,
    input: {
      readonly code: string;
      readonly verifier: string;
      readonly redirectUri: string;
      readonly client: Client;
      readonly correlationId: string;
    },
    signal: AbortSignal,
  ): Promise<Result> {
    let answer: CloudAnswer;
    try {
      answer = await request(
        apiUrl(cloud, 'token'),
        {
          method: 'POST',
          body: {
            grantType: 'authorization_code',
            code: input.code,
            codeVerifier: input.verifier,
            redirectUri: input.redirectUri,
            clientName: input.client.name,
            clientDeviceId: input.client.deviceId,
            clientVersion: input.client.version,
            clientHostname: input.client.hostname,
            correlationId: input.correlationId,
          },
        },
        CLOUD_SIGN_IN_EXCHANGE_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      return transportFailure(
        error,
        signal,
        'Token exchange failed.',
        'exchange',
      );
    }
    if (!answer.ok) {
      const text =
        isRecord(answer.json) && typeof answer.json.error === 'string'
          ? answer.json.error
          : `${String(answer.status)} ${answer.statusText}`.trim();
      return failed('http_error', answer.status, text, 'exchange');
    }
    const body = TokenResponseSchema.safeParse(answer.json);
    if (answer.oversized || answer.json === undefined || !body.success)
      return failed(
        'invalid_response',
        answer.status,
        'Token response was invalid.',
        'exchange',
      );
    return { outcome: 'signed_in', tokenResponse: body.data };
  }

  /** A step response, or a request failure as a result. */
  async function step(
    cloud: DaemonCloudEndpoint,
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    fallback: string,
  ): Promise<DesktopSignInStepResponse | Result> {
    let answer: CloudAnswer;
    try {
      answer = await request(
        directUrl(cloud, path),
        { method: 'POST', body },
        CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      return transportFailure(error, signal, fallback);
    }
    if (!answer.ok && answer.status >= 500 && !isRecord(answer.json))
      return failed(
        'http_error',
        answer.status,
        `Login step failed (${String(answer.status)}).`,
      );
    return parseDesktopSignInStepResponse(answer.json ?? null);
  }

  const isResult = (
    value: DesktopSignInStepResponse | Result,
  ): value is Result => 'outcome' in value;

  async function browserBegin(
    params: Extract<Params, { action: 'browser.begin' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const cloud = await cloudOrRefuse();
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(verifier)
      .digest('base64url');
    const attempt = {
      verifier,
      redirectUri: params.redirectUri,
      client: params.client,
      correlationId: params.correlationId,
      expiresAt: now() + CLOUD_SIGN_IN_ATTEMPT_TTL_MS,
    };
    if (!params.provider) {
      const url = new URL('/desktop-auth', cloud.baseUrl);
      url.searchParams.set('state', params.state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('redirect_uri', params.redirectUri);
      url.searchParams.set('client_name', params.client.name);
      url.searchParams.set('client_device_id', params.client.deviceId);
      if (params.client.version)
        url.searchParams.set('client_version', params.client.version);
      if (params.client.hostname)
        url.searchParams.set('client_hostname', params.client.hostname);
      // CAN-934: the single-use guest link ticket rides the authorize flow.
      if (params.guestLinkTicket)
        url.searchParams.set('guest_link_ticket', params.guestLinkTicket);
      const attemptId = remember({ ...attempt, flowId: null });
      return { outcome: 'started', attemptId, url: url.toString() };
    }
    // In-app flow: bind the PKCE challenge, loopback and guest ticket on the
    // server before any browser is involved, then open its start link.
    let answer: CloudAnswer;
    try {
      answer = await request(
        directUrl(cloud, 'flows'),
        {
          method: 'POST',
          body: {
            provider: params.provider,
            state: params.state,
            codeChallenge,
            codeChallengeMethod: 'S256',
            redirectUri: params.redirectUri,
            clientName: params.client.name,
            clientDeviceId: params.client.deviceId,
            clientVersion: params.client.version,
            clientHostname: params.client.hostname,
            ...(params.guestLinkTicket
              ? { guestLinkTicket: params.guestLinkTicket }
              : {}),
          },
        },
        CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      return transportFailure(error, signal, 'Login start failed.');
    }
    if (!answer.ok) {
      if (answer.status >= 500)
        return failed(
          'http_error',
          answer.status,
          `Login start failed (${String(answer.status)}).`,
        );
      const error =
        isRecord(answer.json) && typeof answer.json.error === 'string'
          ? answer.json.error
          : '';
      return {
        outcome: 'refused',
        error:
          answer.status === 429
            ? 'rate_limited'
            : normalizeDesktopSignInErrorCode(error),
      };
    }
    const payload = answer.json;
    const invalid = failed(
      'invalid_response',
      answer.status,
      'Login start response was invalid.',
    );
    if (
      !isRecord(payload) ||
      typeof payload.startUrl !== 'string' ||
      typeof payload.flowId !== 'string' ||
      !payload.flowId ||
      payload.flowId.length > 512
    )
      return invalid;
    // Only ever open this Cloud's own start page: a response pointing the
    // browser anywhere else would hand the attempt to another origin.
    let startUrl: URL;
    try {
      startUrl = new URL(payload.startUrl);
    } catch {
      return invalid;
    }
    if (
      startUrl.origin !== new URL(cloud.baseUrl).origin ||
      startUrl.pathname !== '/api/v1/desktop-auth/flows/start'
    )
      return invalid;
    const attemptId = remember({ ...attempt, flowId: payload.flowId });
    return { outcome: 'started', attemptId, url: startUrl.toString() };
  }

  async function browserCallback(
    params: Extract<Params, { action: 'browser.callback' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    if (
      (params.code === undefined) ===
      (params.twoFactorChallenge === undefined)
    )
      throw canopyInvalidArgumentError(
        'A callback carries either a code or a second-factor challenge.',
      );
    const cloud = await cloudOrRefuse();
    prune();
    const attempt = attempts.get(params.attemptId);
    // Single use: a callback spends its attempt whatever it carries.
    attempts.delete(params.attemptId);
    if (!attempt) return { outcome: 'refused', error: 'flow_expired' };
    if (params.twoFactorChallenge !== undefined) {
      return holdTwoFactor({
        challenge: params.twoFactorChallenge,
        verifier: attempt.verifier,
        redirectUri: attempt.redirectUri,
        client: attempt.client,
        correlationId: attempt.correlationId,
        expiresAt: now() + CLOUD_SIGN_IN_TWO_FACTOR_TTL_MS,
      });
    }
    return exchange(
      cloud,
      {
        code: params.code ?? '',
        verifier: attempt.verifier,
        redirectUri: attempt.redirectUri,
        client: attempt.client,
        correlationId: attempt.correlationId,
      },
      signal,
    );
  }

  async function browserEnd(
    params: Extract<Params, { action: 'browser.end' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const attempt = attempts.get(params.attemptId);
    attempts.delete(params.attemptId);
    if (attempt?.flowId && params.cancelFlow) {
      // Best effort and proven by the verifier; the flow also expires. The
      // egress policy is read again: a blocked Cloud is told nothing.
      try {
        await request(
          directUrl(await cloudOrRefuse(), 'flows/cancel'),
          {
            method: 'POST',
            body: { flowId: attempt.flowId, codeVerifier: attempt.verifier },
          },
          CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
          signal,
        );
      } catch {
        // Ignored, as above.
      }
    }
    return { outcome: 'ended' };
  }

  async function emailStep(
    params: Extract<Params, { action: 'email' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const cloud = await cloudOrRefuse();
    const request: EmailRequest = params.request;
    if (request.method !== 'email-sign-in') {
      const [path, body] =
        request.method === 'email-sign-up'
          ? [
              'email/sign-up',
              { email: request.email, password: request.password },
            ]
          : request.method === 'email-verify'
            ? ['email/verify', { email: request.email, otp: request.code }]
            : request.method === 'email-request-reset'
              ? ['email/request-reset', { email: request.email }]
              : [
                  'email/reset-password',
                  {
                    email: request.email,
                    otp: request.code,
                    password: request.password,
                  },
                ];
      const answer = await step(
        cloud,
        path,
        body,
        signal,
        'Login step failed.',
      );
      if (isResult(answer)) return answer;
      const refusal = refused(answer);
      if (refusal) return refusal;
      return 'result' in answer && answer.result === 'verification_required'
        ? { outcome: 'verification_required' }
        : { outcome: 'ok' };
    }
    const client = params.client;
    if (!params.state || !params.correlationId || !client)
      throw canopyInvalidArgumentError(
        'An email sign-in carries its state, correlation id and client.',
      );
    // The desktop ends the second factor this sign-in supersedes, by its id.
    const verifier = randomBytes(32).toString('base64url');
    const answer = await step(
      cloud,
      'email/sign-in',
      {
        email: request.email,
        password: request.password,
        codeChallenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        codeChallengeMethod: 'S256',
        state: params.state,
        clientName: client.name,
        clientDeviceId: client.deviceId,
        clientVersion: client.version,
        clientHostname: client.hostname,
        ...(params.guestLinkTicket
          ? { guestLinkTicket: params.guestLinkTicket }
          : {}),
      },
      signal,
      'Login failed.',
    );
    if (isResult(answer)) return answer;
    const refusal = refused(answer);
    if (refusal) return refusal;
    if (!('result' in answer)) return { outcome: 'refused', error: 'failed' };
    if (answer.result === 'verification_required')
      return { outcome: 'verification_required' };
    if (answer.result === 'two_factor_required') {
      return holdTwoFactor({
        challenge: answer.challenge,
        verifier,
        redirectUri: DIRECT_REDIRECT_URI,
        client,
        correlationId: params.correlationId,
        expiresAt: now() + CLOUD_SIGN_IN_TWO_FACTOR_TTL_MS,
      });
    }
    if (answer.result !== 'code')
      return { outcome: 'refused', error: 'failed' };
    return exchange(
      cloud,
      {
        code: answer.code,
        verifier,
        redirectUri: DIRECT_REDIRECT_URI,
        client,
        correlationId: params.correlationId,
      },
      signal,
    );
  }

  async function twoFactor(
    params: Extract<Params, { action: 'two-factor' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const cloud = await cloudOrRefuse();
    prune();
    const pending = pendingTwoFactors.get(params.challengeId);
    if (!pending) return { outcome: 'refused', error: 'flow_expired' };
    const answer = await step(
      cloud,
      'two-factor',
      {
        challenge: pending.challenge,
        code: params.code,
        codeVerifier: pending.verifier,
      },
      signal,
      'Login failed.',
    );
    if (isResult(answer)) return answer;
    // Any answer but a wrong code or a rate limit ends the challenge (a code
    // spends it; another result is refused as failed): a later attempt must
    // not reuse it. The desktop applies the same rule to its own marker.
    const spent =
      'error' in answer
        ? answer.error !== 'invalid_code' && answer.error !== 'rate_limited'
        : true;
    if (spent) pendingTwoFactors.delete(params.challengeId);
    const refusal = refused(answer);
    if (refusal) return refusal;
    if (!('result' in answer) || answer.result !== 'code')
      return { outcome: 'refused', error: 'failed' };
    return exchange(
      cloud,
      {
        code: answer.code,
        verifier: pending.verifier,
        redirectUri: pending.redirectUri,
        client: pending.client,
        correlationId: pending.correlationId,
      },
      signal,
    );
  }

  async function guestLinkTicket(
    params: Extract<Params, { action: 'guest-link-ticket' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const cloud = await cloudOrRefuse();
    let answer: CloudAnswer;
    try {
      answer = await request(
        apiUrl(cloud, 'guest-link-ticket'),
        { method: 'POST', body: {}, bearer: params.guestApiKey },
        CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      return transportFailure(error, signal, 'Guest link ticket failed.');
    }
    // A keyed request: never the server's own text, which could echo the key.
    if (!answer.ok)
      return failed(
        'http_error',
        answer.status,
        'Guest link ticket request was refused.',
      );
    const ticket = isRecord(answer.json) ? answer.json.ticket : undefined;
    return typeof ticket === 'string' &&
      ticket.length > 0 &&
      ticket.length <= 4096
      ? { outcome: 'ticket', ticket }
      : failed(
          'invalid_response',
          answer.status,
          'Guest link ticket response was invalid.',
        );
  }

  async function revokeKey(
    params: Extract<Params, { action: 'revoke-key' }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const cloud = await cloudOrRefuse();
    let answer: CloudAnswer;
    try {
      answer = await request(
        apiUrl(cloud, 'current-key'),
        { method: 'DELETE', bearer: params.apiKey },
        CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
        signal,
      );
    } catch (error) {
      return transportFailure(error, signal, 'Key revoke failed.');
    }
    return answer.ok
      ? { outcome: 'revoked' }
      : failed('http_error', answer.status, 'Key revoke was refused.');
  }

  async function handle(params: Params, signal: AbortSignal): Promise<Result> {
    switch (params.action) {
      case 'browser.begin':
        return browserBegin(params, signal);
      case 'browser.callback':
        return browserCallback(params, signal);
      case 'browser.end':
        return browserEnd(params, signal);
      case 'email':
        return emailStep(params, signal);
      case 'two-factor':
        return twoFactor(params, signal);
      case 'two-factor.cancel':
        await dropTwoFactor(params.challengeId, signal);
        return { outcome: 'ended' };
      case 'guest-link-ticket':
        return guestLinkTicket(params, signal);
      case 'revoke-key':
        return revokeKey(params, signal);
    }
  }

  return defineRuntimeModule({
    name: 'core.integration.cloudAccountSignIn',
    plane: 'core',
    definitions: { queries: {}, instructions: DEFINITIONS, streams: {} },
    handlers: {
      queries: {},
      instructions: {
        'core.integration.cloudAccount.signIn.step': (params, context) =>
          handle(params, context.signal),
      },
      streams: {},
    },
  });
}
