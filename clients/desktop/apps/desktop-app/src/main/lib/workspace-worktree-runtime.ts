import {
  withWorkspaceTargetRuntimePreparation,
  assertWorkspaceTargetRuntimeStartAllowed,
} from './workspace-target-exclusion';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { ScriptProcessResult } from '@canopy/core-runtime/node/script/execution';
import {
  IPC_CHANNELS,
  type WorkspaceRepoData,
} from '@canopy/desktop-shared/types';
import {
  runWorkspaceRepoSetup,
  runWorkspaceWorktreeSetup,
  type WorkspaceWorktreeSetupHost,
  type WorktreeSetupHost,
  type WorktreeSetupScriptRun,
} from '@canopy/core-runtime/node/worktree/setup-sequence';
import { scheduleCodeGraphBuild } from './code-graph-scheduler';
import {
  memberCheckoutRowReader,
  resolveMemberCheckoutPath,
} from './member-checkout-path';
import { getCurrentBranch } from './git';
import { getWorkspaceWorktreeDir, getWorkspaceWorktreeReposDir } from './paths';
import {
  resolveWorkspaceRepoScripts,
  resolveWorkspaceRootScripts,
} from './script-resolver';
import { readPreferencesFile } from './preferences-store';
import {
  createScriptCompleteEvent,
  createScriptOutputEvent,
  createScriptStartedEvent,
} from './script-events';
import { runDesktopScript } from './script-execution';
import { sendToWindow } from './window-send';
import { triggerDiscovery } from '../ipc/worktree-discovery';
import {
  getWorkspaceWorktreeCreatedAt,
  isWorkspaceWorktreeCurrent,
  readWorkspaceConfig,
} from './workspace-persistence';
import {
  notifyWorktreeSetupObserver,
  type WorktreeSetupObserver,
  type WorktreeSetupRunResult,
} from './worktree-setup-result';

async function canStartPostSetupWork(
  workspaceId: string,
  worktreeId: string,
  createdAt: string | null,
): Promise<boolean> {
  if (
    !createdAt ||
    !(await isWorkspaceWorktreeCurrent(
      workspaceId,
      worktreeId,
      createdAt,
    ).catch(() => false))
  ) {
    return false;
  }
  try {
    assertWorkspaceTargetRuntimeStartAllowed(workspaceId, worktreeId);
    return true;
  } catch {
    return false;
  }
}

type GetWindow = () => BrowserWindow | null;

function emitScriptStarted(
  getWindow: GetWindow,
  run: WorktreeSetupScriptRun,
): void {
  const window = getWindow();
  if (!window) return;
  const { projectId, worktreeId, script, invocation, runId } = run;
  sendToWindow(
    window,
    IPC_CHANNELS.scriptStarted,
    createScriptStartedEvent(projectId, worktreeId, script, invocation, runId),
  );
}

function emitScriptOutput(
  getWindow: GetWindow,
  run: WorktreeSetupScriptRun,
  lines: string[],
): void {
  const window = getWindow();
  if (!window) return;
  const { projectId, worktreeId, script, invocation, runId } = run;
  sendToWindow(
    window,
    IPC_CHANNELS.scriptOutput,
    createScriptOutputEvent(
      projectId,
      worktreeId,
      script,
      invocation,
      lines,
      runId,
    ),
  );
}

function emitScriptComplete(
  getWindow: GetWindow,
  run: WorktreeSetupScriptRun,
  result: ScriptProcessResult,
): void {
  const window = getWindow();
  if (!window) return;
  const { projectId, worktreeId, script, invocation, runId } = run;
  sendToWindow(
    window,
    IPC_CHANNELS.scriptComplete,
    createScriptCompleteEvent(
      projectId,
      worktreeId,
      script,
      invocation,
      result,
      runId,
    ),
  );
}

export function createDesktopWorktreeSetupHost(params: {
  projectId: string;
  worktreeId: string;
  getWindow: GetWindow;
  signal?: AbortSignal;
}): WorktreeSetupHost {
  const { projectId, worktreeId, getWindow, signal } = params;
  return {
    assertStartAllowed: () =>
      assertWorkspaceTargetRuntimeStartAllowed(projectId, worktreeId),
    defaultTimeoutSeconds: async () =>
      (await readPreferencesFile()).scriptTimeoutMinutes * 60,
    notify: notifyWorktreeSetupObserver,
    run: async (run) => {
      const { response } = await runDesktopScript(run, {
        ...(signal ? { signal } : {}),
        observer: {
          onLines: (lines) => emitScriptOutput(getWindow, run, lines),
        },
      });
      return response;
    },
    scriptStarted: (run) => emitScriptStarted(getWindow, run),
    scriptCompleted: (run, result) =>
      emitScriptComplete(getWindow, run, result),
  };
}

function workspaceSetupHost(params: {
  workspaceId: string;
  worktreeId: string;
  workspaceRootPath: string;
  getWindow: () => BrowserWindow | null;
}): WorkspaceWorktreeSetupHost {
  const { workspaceId, worktreeId, workspaceRootPath } = params;
  let configuredRepos: Promise<readonly WorkspaceRepoData[]> | undefined;
  const readConfiguredRepos = (): Promise<readonly WorkspaceRepoData[]> =>
    (configuredRepos ??= readWorkspaceConfig(workspaceId).then(
      (config) => config.repos,
    ));
  const readRow = memberCheckoutRowReader(workspaceId, worktreeId);
  return {
    ...createDesktopWorktreeSetupHost({ ...params, projectId: workspaceId }),
    resolveRootScripts: () =>
      resolveWorkspaceRootScripts(workspaceId, { workspaceRootPath }),
    resolveRepoScripts: (repoId, repoPath) =>
      resolveWorkspaceRepoScripts(workspaceId, repoId, {
        workspaceRootPath,
        repoPath,
      }),
    repoCheckoutPath: (repoId) =>
      resolveMemberCheckoutPath(
        workspaceId,
        worktreeId,
        repoId,
        readConfiguredRepos,
        readRow,
      ),
  };
}

export function startWorkspaceRepoSetupAndDiscovery(params: {
  workspaceId: string;
  worktreeId: string;
  repo: WorkspaceRepoData;
  getWindow: () => BrowserWindow | null;
}): Promise<void> {
  const { workspaceId, worktreeId, getWindow } = params;
  return withWorkspaceTargetRuntimePreparation(
    workspaceId,
    worktreeId,
    async (): Promise<void> => {
      const setupStartedCreatedAt = await getWorkspaceWorktreeCreatedAt(
        workspaceId,
        worktreeId,
      ).catch(() => null);
      try {
        await runWorkspaceRepoSetup(
          workspaceSetupHost({
            workspaceId,
            worktreeId,
            workspaceRootPath: getWorkspaceWorktreeDir(workspaceId, worktreeId),
            getWindow,
          }),
          { projectId: workspaceId, worktreeId },
          params.repo,
        );
      } finally {
        if (
          await canStartPostSetupWork(
            workspaceId,
            worktreeId,
            setupStartedCreatedAt,
          )
        ) {
          triggerDiscovery(workspaceId, worktreeId, getWindow);
        }
      }
    },
  ).catch(() => undefined);
}

export async function resolveWorkspaceWorktreeBranchName(
  workspaceId: string,
  worktreeId: string,
  repoIdToSkip?: string,
): Promise<string> {
  const config = await readWorkspaceConfig(workspaceId);
  const workspaceRootPath = getWorkspaceWorktreeDir(workspaceId, worktreeId);
  let branchName = worktreeId;

  if (config.sourceRepoPath) {
    try {
      const rootBranch = await getCurrentBranch(workspaceRootPath);
      if (rootBranch && rootBranch !== 'HEAD') {
        branchName = rootBranch;
      }
    } catch {}
  }

  try {
    const configuredRepoIds = new Set(
      config.repos
        .map((repo) => repo.id)
        .filter((repoId) => repoId !== repoIdToSkip),
    );
    const reposDir = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
    const entries = await readdir(reposDir, { withFileTypes: true });
    const otherBranches: string[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !configuredRepoIds.has(entry.name)) {
        continue;
      }

      try {
        const branch = await getCurrentBranch(join(reposDir, entry.name));
        if (branch && branch !== 'HEAD') {
          otherBranches.push(branch);
        }
      } catch {}
    }

    const uniqueBranches = new Set(otherBranches);
    if (uniqueBranches.size === 1 && otherBranches.length > 0) {
      return otherBranches[0];
    }
  } catch {}

  return branchName;
}

export interface WorkspaceWorktreePostCreateSetupParams {
  workspaceId: string;
  worktreeId: string;
  workspaceRootPath?: string;
  repos: WorkspaceRepoData[];
  getWindow: () => BrowserWindow | null;
}

export function startWorkspaceWorktreePostCreateSetup(
  params: WorkspaceWorktreePostCreateSetupParams,
): Promise<void> {
  return runWorkspaceWorktreePostCreateSetup(params).then(
    () => undefined,
    () => undefined,
  );
}

export function runWorkspaceWorktreePostCreateSetup(
  params: WorkspaceWorktreePostCreateSetupParams & {
    observer?: WorktreeSetupObserver;
  },
): Promise<WorktreeSetupRunResult> {
  const { workspaceId, worktreeId, getWindow } = params;
  return withWorkspaceTargetRuntimePreparation(
    workspaceId,
    worktreeId,
    async (): Promise<WorktreeSetupRunResult> => {
      const setupStartedCreatedAt = await getWorkspaceWorktreeCreatedAt(
        workspaceId,
        worktreeId,
      ).catch(() => null);
      const mayStart = (): Promise<boolean> =>
        canStartPostSetupWork(workspaceId, worktreeId, setupStartedCreatedAt);
      try {
        return await runWorkspaceWorktreeSetup(
          {
            ...workspaceSetupHost({
              workspaceId,
              worktreeId,
              workspaceRootPath:
                params.workspaceRootPath ??
                getWorkspaceWorktreeDir(workspaceId, worktreeId),
              getWindow,
            }),
            beforeSetupFailed: async () => {
              if (await mayStart())
                triggerDiscovery(workspaceId, worktreeId, getWindow);
            },
          },
          { projectId: workspaceId, worktreeId },
          params.repos,
          params.observer,
        );
      } finally {
        try {
          if (await mayStart()) {
            triggerDiscovery(workspaceId, worktreeId, getWindow);
            scheduleCodeGraphBuild({
              projectId: workspaceId,
              worktreeId,
              reason: 'worktree-created',
            });
          }
        } catch {}
      }
    },
  );
}
