import {
  MODEL_LIBRARY_PROTOCOL_HEADER,
  MODEL_LIBRARY_PROTOCOL_VERSION,
  isSyntacticallyValidModelId,
} from '@canopy/protocol/models';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { LOOPBACK_BROKER_SECRET_HEADER } from './broker-routes';
import { flattenOpenCodeInferenceTools } from './inference-tool-schemas';
import {
  presentedKeysScrubber,
  type PresentedKeyScrubber,
} from './presented-key-scrub';
import {
  adaptBobResponse,
  bobClientRequestForPath,
  bobUpstreamPathForClientPath,
  classifyBobFailure,
  moveBearerToApiKeyHeader,
  prepareBobRequest,
  type BobPreparedRequest,
} from '@canopy/protocol/model-gateway/ibm-bob';
import {
  resolveCloudAccountGatewayAuthorization,
  type CloudAccountHeaderAuthorization,
} from '../cloud-account/gateway-authorization';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  AI_CREDITS_CONCURRENCY_GUARD,
  AI_CREDITS_CORRELATION_HEADER,
  AI_CREDITS_GATEWAY_DELIVERY,
  AI_CREDITS_PROXY_ERROR_MARKER,
  GATEWAY_REQUEST_TOO_LARGE_MESSAGE,
  GATEWAY_REQUEST_TOO_LARGE_REASON,
  parseCanopyProxyError,
  type CanopyProxyError,
  type CanopyProxyErrorReason,
} from '@canopy/protocol';
import {
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
} from '@canopy/protocol/llm-gateway';

const MAX_INFERENCE_REQUESTS_PER_LEASE = 1024;
const INFERENCE_ATTRIBUTION_HEADERS = new Set<string>([
  MODEL_LIBRARY_PROTOCOL_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
]);
export const CODEX_PROXY_ROUTE_UNAVAILABLE_MESSAGE =
  'AI Credits proxy route is no longer available.';

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const REQUEST_TOO_LARGE_STATUS = 400;
const NO_BILLING_SOURCE_STATUS = 402;
const BUFFERED_REFUSAL_STATUSES: ReadonlySet<number> = new Set([
  401,
  NO_BILLING_SOURCE_STATUS,
  403,
  503,
]);
const MAX_BUFFERED_ERROR_BYTES = 64 * 1024;
const EPHEMERAL_ROUTE_TTL_MS = 30 * 60_000;
const CODEX_RESPONSES_LITE_HEADER = 'x-openai-internal-codex-responses-lite';
const CANOPY_PROXY_MARKER = AI_CREDITS_PROXY_ERROR_MARKER;
const RETRYABLE_HTTP_STATUSES = new Set([500, 502, 503, 504, 529]);
const MAX_PRE_ROUTE_DIAGNOSTICS = 50;
const PRE_ROUTE_DIAGNOSTIC_WINDOW_MS = 60 * 60_000;
const RETRYABLE_CONNECTION_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ENETDOWN',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export const CODEX_GATEWAY_RETRY_DELAYS_MS = [250, 750, 1_500] as const;
export const CODEX_GATEWAY_RETRY_BUDGET_MS = 8_000;
export const CODEX_GATEWAY_MAX_RETRY_AFTER_MS = 2_000;

type ProxyFailureCode =
  | 'credentials_unavailable'
  | 'invalid_request'
  | 'proxy_internal_error'
  | 'upstream_unavailable';

interface ProxyFailure {
  code: 'upstream_unavailable';
  errorCode?: string;
  retryReason: string;
}

type UpstreamAttemptOutcome =
  | {
      kind: 'response';
      response: Response;
      attempts: number;
      elapsedMs: number;
      retryReason?: string;
      retryStatus?: number;
      errorCode?: string;
    }
  | {
      kind: 'exhausted';
      failure: ProxyFailure;
      attempts: number;
      elapsedMs: number;
    }
  | { kind: 'client-gone'; attempts: number; elapsedMs: number }
  | { kind: 'route-revoked' }
  | { kind: 'model-refused'; attempts: number }
  | {
      kind: 'dispatch-refused';
      response: Extract<GatewayPreparedRequest, { kind: 'respond' }>;
    };

export interface CodexGatewayProxyDiagnosticRecord {
  version: 1;
  timestamp: string;
  kind:
    | 'codex_gateway_proxy_retry'
    | 'codex_gateway_proxy_failed'
    | 'codex_gateway_no_billing_source'
    | 'codex_gateway_client_disconnected';
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: 'codex' | 'opencode';
  elapsedMs?: number;
  codexGatewayAttemptCount?: number;
  codexGatewayUpstreamStatus?: number;
  codexGatewayFailureCode?: ProxyFailureCode;
  codexGatewayRetryReason?: string;
  codexGatewayErrorCode?: string;
  codexGatewayRouteRef?: string;
  codexGatewayCorrelationId?: string;
  codexGatewayNoBillingSourceClassified?: boolean;
  codexGatewayDisconnectPhase?: CodexGatewayStreamPhase;
  codexGatewayStreamMs?: number;
  codexGatewayIdleMs?: number;
  codexGatewayBytesRelayed?: number;
  codexGatewayDownstreamProxied?: boolean;
}

export type CodexGatewayStreamPhase = 'before_headers' | 'streaming';

export type CodexGatewayStreamOutcome =
  | {
      kind: 'completed';
      at: number;
      elapsedMs: number;
      idleMs: number;
      correlationId?: string;
    }
  | {
      kind: 'client_disconnected' | 'upstream_failed';
      phase: CodexGatewayStreamPhase;
      at: number;
      elapsedMs: number;
      idleMs: number;
      correlationId?: string;
    };

function isForwardProxiedRequest(request: IncomingMessage): boolean {
  const { headers } = request;
  return (
    headers.via !== undefined ||
    headers['proxy-connection'] !== undefined ||
    headers.forwarded !== undefined ||
    headers['x-forwarded-for'] !== undefined ||
    /^https?:\/\//i.test(request.url ?? '')
  );
}

export type CodexGatewayProxyDiagnosticSink = (
  record: CodexGatewayProxyDiagnosticRecord,
) => void;

let diagnosticSink: CodexGatewayProxyDiagnosticSink | undefined;

export function setCodexGatewayProxyDiagnosticSink(
  sink: CodexGatewayProxyDiagnosticSink | undefined,
): void {
  diagnosticSink = sink;
}

export function deriveProxyDiagnosticIdentity(
  sessionId: string,
  providerType: 'codex' | 'opencode' = 'codex',
): {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: 'codex' | 'opencode';
} {
  if (sessionId.startsWith('pipeline:')) {
    const executionId = sessionId.split(':')[1];
    return {
      sessionKey: sessionId,
      projectId: '',
      worktreeId: '',
      chatId: executionId ? `pipeline:${executionId}` : '',
      providerType,
    };
  }
  const parts = sessionId.split('/');
  if (parts.length === 3 && parts.every(Boolean)) {
    const [projectId = '', worktreeId = '', chatId = ''] = parts;
    return {
      sessionKey: sessionId,
      projectId,
      worktreeId,
      chatId,
      providerType,
    };
  }
  return {
    sessionKey: sessionId,
    projectId: '',
    worktreeId: '',
    chatId: '',
    providerType,
  };
}

interface OpenCodeGatewayInferencePolicy {
  providerType: 'opencode';
  modelId: string;
  toolSchemaProfile?: 'standard' | 'flat';
  headers: Readonly<Record<string, string>>;
}

function snapshotInferencePolicy(
  policy: OpenCodeGatewayInferencePolicy | undefined,
): OpenCodeGatewayInferencePolicy | undefined {
  if (!policy) return undefined;
  const headers = { ...policy.headers };
  if (
    policy.providerType !== 'opencode' ||
    (policy.toolSchemaProfile !== undefined &&
      policy.toolSchemaProfile !== 'standard' &&
      policy.toolSchemaProfile !== 'flat') ||
    !isSyntacticallyValidModelId(policy.modelId) ||
    Object.entries(headers).some(
      ([name, value]) =>
        !INFERENCE_ATTRIBUTION_HEADERS.has(name) ||
        typeof value !== 'string' ||
        (name === MODEL_LIBRARY_PROTOCOL_HEADER &&
          value !== String(MODEL_LIBRARY_PROTOCOL_VERSION)) ||
        value.length > 2048 ||
        /[^\x20-\x7e]/.test(value),
    )
  )
    throw new Error('Invalid OpenCode inference lease policy');
  return {
    providerType: 'opencode',
    modelId: policy.modelId,
    toolSchemaProfile: policy.toolSchemaProfile,
    headers,
  };
}

interface CodexGatewayRouteFields {
  trackGatewayTurn?: boolean;
  expiryHolds: number;
  quotaWaitController?: AbortController;
  waitForQuotaRecovery?: (signal: AbortSignal) => Promise<void>;
  sessionId: string;
  upstreamUrl: string;
  upstreamSignal?: () => AbortSignal;
  allowedPaths: readonly string[];
  allowedQueries: readonly string[];
  forwardHeaders: readonly string[];
  stripCacheControl: boolean;
  apiKeyHeader?: boolean;
  refuseRedirects?: boolean;
  forwardCanopyHeaders: boolean;
  extraHeaders: Readonly<Record<string, string>>;
  inferencePolicy?: OpenCodeGatewayInferencePolicy;
  inferenceAdapter?: GatewayInferenceAdapter;
  scrubPresentedKey?: boolean;
  hiddenInErrors?: readonly string[];
  submittedBodies?: Set<string>;
  inferenceFailure?: OpenCodeGatewayInferenceFailure;
  prepareRequest?: GatewayRequestPreparer;
  allowsPath?: (path: string) => boolean;
  signRequest?: GatewayRequestSigner;
  beforeDispatch?: (
    dispatchTag: unknown,
  ) => Extract<GatewayPreparedRequest, { kind: 'respond' }> | null;
  unlimitedRequestBody: boolean;
  onCredentialRejected?: (
    status: 401 | 403,
    credentialVersion?: string,
  ) => Promise<void> | void;
  onUpstreamResponse?: (response: {
    readonly status: number;
    readonly path: string;
    readonly headers: Headers;
  }) => void;
}

type CodexGatewayRoute = CodexGatewayRouteFields &
  (
    | {
        daemon?: undefined;
        resolveToken: () => Promise<CodexGatewayResolvedToken | string | null>;
      }
    | { daemon: GatewayDaemonRoutePolicy; resolveToken?: undefined }
  );

interface CodexGatewayResolvedToken {
  token: string;
  credentialVersion?: string;
  dispatchTag?: unknown;
}

export type HostedPolicyRefusalCode =
  | 'model_policy_blocked'
  | 'work_owner_not_member';

export interface GatewayDaemonRoutePolicy {
  readonly clientSecret: string;
  preflight(): Promise<boolean>;
  admitModel(model: string): Promise<boolean>;
  prepare(
    model: string,
  ): Promise<CloudAccountHeaderAuthorization | 'model-refused' | null>;
  current(): boolean;
  settled(): Promise<void>;
  onPolicyRefusal(code: HostedPolicyRefusalCode): Promise<void>;
  readonly withdrawalCutsRefusals?: true;
  onCredentialRejected(status: 401, credentialVersion?: string): Promise<void>;
}

interface CodexGatewayRouteOptionsBase {
  sessionId: string;
  upstreamUrl: string;
  trackGatewayTurn?: boolean;
  upstreamSignal?: () => AbortSignal;
  allowedPaths?: readonly string[];
  allowedQueries?: readonly string[];
  forwardHeaders?: readonly string[];
  stripCacheControl?: boolean;
  forwardCanopyHeaders?: boolean;
  extraHeaders?: Readonly<Record<string, string>>;
  unlimitedRequestBody?: boolean;
  onUpstreamResponse?: (response: {
    readonly status: number;
    readonly path: string;
    readonly headers: Headers;
  }) => void;
}

export type GatewayPreparedRequest =
  | {
      readonly kind: 'forward';
      readonly body: Buffer;
      readonly waitForQuotaRecovery?: (signal: AbortSignal) => Promise<void>;
    }
  | {
      readonly kind: 'respond';
      readonly status: number;
      readonly body: string;
    };

export type GatewayRequestPreparer = (request: {
  readonly path: string;
  readonly body: Buffer;
}) => Promise<GatewayPreparedRequest>;

export type GatewayRequestSigner = (request: {
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Buffer;
}) => Promise<Headers>;

export interface GatewayInferenceAdapter {
  readonly kind: 'ibm-bob';
  readonly userAgent: string;
}

interface CodexGatewayBaseRouteOptions extends CodexGatewayRouteOptionsBase {
  daemon?: undefined;
  resolveToken: () => Promise<CodexGatewayResolvedToken | string | null>;
  inferenceAdapter?: GatewayInferenceAdapter;
  apiKeyHeader?: boolean;
  refuseRedirects?: boolean;
  scrubPresentedKey?: never;
  hiddenInErrors?: readonly string[];
  waitForQuotaRecovery?: (signal: AbortSignal) => Promise<void>;
  prepareRequest?: GatewayRequestPreparer;
  allowsPath?: (path: string) => boolean;
  signRequest?: GatewayRequestSigner;
  beforeDispatch?: (
    dispatchTag: unknown,
  ) => Extract<GatewayPreparedRequest, { kind: 'respond' }> | null;
  inferencePolicy?: OpenCodeGatewayInferencePolicy;
  onCredentialRejected?: (
    status: 401 | 403,
    credentialVersion?: string,
  ) => Promise<void> | void;
}

interface CodexGatewayDaemonRouteOptions extends CodexGatewayRouteOptionsBase {
  daemon: GatewayDaemonRoutePolicy;
  resolveToken?: never;
  waitForQuotaRecovery?: never;
  inferencePolicy?: never;
  inferenceAdapter?: GatewayInferenceAdapter;
  scrubPresentedKey?: boolean;
  hiddenInErrors?: never;
  onCredentialRejected?: never;
  prepareRequest?: never;
  allowsPath?: never;
  signRequest?: never;
  beforeDispatch?: never;
}

type RelayChunk =
  | { readonly kind: 'bytes'; readonly bytes: Buffer }
  | { readonly kind: 'done' }
  | { readonly kind: 'withheld' };

type DaemonCommit = 'ready' | 'gone' | 'revoked' | 'stale';

interface DaemonAttemptHook {
  prepare(): Promise<CloudAccountHeaderAuthorization | 'model-refused' | null>;
  commit(lease: CloudAccountHeaderAuthorization): DaemonCommit;
  settled(): Promise<void>;
}

export interface CodexGatewayProxyServiceOptions {
  recordSessionProxyFailure?: (
    sessionId: string,
    failure: CanopyProxyError,
  ) => void;
  recordSessionStreamOutcome?: (
    sessionId: string,
    outcome: CodexGatewayStreamOutcome,
  ) => void;
  retryDelaysMs?: readonly number[];
  retryBudgetMs?: number;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hostedPolicyRefusalCode(
  body: string,
): HostedPolicyRefusalCode | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.code === 'model_policy_blocked') return 'model_policy_blocked';
  const nested = parsed.error;
  return isRecord(nested) &&
    nested.canopy_proxy === AI_CREDITS_PROXY_ERROR_MARKER &&
    nested.code === 'work_owner_not_member'
    ? 'work_owner_not_member'
    : undefined;
}

function writeModelNotAdmitted(
  response: ServerResponse,
  correlationId: string,
): void {
  response.writeHead(403, {
    'content-type': 'application/json',
    [AI_CREDITS_CORRELATION_HEADER]: correlationId,
  });
  response.end(
    JSON.stringify({
      error: 'This model is not admitted for this workflow step.',
      code: 'model_policy_blocked',
    }),
  );
}

function readRequestModel(body: Buffer): string | undefined {
  try {
    const payload: unknown = JSON.parse(body.toString('utf8'));
    return isRecord(payload) && typeof payload.model === 'string'
      ? payload.model
      : undefined;
  } catch {
    return undefined;
  }
}

function presentAsApiKey(
  lease: CloudAccountHeaderAuthorization,
): CloudAccountHeaderAuthorization {
  let presented: Headers | undefined;
  return {
    ...(lease.credentialVersion === undefined
      ? {}
      : { credentialVersion: lease.credentialVersion }),
    apply: (headers: Headers): void => {
      headers.delete('x-api-key');
      lease.apply(headers);
      presented = headers;
      moveBearerToApiKeyHeader(headers);
    },
    release: (): void => {
      lease.release();
      presented?.delete('x-api-key');
      presented = undefined;
    },
  };
}

function writeWithheldGatewayError(
  response: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
): void {
  response.writeHead(status, {
    ...headers,
    'content-type': 'application/json',
  });
  response.end(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'api_error',
        message:
          "Couldn't show the AI gateway's response. It may contain the gateway key.",
      },
    }),
  );
}

function readErrorCode(
  error: unknown,
  budget = 4,
  seen = new WeakSet<object>(),
): string | undefined {
  let current: unknown = error;
  let remaining = budget;
  while (remaining > 0) {
    if (!current || typeof current !== 'object') return undefined;
    if (seen.has(current)) return undefined;
    seen.add(current);
    remaining -= 1;
    const code: unknown = Reflect.get(current, 'code');
    if (typeof code === 'string') return code;
    const nestedErrors: unknown = Reflect.get(current, 'errors');
    if (Array.isArray(nestedErrors) && nestedErrors.length > 0) {
      const nested = readErrorCode(nestedErrors[0], remaining, seen);
      if (nested) return nested;
    }
    current = Reflect.get(current, 'cause');
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function retryAfterMs(response: Response): number {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  if (!Number.isFinite(milliseconds)) return 0;
  return Math.max(0, Math.min(CODEX_GATEWAY_MAX_RETRY_AFTER_MS, milliseconds));
}

function isConcurrencyGuard(response: Response): boolean {
  return (
    response.headers.get(AI_CREDITS_CONCURRENCY_GUARD.markerHeader) ===
    AI_CREDITS_CONCURRENCY_GUARD.markerValue
  );
}

function hasAmbiguousDelivery(response: Response): boolean {
  return (
    response.headers.get(AI_CREDITS_GATEWAY_DELIVERY.header) ===
    AI_CREDITS_GATEWAY_DELIVERY.ambiguous
  );
}

function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function writeProxyError(
  response: ServerResponse,
  status: number,
  code: ProxyFailureCode,
  message: string,
  details: {
    attempts?: number;
    elapsedMs?: number;
    correlationId?: string;
    reason?: CanopyProxyErrorReason;
  } = {},
): void {
  const correlationId = details.correlationId ?? randomUUID();
  response.writeHead(status, {
    'content-type': 'application/json',
    [AI_CREDITS_CORRELATION_HEADER]: correlationId,
  });
  response.end(
    JSON.stringify({
      error: {
        canopy_proxy: CANOPY_PROXY_MARKER,
        code,
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
        correlation_id: correlationId,
        message,
        ...(details.attempts !== undefined
          ? { attempts: details.attempts }
          : {}),
        ...(details.elapsedMs !== undefined
          ? { elapsed_ms: details.elapsedMs }
          : {}),
      },
    }),
  );
}

async function signedHeaders(
  sign: GatewayRequestSigner,
  { url, headers, body }: Parameters<GatewayRequestSigner>[0],
): Promise<Headers | Extract<GatewayPreparedRequest, { kind: 'respond' }>> {
  const unsigned = new Headers(headers);
  unsigned.delete('authorization');
  try {
    return await sign({ url, headers: unsigned, body });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The request was not signed.';
    return {
      kind: 'respond',
      status: 401,
      body: JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message },
      }),
    };
  }
}

function hasDotPathSegment(requestTarget: string): boolean {
  const rawPathname = requestTarget.split('?', 1)[0] ?? '';
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(rawPathname);
  } catch {
    return true;
  }
  return decodedPathname
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
}

interface OpenCodeGatewayInferenceFailure {
  status?: number;
  proxyFailure?: CanopyProxyError;
}

export interface CodexGatewayRouteLease {
  routeId: string;
  baseUrl: string;
  readInferenceFailure?: () => OpenCodeGatewayInferenceFailure | undefined;
}

type GatewayRequestFailure =
  | { stage: 'before-dispatch'; status?: number }
  | { stage: 'gateway-response'; status: number }
  | { stage: 'transport'; status?: never };

export interface GatewayTurnEvidence {
  dispatchedAttempts: number;
  failure?: GatewayRequestFailure;
}

interface GatewayTurnTracking {
  failures: Map<string, GatewayRequestFailure>;
  dispatchedAttempts: number;
  pending: number;
  pendingMessages: number;
  uncertain: boolean;
}

interface GatewayRequestTracking {
  dispatchedAttempts: number;
  dispatched(this: void): void;
  outcome?: GatewayRequestFailure | 'success';
}

class RouteWithdrawnError extends Error {}

function readBody(
  request: IncomingMessage,
  maxBytes: number,
  withdrawn?: AbortSignal,
): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let exceeded = false;
    const onWithdrawn = (): void => {
      exceeded = true;
      chunks.length = 0;
      reject(new RouteWithdrawnError('AI Credits route was withdrawn'));
    };
    if (withdrawn?.aborted) {
      onWithdrawn();
      return;
    }
    withdrawn?.addEventListener('abort', onWithdrawn, { once: true });
    request.once('close', () =>
      withdrawn?.removeEventListener('abort', onWithdrawn),
    );
    request.on('data', (chunk: Buffer) => {
      if (exceeded) return;
      size += chunk.length;
      if (size > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        reject(new RangeError('Gateway request exceeded the size limit'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      withdrawn?.removeEventListener('abort', onWithdrawn);
      if (!exceeded) resolve(Buffer.concat(chunks));
    });
    request.on('error', reject);
  });
}

async function writeWebResponse(
  response: ServerResponse,
  answer: Response,
): Promise<void> {
  const body = Buffer.from(await answer.arrayBuffer());
  const headers: Record<string, string> = {
    'content-type': answer.headers.get('content-type') ?? 'application/json',
  };
  const retryAfter = answer.headers.get('retry-after');
  if (retryAfter !== null) headers['retry-after'] = retryAfter;
  response.writeHead(answer.status, headers);
  response.end(body);
}

export function waitForResponseDrain(response: ServerResponse): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      response.off('error', onError);
      resolve();
    };
    const onError = (error: Error): void => {
      response.off('drain', onDrain);
      reject(error);
    };
    response.once('drain', onDrain);
    response.once('error', onError);
  });
}

export class CodexGatewayProxyService {
  private server: Server | null = null;
  private port: number | null = null;
  private readonly routes = new Map<string, CodexGatewayRoute>();
  private readonly gatewayTurns = new Map<string, GatewayTurnTracking>();
  private readonly activeGatewayRequests = new Map<string, number>();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private startPromise: Promise<void> | null = null;
  private lifecycle = 0;
  private readonly retryDelaysMs: readonly number[];
  private readonly retryBudgetMs: number;
  private readonly now: () => number;
  private preRouteDiagnosticCount = 0;
  private preRouteDiagnosticWindowStart = 0;

  constructor(private readonly options: CodexGatewayProxyServiceOptions = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? CODEX_GATEWAY_RETRY_DELAYS_MS;
    this.retryBudgetMs = options.retryBudgetMs ?? CODEX_GATEWAY_RETRY_BUDGET_MS;
    this.now = options.now ?? Date.now;
  }

  async registerRoute(
    options: CodexGatewayBaseRouteOptions | CodexGatewayDaemonRouteOptions,
  ): Promise<CodexGatewayRouteLease> {
    const inferencePolicy = snapshotInferencePolicy(options.inferencePolicy);
    const route: CodexGatewayRoute = {
      ...options,
      ...(options.trackGatewayTurn ? { trackGatewayTurn: true } : {}),
      expiryHolds: 0,
      ...(options.waitForQuotaRecovery
        ? { quotaWaitController: new AbortController() }
        : {}),
      forwardCanopyHeaders: options.forwardCanopyHeaders ?? true,
      extraHeaders: options.extraHeaders ?? {},
      allowedPaths: [...(options.allowedPaths ?? ['/'])],
      allowedQueries: [...(options.allowedQueries ?? [])],
      forwardHeaders: [...(options.forwardHeaders ?? [])],
      stripCacheControl: options.stripCacheControl ?? false,
      unlimitedRequestBody: options.unlimitedRequestBody ?? false,
      inferencePolicy,
      ...(inferencePolicy ? { submittedBodies: new Set<string>() } : {}),
    };
    const lifecycle = this.lifecycle;
    await this.ensureStarted();
    if (lifecycle !== this.lifecycle)
      throw new Error('AI Credits proxy shut down while registering a route');
    const routeId = randomBytes(24).toString('hex');
    this.invalidateGatewayTurn(route.sessionId);
    this.routes.set(routeId, route);
    if (route.sessionId.startsWith('ephemeral:')) {
      const timer = setTimeout(
        () => this.removeRoute(routeId),
        EPHEMERAL_ROUTE_TTL_MS,
      );
      timer.unref?.();
      this.expiryTimers.set(routeId, timer);
    }
    return {
      routeId,
      ...(inferencePolicy
        ? {
            readInferenceFailure: ():
              | OpenCodeGatewayInferenceFailure
              | undefined => {
              const failure = route.inferenceFailure;
              return failure
                ? {
                    ...failure,
                    ...(failure.proxyFailure
                      ? { proxyFailure: { ...failure.proxyFailure } }
                      : {}),
                  }
                : undefined;
            },
          }
        : {}),
      baseUrl: `http://127.0.0.1:${String(this.port)}/codex-gateway/${routeId}`,
    };
  }

  retainRoutesForSession(sessionId: string): () => void {
    const releases = Array.from(this.routes.entries())
      .filter(([, route]) => route.sessionId === sessionId)
      .map(([routeId]) => this.retainRoute(routeId));
    return (): void => {
      for (const release of releases) release();
    };
  }

  private retainRoute(routeId: string): () => void {
    const route = this.routes.get(routeId);
    if (!route) return (): void => undefined;
    route.expiryHolds += 1;
    const expiry = this.expiryTimers.get(routeId);
    if (expiry) clearTimeout(expiry);
    this.expiryTimers.delete(routeId);
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      route.expiryHolds -= 1;
      if (
        route.expiryHolds === 0 &&
        this.routes.get(routeId) === route &&
        route.sessionId.startsWith('ephemeral:')
      ) {
        const expiry = setTimeout(
          () => this.removeRoute(routeId),
          EPHEMERAL_ROUTE_TTL_MS,
        );
        expiry.unref?.();
        this.expiryTimers.set(routeId, expiry);
      }
    };
  }

  unregisterRoutesForSession(sessionId: string): void {
    this.gatewayTurns.delete(sessionId);
    for (const [routeId, route] of Array.from(this.routes.entries())) {
      if (route.sessionId === sessionId) {
        this.removeRoute(routeId);
      }
    }
  }

  unregisterRoute(routeId: string): void {
    this.removeRoute(routeId);
  }

  startGatewayTurnEvidence(sessionId: string): void {
    const prior = this.gatewayTurns.get(sessionId);
    this.gatewayTurns.delete(sessionId);
    let hasTrackedRoute = false;
    for (const route of this.routes.values()) {
      if (route.sessionId !== sessionId) continue;
      if (!route.trackGatewayTurn) return;
      hasTrackedRoute = true;
    }
    if (!hasTrackedRoute) return;
    this.gatewayTurns.set(sessionId, {
      dispatchedAttempts: 0,
      failures: new Map(),
      pending: 0,
      pendingMessages: 0,
      uncertain:
        prior !== undefined || this.activeGatewayRequests.has(sessionId),
    });
  }

  takeGatewayTurnEvidence(sessionId: string): GatewayTurnEvidence | undefined {
    const turn = this.gatewayTurns.get(sessionId);
    this.gatewayTurns.delete(sessionId);
    if (!turn || turn.uncertain || turn.pending > 0 || turn.failures.size > 1)
      return undefined;
    const failure = turn.failures.values().next().value;
    return {
      dispatchedAttempts: turn.dispatchedAttempts,
      ...(failure ? { failure } : {}),
    };
  }

  private invalidateGatewayTurn(sessionId: string): void {
    const turn = this.gatewayTurns.get(sessionId);
    if (turn) turn.uncertain = true;
  }

  async shutdown(
    options: { readonly closeActiveConnections?: boolean } = {},
  ): Promise<void> {
    this.lifecycle += 1;
    const starting = this.startPromise;
    for (const route of Array.from(this.routes.values()))
      route.quotaWaitController?.abort();
    this.routes.clear();
    this.gatewayTurns.clear();
    for (const timer of Array.from(this.expiryTimers.values())) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    const server = this.server;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    await starting?.catch(() => undefined);
    if (!server) return;
    const closing = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    );
    if (options.closeActiveConnections) server.closeAllConnections();
    await closing;
  }

  private removeRoute(routeId: string): void {
    const route = this.routes.get(routeId);
    if (route) this.invalidateGatewayTurn(route.sessionId);
    route?.quotaWaitController?.abort();
    this.routes.delete(routeId);
    const timer = this.expiryTimers.get(routeId);
    if (timer) clearTimeout(timer);
    this.expiryTimers.delete(routeId);
  }

  private recordStreamOutcome(
    routeId: string,
    route: CodexGatewayRoute,
    request: IncomingMessage,
    relay: {
      completed: boolean;
      clientGone: boolean;
      requestStartedAt: number;
      relayStartedAt: number | undefined;
      lastUpstreamBytesAt: number;
      bytesRelayed: number;
      relayStatus: number | undefined;
      relayCorrelationId: string | undefined;
    },
  ): void {
    try {
      const at = this.now();
      const elapsedMs = at - relay.requestStartedAt;
      const idleMs = at - relay.lastUpstreamBytesAt;
      const correlation =
        relay.relayCorrelationId !== undefined
          ? { correlationId: relay.relayCorrelationId }
          : {};
      const phase: CodexGatewayStreamPhase =
        relay.relayStartedAt === undefined ? 'before_headers' : 'streaming';
      const outcome: CodexGatewayStreamOutcome = relay.completed
        ? { kind: 'completed', at, elapsedMs, idleMs, ...correlation }
        : {
            kind: relay.clientGone ? 'client_disconnected' : 'upstream_failed',
            phase,
            at,
            elapsedMs,
            idleMs,
            ...correlation,
          };
      this.options.recordSessionStreamOutcome?.(route.sessionId, outcome);
      if (relay.completed || !relay.clientGone) return;
      this.emitDiagnostic(routeId, route, {
        kind: 'codex_gateway_client_disconnected',
        elapsedMs,
        codexGatewayDisconnectPhase: phase,
        codexGatewayIdleMs: idleMs,
        codexGatewayBytesRelayed: relay.bytesRelayed,
        codexGatewayDownstreamProxied: isForwardProxiedRequest(request),
        ...(relay.relayStartedAt !== undefined
          ? { codexGatewayStreamMs: at - relay.relayStartedAt }
          : {}),
        ...(relay.relayStatus !== undefined
          ? { codexGatewayUpstreamStatus: relay.relayStatus }
          : {}),
        ...(relay.relayCorrelationId !== undefined
          ? { codexGatewayCorrelationId: relay.relayCorrelationId }
          : {}),
      });
    } catch {}
  }

  private emitDiagnostic(
    routeId: string,
    route: CodexGatewayRoute,
    record: Omit<
      CodexGatewayProxyDiagnosticRecord,
      | 'version'
      | 'timestamp'
      | 'sessionKey'
      | 'projectId'
      | 'worktreeId'
      | 'chatId'
      | 'providerType'
      | 'codexGatewayRouteRef'
    >,
  ): void {
    try {
      diagnosticSink?.({
        version: 1,
        timestamp: new Date().toISOString(),
        ...deriveProxyDiagnosticIdentity(
          route.sessionId,
          route.inferencePolicy?.providerType,
        ),
        codexGatewayRouteRef: createHash('sha256')
          .update(routeId)
          .digest('hex')
          .slice(0, 8),
        ...record,
      });
    } catch {}
  }

  private emitPreRouteDiagnostic(record: {
    codexGatewayFailureCode: ProxyFailureCode;
    codexGatewayCorrelationId: string;
  }): void {
    const now = this.now();
    if (
      now - this.preRouteDiagnosticWindowStart >=
      PRE_ROUTE_DIAGNOSTIC_WINDOW_MS
    ) {
      this.preRouteDiagnosticWindowStart = now;
      this.preRouteDiagnosticCount = 0;
    }
    if (this.preRouteDiagnosticCount >= MAX_PRE_ROUTE_DIAGNOSTICS) return;
    this.preRouteDiagnosticCount += 1;
    try {
      diagnosticSink?.({
        version: 1,
        timestamp: new Date().toISOString(),
        ...deriveProxyDiagnosticIdentity(''),
        kind: 'codex_gateway_proxy_failed',
        codexGatewayAttemptCount: 0,
        ...record,
      });
    } catch {}
  }

  private async fetchUpstreamWithRetry(options: {
    upstreamUrl: URL;
    headers: Headers;
    body: Buffer<ArrayBuffer>;
    signal: AbortSignal;
    clientGone: () => boolean;
    budgetExpired: () => boolean;
    onResponse?: (response: Response) => void;
    onDispatch?: () => void;
    inferenceRouteActive?: () => boolean;
    refuseRedirects?: boolean;
    signRequest?: GatewayRequestSigner;
    daemon?: DaemonAttemptHook;
    beforeDispatch?: () => Extract<
      GatewayPreparedRequest,
      { kind: 'respond' }
    > | null;
    routeActive?: () => boolean;
  }): Promise<UpstreamAttemptOutcome> {
    const startedAt = this.now();
    const maxAttempts = this.retryDelaysMs.length + 1;
    let lastRetryReason: string | undefined;
    let lastRetryStatus: number | undefined;
    let lastErrorCode: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options.inferenceRouteActive && !options.inferenceRouteActive())
        return { kind: 'route-revoked' };
      if (
        attempt > 1 &&
        (this.now() - startedAt >= this.retryBudgetMs ||
          options.budgetExpired())
      ) {
        return {
          kind: 'exhausted',
          failure: {
            code: 'upstream_unavailable',
            retryReason: lastRetryReason ?? 'retry_budget_expired',
            ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
          },
          attempts: attempt - 1,
          elapsedMs: this.now() - startedAt,
        };
      }
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: options.headers,
          body: options.body,
          signal: options.signal,
          redirect:
            options.inferenceRouteActive ||
            options.daemon ||
            options.refuseRedirects
              ? 'error'
              : 'follow',
        };
        if (options.daemon) {
          const lease = await options.daemon.prepare();
          if (lease === 'model-refused')
            return { kind: 'model-refused', attempts: attempt - 1 };
          if (lease === null) return { kind: 'route-revoked' };
          if (
            attempt > 1 &&
            (this.now() - startedAt >= this.retryBudgetMs ||
              options.budgetExpired())
          ) {
            lease.release();
            return {
              kind: 'exhausted',
              failure: {
                code: 'upstream_unavailable',
                retryReason: lastRetryReason ?? 'retry_budget_expired',
                ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
              },
              attempts: attempt - 1,
              elapsedMs: this.now() - startedAt,
            };
          }
          const committed = options.daemon.commit(lease);
          if (committed === 'gone')
            return {
              kind: 'client-gone',
              attempts: attempt - 1,
              elapsedMs: this.now() - startedAt,
            };
          if (committed === 'revoked') {
            await options.daemon.settled();
            return { kind: 'route-revoked' };
          }
          if (committed === 'stale') {
            lastRetryReason = 'stale_lease';
            const elapsedMs = this.now() - startedAt;
            const delayMs = this.retryDelaysMs[attempt - 1] ?? 0;
            if (
              attempt < maxAttempts &&
              elapsedMs + delayMs < this.retryBudgetMs &&
              !options.budgetExpired()
            ) {
              await abortableSleep(delayMs, options.signal);
              continue;
            }
            return {
              kind: 'exhausted',
              failure: {
                code: 'upstream_unavailable',
                retryReason: lastRetryReason,
                ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
              },
              attempts: attempt,
              elapsedMs,
            };
          }
        }
        if (options.signal.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new DOMException('The operation was aborted.', 'AbortError');
        }
        if (options.routeActive && !options.routeActive())
          return { kind: 'route-revoked' };
        if (options.signRequest) {
          const signed = await signedHeaders(options.signRequest, {
            url: options.upstreamUrl,
            headers: options.headers,
            body: options.body,
          });
          if ('kind' in signed)
            return { kind: 'dispatch-refused', response: signed };
          init.headers = signed;
          options.signal.throwIfAborted();
        }
        const refusal = options.beforeDispatch?.();
        if (refusal) {
          return { kind: 'dispatch-refused', response: refusal };
        }
        options.onDispatch?.();
        const upstream = await fetch(options.upstreamUrl, init);
        try {
          options.onResponse?.(upstream);
        } catch {}
        const elapsedMs = this.now() - startedAt;
        const retryable =
          RETRYABLE_HTTP_STATUSES.has(upstream.status) &&
          !isConcurrencyGuard(upstream) &&
          !hasAmbiguousDelivery(upstream) &&
          (!options.inferenceRouteActive ||
            upstream.headers.get(AI_CREDITS_GATEWAY_DELIVERY.header) ===
              AI_CREDITS_GATEWAY_DELIVERY.notSent);
        if (
          !retryable ||
          attempt === maxAttempts ||
          elapsedMs >= this.retryBudgetMs
        ) {
          return {
            kind: 'response',
            response: upstream,
            attempts: attempt,
            elapsedMs,
            ...(lastRetryReason ? { retryReason: lastRetryReason } : {}),
            ...(lastRetryStatus !== undefined
              ? { retryStatus: lastRetryStatus }
              : {}),
            ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
          };
        }

        lastRetryReason = `http_${String(upstream.status)}`;
        lastRetryStatus = upstream.status;
        const scheduledDelay = this.retryDelaysMs[attempt - 1] ?? 0;
        const delayMs = Math.max(scheduledDelay, retryAfterMs(upstream));
        if (elapsedMs + delayMs >= this.retryBudgetMs) {
          return {
            kind: 'response',
            response: upstream,
            attempts: attempt,
            elapsedMs,
            retryReason: lastRetryReason,
            retryStatus: lastRetryStatus,
          };
        }
        await upstream.body?.cancel().catch(() => {});
        await abortableSleep(delayMs, options.signal);
      } catch (error) {
        const elapsedMs = this.now() - startedAt;
        if (options.clientGone()) {
          return { kind: 'client-gone', attempts: attempt, elapsedMs };
        }
        const errorCode = readErrorCode(error);
        const retryable =
          !isAbortError(error) &&
          errorCode !== undefined &&
          RETRYABLE_CONNECTION_CODES.has(errorCode);
        if (
          retryable &&
          attempt < maxAttempts &&
          elapsedMs < this.retryBudgetMs &&
          !options.budgetExpired()
        ) {
          lastRetryReason = 'connection_error';
          lastErrorCode = errorCode;
          const delayMs = this.retryDelaysMs[attempt - 1] ?? 0;
          if (elapsedMs + delayMs < this.retryBudgetMs) {
            try {
              await abortableSleep(delayMs, options.signal);
              continue;
            } catch {
              if (options.clientGone()) {
                return {
                  kind: 'client-gone',
                  attempts: attempt,
                  elapsedMs: this.now() - startedAt,
                };
              }
            }
          }
        }
        const diagnosticErrorCode =
          errorCode && RETRYABLE_CONNECTION_CODES.has(errorCode)
            ? errorCode
            : lastErrorCode;
        return {
          kind: 'exhausted',
          failure: {
            code: 'upstream_unavailable',
            retryReason: lastRetryReason ?? 'connection_error',
            ...(diagnosticErrorCode ? { errorCode: diagnosticErrorCode } : {}),
          },
          attempts: attempt,
          elapsedMs,
        };
      }
    }

    return {
      kind: 'exhausted',
      failure: {
        code: 'upstream_unavailable',
        retryReason: lastRetryReason ?? 'connection_error',
        ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
      },
      attempts: maxAttempts,
      elapsedMs: this.now() - startedAt,
    };
  }

  private async ensureStarted(): Promise<void> {
    if (this.server && this.port !== null) return;
    if (this.startPromise) return this.startPromise;
    const lifecycle = this.lifecycle;
    this.startPromise = new Promise<void>((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.handleRequest(request, response).catch(() => {
          if (!response.headersSent) {
            const correlationId = randomUUID();
            this.emitPreRouteDiagnostic({
              codexGatewayFailureCode: 'proxy_internal_error',
              codexGatewayCorrelationId: correlationId,
            });
            writeProxyError(
              response,
              502,
              'proxy_internal_error',
              'AI Credits proxy encountered an internal error.',
              { correlationId },
            );
            return;
          }
          response.destroy();
        });
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('AI Credits proxy did not bind a loopback port'));
          return;
        }
        if (lifecycle !== this.lifecycle) {
          server.close(() =>
            reject(new Error('AI Credits proxy shut down while binding')),
          );
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve();
      });
    }).finally(() => {
      if (lifecycle === this.lifecycle) this.startPromise = null;
    });
    return this.startPromise;
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method !== 'POST') {
      const correlationId = randomUUID();
      this.emitPreRouteDiagnostic({
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        405,
        'invalid_request',
        'AI Credits proxy only accepts POST requests.',
        { correlationId },
      );
      return;
    }
    const host = request.headers.host;
    if (
      !host ||
      (host !== `127.0.0.1:${String(this.port)}` &&
        host !== `localhost:${String(this.port)}`)
    ) {
      const correlationId = randomUUID();
      this.emitPreRouteDiagnostic({
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        400,
        'invalid_request',
        'AI Credits proxy received an invalid host.',
        { correlationId },
      );
      return;
    }
    const contentType = request.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      const correlationId = randomUUID();
      this.emitPreRouteDiagnostic({
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        415,
        'invalid_request',
        'AI Credits proxy requires a JSON request.',
        { correlationId },
      );
      return;
    }
    const requestTarget = request.url ?? '/';
    if (hasDotPathSegment(requestTarget)) {
      const correlationId = randomUUID();
      this.emitPreRouteDiagnostic({
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        400,
        'invalid_request',
        'AI Credits proxy received an invalid path.',
        { correlationId },
      );
      return;
    }
    const requestUrl = new URL(requestTarget, `http://${host}`);
    const match = requestUrl.pathname.match(
      /^\/codex-gateway\/([a-f0-9]{48})(\/.*)?$/,
    );
    const routeId = match?.[1];
    const route = routeId ? this.routes.get(routeId) : undefined;
    if (!route || !routeId) {
      const correlationId = randomUUID();
      this.emitPreRouteDiagnostic({
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        404,
        'invalid_request',
        CODEX_PROXY_ROUTE_UNAVAILABLE_MESSAGE,
        { correlationId },
      );
      return;
    }
    const apiPath = match?.[2] ?? '/';
    if (!route.trackGatewayTurn) {
      return this.relayRouteRequest(
        request,
        response,
        routeId,
        route,
        requestUrl,
        apiPath,
      );
    }
    const turn = this.gatewayTurns.get(route.sessionId);
    this.activeGatewayRequests.set(
      route.sessionId,
      (this.activeGatewayRequests.get(route.sessionId) ?? 0) + 1,
    );
    const finishRequest = (): void => {
      const remaining =
        (this.activeGatewayRequests.get(route.sessionId) ?? 1) - 1;
      if (remaining > 0)
        this.activeGatewayRequests.set(route.sessionId, remaining);
      else this.activeGatewayRequests.delete(route.sessionId);
    };
    if (!turn) {
      try {
        return await this.relayRouteRequest(
          request,
          response,
          routeId,
          route,
          requestUrl,
          apiPath,
        );
      } finally {
        finishRequest();
      }
    }
    const messages = apiPath === '/v1/messages';
    turn.pending += 1;
    if (messages) {
      if (turn.pendingMessages > 0) turn.uncertain = true;
      turn.pendingMessages += 1;
    }
    const tracking: GatewayRequestTracking = {
      dispatchedAttempts: 0,
      dispatched() {
        turn.dispatchedAttempts += 1;
        tracking.dispatchedAttempts += 1;
      },
    };
    try {
      await this.relayRouteRequest(
        request,
        response,
        routeId,
        route,
        requestUrl,
        apiPath,
        tracking,
      );
    } catch (error) {
      if (tracking.dispatchedAttempts > 0)
        tracking.outcome = { stage: 'transport' };
      throw error;
    } finally {
      finishRequest();
      turn.pending -= 1;
      if (messages) {
        turn.pendingMessages -= 1;
        const outcome =
          response.writableEnded || tracking.outcome !== 'success'
            ? tracking.outcome
            : undefined;
        if (outcome === 'success') turn.failures.delete(routeId);
        else if (outcome) turn.failures.set(routeId, outcome);
        else if (tracking.dispatchedAttempts > 0)
          turn.failures.set(routeId, { stage: 'transport' });
        else turn.uncertain = true;
      }
    }
  }

  private async relayRouteRequest(
    request: IncomingMessage,
    response: ServerResponse,
    routeId: string,
    route: CodexGatewayRoute,
    requestUrl: URL,
    apiPath: string,
    tracking?: GatewayRequestTracking,
  ): Promise<void> {
    const contentType = request.headers['content-type'] ?? '';
    const daemon = route.daemon;
    if (daemon) {
      const supplied =
        request.headers[LOOPBACK_BROKER_SECRET_HEADER] ??
        request.headers.authorization?.replace(/^Bearer /, '');
      const expected = Buffer.from(daemon.clientSecret);
      if (
        typeof supplied !== 'string' ||
        Buffer.byteLength(supplied) !== expected.length ||
        !timingSafeEqual(Buffer.from(supplied), expected)
      ) {
        writeProxyError(
          response,
          401,
          'credentials_unavailable',
          'AI Credits proxy requires route authentication.',
          { correlationId: randomUUID() },
        );
        return;
      }
    }
    const requestQuery = requestUrl.search.slice(1);
    if (
      (requestQuery.length > 0 &&
        !route.allowedQueries.includes(requestQuery)) ||
      !(
        route.allowedPaths.includes(apiPath) ||
        route.allowsPath?.(apiPath) === true
      )
    ) {
      const correlationId = randomUUID();
      this.emitDiagnostic(routeId, route, {
        kind: 'codex_gateway_proxy_failed',
        codexGatewayAttemptCount: 0,
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        404,
        'invalid_request',
        'AI Credits proxy route does not permit this API path.',
        { correlationId },
      );
      return;
    }
    const upstreamSignal = route.upstreamSignal?.();
    const refuseInferenceRequest = (
      status: number,
      message: string,
      reason: string,
    ): void => {
      if (route.inferencePolicy) route.inferenceFailure ??= { status };
      const correlationId = randomUUID();
      this.emitDiagnostic(routeId, route, {
        kind: 'codex_gateway_proxy_failed',
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayCorrelationId: correlationId,
        codexGatewayRetryReason: reason,
      });
      writeProxyError(response, status, 'invalid_request', message, {
        correlationId,
      });
    };
    const inferenceRouteActive = route.inferencePolicy
      ? (): boolean => this.routes.get(routeId) === route
      : undefined;
    const rejectRevokedInferenceRoute = (): boolean => {
      if (!inferenceRouteActive) return false;
      if (inferenceRouteActive() && !request.aborted && !response.destroyed)
        return false;
      this.removeRoute(routeId);
      if (!response.destroyed)
        refuseInferenceRequest(
          404,
          'AI Credits proxy route is no longer available.',
          'opencode_route_revoked',
        );
      return true;
    };
    const resolveLegacyToken = route.daemon ? undefined : route.resolveToken;
    let legacyAuthorization: CloudAccountHeaderAuthorization | undefined;
    let credentialsAvailable: boolean;
    if (daemon) {
      credentialsAvailable = await daemon.preflight();
    } else {
      let resolved: Awaited<
        ReturnType<typeof resolveCloudAccountGatewayAuthorization>
      >;
      try {
        resolved = resolveLegacyToken
          ? await resolveCloudAccountGatewayAuthorization(resolveLegacyToken)
          : null;
      } catch (error) {
        if (tracking) tracking.outcome = { stage: 'before-dispatch' };
        if (!inferenceRouteActive) throw error;
        resolved = null;
      }
      if (rejectRevokedInferenceRoute()) return;
      legacyAuthorization = resolved?.authorization;
      credentialsAvailable = legacyAuthorization !== undefined;
    }
    if (!credentialsAvailable || upstreamSignal?.aborted) {
      if (tracking)
        tracking.outcome = { stage: 'before-dispatch', status: 401 };
      if (inferenceRouteActive) {
        route.inferenceFailure ??= { status: 401 };
        this.removeRoute(routeId);
      }
      const correlationId = randomUUID();
      this.emitDiagnostic(routeId, route, {
        kind: 'codex_gateway_proxy_failed',
        codexGatewayAttemptCount: 0,
        codexGatewayFailureCode: 'credentials_unavailable',
        codexGatewayCorrelationId: correlationId,
      });
      writeProxyError(
        response,
        401,
        'credentials_unavailable',
        'The model credentials are unavailable.',
        { correlationId },
      );
      return;
    }
    if (daemon && (request.destroyed || response.destroyed)) return;
    let credentialVersion = legacyAuthorization?.credentialVersion;
    let dispatchTag = legacyAuthorization?.dispatchTag;
    let body: Buffer<ArrayBuffer>;
    try {
      body = await readBody(
        request,
        route.unlimitedRequestBody ? Infinity : MAX_REQUEST_BYTES,
        daemon ? upstreamSignal : undefined,
      );
    } catch (error) {
      if (error instanceof RouteWithdrawnError) {
        refuseInferenceRequest(
          404,
          'AI Credits proxy route is no longer available.',
          'opencode_route_revoked',
        );
        return;
      }
      if (error instanceof RangeError) {
        const correlationId = randomUUID();
        this.emitDiagnostic(routeId, route, {
          kind: 'codex_gateway_proxy_failed',
          codexGatewayAttemptCount: 0,
          codexGatewayFailureCode: 'invalid_request',
          codexGatewayRetryReason: GATEWAY_REQUEST_TOO_LARGE_REASON,
          codexGatewayCorrelationId: correlationId,
        });
        if (route.inferencePolicy)
          route.inferenceFailure ??= {
            status: REQUEST_TOO_LARGE_STATUS,
            proxyFailure: {
              code: 'invalid_request',
              reason: GATEWAY_REQUEST_TOO_LARGE_REASON,
              message: GATEWAY_REQUEST_TOO_LARGE_MESSAGE,
              correlationId,
            },
          };
        writeProxyError(
          response,
          REQUEST_TOO_LARGE_STATUS,
          'invalid_request',
          GATEWAY_REQUEST_TOO_LARGE_MESSAGE,
          { correlationId, reason: GATEWAY_REQUEST_TOO_LARGE_REASON },
        );
        return;
      }
      throw error;
    }
    if (rejectRevokedInferenceRoute()) return;
    const refuseModel = (attempts: number): void => {
      const correlationId = randomUUID();
      this.emitDiagnostic(routeId, route, {
        kind: 'codex_gateway_proxy_failed',
        codexGatewayAttemptCount: attempts,
        codexGatewayFailureCode: 'invalid_request',
        codexGatewayRetryReason: 'model_not_admitted',
        codexGatewayCorrelationId: correlationId,
      });
      writeModelNotAdmitted(response, correlationId);
    };
    let admittedModel: string | undefined;
    if (daemon) {
      const model = readRequestModel(body);
      let admitted = false;
      if (model !== undefined) {
        try {
          admitted = await daemon.admitModel(model);
        } catch {
          admitted = false;
        }
      }
      if (response.destroyed) return;
      if (!admitted || model === undefined) {
        refuseModel(0);
        return;
      }
      admittedModel = model;
    }
    if (route.inferencePolicy) {
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        payload = undefined;
      }
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        Reflect.get(payload, 'model') !== route.inferencePolicy.modelId
      ) {
        refuseInferenceRequest(
          400,
          'AI Credits request does not match the selected model.',
          'opencode_model_mismatch',
        );
        return;
      }
      if (route.inferencePolicy.toolSchemaProfile === 'flat') {
        try {
          flattenOpenCodeInferenceTools(payload);
          body = Buffer.from(JSON.stringify(payload), 'utf8');
        } catch {
          refuseInferenceRequest(
            400,
            'OpenCode tool definitions are unavailable for this model.',
            'opencode_tool_schema_invalid',
          );
          return;
        }
      }
    }
    if (route.stripCacheControl) {
      try {
        const parsed: unknown = JSON.parse(body.toString('utf8'));
        const strip = (value: unknown): void => {
          if (Array.isArray(value)) {
            value.forEach(strip);
            return;
          }
          if (typeof value !== 'object' || value === null) return;
          Reflect.deleteProperty(value, 'cache_control');
          Object.values(value).forEach(strip);
        };
        strip(parsed);
        body = Buffer.from(JSON.stringify(parsed), 'utf8');
      } catch {}
    }
    const preparableBody = body;
    let requestQuotaWait: ((signal: AbortSignal) => Promise<void>) | undefined;
    const respondPrepared = (
      prepared: Extract<GatewayPreparedRequest, { kind: 'respond' }>,
    ): void => {
      if (tracking)
        tracking.outcome = {
          stage: 'before-dispatch',
          status: prepared.status,
        };
      response.writeHead(prepared.status, {
        'content-type': 'application/json',
      });
      response.end(prepared.body);
    };
    if (route.prepareRequest) {
      const prepared = await route.prepareRequest({
        path: apiPath,
        body: preparableBody,
      });
      if (response.destroyed) return;
      if (prepared.kind === 'respond') {
        respondPrepared(prepared);
        return;
      }
      body = Buffer.from(prepared.body);
      requestQuotaWait = prepared.waitForQuotaRecovery;
    }
    if (route.submittedBodies) {
      const digest = createHash('sha256').update(body).digest('hex');
      if (
        route.submittedBodies.has(digest) ||
        route.submittedBodies.size >= MAX_INFERENCE_REQUESTS_PER_LEASE
      ) {
        this.removeRoute(routeId);
        refuseInferenceRequest(
          404,
          'OpenCode stopped this request. Send a new message to continue.',
          route.submittedBodies.has(digest)
            ? 'opencode_request_replay'
            : 'opencode_lease_request_limit',
        );
        return;
      }
      route.submittedBodies.add(digest);
    }
    let upstreamApiPath = apiPath;
    let adapted: Extract<BobPreparedRequest, { kind: 'forward' }> | undefined;
    if (route.inferenceAdapter) {
      const client = bobClientRequestForPath(apiPath);
      if (!client) {
        refuseInferenceRequest(
          404,
          'AI Credits proxy route does not permit this API path.',
          'adapter_path',
        );
        return;
      }
      const prepared = prepareBobRequest(client.api, body, {
        countTokens: client.countTokens,
      });
      if (prepared.kind === 'respond') {
        if (tracking)
          tracking.outcome = {
            stage: 'before-dispatch',
            status: prepared.response.status,
          };
        if (route.inferencePolicy)
          route.inferenceFailure ??= { status: prepared.response.status };
        await writeWebResponse(response, prepared.response);
        return;
      }
      adapted = prepared;
      body = Buffer.from(prepared.body);
      upstreamApiPath = bobUpstreamPathForClientPath(apiPath);
    }
    const headers = new Headers();
    legacyAuthorization?.apply(headers);
    headers.set('content-type', contentType);
    const adapter = route.inferenceAdapter;
    let presentedApiKey: string | null = null;
    const applyAdapterHeaders = (): void => {
      if (route.apiKeyHeader) moveBearerToApiKeyHeader(headers);
      if (!adapter) return;
      moveBearerToApiKeyHeader(headers);
      presentedApiKey = headers.get('x-api-key') ?? presentedApiKey;
      headers.set('content-type', 'application/json');
      headers.set('accept', 'application/json, text/event-stream');
      headers.set('user-agent', adapter.userAgent);
    };
    applyAdapterHeaders();
    for (const [name, value] of adapter
      ? []
      : Object.entries(request.headers)) {
      const normalizedName = name.toLowerCase();
      if (normalizedName === LOOPBACK_BROKER_SECRET_HEADER) continue;
      if (
        route.inferencePolicy &&
        (normalizedName.startsWith('x-canopy-') ||
          normalizedName === 'authorization' ||
          normalizedName === 'x-api-key')
      )
        continue;
      if (
        typeof value === 'string' &&
        ((route.forwardCanopyHeaders &&
          normalizedName.startsWith('x-canopy-')) ||
          route.forwardHeaders.includes(normalizedName) ||
          normalizedName === CODEX_RESPONSES_LITE_HEADER)
      ) {
        headers.set(name, value);
      }
    }
    for (const [name, value] of adapter
      ? []
      : Object.entries({
          ...route.extraHeaders,
          ...(route.inferencePolicy?.headers ?? {}),
        })) {
      headers.set(name, value);
    }
    const abortController = new AbortController();
    let completed = false;
    let clientGone = false;
    let budgetExpired = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const requestStartedAt = this.now();
    let relayStartedAt: number | undefined;
    let lastUpstreamBytesAt = requestStartedAt;
    let bytesRelayed = 0;
    let relayStatus: number | undefined;
    let relayCorrelationId: string | undefined;
    const abortUpstream = (): void => {
      if (!completed) {
        clientGone = true;
        abortController.abort();
      }
    };
    const abortOnPrematureClose = (): void => {
      if (!response.writableEnded) {
        abortUpstream();
      }
    };
    const abortWithdrawn = (): void => {
      if (!completed) abortController.abort();
    };
    request.once('aborted', abortUpstream);
    request.once('error', abortUpstream);
    response.once('close', abortOnPrematureClose);
    upstreamSignal?.addEventListener('abort', abortWithdrawn, { once: true });
    if (upstreamSignal?.aborted) abortController.abort();
    let attemptLease: CloudAccountHeaderAuthorization | undefined;
    const daemonAttempt: DaemonAttemptHook | undefined =
      daemon && admittedModel !== undefined
        ? {
            prepare: () => daemon.prepare(admittedModel),
            commit: (leased): DaemonCommit => {
              attemptLease?.release();
              const lease = adapter ? presentAsApiKey(leased) : leased;
              attemptLease = lease;
              if (response.destroyed || clientGone) return 'gone';
              if (
                abortController.signal.aborted ||
                this.routes.get(routeId) !== route ||
                !daemon.current()
              )
                return 'revoked';
              try {
                lease.apply(headers);
              } catch {
                return 'stale';
              }
              presentedApiKey = adapter
                ? headers.get('x-api-key')
                : (headers.get('authorization')?.replace(/^Bearer\s+/i, '') ??
                  null);
              credentialVersion = lease.credentialVersion;
              return 'ready';
            },
            settled: () => daemon.settled(),
          }
        : undefined;
    const startRetryBudgetTimer = (): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        if (!completed) budgetExpired = true;
      }, this.retryBudgetMs);
      timer.unref?.();
      return timer;
    };
    let retryBudgetTimer = startRetryBudgetTimer();
    let releaseQuotaRoute: (() => void) | undefined;
    try {
      const upstreamUrl = new URL(route.upstreamUrl);
      if (upstreamApiPath !== '/') {
        upstreamUrl.pathname = `${upstreamUrl.pathname.replace(/\/+$/, '')}${upstreamApiPath}`;
      }
      if (adapted || requestUrl.search !== '')
        upstreamUrl.search = adapted ? '' : requestUrl.search;
      let outcome: UpstreamAttemptOutcome;
      for (;;) {
        const candidate = await this.fetchUpstreamWithRetry({
          upstreamUrl,
          headers,
          body,
          signal: abortController.signal,
          clientGone: () => clientGone,
          budgetExpired: () => budgetExpired,
          onDispatch: tracking?.dispatched,
          inferenceRouteActive,
          ...(route.refuseRedirects ? { refuseRedirects: true } : {}),
          ...(route.signRequest ? { signRequest: route.signRequest } : {}),
          ...(daemonAttempt ? { daemon: daemonAttempt } : {}),
          ...(route.beforeDispatch
            ? {
                routeActive: (): boolean => this.routes.get(routeId) === route,
                beforeDispatch: (): Extract<
                  GatewayPreparedRequest,
                  { kind: 'respond' }
                > | null => route.beforeDispatch?.(dispatchTag) ?? null,
              }
            : {}),
          onResponse: (attempt) =>
            route.onUpstreamResponse?.({
              status: attempt.status,
              path: apiPath,
              headers: attempt.headers,
            }),
        });
        if (
          candidate.kind !== 'response' ||
          candidate.response.status !== 429 ||
          !(requestQuotaWait ?? route.waitForQuotaRecovery) ||
          isConcurrencyGuard(candidate.response) ||
          hasAmbiguousDelivery(candidate.response)
        ) {
          outcome = candidate;
          break;
        }
        await candidate.response.body?.cancel();
        clearTimeout(retryBudgetTimer);
        releaseQuotaRoute ??= this.retainRoute(routeId);
        const waitSignal = route.quotaWaitController
          ? AbortSignal.any([
              abortController.signal,
              route.quotaWaitController.signal,
            ])
          : abortController.signal;
        const quotaWait = requestQuotaWait ?? route.waitForQuotaRecovery;
        if (quotaWait) await quotaWait(waitSignal);
        waitSignal.throwIfAborted();
        if (this.routes.get(routeId) !== route)
          throw new Error('Proxy route was released.');
        if (route.prepareRequest) {
          const prepared = await route.prepareRequest({
            path: apiPath,
            body: preparableBody,
          });
          waitSignal.throwIfAborted();
          if (prepared.kind === 'respond') {
            completed = true;
            respondPrepared(prepared);
            return;
          }
          body = Buffer.from(prepared.body);
          requestQuotaWait = prepared.waitForQuotaRecovery;
        }
        const refreshed = resolveLegacyToken
          ? await resolveCloudAccountGatewayAuthorization(resolveLegacyToken)
          : null;
        if (!refreshed) throw new Error('Proxy credentials are unavailable.');
        refreshed.authorization.apply(headers);
        applyAdapterHeaders();
        credentialVersion = refreshed.authorization.credentialVersion;
        dispatchTag = refreshed.authorization.dispatchTag;
        budgetExpired = false;
        retryBudgetTimer = startRetryBudgetTimer();
      }
      clearTimeout(retryBudgetTimer);
      if (outcome.kind === 'client-gone') return;
      if (outcome.kind === 'dispatch-refused') {
        completed = true;
        respondPrepared(outcome.response);
        return;
      }
      if (outcome.kind === 'model-refused') {
        completed = true;
        refuseModel(outcome.attempts);
        return;
      }
      if (outcome.kind === 'route-revoked') {
        completed = true;
        refuseInferenceRequest(
          404,
          'AI Credits proxy route is no longer available.',
          'opencode_route_revoked',
        );
        return;
      }

      if (outcome.kind === 'exhausted') {
        if (tracking && tracking.dispatchedAttempts > 0)
          tracking.outcome = { stage: 'transport' };
        if (inferenceRouteActive) {
          route.inferenceFailure ??= { status: 502 };
          this.removeRoute(routeId);
        }
        const correlationId = randomUUID();
        if (outcome.attempts > 1) {
          this.emitDiagnostic(routeId, route, {
            kind: 'codex_gateway_proxy_retry',
            elapsedMs: outcome.elapsedMs,
            codexGatewayAttemptCount: outcome.attempts,
            codexGatewayRetryReason: outcome.failure.retryReason,
            ...(outcome.failure.errorCode
              ? { codexGatewayErrorCode: outcome.failure.errorCode }
              : {}),
            codexGatewayCorrelationId: correlationId,
          });
        }
        this.emitDiagnostic(routeId, route, {
          kind: 'codex_gateway_proxy_failed',
          elapsedMs: outcome.elapsedMs,
          codexGatewayAttemptCount: outcome.attempts,
          codexGatewayFailureCode: outcome.failure.code,
          codexGatewayRetryReason: outcome.failure.retryReason,
          ...(outcome.failure.errorCode
            ? { codexGatewayErrorCode: outcome.failure.errorCode }
            : {}),
          codexGatewayCorrelationId: correlationId,
        });
        completed = true;
        writeProxyError(
          response,
          502,
          'upstream_unavailable',
          'AI Credits proxy could not reach the gateway.',
          {
            attempts: outcome.attempts,
            elapsedMs: outcome.elapsedMs,
            correlationId,
          },
        );
        return;
      }

      let upstream = outcome.response;
      if (adapted) {
        try {
          upstream = (
            await adaptBobResponse(adapted, outcome.response, {
              redact: presentedApiKey ? [presentedApiKey] : [],
            })
          ).response;
        } catch (error) {
          if (
            daemon &&
            classifyBobFailure(
              upstream.status,
              upstream.headers.get('content-type'),
              '',
            ) === 'credential'
          )
            await daemon.onCredentialRejected(401, credentialVersion);
          throw error;
        }
      }
      if (tracking) {
        const status = outcome.response.status;
        tracking.outcome =
          status >= 400
            ? { stage: 'gateway-response', status }
            : upstream.ok
              ? 'success'
              : { stage: 'transport' };
      }
      const upstreamInferenceFailure:
        | OpenCodeGatewayInferenceFailure
        | undefined =
        inferenceRouteActive && upstream.status >= 400
          ? { status: upstream.status }
          : undefined;
      if (upstreamInferenceFailure) {
        route.inferenceFailure ??= upstreamInferenceFailure;
        this.removeRoute(routeId);
      }
      if (upstream.status === 401 || upstream.status === 403) {
        if (daemon) {
          if (upstream.status === 401 || !daemon.withdrawalCutsRefusals)
            upstreamSignal?.removeEventListener('abort', abortWithdrawn);
          if (upstream.status === 401) {
            await daemon.onCredentialRejected(401, credentialVersion);
            if (daemon.withdrawalCutsRefusals && daemon.current())
              upstreamSignal?.addEventListener('abort', abortWithdrawn, {
                once: true,
              });
          }
        } else {
          await route.onCredentialRejected?.(
            upstream.status,
            credentialVersion,
          );
        }
      }
      if (route.scrubPresentedKey && !presentedApiKey) {
        await upstream.body?.cancel().catch(() => {});
        completed = true;
        writeWithheldGatewayError(
          response,
          upstream.ok ? 502 : upstream.status,
          {},
        );
        return;
      }
      const hidden = route.scrubPresentedKey
        ? presentedApiKey
          ? [presentedApiKey]
          : undefined
        : upstream.ok
          ? undefined
          : route.hiddenInErrors;
      const scrubber = hidden?.length
        ? presentedKeysScrubber(hidden, upstream.headers.get('content-type'))
        : null;
      const relayed = (name: string): string | null => {
        const value = upstream.headers.get(name);
        return value !== null && scrubber?.holds(value) ? null : value;
      };
      const correlationId = relayed(AI_CREDITS_CORRELATION_HEADER) ?? undefined;
      if (outcome.attempts > 1) {
        this.emitDiagnostic(routeId, route, {
          kind: 'codex_gateway_proxy_retry',
          elapsedMs: outcome.elapsedMs,
          codexGatewayAttemptCount: outcome.attempts,
          ...(outcome.retryStatus !== undefined
            ? { codexGatewayUpstreamStatus: outcome.retryStatus }
            : {}),
          ...(outcome.retryReason
            ? { codexGatewayRetryReason: outcome.retryReason }
            : {}),
          ...(outcome.errorCode
            ? { codexGatewayErrorCode: outcome.errorCode }
            : {}),
          ...(correlationId
            ? { codexGatewayCorrelationId: correlationId }
            : {}),
        });
      }
      if (
        RETRYABLE_HTTP_STATUSES.has(upstream.status) &&
        !isConcurrencyGuard(upstream)
      ) {
        this.emitDiagnostic(routeId, route, {
          kind: 'codex_gateway_proxy_failed',
          elapsedMs: outcome.elapsedMs,
          codexGatewayAttemptCount: outcome.attempts,
          codexGatewayUpstreamStatus: upstream.status,
          codexGatewayFailureCode: 'upstream_unavailable',
          ...(outcome.retryReason
            ? { codexGatewayRetryReason: outcome.retryReason }
            : {}),
          ...(correlationId
            ? { codexGatewayCorrelationId: correlationId }
            : {}),
        });
      }
      const responseHeaders: Record<string, string> = {
        'content-type': relayed('content-type') ?? 'application/json',
      };
      for (const name of [
        'retry-after',
        AI_CREDITS_CONCURRENCY_GUARD.markerHeader,
        AI_CREDITS_CORRELATION_HEADER,
      ]) {
        const value = relayed(name);
        if (value !== null) responseHeaders[name] = value;
      }
      const upstreamBody = upstream.body;
      if (!upstreamBody) {
        response.writeHead(upstream.status, responseHeaders);
        completed = true;
        response.end();
        return;
      }
      reader = upstreamBody.getReader();
      const bodyReader = reader;
      let bodyEnded = false;
      const scrubChunk = async (
        active: PresentedKeyScrubber,
        chunk: Uint8Array,
      ): Promise<Buffer | null> => {
        const slices = active.push(chunk);
        const parts: Buffer[] = [];
        for (;;) {
          const step = slices.next();
          if (step.done)
            return step.value === null
              ? null
              : Buffer.concat([...parts, step.value]);
          parts.push(step.value);
          await nextTurn();
          abortController.signal.throwIfAborted();
        }
      };
      const readRelayChunk = async (): Promise<RelayChunk> => {
        while (!bodyEnded) {
          const chunk = await bodyReader.read();
          if (chunk.done) bodyEnded = true;
          if (!scrubber) {
            if (chunk.done) break;
            return { kind: 'bytes', bytes: Buffer.from(chunk.value) };
          }
          const clean = chunk.done
            ? scrubber.end()
            : await scrubChunk(scrubber, chunk.value);
          if (clean === null) return { kind: 'withheld' };
          if (clean.length > 0) return { kind: 'bytes', bytes: clean };
        }
        return { kind: 'done' };
      };
      const withhold = async (): Promise<void> => {
        await bodyReader.cancel().catch(() => {});
        if (response.headersSent) {
          response.destroy();
          return;
        }
        completed = true;
        writeWithheldGatewayError(
          response,
          upstream.ok ? 502 : upstream.status,
          responseHeaders,
        );
      };
      let bufferedPrefix: Buffer | null = null;
      if (BUFFERED_REFUSAL_STATUSES.has(upstream.status)) {
        const chunks: Buffer[] = [];
        let bufferedBytes = 0;
        let readWholeBody = false;
        while (true) {
          const chunk = await readRelayChunk();
          if (chunk.kind === 'withheld') {
            await withhold();
            return;
          }
          if (chunk.kind === 'done') {
            readWholeBody = true;
            break;
          }
          chunks.push(chunk.bytes);
          bufferedBytes += chunk.bytes.length;
          if (bufferedBytes > MAX_BUFFERED_ERROR_BYTES) break;
        }
        bufferedPrefix = Buffer.concat(chunks);
        if (readWholeBody) {
          const parsed = parseCanopyProxyError(bufferedPrefix.toString('utf8'));
          const recorded =
            parsed !== null &&
            (upstream.status !== NO_BILLING_SOURCE_STATUS ||
              parsed.code === 'no_billing_source');
          if (parsed !== null && recorded) {
            if (upstreamInferenceFailure)
              upstreamInferenceFailure.proxyFailure = parsed;
            else
              this.options.recordSessionProxyFailure?.(route.sessionId, parsed);
          }
          if (upstream.status === NO_BILLING_SOURCE_STATUS) {
            this.emitDiagnostic(routeId, route, {
              kind: 'codex_gateway_no_billing_source',
              elapsedMs: outcome.elapsedMs,
              codexGatewayAttemptCount: outcome.attempts,
              codexGatewayUpstreamStatus: upstream.status,
              codexGatewayNoBillingSourceClassified: recorded,
              ...(correlationId
                ? { codexGatewayCorrelationId: correlationId }
                : {}),
            });
          }
          const policyCode =
            daemon && upstream.status === 403
              ? hostedPolicyRefusalCode(bufferedPrefix.toString('utf8'))
              : undefined;
          if (daemon && policyCode) await daemon.onPolicyRefusal(policyCode);
          response.writeHead(upstream.status, responseHeaders);
          completed = true;
          response.end(bufferedPrefix);
          return;
        }
      }
      let relaying = false;
      const startRelay = (): void => {
        if (relaying) return;
        relaying = true;
        response.writeHead(upstream.status, responseHeaders);
        relayStartedAt = this.now();
        lastUpstreamBytesAt = relayStartedAt;
        relayStatus = upstream.status;
        relayCorrelationId = correlationId;
      };
      if (!scrubber) startRelay();
      if (bufferedPrefix !== null && bufferedPrefix.length > 0) {
        startRelay();
        bytesRelayed += bufferedPrefix.length;
        if (!response.write(bufferedPrefix)) {
          await waitForResponseDrain(response);
        }
      }
      while (true) {
        const chunk = await readRelayChunk();
        if (chunk.kind === 'done') break;
        if (chunk.kind === 'withheld') {
          await withhold();
          return;
        }
        startRelay();
        lastUpstreamBytesAt = this.now();
        bytesRelayed += chunk.bytes.length;
        if (!response.write(chunk.bytes)) {
          await waitForResponseDrain(response);
        }
      }
      startRelay();
      completed = true;
      response.end();
    } finally {
      this.recordStreamOutcome(routeId, route, request, {
        completed,
        clientGone,
        requestStartedAt,
        relayStartedAt,
        lastUpstreamBytesAt,
        bytesRelayed,
        relayStatus,
        relayCorrelationId,
      });
      attemptLease?.release();
      if (adapter) headers.delete('x-api-key');
      releaseQuotaRoute?.();
      clearTimeout(retryBudgetTimer);
      request.off('aborted', abortUpstream);
      request.off('error', abortUpstream);
      response.off('close', abortOnPrematureClose);
      upstreamSignal?.removeEventListener('abort', abortWithdrawn);
      if (!completed) {
        if (inferenceRouteActive) {
          route.inferenceFailure ??= {};
          this.removeRoute(routeId);
        }
        abortController.abort();
        await reader?.cancel().catch(() => {});
      }
      reader?.releaseLock();
    }
  }
}
