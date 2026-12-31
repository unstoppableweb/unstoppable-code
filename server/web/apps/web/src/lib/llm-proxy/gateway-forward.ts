import * as zlib from 'node:zlib';
import {
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER,
  AI_CREDITS_PIPELINE_ROUTE_HEADER,
  AI_CREDITS_CONCURRENCY_GUARD,
  AI_CREDITS_CORRELATION_HEADER,
  AI_CREDITS_GATEWAY_DELIVERY,
  AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_PROXY_ERROR_MARKER,
  AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE,
  AI_CREDITS_WORK_OWNER_HEADER,
  formatGuestAllowedModelLabels,
  isGuestAllowedModelId,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  GATEWAY_REQUEST_TOO_LARGE_REASON,
  type AiCreditsNoBillingSourceReason,
  type CanopyProxyErrorCode,
  type CanopyProxyErrorReason,
} from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import {
  getRequestId,
  markRequestRejected,
} from '@/lib/observability/request-context';
import { creditsFromUsd } from '@/lib/billing/ledger-service';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import { AI_CREDIT_USD_PER_CREDIT } from '@/lib/billing/catalog';
import { Prisma } from '../../../generated/client';
import {
  isModelBlockedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import type { BilledSource } from './billing-source';
import { cloudRunOfAiCreditsSession } from '@/lib/web-core/cloud-run-session-id';
import {
  workOwnerRefusalStatus,
  type WorkOwnerRefusal,
  type WorkOwnerResolution,
} from '@/lib/work-owner/verified-work-owner';
import {
  scanBodyPrefix,
  guardRoutingFields,
  DuplicateRoutingFieldError,
} from './body-prefix';
import { measureProxyPreFetch, finishProxyPreFetch } from './pre-fetch';
import {
  GatewayCostExtractor,
  readGatewayCostUsdFromCompletion,
  type ExtractedGatewayCost,
  type GatewayWireApi,
} from './cost-extractor';
import {
  cancelSessionAdmission,
  finalizeSessionSpendWithoutDebit,
  recordPendingSessionGeneration,
  markPendingSessionDebitDisposition,
  PENDING_SESSION_DEBIT_DISPOSITION,
  recordProxyAdmissionReceipt,
  reserveSessionSpendWithReceipt,
  settlePendingSessionDebit,
  updatePendingSessionDebitReceipt,
} from './pending-session-debits';
import { GATEWAY_RECOVERY_CREDENTIAL_REF } from './generation-recovery';
import {
  observeInlineToolDefinitions,
  rewordInlineToolDefinitionRejection,
} from './anthropic-inline-tools';
import { isStrictToolSchemaGatewayModel } from '@/lib/ai-gateway-models/strict-tool-schemas';
import { MAX_PROXY_REQUEST_BODY_BYTES } from '@/lib/pipelines/pipeline-size-limits';
import {
  createStrictResponsesJsonTransform,
  createStrictResponsesSseTransform,
  readBodyText,
  RequestBodyTooLargeError,
  rewriteResponsesRequestTools,
  type StrictToolSchemaIndex,
} from './strict-tool-schemas';
import {
  isGeminiGatewayModel,
  rewriteGeminiMessagesRequestTools,
  rewriteGeminiResponsesRequestTools,
} from './gemini-tool-schemas';
import { stringifyJson } from './responses-tool-schemas';
import {
  forwardToOwnModelUpstream,
  resolveCloudGatewayRoute,
} from './cloud-gateway-forward';
import {
  canonicalizeResponsesRequestHistory,
  isGatewayTranslatedResponsesModel,
} from './responses-history-order';
import {
  createOpenAiRoutingBodyEditor,
  planOpenAiRoutingEdits,
} from './openai-routing';
import {
  isDefinitiveGatewayRejection,
  readGatewayErrorIdentity,
  readGatewayErrorPayload,
} from './gateway-rejection';
import {
  getSessionConcurrencyLimit,
  getSessionMissingUsageFloorCredits,
  getUserConcurrencyLimit,
} from './session-token-config';
import { gatewayBaseUrl } from './gateway-base-url';

const logger = loggerFor('llm-proxy-gateway');
const AI_CREDITS_UPSTREAM_HEADERS_TIMEOUT_MS = 150_000;
const inFlightGatewayRequestsByKey = new Map<string, number>();

export function withGatewayCorrelation(response: Response): Response {
  return withCorrelation(response, getRequestId() ?? crypto.randomUUID());
}

export async function runCorrelatedProxyRoute(
  run: (marker: GatewayDeliveryMarker) => Promise<Response>,
): Promise<Response> {
  const marker: GatewayDeliveryMarker = { transmitted: false };
  try {
    return await measureProxyPreFetch(() => run(marker));
  } catch (error) {
    const requestId = getRequestId() ?? crypto.randomUUID();
    logger.error('LLM proxy route failed before forwarding', {
      requestId,
      error,
    });
    const delivery = marker.transmitted
      ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
      : AI_CREDITS_GATEWAY_DELIVERY.notSent;
    return withCorrelation(
      new Response(
        proxyFailureBody({
          code:
            delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent
              ? 'upstream_unavailable'
              : 'proxy_internal_error',
          message: 'AI Credits request could not be processed.',
          correlationId: requestId,
        }),
        {
          status: 502,
          headers: {
            'content-type': 'application/json',
            [AI_CREDITS_GATEWAY_DELIVERY.header]: delivery,
          },
        },
      ),
      requestId,
    );
  }
}

export interface GatewayDeliveryMarker {
  transmitted: boolean;
}

const PRE_TRANSMISSION_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ENETDOWN',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function classifyGatewayDelivery(
  error: unknown,
): (typeof AI_CREDITS_GATEWAY_DELIVERY)['notSent' | 'ambiguous'] {
  const code = readGatewayErrorCode(error);
  return code && PRE_TRANSMISSION_ERROR_CODES.has(code)
    ? AI_CREDITS_GATEWAY_DELIVERY.notSent
    : AI_CREDITS_GATEWAY_DELIVERY.ambiguous;
}

function isDuplicateRoutingFieldError(error: unknown, budget = 4): boolean {
  let current: unknown = error;
  for (let hop = 0; hop < budget && current instanceof Error; hop += 1) {
    if (current instanceof DuplicateRoutingFieldError) return true;
    current = current.cause;
  }
  return false;
}

function readGatewayErrorCode(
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
      const nested = readGatewayErrorCode(nestedErrors[0], remaining, seen);
      if (nested) return nested;
    }
    current = Reflect.get(current, 'cause');
  }
  return undefined;
}

type HostedProxyErrorCode =
  | CanopyProxyErrorCode
  | 'strict_tool_schema_route_unsupported';

function proxyFailureBody(options: {
  code: HostedProxyErrorCode;
  message: string;
  correlationId: string;
  reason?: CanopyProxyErrorReason;
}): string {
  return JSON.stringify({
    error: {
      canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
      code: options.code,
      correlation_id: options.correlationId,
      ...(options.reason ? { reason: options.reason } : {}),
      message: options.message,
    },
  });
}

const GUEST_MODEL_NOT_ALLOWED_MESSAGE = `Guest access is limited to ${formatGuestAllowedModelLabels()}. Log in to use other models.`;

export function guestModelNotAllowedResponse(correlationId?: string): Response {
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'guest_model_not_allowed',
        correlationId: requestId,
        message: GUEST_MODEL_NOT_ALLOWED_MESSAGE,
      }),
      {
        status: 403,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

export function workOwnerRefusedResponse(
  refusal: WorkOwnerRefusal,
  correlationId?: string,
): Response {
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: refusal.code,
        correlationId: requestId,
        message: refusal.message,
      }),
      {
        status: workOwnerRefusalStatus(refusal.code),
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

export function noBillingSourceResponse(options?: {
  reason?: AiCreditsNoBillingSourceReason;
}): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'no_billing_source',
        correlationId: requestId,
        reason: options?.reason,
        message: AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
      }),
      {
        status: 402,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

export function sessionBudgetExhaustedResponse(): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'session_budget_exhausted',
        correlationId: requestId,
        message: AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE,
      }),
      {
        status: 402,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

export function proxyPathNotFoundResponse(): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'invalid_request',
        correlationId: requestId,
        message: 'The requested LLM proxy path is not available.',
      }),
      {
        status: 404,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

const STRICT_TOOL_SCHEMA_ROUTE_UNSUPPORTED_MESSAGE =
  'This model works only with the Codex harness. Start a new chat with Codex to use it.';

export function strictToolSchemaRouteUnsupportedResponse(
  correlationId?: string,
): Response {
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'strict_tool_schema_route_unsupported',
        correlationId: requestId,
        message: STRICT_TOOL_SCHEMA_ROUTE_UNSUPPORTED_MESSAGE,
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

function bufferedRequestTooLargeResponse(requestId: string): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'invalid_request',
        correlationId: requestId,
        reason: GATEWAY_REQUEST_TOO_LARGE_REASON,
        message: 'The request is too large to send to this model.',
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

interface BufferedRequest {
  body: ReadableStream<Uint8Array> | null;
  strictTools: StrictToolSchemaIndex | null;
}

interface BufferedRequestRewrites {
  strictTools: boolean;
  historyOrder: boolean;
  gemini: boolean;
}

async function prepareBufferedRequest(
  request: Request,
  wireApi: GatewayWireApi,
  bodyScanMode: 'prefix' | 'full',
  requestId: string,
  modelId: string | undefined,
  rewrites: BufferedRequestRewrites,
): Promise<
  { ok: true; request: BufferedRequest } | { ok: false; response: Response }
> {
  let text: string;
  try {
    text = await readBodyText(
      bodyScanMode === 'prefix'
        ? guardRoutingFields(request.body)
        : request.body,
      MAX_PROXY_REQUEST_BODY_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return {
        ok: false,
        response: bufferedRequestTooLargeResponse(requestId),
      };
    }
    if (isDuplicateRoutingFieldError(error)) {
      return {
        ok: false,
        response: withCorrelation(
          Response.json(
            { error: 'Duplicate LLM routing field' },
            { status: 400 },
          ),
          requestId,
        ),
      };
    }
    throw error;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!isRecord(payload)) {
    return {
      ok: false,
      response: withCorrelation(
        Response.json(
          { error: 'LLM proxy requests must be JSON with stream: true.' },
          { status: 400 },
        ),
        requestId,
      ),
    };
  }
  const reorderedItems = rewrites.historyOrder
    ? canonicalizeResponsesRequestHistory(payload)
    : 0;
  if (reorderedItems > 0) {
    logger.info('responses_history_reordered', {
      requestId,
      model: modelId,
      reorderedItems,
    });
  }
  const strictTools = rewrites.strictTools
    ? rewriteResponsesRequestTools(payload, (report) => {
        logger.warn('strict_tool_schema_lossy', {
          requestId,
          model: modelId,
          ...report,
        });
      })
    : null;
  const rewriteGeminiTools =
    wireApi === 'responses'
      ? rewriteGeminiResponsesRequestTools
      : rewriteGeminiMessagesRequestTools;
  const geminiSchemas = rewrites.gemini
    ? rewriteGeminiTools(payload, (report) => {
        logger.warn('gemini_tool_schema_lossy', {
          requestId,
          model: modelId,
          ...report,
        });
      })
    : 0;
  return {
    ok: true,
    request: {
      body: new Response(
        strictTools !== null || reorderedItems > 0 || geminiSchemas > 0
          ? stringifyJson(payload)
          : text,
      ).body,
      strictTools,
    },
  };
}

function strictResponsesTransform(
  headers: Headers,
  tools: StrictToolSchemaIndex,
): TransformStream<Uint8Array, Uint8Array> | null {
  if (tools.size === 0 || headers.has('content-encoding')) return null;
  const contentType = headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream')) {
    return createStrictResponsesSseTransform(tools);
  }
  if (contentType.includes('application/json')) {
    return createStrictResponsesJsonTransform(tools);
  }
  return null;
}

const SESSION_RECEIPT_RETRY_AFTER_SECONDS = 1;

function sessionReceiptUnavailableResponse(requestId: string): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'proxy_internal_error',
        correlationId: requestId,
        message: 'AI Credits billing is temporarily unavailable.',
      }),
      {
        status: 503,
        headers: {
          'content-type': 'application/json',
          'Retry-After': String(SESSION_RECEIPT_RETRY_AFTER_SECONDS),
        },
      },
    ),
    requestId,
  );
}

function headersTimeoutResponse(
  requestId: string,
  bodyAdmitted: boolean,
): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: bodyAdmitted ? 'proxy_internal_error' : 'upstream_unavailable',
        message:
          'AI Credits gateway did not send response headers before the deadline. [canopy:gateway_headers_timeout]',
        correlationId: requestId,
      }),
      {
        status: 502,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          [AI_CREDITS_GATEWAY_DELIVERY.header]: bodyAdmitted
            ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
            : AI_CREDITS_GATEWAY_DELIVERY.notSent,
        },
      },
    ),
    requestId,
  );
}

function withCorrelation(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(AI_CREDITS_CORRELATION_HEADER, requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface InFlightPolicy {
  key: string;
  limit: number;
  scope: 'cowork-session' | 'guest' | 'user';
}

function inFlightPolicy(source: BilledSource): InFlightPolicy {
  if (source.session) {
    return {
      key: `cowork-token:${source.session.tokenHash}`,
      limit: getSessionConcurrencyLimit(),
      scope: 'cowork-session',
    };
  }
  if (source.isGuest) {
    return { key: `canopy:${source.userId}`, limit: 1, scope: 'guest' };
  }
  return {
    key: `canopy:${source.userId}`,
    limit: getUserConcurrencyLimit(),
    scope: 'user',
  };
}

const CANOPY_PROXY_USAGE_REASON = 'llm_proxy_usage';

export interface ProxyAttribution {
  workspaceName?: string;
  worktreeName?: string;
  organizationProjectId?: string;
  claimedWorkOwner: string | null;
  pipelineRun?: PipelineRunAttribution;
}

interface PipelineRunAttribution {
  operationId: string;
  jobId: string;
  stepId: string;
  attempt: number;
}

const PIPELINE_ROUTE_ID = /^route_[A-Za-z0-9_-]{8,128}$/;

async function readPipelineRunAttribution(
  request: Request,
  source: BilledSource,
): Promise<PipelineRunAttribution | undefined> {
  const routeId = request.headers.get(AI_CREDITS_PIPELINE_ROUTE_HEADER);
  const sessionId = source.session?.coreSessionId ?? null;
  if (
    routeId === null ||
    !PIPELINE_ROUTE_ID.test(routeId) ||
    cloudRunOfAiCreditsSession(sessionId) === null ||
    sessionId === null
  )
    return undefined;
  try {
    const { PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE } =
      await import('@/lib/web-core/cloud-run-model-routes');
    return (
      (await PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE.attribution(
        sessionId,
        routeId,
      )) ?? undefined
    );
  } catch {
    return undefined;
  }
}

function pipelineRunTags(run: PipelineRunAttribution | undefined): string[] {
  if (run === undefined) return [];
  return [
    `pipeline-job:${encodeURIComponent(run.jobId)}`,
    `pipeline-step:${encodeURIComponent(run.stepId)}`,
    `pipeline-attempt:${run.attempt}`,
  ];
}

function pipelineRunMetadata(
  attribution: ProxyAttribution,
): Prisma.InputJsonObject {
  const run = attribution.pipelineRun;
  return run === undefined
    ? {}
    : {
        pipelineRun: {
          operationId: run.operationId,
          jobId: run.jobId,
          stepId: run.stepId,
          attempt: run.attempt,
        },
      };
}

function sanitizeAttribution(raw: string | null): string | undefined {
  if (!raw) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const cleaned = decoded
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned.slice(0, 80);
}

function readProxyAttribution(request: Request): ProxyAttribution {
  const workspaceName = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER),
  );
  const worktreeName = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER),
  );
  const organizationProjectId = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ORG_PROJECT_HEADER),
  );
  const workOwnerContext = parseWorkspaceContext(
    request.headers.get(AI_CREDITS_WORK_OWNER_HEADER) ?? '',
  );
  return {
    ...(workspaceName ? { workspaceName } : {}),
    ...(worktreeName ? { worktreeName } : {}),
    ...(organizationProjectId ? { organizationProjectId } : {}),
    claimedWorkOwner:
      workOwnerContext === null
        ? null
        : serializeWorkspaceContext(workOwnerContext),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeUpstreamPath(
  wireApi: GatewayWireApi,
  pathSegments: readonly string[],
): readonly string[] {
  return wireApi === 'responses' && pathSegments[0] === 'v1'
    ? pathSegments.slice(1)
    : pathSegments;
}

function buildUpstreamUrl(
  wireApi: GatewayWireApi,
  pathSegments: string[],
  search: string,
): string {
  const base = gatewayBaseUrl();
  const normalizedPathSegments = normalizeUpstreamPath(wireApi, pathSegments);
  const basePathSegments = new URL(`${base}/`).pathname
    .split('/')
    .filter(Boolean);
  const baseVersion = basePathSegments.at(-1);
  const suffixSegments =
    baseVersion && normalizedPathSegments[0] === baseVersion
      ? normalizedPathSegments.slice(1)
      : normalizedPathSegments;
  const suffix = suffixSegments.map(encodeURIComponent).join('/');
  return suffix ? `${base}/${suffix}${search}` : `${base}${search}`;
}

function isUnbilledCountTokensPath(pathSegments: readonly string[]): boolean {
  return (
    pathSegments.length >= 2 &&
    pathSegments.at(-2) === 'messages' &&
    pathSegments.at(-1) === 'count_tokens'
  );
}

function requireGatewayApiKey(): string {
  const key = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!key) {
    throw new Error('AI_GATEWAY_API_KEY is not set');
  }
  return key;
}

export interface ProxyToGatewayOptions {
  request: Request;
  wireApi: GatewayWireApi;
  pathSegments: string[];
  source: BilledSource;
  attributionTags?: string[];
  deliveryMarker: GatewayDeliveryMarker;
}

export const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'proxy-authorization',
  'authorization',
  'x-api-key',
  'cookie',
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
  AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER,
  AI_CREDITS_PIPELINE_ROUTE_HEADER,
]);

const CODEX_RESPONSES_LITE_HEADER = 'x-openai-internal-codex-responses-lite';

function buildUpstreamHeaders(
  request: Request,
  apiKey: string,
  email: string,
  attributionTags?: string[],
): Headers {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  const responsesLite = request.headers.get(CODEX_RESPONSES_LITE_HEADER);
  if (responsesLite !== null) {
    headers.set(CODEX_RESPONSES_LITE_HEADER, responsesLite);
  }
  headers.set('authorization', `Bearer ${apiKey}`);
  headers.set('ai-reporting-user', email);
  if (attributionTags && attributionTags.length > 0) {
    headers.set('ai-reporting-tags', attributionTags.join(','));
  }
  return headers;
}

async function readStreamingPayload(
  request: Request,
  allowNonStreaming: boolean,
): Promise<
  | {
      ok: true;
      payload: Record<string, unknown>;
      bodyScanMode: 'prefix' | 'full';
    }
  | { ok: false; response: Response }
> {
  try {
    const prefix = await scanBodyPrefix(request);
    if (!prefix)
      logger.warn('llm_proxy_body_prefix_miss', { requestId: getRequestId() });
    const payload = prefix ?? (await request.clone().json());
    if (
      isRecord(payload) &&
      (allowNonStreaming || payload['stream'] === true)
    ) {
      return { ok: true, payload, bodyScanMode: prefix ? 'prefix' : 'full' };
    }
  } catch (error) {
    return {
      ok: false,
      response: Response.json(
        {
          error:
            error instanceof DuplicateRoutingFieldError
              ? error.message
              : 'LLM proxy requests must be JSON with stream: true.',
        },
        { status: 400 },
      ),
    };
  }
  return {
    ok: false,
    response: Response.json(
      { error: 'LLM proxy requests must set stream: true.' },
      { status: 400 },
    ),
  };
}

function acquireInFlightGatewaySlot(
  policy: InFlightPolicy,
  context: {
    requestId: string;
    userId: BilledSource['userId'];
    wireApi: GatewayWireApi;
    coreSessionId?: string | null;
  },
): Response | null {
  const inFlight = inFlightGatewayRequestsByKey.get(policy.key) ?? 0;
  if (inFlight >= policy.limit) {
    const retryAfterSeconds =
      AI_CREDITS_CONCURRENCY_GUARD.retryAfterMinSeconds +
      Math.floor(
        Math.random() *
          (AI_CREDITS_CONCURRENCY_GUARD.retryAfterMaxSeconds -
            AI_CREDITS_CONCURRENCY_GUARD.retryAfterMinSeconds +
            1),
      );
    markRequestRejected(AI_CREDITS_CONCURRENCY_GUARD.bodyCode);
    logger.warn('ai_credits_concurrency_guard_rejected', {
      requestId: context.requestId,
      userId: context.userId,
      coreSessionId: context.coreSessionId,
      guardScope: policy.scope,
      wireApi: context.wireApi,
      inFlight,
      limit: policy.limit,
      retryAfterSeconds,
    });
    return Response.json(
      {
        error: 'Too many AI Credits requests are in progress for this account',
        code: AI_CREDITS_CONCURRENCY_GUARD.bodyCode,
      },
      {
        status: AI_CREDITS_CONCURRENCY_GUARD.httpStatus,
        headers: {
          'Retry-After': String(retryAfterSeconds),
          [AI_CREDITS_CONCURRENCY_GUARD.markerHeader]:
            AI_CREDITS_CONCURRENCY_GUARD.markerValue,
        },
      },
    );
  }
  inFlightGatewayRequestsByKey.set(policy.key, inFlight + 1);
  return null;
}

function releaseInFlightGatewaySlot(key: string): void {
  const inFlight = inFlightGatewayRequestsByKey.get(key) ?? 0;
  if (inFlight <= 1) {
    inFlightGatewayRequestsByKey.delete(key);
  } else {
    inFlightGatewayRequestsByKey.set(key, inFlight - 1);
  }
}

async function captureCostFromStream(
  stream: ReadableStream<Uint8Array>,
  extractor: GatewayCostExtractor,
  onGeneration?: (generationId: string) => Promise<void>,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let recordedGeneration: string | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex).trimEnd();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice('data:'.length).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          extractor.observe(JSON.parse(payload));
        } catch {
          continue;
        }
        const generationId = extractor.result.gatewayGenerationId;
        if (
          generationId &&
          generationId !== recordedGeneration &&
          onGeneration
        ) {
          try {
            await onGeneration(generationId);
            recordedGeneration = generationId;
          } catch (error) {
            logger.error('Failed to persist gateway generation identity', {
              generationId,
              error,
            });
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function debitCanopyWithFallback(
  source: BilledSource,
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  replayable = false,
): Promise<Awaited<ReturnType<typeof debitWithOrgFallback>> | null> {
  if (cost.gatewayCostUsd === undefined) {
    return null;
  }
  const { amountCredits, metadata } = capturedDebitDetails(
    cost,
    wireApi,
    attribution,
    source,
  );
  return debitWithOrgFallback({
    owner: { userId: source.userId },
    fundingOrganizationId: source.fundingOrganizationId,
    actorUserId: source.userId,
    amountCredits,
    reason: CANOPY_PROXY_USAGE_REASON,
    usageRequestId,
    metadata,
    replayable,
  });
}

export function capturedDebitDetails(
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  attribution: ProxyAttribution,
  source: BilledSource,
): { amountCredits: Prisma.Decimal; metadata: Prisma.InputJsonObject } {
  if (cost.gatewayCostUsd === undefined) {
    throw new Error('Cannot capture a debit without an authoritative cost');
  }
  const gatewayCostUsd = cost.gatewayCostUsd;
  return {
    amountCredits: new Prisma.Decimal(
      creditsFromUsd(gatewayCostUsd),
    ).toDecimalPlaces(6),
    metadata: {
      gatewayCostUsd,
      ...(cost.gatewayGenerationId
        ? { gatewayGenerationId: cost.gatewayGenerationId }
        : {}),
      usdPerCredit: AI_CREDIT_USD_PER_CREDIT,
      wireApi,
      attributionUserId: source.userId,
      ...(source.session?.coreSessionId
        ? { coreAgentSessionId: source.session.coreSessionId }
        : {}),
      ...(cost.inputTokens !== undefined
        ? { inputTokens: cost.inputTokens }
        : {}),
      ...(cost.outputTokens !== undefined
        ? { outputTokens: cost.outputTokens }
        : {}),
      ...(cost.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: cost.cacheReadInputTokens }
        : {}),
      ...(cost.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: cost.cacheCreationInputTokens }
        : {}),
      ...(cost.modelVersion ? { modelVersion: cost.modelVersion } : {}),
      ...(attribution.workspaceName
        ? { workspaceName: attribution.workspaceName }
        : {}),
      ...(attribution.worktreeName
        ? { worktreeName: attribution.worktreeName }
        : {}),
      ...(attribution.organizationProjectId
        ? { organizationProjectId: attribution.organizationProjectId }
        : {}),
      claimedWorkOwner: attribution.claimedWorkOwner,
      ...pipelineRunMetadata(attribution),
      ...fundingAuditMetadata(source),
    },
  };
}

interface ConservativeModelRate {
  match: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cacheReadUsdPerMillion: number;
  cacheCreationUsdPerMillion: number;
}

const CONSERVATIVE_MODEL_RATES: readonly ConservativeModelRate[] = [
  {
    match: 'claude-opus',
    inputUsdPerMillion: 15,
    outputUsdPerMillion: 75,
    cacheReadUsdPerMillion: 15,
    cacheCreationUsdPerMillion: 18.75,
  },
  {
    match: 'claude-sonnet',
    inputUsdPerMillion: 6,
    outputUsdPerMillion: 30,
    cacheReadUsdPerMillion: 6,
    cacheCreationUsdPerMillion: 7.5,
  },
  {
    match: 'gpt-5',
    inputUsdPerMillion: 15,
    outputUsdPerMillion: 120,
    cacheReadUsdPerMillion: 15,
    cacheCreationUsdPerMillion: 15,
  },
] as const;

function maxConservativeRate(): ConservativeModelRate {
  return {
    match: 'unknown',
    inputUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.inputUsdPerMillion),
    ),
    outputUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.outputUsdPerMillion),
    ),
    cacheReadUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.cacheReadUsdPerMillion),
    ),
    cacheCreationUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map(
        (rate) => rate.cacheCreationUsdPerMillion,
      ),
    ),
  };
}

function estimateMissingCostCredits(
  cost: ExtractedGatewayCost,
  requestedModel: string | undefined,
): Prisma.Decimal {
  const model = (cost.modelVersion ?? requestedModel ?? '').toLowerCase();
  const rate =
    CONSERVATIVE_MODEL_RATES.find((candidate) =>
      model.includes(candidate.match),
    ) ?? maxConservativeRate();
  const cacheRead = cost.cacheReadInputTokens ?? 0;
  const cacheCreation = cost.cacheCreationInputTokens ?? 0;
  const uncachedInput = Math.max(
    0,
    (cost.inputTokens ?? 0) - cacheRead - cacheCreation,
  );
  const estimatedUsd =
    (uncachedInput * rate.inputUsdPerMillion +
      (cost.outputTokens ?? 0) * rate.outputUsdPerMillion +
      cacheRead * rate.cacheReadUsdPerMillion +
      cacheCreation * rate.cacheCreationUsdPerMillion) /
    1_000_000;
  return new Prisma.Decimal(creditsFromUsd(estimatedUsd)).toDecimalPlaces(6);
}

function hasUsableTokenCounts(cost: ExtractedGatewayCost): boolean {
  return [
    cost.inputTokens,
    cost.outputTokens,
    cost.cacheReadInputTokens,
    cost.cacheCreationInputTokens,
  ].some((count) => count !== undefined && Number.isFinite(count) && count > 0);
}

function sessionReservationCredits(): Prisma.Decimal {
  return new Prisma.Decimal(
    getSessionMissingUsageFloorCredits(),
  ).toDecimalPlaces(6);
}

function admissionReceiptMetadata(
  wireApi: GatewayWireApi,
  requestedModel: string | undefined,
  attribution: ProxyAttribution,
  source: BilledSource,
): Prisma.InputJsonObject {
  return {
    wireApi,
    estimateBasis: 'admission-floor',
    attributionUserId: source.userId,
    ...(requestedModel ? { requestedModel } : {}),
    ...(attribution.workspaceName
      ? { workspaceName: attribution.workspaceName }
      : {}),
    ...(attribution.worktreeName
      ? { worktreeName: attribution.worktreeName }
      : {}),
    ...(attribution.organizationProjectId
      ? { organizationProjectId: attribution.organizationProjectId }
      : {}),
    claimedWorkOwner: attribution.claimedWorkOwner,
    ...(source.session?.coreSessionId
      ? { coreAgentSessionId: source.session.coreSessionId }
      : {}),
    ...pipelineRunMetadata(attribution),
    ...fundingAuditMetadata(source),
  };
}

function fundingAuditMetadata(source: BilledSource): Prisma.InputJsonObject {
  const verified =
    source.workOwner?.status === 'verified' ? source.workOwner.owner : null;
  return {
    verifiedWorkOwner:
      verified?.kind === 'organization'
        ? `org:${verified.externalId}`
        : verified?.kind === 'personal'
          ? 'personal'
          : 'missing',
    fundingOrganizationId: source.fundingOrganizationId,
  };
}

async function removePendingDebitReceipt(
  source: BilledSource,
  usageRequestId: string,
  requestId: string,
): Promise<void> {
  try {
    await settlePendingSessionDebit({ usageRequestId });
  } catch (error) {
    logger.error('Failed to remove proxy debit receipt', {
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
    });
  }
}

async function cancelNeverDeliveredAdmission(
  source: BilledSource,
  credits: Prisma.Decimal | null,
  usageRequestId: string,
  requestId: string,
): Promise<void> {
  if (!credits) return;
  try {
    const cancelled = await cancelSessionAdmission({
      usageRequestId,
      userId: source.userId,
      apiKeyId: source.session?.apiKeyId ?? null,
      coreSessionId: source.session?.coreSessionId ?? null,
      reservedCredits: credits,
    });
    if (!cancelled) {
      logger.error('Proxy admission receipt missing during cancel', {
        requestId,
        usageRequestId,
        coreSessionId: source.session?.coreSessionId,
      });
    }
  } catch (error) {
    logger.error('Failed to atomically cancel proxy admission', {
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
      reservedCredits: credits.toString(),
    });
    try {
      await markPendingSessionDebitDisposition({
        usageRequestId,
        disposition: PENDING_SESSION_DEBIT_DISPOSITION.cancelNotSent,
        sessionSpendAdjustmentCredits: null,
        failure: error,
      });
    } catch (markError) {
      logger.error(
        'CRITICAL: failed to mark never-sent cowork receipt after cancellation failure',
        {
          error: markError,
          cancellationError: error,
          requestId,
          usageRequestId,
          coreSessionId: source.session?.coreSessionId,
        },
      );
    }
  }
}

async function debitCapturedCost(
  source: BilledSource,
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  requestId: string,
  requestedModel: string | undefined,
  reservedCredits: Prisma.Decimal | null,
): Promise<void> {
  if (cost.gatewayCostUsd === undefined) {
    if (source.session) {
      const hasUsage = hasUsableTokenCounts(cost);
      const estimatedCredits = hasUsage
        ? estimateMissingCostCredits(cost, requestedModel)
        : new Prisma.Decimal(
            getSessionMissingUsageFloorCredits(),
          ).toDecimalPlaces(6);
      const sessionSpendCredits = estimatedCredits.minus(
        reservedCredits ?? new Prisma.Decimal(0),
      );
      try {
        if (cost.gatewayGenerationId) {
          await updatePendingSessionDebitReceipt({
            usageRequestId,
            userId: source.userId,
            apiKeyId: source.session.apiKeyId,
            coreSessionId: source.session.coreSessionId,
            amountCredits: estimatedCredits,
            metadata: {
              ...admissionReceiptMetadata(
                wireApi,
                requestedModel,
                attribution,
                source,
              ),
              gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
              gatewayGenerationId: cost.gatewayGenerationId,
              estimateBasis: hasUsage ? 'token-rates' : 'missing-usage-floor',
              ...(cost.inputTokens !== undefined
                ? { inputTokens: cost.inputTokens }
                : {}),
              ...(cost.outputTokens !== undefined
                ? { outputTokens: cost.outputTokens }
                : {}),
            },
            unpriced: true,
            sessionSpendCredits,
          });
        } else {
          await finalizeSessionSpendWithoutDebit({
            usageRequestId,
            userId: source.userId,
            apiKeyId: source.session.apiKeyId,
            coreSessionId: source.session.coreSessionId,
            sessionSpendCredits,
          });
        }
      } catch (error) {
        logger.error('Failed to persist unpriced session usage', {
          error,
          requestId,
          usageRequestId,
          coreSessionId: source.session.coreSessionId,
        });
      }
      logger.error(
        hasUsage
          ? 'Gateway cost missing after stream; applying session-only conservative estimate'
          : 'Gateway cost and usage missing; applying session-only floor estimate',
        {
          source: 'canopy',
          requestId,
          usageRequestId,
          userId: source.userId,
          apiKeyId: source.session.apiKeyId,
          coreSessionId: source.session.coreSessionId,
          modelVersion: cost.modelVersion ?? requestedModel,
          lastEventType: cost.lastEventType,
          inputTokens: cost.inputTokens,
          outputTokens: cost.outputTokens,
          cacheReadInputTokens: cost.cacheReadInputTokens,
          cacheCreationInputTokens: cost.cacheCreationInputTokens,
          estimatedCredits: estimatedCredits.toString(),
          estimateBasis: hasUsage ? 'token-rates' : 'missing-usage-floor',
        },
      );
      return;
    }
    if (cost.gatewayGenerationId) {
      try {
        await recordPendingSessionGeneration(usageRequestId, {
          ...admissionReceiptMetadata(
            wireApi,
            requestedModel,
            attribution,
            source,
          ),
          gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
          gatewayGenerationId: cost.gatewayGenerationId,
        });
      } catch (error) {
        logger.error(
          'Failed to persist gateway generation identity at stream completion',
          {
            error,
            requestId,
            usageRequestId,
            gatewayGenerationId: cost.gatewayGenerationId,
          },
        );
      }
      logger.warn(
        'Gateway cost missing after stream; retaining receipt for generation recovery',
        {
          source: 'canopy',
          requestId,
          usageRequestId,
          userId: source.userId,
          wireApi,
          modelVersion: cost.modelVersion ?? requestedModel,
          lastEventType: cost.lastEventType,
          inputTokens: cost.inputTokens,
          outputTokens: cost.outputTokens,
          cacheReadInputTokens: cost.cacheReadInputTokens,
          cacheCreationInputTokens: cost.cacheCreationInputTokens,
          gatewayGenerationId: cost.gatewayGenerationId,
        },
      );
      return;
    }
    await removePendingDebitReceipt(source, usageRequestId, requestId);
    logger.error('Gateway cost missing after stream; skipping debit', {
      source: 'canopy',
      userId: source.userId,
      wireApi,
      modelVersion: cost.modelVersion ?? requestedModel,
      lastEventType: cost.lastEventType,
      inputTokens: cost.inputTokens,
      outputTokens: cost.outputTokens,
      cacheReadInputTokens: cost.cacheReadInputTokens,
      cacheCreationInputTokens: cost.cacheCreationInputTokens,
      requestId,
      usageRequestId,
    });
    return;
  }
  const capturedDetails = capturedDebitDetails(
    cost,
    wireApi,
    attribution,
    source,
  );
  try {
    await updatePendingSessionDebitReceipt({
      usageRequestId,
      userId: source.userId,
      apiKeyId: source.session?.apiKeyId ?? null,
      coreSessionId: source.session?.coreSessionId ?? null,
      ...capturedDetails,
      sessionSpendCredits: source.session
        ? capturedDetails.amountCredits.minus(
            reservedCredits ?? new Prisma.Decimal(0),
          )
        : new Prisma.Decimal(0),
    });
  } catch (error) {
    logger.error('Failed to update proxy debit receipt', {
      source: 'canopy',
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
      amountCredits: capturedDetails.amountCredits.toString(),
    });
    return;
  }
  try {
    await debitCanopyWithFallback(
      source,
      cost,
      wireApi,
      usageRequestId,
      attribution,
      true,
    );
  } catch (error) {
    logger.error('Failed to debit AI credits after delivered turn', {
      source: 'canopy',
      error,
      requestId,
      usageRequestId,
      debitRecoverable: true,
    });
    return;
  }
  await removePendingDebitReceipt(source, usageRequestId, requestId);
}

function isClientAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'ResponseAborted' || error.name === 'AbortError')
  );
}

async function handleCostCaptureFailure(
  source: BilledSource,
  extractor: GatewayCostExtractor,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  requestId: string,
  requestedModel: string | undefined,
  reservedCredits: Prisma.Decimal | null,
  error: unknown,
  clientAborted: boolean,
): Promise<void> {
  const message = 'Stream cost capture failed; reconciling durable receipt';
  const fields = {
    source: 'canopy',
    error,
    clientAborted,
    requestId,
    usageRequestId,
    coreSessionId: source.session?.coreSessionId,
  };
  if (clientAborted) {
    logger.warn(message, fields);
  } else {
    logger.error(message, fields);
  }
  await debitCapturedCost(
    source,
    extractor.result,
    wireApi,
    usageRequestId,
    attribution,
    requestId,
    requestedModel,
    reservedCredits,
  );
}

function gateRequestBody(
  body: ReadableStream<Uint8Array>,
  admission: Promise<boolean>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!(await admission)) {
          void reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

type UpstreamResult = { response: Response } | { error: unknown };

async function discardUpstream(
  upstream: Promise<UpstreamResult>,
): Promise<void> {
  const result = await upstream;
  if ('response' in result)
    await result.response.body?.cancel().catch(() => {});
}

export function proxyToGateway(
  options: ProxyToGatewayOptions,
): Promise<Response> {
  return measureProxyPreFetch(() => forwardToGateway(options));
}

async function forwardToGateway(
  options: ProxyToGatewayOptions,
): Promise<Response> {
  const { request, wireApi, pathSegments, source, attributionTags } = options;
  const requestId = getRequestId() ?? crypto.randomUUID();
  const unbilledCountTokens = isUnbilledCountTokensPath(pathSegments);

  const attributionEmail = source.email;
  const guardPolicy = inFlightPolicy(source);
  const usageRequestId = crypto.randomUUID();
  const pipelineRun = await readPipelineRunAttribution(request, source);
  const attribution: ProxyAttribution = {
    ...readProxyAttribution(request),
    ...(pipelineRun !== undefined ? { pipelineRun } : {}),
  };

  const parsed = await readStreamingPayload(request, unbilledCountTokens);
  if (!parsed.ok) return withCorrelation(parsed.response, requestId);
  const modelId =
    typeof parsed.payload.model === 'string' ? parsed.payload.model : undefined;

  const cloudGateway = await resolveCloudGatewayRoute({
    source,
    wireApi,
    modelId,
    requestId,
  });
  if (cloudGateway.kind === 'refused')
    return withCorrelation(cloudGateway.response, requestId);
  if (cloudGateway.kind === 'owner_refused')
    return workOwnerRefusedResponse(cloudGateway.refusal, requestId);
  if (cloudGateway.kind === 'byog' || cloudGateway.kind === 'provider_key') {
    request.signal.throwIfAborted();
    const slotError = acquireInFlightGatewaySlot(guardPolicy, {
      requestId,
      userId: source.userId,
      wireApi,
      coreSessionId: source.session?.coreSessionId,
    });
    if (slotError) return withCorrelation(slotError, requestId);
    return withCorrelation(
      await forwardToOwnModelUpstream({
        target:
          cloudGateway.kind === 'byog'
            ? { kind: 'gateway', ...cloudGateway.target }
            : { kind: 'provider_key', ...cloudGateway.target },
        request,
        wireApi,
        pathSegments,
        bodyScanMode: parsed.bodyScanMode,
        requestId,
        release: () => releaseInFlightGatewaySlot(guardPolicy.key),
        onTransmit: () => {
          options.deliveryMarker.transmitted = true;
        },
      }),
      requestId,
    );
  }

  let accessOwnerPromise: Promise<WorkOwnerResolution> | undefined;
  if (
    !source.isGuest &&
    !isGuestAllowedModelId(modelId) &&
    (!source.modelLibraryRequiresPurchase ||
      (await source.modelLibraryRequiresPurchase()))
  ) {
    accessOwnerPromise = source.resolveWorkOwner
      ? source.resolveWorkOwner()
      : Promise.resolve(
          source.workOwner ?? { status: 'missing', reason: 'no-claim' },
        );
    const owner = await accessOwnerPromise;
    if (owner.status === 'refused')
      return workOwnerRefusedResponse(owner, requestId);
    source.workOwner = owner;
    const access = await source.resolveModelLibraryAccess(
      owner.status === 'verified' ? owner.owner : { kind: 'personal' },
    );
    if (access !== 'unlocked')
      return withCorrelation(
        Response.json(
          {
            error: {
              canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
              code: 'model_locked',
              recovery: 'add_credits',
              message: 'This model needs an AI Credit purchase.',
              correlation_id: requestId,
            },
          },
          { status: 403 },
        ),
        requestId,
      );
  }
  if (source.isGuest && !isGuestAllowedModelId(modelId)) {
    return guestModelNotAllowedResponse(requestId);
  }

  if (
    !source.resolveFunding &&
    (await isModelBlockedForUser(
      source.userId,
      modelId,
      source.user
        ? await resolvePolicyOwner(
            source.user,
            source.workOwner?.status === 'verified'
              ? source.workOwner.owner
              : undefined,
          )
        : undefined,
    ))
  ) {
    return withCorrelation(
      Response.json(
        {
          error: 'This model is blocked by your organization policy.',
          code: 'model_policy_blocked',
        },
        { status: 403 },
      ),
      requestId,
    );
  }

  const strictTools = await isStrictToolSchemaGatewayModel(modelId);
  if (strictTools && wireApi !== 'responses') {
    logger.warn('strict_tool_schema_route_unsupported', {
      requestId,
      wireApi,
      model: modelId,
    });
    return strictToolSchemaRouteUnsupportedResponse(requestId);
  }
  const historyOrder =
    wireApi === 'responses' && isGatewayTranslatedResponsesModel(modelId);
  const gemini = isGeminiGatewayModel(modelId);
  let bufferedRequest: BufferedRequest | undefined;
  if (strictTools || historyOrder || gemini) {
    const prepared = await prepareBufferedRequest(
      request,
      wireApi,
      parsed.bodyScanMode,
      requestId,
      modelId,
      { strictTools, historyOrder, gemini },
    );
    if (!prepared.ok) return prepared.response;
    bufferedRequest = prepared.request;
  }

  request.signal.throwIfAborted();
  const apiKey = requireGatewayApiKey();

  const inFlightError = acquireInFlightGatewaySlot(guardPolicy, {
    requestId,
    userId: source.userId,
    wireApi,
    coreSessionId: source.session?.coreSessionId,
  });
  if (inFlightError) return withCorrelation(inFlightError, requestId);

  let slotReleased = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    releaseInFlightGatewaySlot(guardPolicy.key);
  };
  const admissionCredits = !unbilledCountTokens
    ? sessionReservationCredits()
    : null;
  const reservedCredits = source.session ? admissionCredits : null;
  const upstreamAbort = new AbortController();
  const headersAbort = new AbortController();
  const terminationSignal = AbortSignal.any([
    request.signal,
    headersAbort.signal,
  ]);
  const forwardingSignal = AbortSignal.any([
    terminationSignal,
    upstreamAbort.signal,
  ]);
  const headersTimeout = new DOMException(
    'AI Credits upstream headers deadline exceeded',
    'TimeoutError',
  );
  let headersTimer: ReturnType<typeof setTimeout> | undefined;
  let admissionTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHeadersTimer = (): void => {
    clearTimeout(headersTimer);
    headersTimer = undefined;
  };
  const clearAdmissionTimer = (): void => {
    clearTimeout(admissionTimer);
    admissionTimer = undefined;
  };
  let terminal = false;
  let releaseBody: (allowed: boolean) => void = () => {};
  const needsAdmission = Boolean(
    source.resolveFunding || source.resolveWorkOwner || admissionCredits,
  );
  let bodyAdmitted = !needsAdmission;
  const bodyAdmission = new Promise<boolean>((resolve) => {
    releaseBody = resolve;
  });
  const scannedBody = bufferedRequest
    ? bufferedRequest.body
    : parsed.bodyScanMode === 'prefix'
      ? guardRoutingFields(request.body)
      : request.body;
  const routingEdits = planOpenAiRoutingEdits({
    request,
    wireApi,
    modelId,
    userExternalId: source.user?.externalId,
  });
  const body =
    routingEdits && scannedBody
      ? scannedBody.pipeThrough(
          createOpenAiRoutingBodyEditor(routingEdits, (report) => {
            if (report.skipReason)
              logger.warn('llm_proxy_openai_routing_skipped', {
                requestId,
                model: modelId,
                ...report,
              });
          }),
        )
      : scannedBody;
  const inlineToolObserver =
    wireApi === 'anthropic-messages' && body
      ? observeInlineToolDefinitions(body)
      : null;
  const observedBody = inlineToolObserver?.body ?? body;
  const gatedBody =
    needsAdmission && observedBody
      ? gateRequestBody(observedBody, bodyAdmission)
      : observedBody;
  let upstreamUrl: string;
  let upstreamInit: RequestInit & { duplex?: 'half' };
  try {
    const search = new URL(request.url).search;
    upstreamUrl = buildUpstreamUrl(wireApi, pathSegments, search);

    upstreamInit = {
      method: request.method,
      headers: buildUpstreamHeaders(request, apiKey, attributionEmail, [
        ...(attributionTags ?? []),
        ...pipelineRunTags(attribution.pipelineRun),
        ...(source.session?.coreSessionId
          ? [encodeURIComponent(source.session.coreSessionId)]
          : []),
      ]),
      body: gatedBody,
      duplex: 'half',
      signal: forwardingSignal,
    };
  } catch (error) {
    releaseSlot();
    releaseBody(false);
    void gatedBody?.cancel().catch(() => {});
    throw error;
  }
  let admissionReserved = false;
  const reserve = async (): Promise<Response | null> => {
    if (!admissionCredits) return null;
    try {
      if (!source.session) {
        await recordProxyAdmissionReceipt({
          usageRequestId,
          userId: source.userId,
          amountCredits: admissionCredits,
          metadata: admissionReceiptMetadata(
            wireApi,
            modelId,
            attribution,
            source,
          ),
          fundingOrganizationId: source.fundingOrganizationId,
        });
        admissionReserved = true;
        return null;
      }
      const reserved =
        source.session.ceilingCredits !== null &&
        (await reserveSessionSpendWithReceipt({
          usageRequestId,
          userId: source.userId,
          apiKeyId: source.session.apiKeyId,
          coreSessionId: source.session.coreSessionId,
          amountCredits: admissionCredits,
          ceilingCredits: new Prisma.Decimal(source.session.ceilingCredits),
          metadata: admissionReceiptMetadata(
            wireApi,
            modelId,
            attribution,
            source,
          ),
          fundingOrganizationId: source.fundingOrganizationId,
        }));
      if (reserved) {
        admissionReserved = true;
        return null;
      }
      upstreamAbort.abort();
      return sessionBudgetExhaustedResponse();
    } catch (error) {
      upstreamAbort.abort();
      logger.error('Failed to persist proxy admission receipt', {
        error,
        requestId,
        usageRequestId,
        coreSessionId: source.session?.coreSessionId,
      });
      return sessionReceiptUnavailableResponse(requestId);
    }
  };
  let cancellation: Promise<void> | undefined;
  const cancelUnsentAdmission = (): Promise<void> | undefined => {
    if (!admissionReserved || bodyAdmitted) return undefined;
    cancellation ??= cancelNeverDeliveredAdmission(
      source,
      admissionCredits,
      usageRequestId,
      requestId,
    );
    return cancellation;
  };
  const admit = async (): Promise<Response | null> => {
    try {
      if (source.resolveFunding || source.resolveWorkOwner) {
        const ownerPromise =
          accessOwnerPromise ??
          (source.resolveWorkOwner
            ? source.resolveWorkOwner()
            : Promise.resolve(
                source.workOwner ?? {
                  status: 'missing' as const,
                  reason: 'no-claim' as const,
                },
              ));
        const policyOwnerPromise = ownerPromise.then((resolution) =>
          source.user
            ? resolvePolicyOwner(
                source.user,
                resolution.status === 'verified' ? resolution.owner : undefined,
              )
            : undefined,
        );
        const [funded, blocked, workOwner] = await Promise.all([
          source.resolveFunding
            ? source.resolveFunding(ownerPromise)
            : {
                funded: true as const,
                fundingOrganizationId: source.fundingOrganizationId,
              },
          source.resolveFunding
            ? policyOwnerPromise.then((owner) =>
                isModelBlockedForUser(source.userId, modelId, owner),
              )
            : false,
          ownerPromise,
        ]);
        forwardingSignal.throwIfAborted();
        if (workOwner?.status === 'refused') {
          return workOwnerRefusedResponse(workOwner, requestId);
        }
        source.workOwner = workOwner;
        if (!funded.funded || blocked) {
          if (!funded.funded) {
            logger.warn('ai_credits_funding_refused', {
              requestId,
              userId: source.userId,
              reason: funded.reason,
              workOwner,
            });
          }
          return !funded.funded
            ? noBillingSourceResponse({ reason: funded.reason })
            : withCorrelation(
                Response.json(
                  {
                    error: 'This model is blocked by your organization policy.',
                    code: 'model_policy_blocked',
                  },
                  { status: 403 },
                ),
                requestId,
              );
        }
        source.fundingOrganizationId = funded.fundingOrganizationId;
      }
      forwardingSignal.throwIfAborted();
      const reservationError = await reserve();
      if (terminal) forwardingSignal.throwIfAborted();
      if (reservationError) return reservationError;
      forwardingSignal.throwIfAborted();
      bodyAdmitted = true;
      releaseBody(true);
      return null;
    } finally {
      clearAdmissionTimer();
      if (terminal) await cancelUnsentAdmission();
    }
  };
  let upstreamResponse: Response;
  let upstream: Promise<UpstreamResult> | undefined;
  let onTermination = (): void => {};
  try {
    const preFetch = finishProxyPreFetch();
    const remainingMs =
      AI_CREDITS_UPSTREAM_HEADERS_TIMEOUT_MS - preFetch.preFetchMs;
    if (remainingMs <= 0) headersAbort.abort(headersTimeout);
    terminationSignal.throwIfAborted();
    const terminated = new Promise<never>((_resolve, reject) => {
      onTermination = (): void => {
        terminal = true;
        releaseBody(false);
        releaseSlot();
        reject(terminationSignal.reason);
      };
      terminationSignal.addEventListener('abort', onTermination, {
        once: true,
      });
    });
    void terminated.catch(() => {});
    headersTimer = setTimeout(() => {
      headersAbort.abort(headersTimeout);
    }, remainingMs);
    admissionTimer = setTimeout(() => {
      headersAbort.abort(headersTimeout);
    }, remainingMs);
    options.deliveryMarker.transmitted = true;
    logger.info('llm_proxy_pre_fetch', {
      requestId,
      ...preFetch,
      bodyScanMode: parsed.bodyScanMode,
      ...attribution,
    });
    upstream = fetch(upstreamUrl, upstreamInit).then(
      (response) => {
        clearHeadersTimer();
        return { response };
      },
      (error: unknown) => {
        clearHeadersTimer();
        return { error };
      },
    );
    const upstreamFailure = upstream.then((result): Promise<never> => {
      if ('error' in result) return Promise.reject(result.error);
      return new Promise(() => {});
    });
    const refusal = await Promise.race([admit(), terminated, upstreamFailure]);
    if (refusal) {
      terminal = true;
      upstreamAbort.abort();
      releaseBody(false);
      releaseSlot();
      void discardUpstream(upstream);
      return refusal;
    }
    const result = await Promise.race([upstream, terminated]);
    if ('error' in result) throw result.error;
    upstreamResponse = result.response;
  } catch (error) {
    terminal = true;
    clearHeadersTimer();
    releaseSlot();
    const timedOut = error === headersTimeout;
    if (timedOut) {
      logger.warn('AI Credits gateway headers deadline exceeded', {
        requestId,
        usageRequestId,
        delivery:
          bodyAdmitted && options.deliveryMarker.transmitted
            ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
            : AI_CREDITS_GATEWAY_DELIVERY.notSent,
      });
    }

    if (!bodyAdmitted) {
      options.deliveryMarker.transmitted = false;
      upstreamAbort.abort();
      releaseBody(false);
      if (upstream) void discardUpstream(upstream);
      if (timedOut) void cancelUnsentAdmission();
      else await cancelUnsentAdmission();
      if (timedOut) return headersTimeoutResponse(requestId, false);
      throw error;
    }
    if (timedOut) {
      if (upstream) void discardUpstream(upstream);
      return headersTimeoutResponse(
        requestId,
        options.deliveryMarker.transmitted,
      );
    }
    if (isDuplicateRoutingFieldError(error)) {
      await cancelNeverDeliveredAdmission(
        source,
        admissionCredits,
        usageRequestId,
        requestId,
      );
      logger.warn('Gateway request rejected for a duplicate routing field', {
        requestId,
      });
      return withCorrelation(
        Response.json(
          { error: 'Duplicate LLM routing field' },
          { status: 400 },
        ),
        requestId,
      );
    }
    const delivery = classifyGatewayDelivery(error);
    if (delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent) {
      await cancelNeverDeliveredAdmission(
        source,
        admissionCredits,
        usageRequestId,
        requestId,
      );
    }
    logger.error('Gateway request failed before response', {
      requestId,
      delivery,
      error,
    });
    return withCorrelation(
      new Response(
        proxyFailureBody({
          code:
            delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent
              ? 'upstream_unavailable'
              : 'proxy_internal_error',
          message: 'AI Credits gateway is unreachable.',
          correlationId: requestId,
        }),
        {
          status: 502,
          headers: {
            'content-type': 'application/json',
            [AI_CREDITS_GATEWAY_DELIVERY.header]: delivery,
          },
        },
      ),
      requestId,
    );
  } finally {
    clearHeadersTimer();
    clearAdmissionTimer();
    terminationSignal.removeEventListener('abort', onTermination);
  }

  let responseHeaders: Headers;
  try {
    responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.delete('content-length');
    responseHeaders.set('cache-control', 'no-cache, no-transform');
    const encodings = responseHeaders
      .get('content-encoding')
      ?.toLowerCase()
      .split(',')
      .map((value) => value.trim());
    if (
      upstreamResponse.body &&
      encodings?.every(
        (encoding) =>
          ['gzip', 'x-gzip', 'deflate', 'br'].includes(encoding) ||
          (encoding === 'zstd' && 'createZstdDecompress' in zlib),
      )
    ) {
      responseHeaders.delete('content-encoding');
    }
    responseHeaders.delete(AI_CREDITS_GATEWAY_DELIVERY.header);
  } catch (error) {
    releaseSlot();
    throw error;
  }

  if (!upstreamResponse.ok || !upstreamResponse.body) {
    releaseSlot();
    if (upstreamResponse.ok && !upstreamResponse.body && !source.session) {
      await removePendingDebitReceipt(source, usageRequestId, requestId);
    }
    const session = source.session;
    const reservation = admissionCredits;
    const logRetainedRejection = (
      detail:
        | { body: 'empty' | 'non-json' | 'unreadable' }
        | {
            body: 'parsed';
            errorType?: string;
            errorCode?: string;
            hasGenerationId: boolean;
          },
    ): void => {
      logger.warn('Gateway rejection retained as unpriced receipt', {
        requestId,
        usageRequestId,
        status: upstreamResponse.status,
        hasGenerationId: false,
        ...detail,
      });
    };
    if (
      !upstreamResponse.ok &&
      upstreamResponse.body &&
      reservation &&
      upstreamResponse.headers.get('content-type')?.includes('application/json')
    ) {
      try {
        void readGatewayErrorPayload(upstreamResponse.clone())
          .then(async (payload) => {
            if (payload === undefined) {
              logRetainedRejection({ body: 'unreadable' });
              return;
            }
            if (
              isDefinitiveGatewayRejection(upstreamResponse.status, payload)
            ) {
              await cancelNeverDeliveredAdmission(
                source,
                reservation,
                usageRequestId,
                requestId,
              );
              return;
            }
            const errorCost = new GatewayCostExtractor(wireApi);
            errorCost.observe(payload);
            const cost = errorCost.result;
            const gatewayCostUsd = readGatewayCostUsdFromCompletion(payload);
            if (gatewayCostUsd === undefined || gatewayCostUsd < 0) {
              logRetainedRejection({
                body: 'parsed',
                ...readGatewayErrorIdentity(payload),
                hasGenerationId: Boolean(cost.gatewayGenerationId),
              });
              if (cost.gatewayGenerationId) {
                await recordPendingSessionGeneration(usageRequestId, {
                  ...admissionReceiptMetadata(
                    wireApi,
                    modelId,
                    attribution,
                    source,
                  ),
                  gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
                  gatewayGenerationId: cost.gatewayGenerationId,
                });
              }
              return;
            }
            const details = capturedDebitDetails(
              { ...cost, gatewayCostUsd },
              wireApi,
              attribution,
              source,
            );
            await updatePendingSessionDebitReceipt({
              usageRequestId,
              userId: source.userId,
              apiKeyId: session?.apiKeyId ?? null,
              coreSessionId: session?.coreSessionId ?? null,
              ...details,
              sessionSpendCredits: session
                ? details.amountCredits.minus(reservation)
                : new Prisma.Decimal(0),
            });
          })
          .catch((error) => {
            logger.error('Failed to reconcile gateway rejection receipt', {
              requestId,
              usageRequestId,
              error,
            });
          });
      } catch (error) {
        logger.error('Failed to inspect gateway rejection response', {
          requestId,
          usageRequestId,
          error,
        });
      }
    } else if (!upstreamResponse.ok && reservation) {
      logRetainedRejection({
        body: upstreamResponse.body ? 'non-json' : 'empty',
      });
    }
    const relayed = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
    if (inlineToolObserver?.sawInlineToolDefinition()) {
      const reworded = await rewordInlineToolDefinitionRejection(
        relayed,
        responseHeaders,
      );
      if (reworded !== relayed) {
        logger.info('anthropic_inline_tool_rejection_reworded', {
          requestId,
          model: modelId,
        });
      }
      return withCorrelation(reworded, requestId);
    }
    return withCorrelation(relayed, requestId);
  }

  if (unbilledCountTokens) {
    releaseSlot();
    return withCorrelation(
      new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers: responseHeaders,
      }),
      requestId,
    );
  }

  let clientStream: ReadableStream<Uint8Array>;
  let captureStream: ReadableStream<Uint8Array>;
  let extractor: GatewayCostExtractor;
  try {
    extractor = new GatewayCostExtractor(wireApi);
    [clientStream, captureStream] = upstreamResponse.body.tee();
  } catch (error) {
    releaseSlot();
    throw error;
  }

  void captureCostFromStream(
    captureStream,
    extractor,
    async (gatewayGenerationId) => {
      await recordPendingSessionGeneration(usageRequestId, {
        ...admissionReceiptMetadata(wireApi, modelId, attribution, source),
        gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
        gatewayGenerationId,
      });
    },
  )
    .then(() =>
      debitCapturedCost(
        source,
        extractor.result,
        wireApi,
        usageRequestId,
        attribution,
        requestId,
        modelId,
        reservedCredits,
      ),
    )
    .catch((error) =>
      handleCostCaptureFailure(
        source,
        extractor,
        wireApi,
        usageRequestId,
        attribution,
        requestId,
        modelId,
        reservedCredits,
        error,
        request.signal.aborted || isClientAbortError(error),
      ),
    )
    .finally(() => {
      releaseSlot();
    });

  const strictTransform = bufferedRequest?.strictTools
    ? strictResponsesTransform(responseHeaders, bufferedRequest.strictTools)
    : null;
  return withCorrelation(
    new Response(
      strictTransform
        ? clientStream.pipeThrough(strictTransform)
        : clientStream,
      {
        status: upstreamResponse.status,
        headers: responseHeaders,
      },
    ),
    requestId,
  );
}
