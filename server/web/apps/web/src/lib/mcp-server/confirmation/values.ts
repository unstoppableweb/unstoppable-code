import { z } from 'zod';
import {
  Prisma,
  type AgentPendingActionStatus,
  type AgentConfirmationClass,
  type AgentCoreErrorKind,
  type AgentRetryAdvice,
} from '../../../../generated/client';
import type {
  ExternalAgentPendingActionStatus,
  ExternalAgentToolResult,
} from '@canopy/protocol/external-agents';
import type {
  ConfirmationClass,
  CoreErrorKind,
} from '@/lib/oauth-server/contract';
import {
  toolError,
  toolErrorResult,
  type McpToolResult,
  type RetryAdvice,
} from '../tool-errors';
import type { ConfirmationDescriptor } from '../types';

export const DECISION_WINDOW_MS = 10 * 60 * 1000;
export const OUTCOME_RETENTION_MS = 24 * 60 * 60 * 1000;
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const CONFIRMATION_WAIT_MS = 25_000;
export const MAX_OPEN_ACTIONS = 5;
export const MAX_JSON_BYTES = 65_536;

export const STATUS: Record<
  AgentPendingActionStatus,
  ExternalAgentPendingActionStatus
> = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  EXECUTED: 'executed',
  FAILED: 'failed',
  DECLINED: 'declined',
  EXPIRED: 'expired',
};
export const CLASS: Record<ConfirmationClass, AgentConfirmationClass> = {
  profile: 'PROFILE',
  settings: 'SETTINGS',
  membership: 'MEMBERSHIP',
  sharing: 'SHARING',
  content: 'CONTENT',
  task: 'TASK',
  pipeline: 'PIPELINE',
  destructive: 'DESTRUCTIVE',
};
export const ERROR_KIND: Record<CoreErrorKind, AgentCoreErrorKind> = {
  invalid_argument: 'INVALID_ARGUMENT',
  unauthenticated: 'UNAUTHENTICATED',
  permission_denied: 'PERMISSION_DENIED',
  not_found: 'NOT_FOUND',
  already_exists: 'ALREADY_EXISTS',
  conflict: 'CONFLICT',
  failed_precondition: 'FAILED_PRECONDITION',
  capability_unavailable: 'CAPABILITY_UNAVAILABLE',
  cancelled: 'CANCELLED',
  deadline_exceeded: 'DEADLINE_EXCEEDED',
  unavailable: 'UNAVAILABLE',
  resource_exhausted: 'RESOURCE_EXHAUSTED',
  internal: 'INTERNAL',
};
export const RETRY: Record<RetryAdvice, AgentRetryAdvice> = {
  never: 'NEVER',
  same_request: 'SAME_REQUEST',
  same_idempotency_key: 'SAME_IDEMPOTENCY_KEY',
  after_refresh: 'AFTER_REFRESH',
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reject non-JSON data instead of coercing anything after validation/hash. */
function jsonValue(value: unknown): Prisma.InputJsonValue | null {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (isRecord(value)) return jsonObject(value);
  throw new Error('Confirmation arguments must be JSON');
}
export function jsonObject(
  value: Record<string, unknown>,
): Prisma.InputJsonObject {
  const result: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, entry] of Object.entries(value))
    result[key] = jsonValue(entry);
  return result;
}

const resultSchema = z.object({
  resultType: z.literal('complete'),
  content: z
    .array(
      z.object({ type: z.literal('text'), text: z.string().min(1).max(8192) }),
    )
    .min(1)
    .max(10),
  structuredContent: z.record(z.string(), z.unknown()),
  isError: z.boolean(),
});
// shortcut: only outcomes stored before tools returned shareUrl carry
// sharePath; delete once OUTCOME_RETENTION_MS has passed after that deploy.
function withShareUrls(value: unknown, origin: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => withShareUrls(entry, origin));
  }
  return isRecord(value) ? withShareUrlFields(value, origin) : value;
}
/** Replaces each stored `sharePath` with the absolute `shareUrl` tools now return. */
export function withShareUrlFields(
  value: Record<string, unknown>,
  origin: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'sharePath' && typeof entry === 'string') {
      result.shareUrl = new URL(entry, origin).href;
    } else {
      result[key] = withShareUrls(entry, origin);
    }
  }
  return result;
}
export function storedResult(value: unknown): ExternalAgentToolResult | null {
  const result = resultSchema.safeParse(value);
  return result.success ? result.data : null;
}
export function completeResult(result: McpToolResult): ExternalAgentToolResult {
  const value: ExternalAgentToolResult = { resultType: 'complete', ...result };
  const parsed = storedResult(value);
  if (
    parsed !== null &&
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_JSON_BYTES
  )
    return parsed;
  return {
    resultType: 'complete',
    ...toolErrorResult(
      toolError(
        'resource_exhausted',
        'The result is larger than this server returns in one call.',
      ),
    ),
  };
}

/** Names are authoritative prepare output, never labels supplied in arguments. */
export function resolvedAction(
  descriptor: ConfirmationDescriptor,
  targets: readonly { resourceKind: string; displayName: string }[],
): string {
  let action = descriptor.action;
  let replaced = false;
  for (const target of targets) {
    const marker = `{${target.resourceKind}}`;
    if (action.includes(marker)) {
      action = action.replaceAll(marker, target.displayName);
      replaced = true;
    }
  }
  if (!replaced && descriptor.targetResolvers.length > 0 && targets.length > 0)
    action = `${action}: ${targets.map((target) => target.displayName).join(', ')}`;
  return action.slice(0, 120);
}
