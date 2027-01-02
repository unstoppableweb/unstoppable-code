const CLAUDE_AUTH_FAILURE_MESSAGES = new Set([
  'Claude is not authenticated.',
  'Claude is not authenticated. Sign in from Settings before using Claude Workers.',
  'Claude is not authenticated. Sign in from Settings before using terminal mode.',
  'Claude is not authenticated. Log in from Settings before using Claude Workers.',
  'Claude is not authenticated. Log in from Settings before using terminal mode.',
  'Please run /login - API Error: 401 Invalid authentication credentials',
]);

const CLAUDE_TURN_LIMIT_MESSAGE = 'Claude turn limit reached.';

export function claudeResultErrorMessage(
  event: Record<string, unknown>,
): string {
  if (typeof event.result === 'string' && event.result.trim().length > 0) {
    return event.result;
  }
  const errors: unknown[] = Array.isArray(event.errors) ? event.errors : [];
  const messages = errors.flatMap((error): string[] =>
    typeof error === 'string' && error.trim().length > 0 ? [error.trim()] : [],
  );
  if (messages.length > 0) return messages.join('\n');
  if (
    event.subtype === 'error_max_turns' ||
    event.terminal_reason === 'max_turns'
  ) {
    return CLAUDE_TURN_LIMIT_MESSAGE;
  }
  return 'Unknown error';
}

export function isClaudeTurnLimitMessage(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (value === CLAUDE_TURN_LIMIT_MESSAGE ||
      /^Reached maximum number of turns \(\d+\)$/.test(value.trim()))
  );
}

export function isClaudeAuthenticationFailureMessage(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const message = value.trim();
  return (
    CLAUDE_AUTH_FAILURE_MESSAGES.has(message) ||
    message.startsWith('Failed to authenticate:')
  );
}

export function readClaudeApiErrorStatus(event: unknown): number | undefined {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    return undefined;
  }
  if ('api_error_status' in event) {
    const status = event.api_error_status;
    return typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
      ? status
      : undefined;
  }
  if (!('result' in event) || typeof event.result !== 'string')
    return undefined;
  const match = /^API Error: (\d{3})\b/.exec(event.result.trim());
  if (!match) return undefined;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}
