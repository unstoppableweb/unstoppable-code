import type { WorktreeSetupObserverEvent } from '@canopy/core-runtime/node/worktree/setup-sequence';
import { logMainProcessWarn } from './main-process-logging';

export type {
  ProjectWorktreeSetupResult,
  WorktreeSetupObserver,
  WorktreeSetupRunResult,
  WorktreeSetupScriptRef,
  WorktreeSetupScriptResult,
} from '@canopy/core-runtime/node/worktree/setup-sequence';

export function notifyWorktreeSetupObserver(
  event: WorktreeSetupObserverEvent,
  invoke: () => void | Promise<void>,
): void {
  const logFailure = (error: unknown): void => {
    logMainProcessWarn('[worktree-setup] Setup observer callback failed', {
      event,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  };
  try {
    const pending = invoke();
    if (pending instanceof Promise) {
      pending.catch(logFailure);
    }
  } catch (error) {
    logFailure(error);
  }
}
