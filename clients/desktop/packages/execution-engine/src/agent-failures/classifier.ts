import { redactSecrets } from '../lib/redaction';
import {
  AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
  AI_CREDITS_PROXY_ERROR_MARKER,
  AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE,
} from '@canopy/protocol';
import { isClaudeAuthenticationFailureMessage } from '@canopy/agent-transcript';
import type {
  AgentFailureClassification,
  AgentFailureClassificationContext,
} from '../types/agent-failures';

type RecordValue = Record<string, unknown>;

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
const CAPACITY_MESSAGE =
  'Selected model is at capacity. Please try a different model.';
const CAPACITY_WRAPPERS = ['', 'Error: ', 'Codex query failed: '];
const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504, 529]);
const CODEX_UNEXPECTED_STATUS_PATTERN = /\bunexpected status (\d{3})\b/;
const CANOPY_PROXY_MARKER = AI_CREDITS_PROXY_ERROR_MARKER;
const CANOPY_PROXY_CODE_PATTERN = /"code"\s*:\s*"([a-z_]+)"/;
const CONNECTION_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const CODEX_CONNECTION_VARIANTS = [
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
] as const;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordsFrom(values: readonly unknown[]): RecordValue[] {
  const records: RecordValue[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || records.length >= 500 || !isRecord(value)) {
      return;
    }
    records.push(value);
    for (const nested of Object.values(value)) {
      if (Array.isArray(nested)) {
        for (const entry of nested) {
          visit(entry, depth + 1);
        }
      } else {
        visit(nested, depth + 1);
      }
    }
  };
  for (const value of values) {
    visit(value, 0);
  }
  return records;
}

function stringsFrom(values: readonly unknown[]): string[] {
  const strings: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || strings.length >= 500) return;
    if (typeof value === 'string') {
      strings.push(value);
      return;
    }
    if (value instanceof Error) {
      strings.push(value.message);
      if ('cause' in value) {
        visit(value.cause, depth + 1);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    if (isRecord(value)) {
      for (const entry of Object.values(value)) visit(entry, depth + 1);
    }
  };
  for (const value of values) visit(value, 0);
  return strings;
}

function readHttpStatus(record: RecordValue): number | undefined {
  for (const key of [
    'status',
    'statusCode',
    'status_code',
    'httpStatus',
    'httpStatusCode',
    'api_error_status',
  ]) {
    const value = record[key];
    if (typeof value === 'number' && Number.isInteger(value)) {
      return value;
    }
  }
  return undefined;
}

function providerHttpStatuses(
  context: AgentFailureClassificationContext,
): number[] {
  const collect = (target: number[], value: unknown): void => {
    if (!isRecord(value)) return;
    const status = readHttpStatus(value);
    if (status !== undefined) target.push(status);
  };

  const terminalStatuses: number[] = [];
  const bufferedStatuses: number[] = [];

  const collectFailureStatuses = (target: number[], value: unknown): void => {
    if (!isRecord(value)) return;
    const inner =
      value.type === 'codex' && isRecord(value.event) ? value.event : value;
    collect(target, inner);
    collect(target, inner.error);
  };

  collectFailureStatuses(terminalStatuses, context.error);
  for (const event of context.events ?? []) {
    if (!isRecord(event)) continue;
    if (
      context.provider === 'claude' &&
      (event.type === 'assistant' || event.type === 'result')
    ) {
      collect(bufferedStatuses, event);
      continue;
    }
    if (context.provider !== 'codex') continue;
    const providerEvent =
      event.type === 'codex' && isRecord(event.event) ? event.event : event;
    if (providerEvent.type !== 'turn.failed' && providerEvent.type !== 'error')
      continue;
    collect(bufferedStatuses, providerEvent);
    collect(bufferedStatuses, providerEvent.error);
  }

  if (context.provider === 'codex') {
    const findStatus = (values: readonly unknown[]): string | undefined =>
      stringsFrom(values)
        .map((message) => CODEX_UNEXPECTED_STATUS_PATTERN.exec(message)?.[1])
        .find((value): value is string => value !== undefined);
    if (terminalStatuses.length === 0) {
      const terminalMessageStatus = findStatus([context.error]);
      if (terminalMessageStatus !== undefined) {
        terminalStatuses.push(Number(terminalMessageStatus));
      }
    }
    if (bufferedStatuses.length === 0) {
      const bufferedMessageStatus = findStatus(context.events ?? []);
      if (bufferedMessageStatus !== undefined) {
        bufferedStatuses.push(Number(bufferedMessageStatus));
      }
    }
  }

  return terminalStatuses.length > 0 ? terminalStatuses : bufferedStatuses;
}

function readCanopyProxyFailureCode(
  strings: readonly string[],
): string | undefined {
  const marked = strings.find((message) =>
    message.includes(CANOPY_PROXY_MARKER),
  );
  return marked?.match(CANOPY_PROXY_CODE_PATTERN)?.[1];
}

const HOSTED_402_REFUSALS: ReadonlyArray<
  readonly [message: string, code: string]
> = [
  [AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE, 'session_budget_exhausted'],
  [AI_CREDITS_NO_BILLING_SOURCE_MESSAGE, 'no_billing_source'],
];

function readHostedRefusalCode(
  strings: readonly string[],
  statuses: readonly number[],
): string | undefined {
  for (const [message, code] of HOSTED_402_REFUSALS)
    if (
      strings.some(
        (value) =>
          value === `API Error: 402 ${message}` ||
          (value === message && statuses.includes(402)),
      )
    )
      return code;
  return undefined;
}

function readCodexErrorInfo(record: RecordValue): unknown {
  return record.codexErrorInfo;
}

function hasVariant(value: unknown, variant: string): boolean {
  return (
    value === variant ||
    (isRecord(value) && Object.prototype.hasOwnProperty.call(value, variant))
  );
}

function variantStatus(value: unknown, variant: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const payload = value[variant];
  return isRecord(payload) ? readHttpStatus(payload) : undefined;
}

function readResetValue(records: readonly RecordValue[]): string | undefined {
  for (const record of records) {
    for (const key of [
      'resets_at',
      'resetsAt',
      'reset_at',
      'resetAt',
      'reset_time',
      'resetTime',
    ]) {
      const value = record[key];
      if (typeof value === 'string') {
        const timestamp = Date.parse(value);
        if (Number.isFinite(timestamp))
          return new Date(timestamp).toISOString();
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        const millis = value < 10_000_000_000 ? value * 1000 : value;
        const date = new Date(millis);
        if (Number.isFinite(date.getTime())) return date.toISOString();
      }
    }
  }
  return undefined;
}

function diagnosticMessage(values: readonly unknown[]): string {
  const records = recordsFrom(values);
  const message =
    records
      .flatMap((record) => [record.message, record.error_message])
      .find(
        (value): value is string =>
          typeof value === 'string' && Boolean(value.trim()),
      ) ??
    values.find((value): value is Error => value instanceof Error)?.message ??
    stringsFrom(values)
      .map((value) => value.trim())
      .find(Boolean) ??
    'Agent provider request failed';
  return redactSecrets(message.replace(ANSI_PATTERN, '').trim()).slice(0, 2000);
}

function result(
  context: AgentFailureClassificationContext,
  kind: AgentFailureClassification['kind'],
  code: AgentFailureClassification['code'],
  diagnostic: string,
  resetsAt?: string,
): AgentFailureClassification {
  return {
    kind,
    code,
    provider: context.provider,
    account_scope: context.accountScope,
    ...(context.model ? { model: context.model } : {}),
    ...(resetsAt ? { resets_at: resetsAt } : {}),
    diagnostic_message: diagnostic,
  };
}

interface ClassificationSignals {
  records: RecordValue[];
  topLevelRecords: RecordValue[];
  strings: string[];
  errorStrings: string[];
  statuses: number[];
  canopyProxyFailureCode: string | undefined;
}

const SUPPRESS = 'suppress';
type ClassificationOutcome =
  | AgentFailureClassification
  | typeof SUPPRESS
  | null;

function buildSignals(
  context: AgentFailureClassificationContext,
  values: readonly unknown[],
  statuses: number[],
  isTerminal: boolean,
): ClassificationSignals {
  const strings = stringsFrom(values).map((value) => value.trim());
  return {
    records: recordsFrom(values),
    topLevelRecords: values.filter(isRecord),
    strings,
    errorStrings: isTerminal ? strings : [],
    statuses,
    canopyProxyFailureCode:
      readCanopyProxyFailureCode(strings) ??
      readHostedRefusalCode(strings, statuses),
  };
}

export function classifyAgentFailure(
  context: AgentFailureClassificationContext,
): AgentFailureClassification | null {
  if (context.provider === 'ollama') return null;

  const values = [...(context.events ?? []), context.error].filter(
    (value) => value !== undefined,
  );
  const diagnostic = diagnosticMessage(values);
  const resetsAt = readResetValue(recordsFrom(values));

  const terminalSignals = buildSignals(
    context,
    context.error === undefined ? [] : [context.error],
    providerHttpStatuses({ ...context, events: [] }),
    true,
  );
  const terminalOutcome = classifySignals(
    context,
    terminalSignals,
    diagnostic,
    resetsAt,
  );
  if (terminalOutcome === SUPPRESS) return null;
  if (terminalOutcome !== null) return terminalOutcome;

  if (isDefinitiveTerminalSignal(terminalSignals)) {
    return null;
  }

  const bufferedOutcome = classifySignals(
    context,
    buildSignals(
      context,
      context.events ?? [],
      providerHttpStatuses({ ...context, error: undefined }),
      false,
    ),
    diagnostic,
    resetsAt,
  );
  return bufferedOutcome === SUPPRESS ? null : bufferedOutcome;
}

function isDefinitiveTerminalSignal(signals: ClassificationSignals): boolean {
  return (
    signals.statuses.length > 0 || signals.canopyProxyFailureCode !== undefined
  );
}

export function hasDefinitiveTerminalFailureSignal(
  context: Pick<AgentFailureClassificationContext, 'provider' | 'error'>,
): boolean {
  if (context.provider === 'ollama' || context.error === undefined) {
    return false;
  }
  const terminalContext: AgentFailureClassificationContext = {
    provider: context.provider,
    accountScope: 'native',
    events: [],
    error: context.error,
  };
  return isDefinitiveTerminalSignal(
    buildSignals(
      terminalContext,
      [context.error],
      providerHttpStatuses(terminalContext),
      true,
    ),
  );
}

function classifySignals(
  context: AgentFailureClassificationContext,
  signals: ClassificationSignals,
  diagnostic: string,
  resetsAt: string | undefined,
): ClassificationOutcome {
  const {
    records,
    topLevelRecords,
    strings,
    errorStrings,
    statuses,
    canopyProxyFailureCode,
  } = signals;

  if (
    context.provider === 'claude' &&
    records.some(
      (record) =>
        record.type === 'assistant' && record.error === 'authentication_failed',
    )
  ) {
    return result(
      context,
      'provider_authentication_required',
      'authentication_failed',
      diagnostic,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) =>
      hasVariant(readCodexErrorInfo(record), 'unauthorized'),
    )
  ) {
    return result(
      context,
      'provider_authentication_required',
      'unauthorized',
      diagnostic,
    );
  }
  if (
    context.provider === 'claude' &&
    records.some(
      (record) =>
        record.code === 'oauth_organization_forbidden' ||
        record.error === 'oauth_organization_forbidden',
    )
  ) {
    return result(
      context,
      'provider_authentication_required',
      'oauth_organization_forbidden',
      diagnostic,
    );
  }
  if (statuses.includes(401)) {
    return result(
      context,
      'provider_authentication_required',
      'http_401',
      diagnostic,
    );
  }
  if (
    context.provider === 'claude' &&
    strings.some(isClaudeAuthenticationFailureMessage)
  ) {
    return result(
      context,
      'provider_authentication_required',
      'authentication_failed',
      diagnostic,
    );
  }

  if (
    context.provider === 'claude' &&
    records.some(
      (record) => record.type === 'assistant' && record.error === 'rate_limit',
    )
  ) {
    return result(
      context,
      'provider_usage_limit',
      'rate_limit',
      diagnostic,
      resetsAt,
    );
  }
  if (
    context.provider === 'claude' &&
    records.some(
      (record) =>
        record.type === 'result' &&
        record.is_error === true &&
        record.api_error_status === 429,
    )
  ) {
    return result(
      context,
      'provider_usage_limit',
      'http_429',
      diagnostic,
      resetsAt,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) => record.type === 'rate_limit.reached')
  ) {
    return result(
      context,
      'provider_usage_limit',
      'rate_limit',
      diagnostic,
      resetsAt,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) =>
      hasVariant(readCodexErrorInfo(record), 'usageLimitExceeded'),
    )
  ) {
    return result(
      context,
      'provider_usage_limit',
      'usage_limit_exceeded',
      diagnostic,
      resetsAt,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) => {
      const type = record.reachedType ?? record.rateLimitReachedType;
      return (
        type === 'workspace_owner_credits_depleted' ||
        type === 'workspace_member_credits_depleted'
      );
    })
  ) {
    return result(
      context,
      'provider_usage_limit',
      'credits_depleted',
      diagnostic,
      resetsAt,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) => {
      const type = record.reachedType ?? record.rateLimitReachedType;
      return (
        type === 'workspace_owner_usage_limit_reached' ||
        type === 'workspace_member_usage_limit_reached'
      );
    })
  ) {
    return result(
      context,
      'provider_usage_limit',
      'usage_limit_exceeded',
      diagnostic,
      resetsAt,
    );
  }
  if (statuses.includes(429)) {
    return result(
      context,
      'provider_usage_limit',
      'http_429',
      diagnostic,
      resetsAt,
    );
  }

  if (canopyProxyFailureCode === 'credentials_unavailable') {
    return result(
      context,
      'provider_authentication_required',
      'http_401',
      diagnostic,
    );
  }
  if (canopyProxyFailureCode === 'upstream_unavailable') {
    return result(
      context,
      'provider_temporarily_unavailable',
      'connection_failed',
      diagnostic,
    );
  }
  if (
    canopyProxyFailureCode === 'no_billing_source' ||
    canopyProxyFailureCode === 'session_budget_exhausted'
  ) {
    return result(
      context,
      'provider_usage_limit',
      'credits_depleted',
      diagnostic,
      resetsAt,
    );
  }
  if (
    canopyProxyFailureCode === 'invalid_request' ||
    canopyProxyFailureCode === 'proxy_internal_error' ||
    canopyProxyFailureCode === 'work_owner_not_member' ||
    canopyProxyFailureCode === 'local_connection_interrupted'
  ) {
    return SUPPRESS;
  }

  if (
    context.provider === 'codex' &&
    strings.some((message) =>
      CAPACITY_WRAPPERS.some(
        (prefix) => message === `${prefix}${CAPACITY_MESSAGE}`,
      ),
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'model_capacity',
      diagnostic,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) =>
      hasVariant(readCodexErrorInfo(record), 'serverOverloaded'),
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'server_overloaded',
      diagnostic,
    );
  }
  if (
    context.provider === 'codex' &&
    records.some((record) =>
      hasVariant(readCodexErrorInfo(record), 'internalServerError'),
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'internal_server_error',
      diagnostic,
    );
  }
  if (
    context.provider === 'claude' &&
    topLevelRecords.some(
      (record) =>
        record.type === 'assistant' && record.error === 'server_error',
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'internal_server_error',
      diagnostic,
    );
  }
  if (
    records.some(
      (record) =>
        record.error === 'overloaded_error' ||
        record.code === 'overloaded_error' ||
        record.type === 'overloaded_error',
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'server_overloaded',
      diagnostic,
    );
  }
  if (
    context.provider === 'claude' &&
    errorStrings.some(
      (message) =>
        message === 'server_error' ||
        message === 'Claude SDK error: server_error' ||
        message.startsWith('Claude SDK error: server_error:'),
    )
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'internal_server_error',
      diagnostic,
    );
  }
  if (statuses.some((status) => TRANSIENT_HTTP_STATUSES.has(status))) {
    return result(
      context,
      'provider_temporarily_unavailable',
      'http_5xx',
      diagnostic,
    );
  }
  if (context.provider === 'codex') {
    for (const record of records) {
      const info = readCodexErrorInfo(record);
      for (const variant of CODEX_CONNECTION_VARIANTS) {
        if (!hasVariant(info, variant)) continue;
        const embeddedStatus = variantStatus(info, variant);
        if (embeddedStatus === 401 || embeddedStatus === 429) continue;
        return result(
          context,
          'provider_temporarily_unavailable',
          variant === 'responseStreamDisconnected'
            ? 'stream_disconnected'
            : 'connection_failed',
          diagnostic,
        );
      }
      if (hasVariant(info, 'responseTooManyFailedAttempts')) {
        const embeddedStatus = variantStatus(
          info,
          'responseTooManyFailedAttempts',
        );
        if (
          embeddedStatus !== undefined &&
          TRANSIENT_HTTP_STATUSES.has(embeddedStatus)
        ) {
          return result(
            context,
            'provider_temporarily_unavailable',
            'provider_timeout',
            diagnostic,
          );
        }
      }
    }
  }
  if (
    records.some((record) => {
      const code = record.code;
      return typeof code === 'string' && CONNECTION_CODES.has(code);
    })
  ) {
    return result(
      context,
      'provider_temporarily_unavailable',
      strings.some((message) => /timed out|timeout/i.test(message))
        ? 'provider_timeout'
        : 'connection_failed',
      diagnostic,
    );
  }

  return null;
}
