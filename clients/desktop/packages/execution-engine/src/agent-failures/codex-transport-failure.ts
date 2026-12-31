import type {
  AgentFailureClassification,
  AgentFailureClassificationContext,
} from '../types/agent-failures';

export type CodexTransportErrorCode =
  | 'app_server_shared_restart'
  | 'app_server_request_timeout'
  | 'thread_closing';

export interface CodexTransportErrorDetail {
  codex_error_code: CodexTransportErrorCode;
  codex_error_method?: string;
}

const RETRYABLE_UNANSWERED_METHODS = new Set(['thread/start', 'thread/resume']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRetryableCodexTransportDetail(
  code: unknown,
  method: unknown,
): boolean {
  switch (code) {
    case 'app_server_shared_restart':
    case 'thread_closing':
      return true;
    case 'app_server_request_timeout':
      return (
        typeof method === 'string' && RETRYABLE_UNANSWERED_METHODS.has(method)
      );
    default:
      return false;
  }
}

export function classifyRetryableCodexTransportFailure(
  detail: CodexTransportErrorDetail | null,
  context: Pick<
    AgentFailureClassificationContext,
    'provider' | 'accountScope' | 'model'
  >,
  diagnosticMessage: string,
): AgentFailureClassification | null {
  if (
    !detail ||
    !isRetryableCodexTransportDetail(
      detail.codex_error_code,
      detail.codex_error_method,
    )
  ) {
    return null;
  }
  return {
    kind: 'provider_temporarily_unavailable',
    code: 'provider_timeout',
    provider: context.provider,
    account_scope: context.accountScope,
    ...(context.model ? { model: context.model } : {}),
    diagnostic_message: diagnosticMessage,
  };
}

export function isRetryableCodexTransportFailureEvent(
  eventData: unknown,
): boolean {
  if (
    !isRecord(eventData) ||
    eventData.type !== 'result' ||
    eventData.is_error !== true ||
    eventData.subtype !== 'codex_error'
  ) {
    return false;
  }
  return isRetryableCodexTransportDetail(
    eventData.codex_error_code,
    eventData.codex_error_method,
  );
}
