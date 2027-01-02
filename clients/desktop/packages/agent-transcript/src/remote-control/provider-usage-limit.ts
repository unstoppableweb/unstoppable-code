import { isAiCreditsFailureEventShape } from '../lib/transcript-parser';
import {
  isClaudeAuthenticationFailureMessage,
  readClaudeApiErrorStatus,
} from '../lib/provider-errors';
import {
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG,
  AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
  AI_CREDITS_PROXY_ERROR_MARKER,
  parseCanopyProxyError,
  type CanopyProxyError,
} from '@canopy/protocol';
import { normalizeEpochMs } from '../lib/epoch-ms';

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasCodexUsageLimitInfo(value: unknown): boolean {
  return (
    value === 'usageLimitExceeded' ||
    (isRecord(value) &&
      Object.prototype.hasOwnProperty.call(value, 'usageLimitExceeded'))
  );
}

function findNumericReset(value: unknown, depth = 0): number | undefined {
  if (depth > 5 || value === null || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findNumericReset(entry, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const record = value;
  if (typeof record.resetsAt === 'number' && Number.isFinite(record.resetsAt)) {
    return record.resetsAt;
  }
  for (const entry of Object.values(record)) {
    const found = findNumericReset(entry, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function detectClaudeQuotaReached(event: unknown): boolean {
  if (!isRecord(event)) return false;
  return (
    (event.type === 'assistant' && event.error === 'rate_limit') ||
    (event.type === 'result' &&
      event.is_error === true &&
      event.api_error_status === 429 &&
      !isClaudeAuthenticationFailureMessage(event.result))
  );
}

export function readClaudeQuotaResetsAt(event: unknown): number | undefined {
  if (!isRecord(event) || event.type !== 'rate_limit_event') return undefined;
  const info = event.rate_limit_info;
  if (!isRecord(info) || info.status !== 'rejected') return undefined;
  return typeof info.resetsAt === 'number'
    ? normalizeEpochMs(info.resetsAt)
    : undefined;
}

export function detectCodexQuotaReached(event: unknown): {
  reached: boolean;
  resetsAt?: number;
} {
  if (!isRecord(event) || event.type !== 'codex' || !isRecord(event.event)) {
    return { reached: false };
  }
  const providerEvent = event.event;
  const reached =
    providerEvent.type === 'rate_limit.reached' ||
    ((providerEvent.type === 'turn.failed' || providerEvent.type === 'error') &&
      (hasCodexUsageLimitInfo(providerEvent.codexErrorInfo) ||
        (isRecord(providerEvent.error) &&
          hasCodexUsageLimitInfo(providerEvent.error.codexErrorInfo))));
  if (!reached) return { reached: false };
  const rawResetsAt = findNumericReset(providerEvent);
  const resetsAt =
    rawResetsAt === undefined ? undefined : normalizeEpochMs(rawResetsAt);
  return {
    reached: true,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function isCodexUsageLimitResultFrame(event: unknown): boolean {
  return (
    isRecord(event) &&
    event.type === 'result' &&
    event.is_error === true &&
    event.subtype === 'codex_error' &&
    hasCodexUsageLimitInfo(event.codexErrorInfo)
  );
}

export function isProviderUsageLimitFrame(event: unknown): boolean {
  return (
    detectClaudeQuotaReached(event) ||
    detectCodexQuotaReached(event).reached ||
    isCodexUsageLimitResultFrame(event)
  );
}

export function hasClaudeProxyFailureEvidence(
  value: unknown,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string')
    return value.includes(AI_CREDITS_PROXY_ERROR_MARKER);
  if (Array.isArray(value))
    return value.some((entry) =>
      hasClaudeProxyFailureEvidence(entry, depth + 1),
    );
  if (!isRecord(value)) return false;
  if (
    value[AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG] === true ||
    'canopy_proxy' in value
  )
    return true;
  if (
    depth === 0 &&
    (value.code !== undefined ||
      value.error_code !== undefined ||
      (isRecord(value.error) && value.error.code !== undefined) ||
      (typeof value.error === 'string' &&
        [
          'authentication_failed',
          'rate_limit',
          'server_error',
          'overloaded_error',
          'oauth_organization_forbidden',
          'oauth_org_not_allowed',
          'account_on_hold',
          'verification_required',
          'overloaded',
          'invalid_request',
          'model_not_found',
          'max_output_tokens',
          'cloud_credential_error',
        ].includes(value.error)))
  )
    return true;
  return Object.values(value).some((entry) =>
    hasClaudeProxyFailureEvidence(entry, depth + 1),
  );
}

function claudeHostedErrorMessage(event: UnknownRecord): string | undefined {
  if (typeof event.result === 'string' && event.result.trim())
    return event.result;
  if (
    isRecord(event.error) &&
    typeof event.error.message === 'string' &&
    event.error.message.trim()
  )
    return event.error.message;
  if (typeof event.message === 'string' && event.message.trim())
    return event.message;
  if (isRecord(event.message) && Array.isArray(event.message.content)) {
    const text = event.message.content
      .filter(isRecord)
      .filter(
        (block) => block.type === 'text' && typeof block.text === 'string',
      )
      .map((block) => block.text)
      .join('\n');
    if (text.trim()) return text;
  }
  return typeof event.error === 'string' ? event.error : undefined;
}

export function detectClaudeHostedNoBillingSource(
  event: unknown,
): CanopyProxyError | null {
  if (!isRecord(event) || !isAiCreditsFailureEventShape(event, 'claude'))
    return null;
  const message = claudeHostedErrorMessage(event)?.trim();
  const renderedStatus = /^API Error: (\d{3})\b/.exec(message ?? '');
  const status =
    'api_error_status' in event
      ? readClaudeApiErrorStatus(event)
      : renderedStatus
        ? Number(renderedStatus[1])
        : undefined;
  const parsed = message ? parseCanopyProxyError(message) : null;
  if (
    parsed &&
    (parsed.code !== 'proxy_internal_error' || /"code"\s*:/.test(message ?? ''))
  )
    return parsed;
  if (status === 401 || status === 503) {
    return {
      code: status === 401 ? 'credentials_unavailable' : 'upstream_unavailable',
      message: null,
      correlationId: parsed?.correlationId ?? null,
    };
  }
  if (parsed) return parsed;
  if (hasClaudeProxyFailureEvidence(event)) return null;
  const prefixedMessage = `API Error: 402 ${AI_CREDITS_NO_BILLING_SOURCE_MESSAGE}`;
  if (
    message !== AI_CREDITS_NO_BILLING_SOURCE_MESSAGE &&
    message !== prefixedMessage
  )
    return null;
  const billingStatus =
    event.type === 'assistant' && !('api_error_status' in event)
      ? message === prefixedMessage
        ? 402
        : undefined
      : readClaudeApiErrorStatus(event);
  if (billingStatus !== 402) return null;
  if (typeof event.result === 'string') {
    const renderedStatus = /^API Error: (\d{3})\b/.exec(event.result.trim());
    if (renderedStatus && renderedStatus[1] !== '402') return null;
  }
  return {
    code: 'no_billing_source',
    message: AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
    correlationId: null,
  };
}
