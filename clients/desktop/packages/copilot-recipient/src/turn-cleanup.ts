import { describeCopilotProcessFailure } from './process-ownership';

const reported = new WeakSet<object>();

export function handleCopilotTurnCleanupError(
  error: unknown,
  turnFailed: boolean,
): void {
  const object = typeof error === 'object' && error !== null;
  if (!turnFailed) {
    const thrown =
      error instanceof Error
        ? error
        : new Error('Copilot runtime cleanup failed.');
    reported.add(thrown);
    if (object) reported.add(error);
    throw thrown;
  }
  if (object) {
    if (reported.has(error)) return;
    reported.add(error);
  }
  const detail = describeCopilotProcessFailure(error);
  process.emitWarning('Copilot runtime cleanup failed after a turn error.', {
    code: 'COPILOT_TURN_CLEANUP_FAILED',
    ...(detail ? { detail } : {}),
  });
}
