import type { CodexTransportErrorDetail } from '@canopy/execution-engine/agent-failures/codex-transport-failure';
import {
  CodexAppServerRetiringError,
  CodexSharedRestartRecoveryError,
  isCodexAppServerRequestTimeoutError,
  isCodexSharedRestartPeerError,
  isCodexThreadClosingError,
} from './connection';

export class CodexTurnTransportFailureError extends Error {
  readonly detail: CodexTransportErrorDetail;

  constructor(message: string, detail: CodexTransportErrorDetail) {
    super(message);
    this.name = 'CodexTurnTransportFailureError';
    this.detail = detail;
  }
}

export function codexTurnOutcomeError(
  outcome: {
    error?: string;
    transportFailure?: CodexTransportErrorDetail;
  },
  fallbackMessage: string,
): Error {
  const message = outcome.error ?? fallbackMessage;
  return outcome.transportFailure
    ? new CodexTurnTransportFailureError(message, outcome.transportFailure)
    : new Error(message);
}

const MAX_CAUSE_DEPTH = 5;

export function classifyCodexTransportError(
  error: unknown,
): CodexTransportErrorDetail | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (seen.has(current)) return null;
    seen.add(current);
    const detail = classifyOwnTransportError(current);
    if (detail) return detail;
    if (!(current instanceof Error)) return null;
    const cause: unknown = Reflect.get(current, 'cause');
    if (cause === undefined) return null;
    current = cause;
  }
  return null;
}

function classifyOwnTransportError(
  error: unknown,
): CodexTransportErrorDetail | null {
  if (error instanceof CodexTurnTransportFailureError) {
    return error.detail;
  }
  if (isCodexAppServerRequestTimeoutError(error)) {
    return {
      codex_error_code: 'app_server_request_timeout',
      codex_error_method: error.method,
    };
  }
  if (
    isCodexSharedRestartPeerError(error) ||
    error instanceof CodexSharedRestartRecoveryError ||
    error instanceof CodexAppServerRetiringError
  ) {
    return { codex_error_code: 'app_server_shared_restart' };
  }
  if (isCodexThreadClosingError(error)) {
    return { codex_error_code: 'thread_closing' };
  }
  return null;
}
