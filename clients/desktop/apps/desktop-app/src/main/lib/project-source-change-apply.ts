import { WorktreePruneRequired } from '../canopy-runtime/worktree-prune-required';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { applyOnDaemon } from '../canopy-runtime/electron-daemon-source-repo-init-access';
import { mayHaveBeenInitialized } from './daemon-source-repo-init-route';
import type { SourceChangeGit } from '../canopy-runtime/worker-git-worktree-adapter';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  isHookTriggerName,
  normalizeHookInputMap,
  type HookInputMap,
} from '@canopy/desktop-shared/hooks';
import {
  normalizeScriptInputMap,
  type ScriptDefinition,
  type ScriptInputMap,
} from '@canopy/desktop-shared/scripts';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import type {
  CanopyJsonFile,
  ProjectApplySourceChangesRequest,
  ProjectApplySourceChangesResponse,
  ProjectSourceChangesAppliedEvent,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type { BrowserWindow } from 'electron';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { newWorktreeId } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  captureNewWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { generateUniqueAnimalName } from './animals';
import { logMainProcessWarn } from './main-process-logging';
import {
  getCanopyJsonPath,
  readCanopyJson,
  writeCanopyJson,
} from './canopy-json';
import { runWorktreeNameProbeGit } from './git';
import {
  getWorktreeDataDir,
  getWorktreeDir,
  getWorkspaceWorktreesRootDir,
} from './paths';
import { ensureWorktreeMetadataDirectory } from './worktree-metadata-reservation';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { startProjectWorktreePostCreateSetup } from './project-worktree-runtime';
import { detachedWorkCallback } from '@canopy/desktop-shared/node/lib/detached-work';
import { collectReservedWorktreeNames } from '@canopy/desktop-shared/node/lib/worktree-name-reservations';
import { validateAbsolutePath } from './validation';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from './w5-storage';
import {
  admitWorktreeBeforeCheckout,
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
  type WorktreeSandboxAdmission,
} from './workspace-persistence';
import { workspaceConfigUnavailable } from './workspace-config-unavailable';
import {
  applyWorktreeListRemoval,
  applyWorktreeListUpdate,
} from './workspace-record-decision-port';
import { WorkspaceSourceChangesRefusedError } from './workspace-source-change-refusal';
import type { SourceChangesTransition } from './workspace-source-changes';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from './w5-commit-log-file-store';

interface TargetProjectContext {
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
  referenceRepoPath: string;
  worktreePath: string;
}

function applyProjectManifestScripts(
  manifest: CanopyJsonFile,
  scripts: ScriptInputMap | undefined,
): void {
  if (scripts === undefined) {
    return;
  }

  const normalizedScripts = normalizeScriptInputMap(scripts);
  if (!normalizedScripts) {
    delete manifest.scripts;
    return;
  }

  const entries = Object.entries(normalizedScripts).filter(
    (entry): entry is [string, string | ScriptDefinition] => entry[1] !== null,
  );
  if (entries.length === 0) {
    delete manifest.scripts;
    return;
  }

  manifest.scripts = Object.fromEntries(entries);
}

function applyProjectManifestHooks(
  manifest: CanopyJsonFile,
  hooks: HookInputMap | undefined,
): void {
  if (hooks === undefined) {
    return;
  }

  const normalizedHooks = normalizeHookInputMap(hooks);
  if (!normalizedHooks) {
    delete manifest.hooks;
    return;
  }

  const nextHooks: NonNullable<CanopyJsonFile['hooks']> = {};
  for (const [triggerName, actions] of Object.entries(normalizedHooks)) {
    if (isHookTriggerName(triggerName) && Array.isArray(actions)) {
      nextHooks[triggerName] = actions;
    }
  }
  if (Object.keys(nextHooks).length === 0) {
    delete manifest.hooks;
    return;
  }

  manifest.hooks = nextHooks;
}

function dedupeShareablePluginRefs(
  plugins: readonly ShareablePluginRef[],
): ShareablePluginRef[] {
  const seenKeys = new Set<string>();
  const result: ShareablePluginRef[] = [];
  for (const plugin of plugins) {
    const key = getShareablePluginRefKey(plugin);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    result.push(plugin);
  }
  return result;
}

function applyProjectManifestPlugins(
  manifest: CanopyJsonFile,
  plugins: ShareablePluginRef[] | undefined,
): void {
  if (plugins === undefined) {
    return;
  }

  const nextPlugins = dedupeShareablePluginRefs(plugins);
  if (nextPlugins.length === 0) {
    delete manifest.plugins;
    return;
  }

  manifest.plugins = nextPlugins;
}

function applyProjectManifestStartPage(
  manifest: CanopyJsonFile,
  startPage: ProjectApplySourceChangesRequest['startPage'],
): void {
  if (startPage === undefined) return;
  if (startPage === null) {
    delete manifest.startPage;
    return;
  }
  if (!isProjectStartPage(startPage)) {
    throw new WorkspaceSourceChangesRefusedError(
      'invalid-request',
      'Invalid start page',
    );
  }
  manifest.startPage = startPage;
}

async function rollbackCreatedProjectWorktree(
  git: SourceChangeGit,
  projectId: string,
  context: TargetProjectContext,
): Promise<void> {
  await removeCreatedProjectCheckout(git, context);
  await applyWorktreeListRemoval(
    projectId,
    {
      kind: 'workspace.sourceChanges.target.remove',
      worktreeId: context.worktreeId,
    },
    {},
  ).catch((error: unknown) =>
    logMainProcessWarn(
      'Could not remove the source change worktree row.',
      error,
    ),
  );
}

async function removeCreatedProjectCheckout(
  git: SourceChangeGit,
  context: TargetProjectContext,
): Promise<void> {
  try {
    await git.removeWorktree(context.referenceRepoPath, context.worktreePath);
  } catch (error) {
    if (!(error instanceof WorktreePruneRequired)) {
      // The daemon may already have removed the folder. Never retry a
      // refused or unconfirmed removal locally, but still undo the row.
      logMainProcessWarn(
        'Could not roll back a source change checkout.',
        error,
      );
      return;
    }
    git.bestEffortPruneWorktrees(
      context.referenceRepoPath,
      'project-source-change-apply rollbackCreatedProjectWorktree',
    );
  }
}

/**
 * Records a target worktree created for a source change: one row appended to
 * the list read under its lock, so rows written while the checkout was made
 * are kept as they are (CAN-3819). An id taken in the meantime is refused.
 */
async function appendTargetWorktree(
  projectId: string,
  row: WorktreeData,
  admission: WorktreeSandboxAdmission,
): Promise<void> {
  await applyWorktreeListUpdate(
    projectId,
    { kind: 'workspace.sourceChanges.target.record', worktree: row },
    {},
    admission,
  );
}

async function ensureTargetProjectWorktree(
  git: SourceChangeGit,
  request: ProjectApplySourceChangesRequest,
  referenceRepoPath: string,
  transition?: SourceChangesTransition<ProjectApplySourceChangesResponse>,
): Promise<TargetProjectContext> {
  const worktrees = await readWorkspaceWorktrees(
    request.projectId,
    transition ? { persistRemovalCleanup: false } : undefined,
  );
  if (request.target.mode === 'existing') {
    const target = request.target;
    const worktree = worktrees.find(
      (entry) => entry.uuid === target.worktreeId,
    );
    if (!worktree) {
      throw new WorkspaceSourceChangesRefusedError(
        'not-found',
        `Project worktree ${target.worktreeId} was not found`,
      );
    }

    return {
      worktreeId: worktree.uuid,
      branchName: worktree.branchName,
      createdWorktree: false,
      referenceRepoPath,
      worktreePath: getWorktreeDir(request.projectId, worktree.uuid),
    };
  }

  const existingNames = new Set<string>(
    request.target.existingWorktreeIds.filter((id) => !isWorktreeUuid(id)),
  );
  const reservedNames = await collectReservedWorktreeNames(
    request.projectId,
    getWorkspaceWorktreesRootDir(request.projectId),
    worktrees,
    {
      repositoryPaths: [referenceRepoPath],
      reserveBranchNames: true,
      runGit: runWorktreeNameProbeGit,
    },
  );
  for (const name of reservedNames) existingNames.add(name);

  const displayName = generateUniqueAnimalName(existingNames);
  const worktreeId = newWorktreeId();
  const capturedKeys = captureNewWorktreeKeys(
    request.projectId,
    worktreeId,
    displayName,
  );
  const worktreePath = runWithCapturedWorktreeKeys(capturedKeys, () =>
    getWorktreeDir(request.projectId, worktreeId),
  );
  const createdAt = new Date().toISOString();
  const admission = await runWithCapturedWorktreeKeys(capturedKeys, () =>
    admitWorktreeBeforeCheckout(request.projectId, worktreeId, createdAt),
  ).catch((error: unknown) => {
    if (error instanceof LocalSandboxStateError)
      throw transition?.confirmEffectsAbsent?.(error) ?? error;
    throw error;
  });

  transition?.beforeEffects?.();
  const branchName = await runWithCapturedWorktreeKeys(
    capturedKeys,
    async () => {
      await mkdir(dirname(worktreePath), { recursive: true });
      await ensureWorktreeMetadataDirectory(
        getWorktreeDataDir(request.projectId, worktreeId),
      );
      return git.createWorktree(referenceRepoPath, worktreePath, displayName);
    },
  );
  const targetContext: TargetProjectContext = {
    worktreeId,
    branchName,
    createdWorktree: true,
    referenceRepoPath,
    worktreePath,
  };

  try {
    await commitW5BoundaryStep(
      transition?.commit,
      transition ? w5CompositionLocks({ lists: [request.projectId] }) : [],
      () =>
        appendTargetWorktree(
          request.projectId,
          {
            uuid: worktreeId,
            displayName,
            branchName,
            createdAt,
          },
          admission,
        ),
    );
  } catch (error) {
    if (
      !transition ||
      !(
        error instanceof W5RevisionConflictError ||
        error instanceof W5FileWriteRefusedError ||
        (error instanceof W5CommitRefusedError &&
          error.reason === 'unapplied-change')
      )
    )
      await rollbackCreatedProjectWorktree(
        git,
        request.projectId,
        targetContext,
      );
    throw error;
  }

  return targetContext;
}

function isRecoverableTargetManifestError(
  repoPath: string,
  error: unknown,
): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const canopyJsonPath = getCanopyJsonPath(repoPath);
  return error.message.startsWith(`${canopyJsonPath}:`);
}

export function applyProjectSourceChangesToWorktree(
  request: ProjectApplySourceChangesRequest,
  getWindow: () => BrowserWindow | null,
  git: SourceChangeGit,
  onApplied?: (event: ProjectSourceChangesAppliedEvent) => void,
  transition?: SourceChangesTransition<ProjectApplySourceChangesResponse>,
  caller?: CanopyCallerDescriptor,
): Promise<ProjectApplySourceChangesResponse> {
  return withStorageAdmission(
    request.target.mode === 'new' ? [WORKTREE_LIST_STORAGE] : [],
    () =>
      applyAdmittedProjectSourceChanges(
        git,
        request,
        getWindow,
        onApplied,
        transition,
        caller,
      ),
  );
}

async function applyAdmittedProjectSourceChanges(
  git: SourceChangeGit,
  request: ProjectApplySourceChangesRequest,
  getWindow: () => BrowserWindow | null,
  onApplied?: (event: ProjectSourceChangesAppliedEvent) => void,
  transition?: SourceChangesTransition<ProjectApplySourceChangesResponse>,
  caller?: CanopyCallerDescriptor,
): Promise<ProjectApplySourceChangesResponse> {
  const read = await readWorkspaceConfigDetailed(request.projectId);
  if (read.authority === 'unreadable')
    throw workspaceConfigUnavailable(
      read.unserved,
      "Couldn't apply these changes because this project's settings couldn't be read.",
      (message, cause) =>
        new WorkspaceSourceChangesRefusedError(
          'configuration-unavailable',
          message,
          { cause },
        ),
    );
  const { config } = read;
  if (config.type !== 'single-repo' || !config.repoPath) {
    throw new WorkspaceSourceChangesRefusedError(
      'not-single-repo',
      `Project ${request.projectId} is not a single-repo project`,
    );
  }
  validateAbsolutePath(config.repoPath, 'repoPath');

  const referenceRepoPath = await resolveProjectReferenceRepoPath(
    config.repoPath,
  );
  const targetContext = await ensureTargetProjectWorktree(
    git,
    request,
    referenceRepoPath,
    transition,
  );
  transition?.beforeEffects?.();
  if (!targetContext.createdWorktree) {
    await ensureWorktreeMetadataDirectory(
      getWorktreeDataDir(request.projectId, targetContext.worktreeId),
    );
  }

  let acceptanceStarted = false;
  try {
    const routed = await applyOnDaemon(
      request,
      targetContext.worktreeId,
      caller,
    );
    if (!routed) {
      let manifest: CanopyJsonFile;
      try {
        manifest = (await readCanopyJson(targetContext.worktreePath)) ?? {
          version: 1,
        };
      } catch (error) {
        if (
          !isRecoverableTargetManifestError(targetContext.worktreePath, error)
        ) {
          throw error;
        }

        manifest = {
          version: 1,
        };
      }

      applyProjectManifestScripts(manifest, request.scripts);
      applyProjectManifestHooks(manifest, request.hooks);
      applyProjectManifestPlugins(manifest, request.plugins);
      applyProjectManifestStartPage(manifest, request.startPage);
      await writeCanopyJson(targetContext.worktreePath, manifest);
    } else acceptanceStarted = true;
    onApplied?.({
      clientRequestId: request.clientRequestId,
      projectId: request.projectId,
      worktreeId: targetContext.worktreeId,
      branchName: targetContext.branchName,
      createdWorktree: targetContext.createdWorktree,
    });

    const result: ProjectApplySourceChangesResponse = {
      worktreeId: targetContext.worktreeId,
      branchName: targetContext.branchName,
      createdWorktree: targetContext.createdWorktree,
      referenceRepoPath,
    };
    acceptanceStarted ||= transition !== undefined;
    const accepted = transition ? await transition.complete(result) : result;
    if (targetContext.createdWorktree) {
      const project = { repoPath: config.repoPath, scripts: config.scripts };
      detachedWorkCallback(() =>
        startProjectWorktreePostCreateSetup({
          projectId: request.projectId,
          worktreeId: targetContext.worktreeId,
          project,
          getWindow,
        }),
      )();
    }

    return accepted;
  } catch (error) {
    if (
      targetContext.createdWorktree &&
      !acceptanceStarted &&
      !mayHaveBeenInitialized(error) &&
      (!transition ||
        !(
          error instanceof W5RevisionConflictError ||
          error instanceof W5FileWriteRefusedError
        ))
    ) {
      await rollbackCreatedProjectWorktree(
        git,
        request.projectId,
        targetContext,
      );
    }

    throw error;
  }
}
