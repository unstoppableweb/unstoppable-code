import type {
  AiGatewayHarness,
  AiGatewayModelFamily,
  AiGatewayThinkingLevel,
  AiGatewayToolSchemaProfile,
} from '../ai-gateway-models';
import type { AiGatewayKind } from '../model-gateway/presets';

export const GATEWAY_TURN_FAILED_EVENT_TYPE = 'canopy_gateway_turn_failed';

export type GatewayTurnDelivery =
  | { stage: 'before-dispatch'; nothingSent: boolean; status?: number }
  | { stage: 'gateway-response'; nothingSent: false; status: number }
  | { stage: 'transport' | 'unknown'; nothingSent: false; status?: never };

export type GatewayTurnFailure = GatewayTurnDelivery & {
  turnUserMessageId: string;
  gatewayOrganizationId: string;
  gatewayName: string;
  providerErrorDetail?: string;
};

export type GatewayTurnFailedEventData = GatewayTurnFailure & {
  type: typeof GATEWAY_TURN_FAILED_EVENT_TYPE;
};

export const CLAUDE_AI_CREDITS_FALLBACK_ERROR_CODE =
  'claude_ai_credits_fallback_rejected';
export type ClaudeAiCreditsFallbackErrorCode =
  typeof CLAUDE_AI_CREDITS_FALLBACK_ERROR_CODE;

export function isClaudeAiCreditsFallbackErrorCode(
  value: unknown,
): value is ClaudeAiCreditsFallbackErrorCode {
  return value === CLAUDE_AI_CREDITS_FALLBACK_ERROR_CODE;
}

export interface GatewayModelConfig {
  gatewayId: string;
  family: AiGatewayModelFamily;
  recommendedHarness: AiGatewayHarness;
  gatewayOnly: boolean;
  contextWindow: number;
  supportsPromptCaching: boolean;
  supportsImages?: boolean;
  supportedThinkingLevels: AiGatewayThinkingLevel[];
  toolSchemaProfile: AiGatewayToolSchemaProfile;
  origin?: 'hosted' | 'org-gateway';
  baseUrl?: string;
  gatewayKind?: AiGatewayKind;
  organizationId?: string;
  aiGatewayId?: string;
  defaultAiGateway?: boolean;
  promptCachePassthrough?: boolean;
}

export interface GatewayModelEntry extends GatewayModelConfig {
  modelId: string;
}

export const AI_CREDITS_CONCURRENCY_GUARD = {
  httpStatus: 503,
  retryAfterMinSeconds: 2,
  retryAfterMaxSeconds: 5,
  markerHeader: 'x-canopy-ai-credits-guard',
  markerValue: 'concurrent-request-in-progress',
  bodyCode: 'ai_credits_concurrent_request_in_progress',
} as const;

export const AI_CREDITS_GATEWAY_DELIVERY = {
  header: 'x-canopy-gateway-delivery',
  notSent: 'not-sent',
  ambiguous: 'ambiguous',
} as const;

export const AI_CREDITS_CORRELATION_HEADER = 'x-canopy-request-id';

export const AI_CREDITS_PROXY_ERROR_MARKER = 'CANOPY_AI_CREDITS_PROXY';

export const AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG =
  'canopy_ai_credits_no_billing_source';

export const AI_CREDITS_SIGN_IN_RESOLVES_EVENT_FLAG =
  'canopy_ai_credits_sign_in_resolves';

export const AI_CREDITS_BILLING_OWNER_EVENT_FIELD =
  'canopy_ai_credits_billing_owner';

export const AI_CREDITS_NO_BILLING_SOURCE_MESSAGE =
  'AI Credits are unavailable for this request.';

export const AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE =
  'The cowork session credit budget is exhausted.';

export const AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE =
  "You're no longer in this organization, so its AI Credits can't be used here.";

export type CanopyProxyErrorCode =
  | 'credentials_unavailable'
  | 'guest_model_not_allowed'
  | 'model_locked'
  | 'invalid_request'
  | 'local_connection_interrupted'
  | 'no_billing_source'
  | 'proxy_internal_error'
  | 'session_budget_exhausted'
  | 'upstream_unavailable'
  | 'work_owner_not_member';

export type AiCreditsNoBillingSourceReason =
  | 'organization_pool_unavailable'
  | 'personal_wallet_empty';

export const GATEWAY_REQUEST_TOO_LARGE_REASON = 'request_too_large';

export const GATEWAY_REQUEST_TOO_LARGE_MESSAGE =
  'This request is larger than the gateway accepts.';

export type CanopyProxyErrorReason =
  | AiCreditsNoBillingSourceReason
  | typeof GATEWAY_REQUEST_TOO_LARGE_REASON;

export interface CanopyProxyError {
  code: CanopyProxyErrorCode;
  recovery?: 'sign_in' | 'add_credits';
  reason?: CanopyProxyErrorReason;
  message: string | null;
  correlationId: string | null;
}

const PROXY_ERROR_CODES: ReadonlySet<string> = new Set([
  'credentials_unavailable',
  'guest_model_not_allowed',
  'model_locked',
  'invalid_request',
  'local_connection_interrupted',
  'no_billing_source',
  'proxy_internal_error',
  'session_budget_exhausted',
  'upstream_unavailable',
  'work_owner_not_member',
]);

const PROXY_CODE_PATTERN = /"code"\s*:\s*"([a-z_]+)"/;
const PROXY_CORRELATION_ID_PATTERN = /"correlation_id"\s*:\s*"([^"]+)"/;
const PROXY_REASON_PATTERN = /"reason"\s*:\s*"([a-z_]+)"/;

function isProxyErrorCode(value: string): value is CanopyProxyErrorCode {
  return PROXY_ERROR_CODES.has(value);
}

function isProxyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readProxyString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readProxyErrorObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    if (!isProxyRecord(parsed)) {
      return null;
    }
    return isProxyRecord(parsed.error) ? parsed.error : null;
  } catch {
    return null;
  }
}

export function isCanopyProxyErrorBody(message: string): boolean {
  const raw = message
    .trim()
    .replace(/^(?:Error:\s*|API Error:\s*\d{3}\s*)/, '');
  if (!raw.startsWith('{') || !raw.includes(AI_CREDITS_PROXY_ERROR_MARKER))
    return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      isProxyRecord(parsed) &&
      isProxyRecord(parsed.error) &&
      parsed.error.canopy_proxy === AI_CREDITS_PROXY_ERROR_MARKER
    );
  } catch {
    return false;
  }
}

const HTTP_413_PREFIX_PATTERN =
  /(?:API Error:\s*|unexpected status\s+)413\b[^{\n]*$/;

function hasHttp413Prefix(message: string): boolean {
  const bodyStart = message.indexOf('{');
  return (
    bodyStart > 0 && HTTP_413_PREFIX_PATTERN.test(message.slice(0, bodyStart))
  );
}

function readProxyErrorReason(
  message: string,
  parsed: Record<string, unknown> | null,
  code: CanopyProxyErrorCode,
): CanopyProxyErrorReason | undefined {
  const raw = parsed
    ? readProxyString(parsed, 'reason')
    : (PROXY_REASON_PATTERN.exec(message)?.[1] ?? null);
  switch (raw) {
    case 'organization_pool_unavailable':
    case 'personal_wallet_empty':
      return raw;
    case GATEWAY_REQUEST_TOO_LARGE_REASON:
      return code === 'invalid_request' ? raw : undefined;
  }
  return code === 'invalid_request' && hasHttp413Prefix(message)
    ? GATEWAY_REQUEST_TOO_LARGE_REASON
    : undefined;
}

export function isGatewayRequestTooLarge(error: CanopyProxyError): boolean {
  return (
    error.code === 'invalid_request' &&
    error.reason === GATEWAY_REQUEST_TOO_LARGE_REASON
  );
}

export function parseCanopyProxyError(
  message: string,
): CanopyProxyError | null {
  if (!message.includes(AI_CREDITS_PROXY_ERROR_MARKER)) {
    return null;
  }
  const parsed = readProxyErrorObject(message);
  const rawCode =
    (parsed ? readProxyString(parsed, 'code') : null) ??
    PROXY_CODE_PATTERN.exec(message)?.[1] ??
    null;
  const code: CanopyProxyErrorCode =
    rawCode !== null && isProxyErrorCode(rawCode)
      ? rawCode
      : 'proxy_internal_error';
  const reason = readProxyErrorReason(message, parsed, code);
  return {
    code,
    ...(parsed?.recovery === 'sign_in' || parsed?.recovery === 'add_credits'
      ? { recovery: parsed.recovery }
      : {}),
    ...(reason ? { reason } : {}),
    message: parsed ? readProxyString(parsed, 'message') : null,
    correlationId:
      (parsed ? readProxyString(parsed, 'correlation_id') : null) ??
      PROXY_CORRELATION_ID_PATTERN.exec(message)?.[1] ??
      null,
  };
}

export type AiCreditsSource = 'unstoppable' | 'canopy';

export type WorkOwner =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
    };

export function refusedBillingOwner(owner: WorkOwner | undefined): {
  readonly [AI_CREDITS_BILLING_OWNER_EVENT_FIELD]?: string;
} {
  if (owner === undefined) return {};
  return {
    [AI_CREDITS_BILLING_OWNER_EVENT_FIELD]:
      owner.kind === 'personal'
        ? 'personal'
        : `org:${owner.organizationId.toLowerCase()}`,
  };
}

export const AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER = 'x-canopy-workspace';
export const AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER = 'x-canopy-worktree';
export const AI_CREDITS_WORK_OWNER_HEADER = 'x-canopy-work-owner';
export const AI_CREDITS_ORG_PROJECT_HEADER = 'x-canopy-org-project';

export const AI_CREDITS_PIPELINE_ROUTE_HEADER = 'x-canopy-pipeline-route';

export const AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX = 'pipeline-run:';

export const AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER =
  'x-canopy-codex-multi-agent-v2';

export interface AiCreditsOrgPoolFunding {
  orgId: string;
  orgName: string;
}

export interface AiCreditsBalance {
  email: string;
  credits: number;
  dailyDripCapCredits?: number;
  orgFundingAvailable?: boolean;
  eligible: boolean;
  source: AiCreditsSource;
  orgPool?: AiCreditsOrgPoolFunding | null;
}

export interface OrgAiCreditsSpendable {
  hasSpendableHeadroom: boolean;
  hasBalanceNow: boolean;
  canReplenish: boolean;
  orgCreditPoolCapable: boolean;
  balanceCredits?: number;
  balanceUsd?: number;
  hasPaymentMethodOnFile: boolean;
  billingActive: boolean;
}

export interface AiCreditsSubscription {
  email: string;
  active: boolean;
  plan?: string;
  status?: string;
  renewsAt?: string;
  source: AiCreditsSource;
  scope?: 'individual' | 'business';
  trial?: { active: boolean; endsAt: string };
}

export interface AiCreditsLedgerEntry {
  id: string;
  createdAt: string;
  credits: number;
  source?: string;
  description?: string;
  internalReason?: never;
  transactionType?: never;
  grantedByAdminId?: never;
}

export interface AiCreditsLedgerPage {
  email: string;
  entries: AiCreditsLedgerEntry[];
  nextCursor?: string;
}

export interface AiCreditsAdminLedgerEntry extends Omit<
  AiCreditsLedgerEntry,
  'internalReason' | 'transactionType' | 'grantedByAdminId'
> {
  internalReason: string;
  transactionType: string;
  grantedByAdminId: number | null;
}

export interface AiCreditsAdminLedgerPage {
  email: string;
  entries: AiCreditsAdminLedgerEntry[];
  nextCursor?: string;
}

export interface AiCreditsAccount {
  email: string;
  balanceCredits: number;
}

export interface AiCreditsAccountsPage {
  accounts: AiCreditsAccount[];
  nextCursor: number | null;
}
