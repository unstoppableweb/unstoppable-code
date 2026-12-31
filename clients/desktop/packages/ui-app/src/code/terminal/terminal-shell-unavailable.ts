import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { TERMINAL_SHELL_UNAVAILABLE_PREFIX } from '@canopy/protocol/terminal';

const IPC_INVOKE_WRAPPER = /^error invoking remote method '[^']*':\s*/i;
const ERROR_CLASS_PREFIX = /^(?:error|[a-z][a-z0-9_]*error):\s*/i;

export function terminalShellUnavailableMessage(error: unknown): string | null {
  let message: string;
  try {
    const raw =
      typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? error.message
          : null;
    if (typeof raw !== 'string') return null;
    message = raw.trim();
  } catch {
    return null;
  }
  const unwrap = (value: string): string =>
    value.replace(IPC_INVOKE_WRAPPER, '').replace(ERROR_CLASS_PREFIX, '');
  for (let next = unwrap(message); next !== message;) {
    message = next;
    next = unwrap(message);
  }
  if (!message.startsWith(TERMINAL_SHELL_UNAVAILABLE_PREFIX)) return null;
  const sentence = message
    .slice(TERMINAL_SHELL_UNAVAILABLE_PREFIX.length)
    .trim();
  return sentence.length > 0 ? sentence : null;
}

export function terminalFailureDisplay<Fallback extends string | null>(
  error: unknown,
  fallback: Fallback,
): AppError | string | Fallback {
  const appError = toAppError(error);
  if (appError?.code === 'external.background_service_unavailable')
    return appError;
  return terminalShellUnavailableMessage(error) ?? fallback;
}
