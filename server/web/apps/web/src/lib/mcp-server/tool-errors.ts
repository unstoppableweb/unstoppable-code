import type { CoreErrorKind } from '@/lib/oauth-server/contract';

/**
 * Tool error envelope and delivery. Normative source:
 * docs/planning/2026-10-12-web-mcp-server/contracts/scopes-and-errors.md.
 */

export type RetryAdvice =
  | 'never'
  | 'same_request'
  | 'same_idempotency_key'
  | 'after_refresh';

/** Every code with its kind and default retry advice (scope_missing is HTTP 403 only). */
export const MCP_ERROR_CODES = {
  scope_missing: { kind: 'permission_denied', retry: 'after_refresh' },
  organization_policy_denied: { kind: 'permission_denied', retry: 'never' },
  host_offline: { kind: 'unavailable', retry: 'after_refresh' },
  connection_paused: { kind: 'failed_precondition', retry: 'after_refresh' },
  tool_disabled: { kind: 'permission_denied', retry: 'never' },
  organization_not_selected: { kind: 'permission_denied', retry: 'never' },
  project_not_selected: { kind: 'permission_denied', retry: 'never' },
  role_required: { kind: 'permission_denied', retry: 'never' },
  confirmation_required: { kind: 'failed_precondition', retry: 'same_request' },
  confirmation_declined: { kind: 'failed_precondition', retry: 'never' },
  remote_edit_refused: { kind: 'permission_denied', retry: 'never' },
  confirmation_expired: {
    kind: 'failed_precondition',
    retry: 'after_refresh',
  },
  inactive: { kind: 'failed_precondition', retry: 'after_refresh' },
  invalid_argument: { kind: 'invalid_argument', retry: 'never' },
  idempotency_conflict: { kind: 'conflict', retry: 'never' },
  not_found: { kind: 'not_found', retry: 'never' },
  already_exists: { kind: 'already_exists', retry: 'never' },
  conflict: { kind: 'conflict', retry: 'after_refresh' },
  branch_checked_out: { kind: 'conflict', retry: 'never' },
  host_unsupported: { kind: 'capability_unavailable', retry: 'never' },
  capability_missing: {
    kind: 'capability_unavailable',
    retry: 'after_refresh',
  },
  host_unreachable: { kind: 'unavailable', retry: 'same_request' },
  rate_limited: { kind: 'resource_exhausted', retry: 'after_refresh' },
  task_rate_limited: { kind: 'resource_exhausted', retry: 'after_refresh' },
  email_rate_limited: { kind: 'resource_exhausted', retry: 'after_refresh' },
  host_rate_limited: {
    kind: 'resource_exhausted',
    retry: 'after_refresh',
  },
  credit_ceiling_exceeded: {
    kind: 'resource_exhausted',
    retry: 'after_refresh',
  },
  insufficient_credits: { kind: 'resource_exhausted', retry: 'after_refresh' },
  resource_exhausted: { kind: 'resource_exhausted', retry: 'after_refresh' },
  host_outcome_unknown: {
    kind: 'deadline_exceeded',
    retry: 'same_idempotency_key',
  },
  host_in_progress: { kind: 'unavailable', retry: 'same_idempotency_key' },
  deadline_exceeded: { kind: 'deadline_exceeded', retry: 'same_request' },
  cancelled: { kind: 'cancelled', retry: 'never' },
  unavailable: { kind: 'unavailable', retry: 'same_request' },
  failed_precondition: { kind: 'failed_precondition', retry: 'after_refresh' },
  internal_error: { kind: 'internal', retry: 'never' },
} as const satisfies Record<
  string,
  { kind: CoreErrorKind; retry: RetryAdvice }
>;

export type McpErrorCode = keyof typeof MCP_ERROR_CODES;
export type ToolErrorCode = Exclude<McpErrorCode, 'scope_missing'>;

/** Codes whose safe retry depends on the operation (read vs keyed mutation). */
const OPERATION_DEPENDENT_RETRY: ReadonlySet<ToolErrorCode> = new Set([
  'deadline_exceeded',
  'unavailable',
]);

export type ToolErrorDetails = Record<string, string | number | boolean | null>;

export type ToolError = {
  kind: CoreErrorKind;
  code: ToolErrorCode;
  message: string;
  retry: RetryAdvice;
  details?: ToolErrorDetails;
  retryAfterSeconds?: number;
  pendingActionId?: string;
  confirmationUrl?: string;
  /** Where the person connects this computer for agents (`pairing_required`). */
  connectUrl?: string;
  expiresAt?: string;
  lastSeenAt?: string;
  receiptId?: string;
};

export type ToolErrorOptions = {
  details?: ToolErrorDetails;
  retryAfterSeconds?: number;
  /** For `deadline_exceeded` and `unavailable` on a keyed mutation. */
  keyedMutation?: boolean;
};

const DETAIL_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
/** Credential prefixes and absolute host paths never leave the server. */
const UNSAFE_DETAIL_PATTERN =
  /(camcp_(at|rt|ac)_|csk_|Bearer\s|^\/|[A-Za-z]:\\|\/Users\/|\/home\/)/;
const MAX_DETAIL_KEYS = 16;
const MAX_DETAIL_STRING = 512;
const MAX_MESSAGE_LENGTH = 1024;
const DEFAULT_TOOL_ERROR_MESSAGES: Partial<Record<ToolErrorCode, string>> = {
  branch_checked_out: 'The selected branch is already checked out.',
  host_in_progress:
    'The host is still working on this request; call the same tool again with the same idempotency key to get the result',
};

function safeDetails(details: ToolErrorDetails): ToolErrorDetails | undefined {
  const kept: ToolErrorDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (Object.keys(kept).length >= MAX_DETAIL_KEYS) break;
    if (!DETAIL_KEY_PATTERN.test(key)) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    if (
      typeof value === 'string' &&
      (value.length > MAX_DETAIL_STRING || UNSAFE_DETAIL_PATTERN.test(value))
    ) {
      continue;
    }
    kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** A ToolError whose kind and retry advice come from the frozen mapping. */
export function toolError(
  code: ToolErrorCode,
  message: string = DEFAULT_TOOL_ERROR_MESSAGES[code] ??
    'The call could not be completed.',
  options: ToolErrorOptions = {},
): ToolError {
  const mapping = MCP_ERROR_CODES[code];
  const retry: RetryAdvice =
    options.keyedMutation === true && OPERATION_DEPENDENT_RETRY.has(code)
      ? 'same_idempotency_key'
      : mapping.retry;
  const trimmed = message.trim().slice(0, MAX_MESSAGE_LENGTH);
  const error: ToolError = {
    kind: mapping.kind,
    code,
    message: trimmed.length > 0 ? trimmed : 'The call could not be completed.',
    retry,
  };
  const details =
    options.details === undefined ? undefined : safeDetails(options.details);
  if (details !== undefined) error.details = details;
  if (
    mapping.kind === 'resource_exhausted' &&
    options.retryAfterSeconds !== undefined &&
    Number.isInteger(options.retryAfterSeconds) &&
    options.retryAfterSeconds >= 1 &&
    options.retryAfterSeconds <= 3600
  ) {
    error.retryAfterSeconds = options.retryAfterSeconds;
  }
  return error;
}

/** The CallToolResult shape every tool returns, success or failure. */
export type McpToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
};

/** A complete result is at most 64 KiB encoded. */
export const TOOL_RESULT_MAX_BYTES = 64 * 1024;

const TEXT_BLOCK_MAX_CHARACTERS = 8192;

export function toolErrorResult(error: ToolError): McpToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: error,
    isError: true,
  };
}

function encodedBytes(result: McpToolResult): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

/**
 * A successful result, or `resource_exhausted` when it would exceed the
 * 64 KiB result bound.
 */
export function toolSuccessResult(
  structuredContent: Record<string, unknown>,
  text: string,
): McpToolResult {
  const result: McpToolResult = {
    content: [{ type: 'text', text: text.slice(0, TEXT_BLOCK_MAX_CHARACTERS) }],
    structuredContent,
    isError: false,
  };
  if (encodedBytes(result) <= TOOL_RESULT_MAX_BYTES) return result;
  return toolErrorResult(
    toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  );
}
