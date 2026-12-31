import type { CoreSummaryScheduleHost } from '@canopy/core-runtime/node/summary';
import { DESKTOP_SUMMARY_PUBLICATION_HOST } from '../ledger/summary-publication';
import { isE2eBuild } from '../lib/e2e-gate';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { worktreeChatsWork } from './chats-working-port';

export function createDesktopSummaryScheduleHost(): CoreSummaryScheduleHost {
  return {
    isAutomaticSchedulingEnabled: () => !isE2eBuild(),
    cadence: () =>
      DESKTOP_SUMMARY_PUBLICATION_HOST.isEnabled() ? 'ledger' : 'debounce',
    hasActiveTurns: ({ workspaceId, worktreeId }) =>
      worktreeChatsWork({ projectId: workspaceId, worktreeId }),
    now: () => Date.now(),
    setTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return { cancel: () => clearTimeout(timer) };
    },
    generate: async (scope, mode, signal) =>
      (
        await import('../lib/worktree-summary-scheduler')
      ).generateDesktopWorktreeSummary(
        scope.workspaceId,
        scope.worktreeId,
        mode,
        signal,
      ),
    onError: (error, context) =>
      logMainProcessWarn(`[summary-schedule] ${context} failed`, error),
  };
}
