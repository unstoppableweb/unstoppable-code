import { BrowserWindow } from 'electron';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type CodeGraphBuildStatusChangedEvent,
} from '@canopy/desktop-shared/types';
import type { CodeGraphBuildState } from '@canopy/desktop-shared/types/code-graph-tools';
import { getWorktreeCodeGraphDbPath } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import { sendToWindow } from '../lib/window-send';
import {
  getCodeGraphSourceBuildState,
  isCodeGraphSummaryRepairActive,
  observeCodeGraphBuildStatus,
  requestCodeGraphSummaryRepair,
} from './build-runner';
import {
  isDaemonCodeGraphBuilding,
  type DaemonCodeGraphBuildStatusHost,
} from './daemon-code-graph-build-status';
import { daemonCodeGraphRoute } from './daemon-code-graph-route-context';

/*
 * Electron main's host for the daemon build-status source (CAN-9073): its
 * windows, its own build runner, and the daemon leases it follows again once
 * they are active after a reconnect. Main counts as building a worktree only
 * while its source build runs: a started build has shown building in every
 * window and always sends its own idle. A queued one may be a request waiting
 * behind a hidden repair or a drain, which sends nothing if it is cancelled,
 * and drains and hidden repairs send no idle of their own, so none of these
 * hold the daemon's idle back.
 */

function sendToEveryWindow(event: CodeGraphBuildStatusChangedEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, IPC_CHANNELS.codeGraphBuildStatusChanged, event);
  }
}

export const desktopDaemonCodeGraphBuildStatusHost: DaemonCodeGraphBuildStatusHost =
  {
    isMainBuilding: (key) => getCodeGraphSourceBuildState(key) === 'running',
    observeMain: observeCodeGraphBuildStatus,
    send: sendToEveryWindow,
    onLeaseActive: onElectronDaemonLeaseActive,
  };

/**
 * Placeholder workspaces borrow a worktree through Electron main's
 * registries, so main still builds and repairs their graphs (CAN-9905 Q5,
 * until the agent host resolves them in the daemon).
 */
function builtInMain(workspaceId: string): boolean {
  return (
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID
  );
}

/**
 * A worktree's source build state: what the daemon answered with the read
 * when it served it, else what its status stream last said; main's own
 * build state for a placeholder workspace.
 */
export function worktreeCodeGraphBuildState(
  workspaceId: string,
  worktreeId: string,
  daemonAnswer?: CodeGraphBuildState,
): CodeGraphBuildState {
  const key = `${workspaceId}/${worktreeId}`;
  if (builtInMain(workspaceId)) return getCodeGraphSourceBuildState(key);
  return daemonAnswer ?? (isDaemonCodeGraphBuilding(key) ? 'running' : 'idle');
}

/**
 * Asks for a repair of a worktree's pending summary and answers whether one
 * now works on it. The daemon repairs it; an unreachable daemon or a refusal
 * leaves none.
 */
export async function repairWorktreeCodeGraphSummary(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  const key = `${workspaceId}/${worktreeId}`;
  if (builtInMain(workspaceId)) {
    void requestCodeGraphSummaryRepair({
      key,
      projectId: workspaceId,
      worktreeId,
      dbPath: getWorktreeCodeGraphDbPath(workspaceId, worktreeId),
    }).catch(() => undefined);
    return isCodeGraphSummaryRepairActive(key);
  }
  try {
    const answer = await (
      await daemonCodeGraphRoute()
    ).buildCodeGraphInDaemon({
      kind: 'worktree',
      workspaceId,
      worktreeId,
      mode: 'incremental',
      background: { trigger: 'summary-repair' },
    });
    return answer.kind === 'worktree_repair' && answer.active;
  } catch {
    return false;
  }
}
