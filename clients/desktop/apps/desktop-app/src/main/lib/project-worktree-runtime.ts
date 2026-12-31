import {
  withWorkspaceTargetRuntimePreparation,
  assertWorkspaceTargetRuntimeStartAllowed,
} from './workspace-target-exclusion';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import { randomUUID } from 'node:crypto';
import { runProjectWorktreeSetup } from '@canopy/core-runtime/node/worktree/setup-sequence';
import type { BrowserWindow } from 'electron';
import { triggerDiscovery } from '../ipc/worktree-discovery';
import { scheduleCodeGraphBuild } from './code-graph-scheduler';
import { getWorktreeDir } from './paths';
import {
  createProjectScriptDescriptor,
  createScriptCompleteEvent,
  createScriptOutputEvent,
  createScriptStartedEvent,
} from './script-events';
import {
  getResolvedScriptDefinition,
  resolveProjectScripts,
} from './script-resolver';
import { sendToWindow, type SendableBrowserWindow } from './window-send';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  getWorkspaceWorktreeCreatedAt,
  isWorkspaceWorktreeCurrent,
} from './workspace-persistence';
import { createDesktopWorktreeSetupHost } from './workspace-worktree-runtime';
import type {
  ProjectWorktreeSetupResult,
  WorktreeSetupObserver,
} from './worktree-setup-result';

export type { ProjectWorktreeSetupResult };

export function startProjectWorktreePostCreateSetup(params: {
  projectId: string;
  worktreeId: string;
  project: Pick<SingleRepoSidebarItem, 'repoPath' | 'scripts'>;
  getWindow: () => BrowserWindow | null;
}): Promise<void> {
  return runProjectWorktreePostCreateSetup(params).then(
    () => undefined,
    () => undefined,
  );
}

const UNCONFIRMED_SETUP_MESSAGE =
  'Setup may have failed: the app closed before it finished. Run the setup script again.';

export async function reportUnconfirmedProjectWorktreeSetup(
  params: Omit<
    Parameters<typeof startProjectWorktreePostCreateSetup>[0],
    'getWindow'
  > & { getWindow: () => SendableBrowserWindow | null },
): Promise<boolean> {
  const { projectId, worktreeId } = params;
  const definition = getResolvedScriptDefinition(
    await resolveProjectScripts(
      params.project,
      getWorktreeDir(projectId, worktreeId),
    ),
    'setup',
  );
  if (!definition) return true;
  const window = params.getWindow();
  if (!window) return false;
  const script = createProjectScriptDescriptor(
    'setup',
    definition.command,
    definition.devServerPattern,
    definition.shell,
    definition.interactive,
  );
  const runId = randomUUID();
  sendToWindow(
    window,
    IPC_CHANNELS.scriptStarted,
    createScriptStartedEvent(
      projectId,
      worktreeId,
      script,
      'automatic-setup',
      runId,
    ),
  );
  sendToWindow(
    window,
    IPC_CHANNELS.scriptOutput,
    createScriptOutputEvent(
      projectId,
      worktreeId,
      script,
      'automatic-setup',
      [UNCONFIRMED_SETUP_MESSAGE],
      runId,
    ),
  );
  return sendToWindow(
    window,
    IPC_CHANNELS.scriptComplete,
    createScriptCompleteEvent(
      projectId,
      worktreeId,
      script,
      'automatic-setup',
      {
        success: false,
        exitCode: 1,
        output: UNCONFIRMED_SETUP_MESSAGE,
        timedOut: false,
        durationMs: 0,
      },
      runId,
    ),
  );
}

export async function runProjectWorktreePostCreateSetup(
  params: Parameters<typeof runProjectWorktreePostCreateSetupOwned>[0],
): Promise<ProjectWorktreeSetupResult> {
  return withWorkspaceTargetRuntimePreparation(
    params.projectId,
    params.worktreeId,
    () => runProjectWorktreePostCreateSetupOwned(params),
  );
}

async function runProjectWorktreePostCreateSetupOwned(params: {
  projectId: string;
  worktreeId: string;
  project: Pick<SingleRepoSidebarItem, 'repoPath' | 'scripts'>;
  getWindow: () => BrowserWindow | null;
  signal?: AbortSignal;
  observer?: WorktreeSetupObserver;
}): Promise<ProjectWorktreeSetupResult> {
  const { projectId, worktreeId } = params;
  const worktreePath = getWorktreeDir(projectId, worktreeId);
  const setupStartedCreatedAt = await getWorkspaceWorktreeCreatedAt(
    projectId,
    worktreeId,
  ).catch(() => null);
  try {
    return await runProjectWorktreeSetup(
      {
        ...createDesktopWorktreeSetupHost(params),
        resolveScripts: () =>
          resolveProjectScripts(params.project, worktreePath),
      },
      { projectId, worktreeId },
      params.observer,
    );
  } finally {
    let runtimeStartAllowed = false;
    try {
      assertWorkspaceTargetRuntimeStartAllowed(
        params.projectId,
        params.worktreeId,
      );
      runtimeStartAllowed = true;
    } catch {}
    if (
      runtimeStartAllowed &&
      setupStartedCreatedAt !== null &&
      (await isWorkspaceWorktreeCurrent(
        params.projectId,
        params.worktreeId,
        setupStartedCreatedAt,
      ).catch(() => false))
    ) {
      triggerDiscovery(params.projectId, params.worktreeId, params.getWindow);
      scheduleCodeGraphBuild({
        projectId: params.projectId,
        worktreeId: params.worktreeId,
        reason: 'worktree-created',
      });
    }
  }
}
