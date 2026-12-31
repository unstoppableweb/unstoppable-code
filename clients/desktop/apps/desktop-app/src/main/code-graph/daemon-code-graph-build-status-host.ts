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

function builtInMain(workspaceId: string): boolean {
  return (
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID
  );
}

export function worktreeCodeGraphBuildState(
  workspaceId: string,
  worktreeId: string,
  daemonAnswer?: CodeGraphBuildState,
): CodeGraphBuildState {
  const key = `${workspaceId}/${worktreeId}`;
  if (builtInMain(workspaceId)) return getCodeGraphSourceBuildState(key);
  return daemonAnswer ?? (isDaemonCodeGraphBuilding(key) ? 'running' : 'idle');
}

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
