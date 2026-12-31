import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

export interface McpRewriteFailure {
  readonly error: AppError;
  readonly reloadFirst: boolean;
}

/** Undefined on a lookup miss, which never permits another move. */
export function readMcpRewriteFailure(
  cause: unknown,
): McpRewriteFailure | undefined {
  const failure = resolveIpcOperationFailure(cause);
  if (!failure) return undefined;
  const resolved = resolveClientAppError(cause);
  if (resolved === cause) return undefined;
  const error = toAppError(resolved);
  if (!error) return undefined;
  return {
    error,
    reloadFirst: failure.retry.kind === 'never' || failure.effects !== 'none',
  };
}

export interface McpRewriteFailureScreen {
  readonly showTyped: (error: AppError) => void;
  readonly showUntyped: () => void;
  readonly reload: () => Promise<void>;
}

/** A failed reload is reported and leaves the typed failure shown. */
export async function presentMcpRewriteFailure(
  cause: unknown,
  screen: McpRewriteFailureScreen,
): Promise<void> {
  const typed = readMcpRewriteFailure(cause);
  if (!typed) {
    screen.showUntyped();
    return;
  }
  screen.showTyped(typed.error);
  if (!typed.reloadFirst) return;
  try {
    await screen.reload();
  } catch (reloadFailure) {
    reportClientAppError(reloadFailure);
  }
}
