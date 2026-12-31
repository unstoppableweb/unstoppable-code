import { randomUUID } from 'node:crypto';
import type {
  WorkspaceConfigFile,
  HookDescriptor,
  HookRunRequest,
  HookRunResponse,
  HookSourceInfoRequest,
  HookSourceInfoResponse,
  HookStopRequest,
  SaveProjectHooksRequest,
  SaveWorkspaceHooksRequest,
  SaveWorkspaceRepoHooksRequest,
  RemoteControlEntityEnvelope,
  RemoteControlHookRun,
  RemoteControlHookSummary,
} from '@canopy/desktop-shared/types';
import { worktreeScopedParentLocalId } from '@canopy/protocol/remote-control/shell';
import { validateId } from '../lib/validation';
import { stopRunningHook, type RunHookOptions } from '../lib/hook-runner';
import { RemoteControlServiceError } from './remote-control-service-error';
import {
  getResolvedHookActions,
  resolveProjectHooks,
  resolveWorkspaceRepoHooks,
  resolveWorkspaceRootHooks,
} from '../lib/hook-resolver';
import {
  createProjectHookDescriptor,
  createWorkspaceRepoHookDescriptor,
  createWorkspaceRootHookDescriptor,
} from '../lib/hook-events';
import { readBoundedCanopyJson } from '../lib/source-layer-resolution';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import type { ScriptHookSettingsSource } from '../lib/workspace-script-hook-settings';
import {
  getProjectRepoStorageKey,
  getWorkspaceRepoStorageKey,
  getWorkspaceRootRepoStorageKey,
  readCurrentPrTrackingSnapshot,
} from '../lib/github-pr-hook-state';
import {
  getWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  getHookSourceInfoThroughCore,
  HOOK_SOURCE_HOST_CALLER,
} from '../canopy-runtime/hook-source-dispatch';
import {
  buildHookConfigSaveParams,
  definedHookEntries,
  getDaemonHooksConfigRoute,
  isDaemonHooksConfigPlatformSelected,
  unwrapHookConfigError,
} from '../canopy-runtime/daemon-hooks-config-route';
import { captureBackgroundExecutionContext } from './background-execution-context';
import { runWorktreeListAfterWriteEffects } from '../lib/worktree-list-after-write-effects';
import { readHookRunHistoryInDaemon } from '../canopy-runtime/daemon-hooks-route';

export async function getWorktreePausedHookKeys(input: {
  projectId: string;
  worktreeId: string;
}): Promise<string[]> {
  validateId(input.projectId, 'projectId');
  validateId(input.worktreeId, 'worktreeId');
  try {
    const { pausedHookKeys } = await getDaemonHooksConfigRoute().getPaused({
      workspaceId: input.projectId,
      worktreeId: input.worktreeId,
    });
    return pausedHookKeys;
  } catch (error) {
    unwrapHookConfigError(error, { mapNotFoundToRemoteControl: true });
  }
}

export async function setWorktreePausedHookKeys(input: {
  projectId: string;
  worktreeId: string;
  pausedHookKeys: readonly unknown[];
}): Promise<void> {
  validateId(input.projectId, 'projectId');
  validateId(input.worktreeId, 'worktreeId');
  const pausedHookKeys = input.pausedHookKeys.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
  try {
    const { changed } = await getDaemonHooksConfigRoute().setPaused({
      workspaceId: input.projectId,
      worktreeId: input.worktreeId,
      pausedHookKeys,
      _meta: { idempotencyKey: randomUUID() },
    });
    if (changed && isDaemonHooksConfigPlatformSelected()) {
      await runWorktreeListAfterWriteEffects(input.projectId, [], []);
    }
  } catch (error) {
    unwrapHookConfigError(error, { mapNotFoundToRemoteControl: true });
  }
}

export async function changeListedHookPause(input: {
  projectId: string;
  worktreeId: string;
  kind: 'pause' | 'resume';
  selection: { readonly hookKey: string } | { readonly all: true };
  source: ScriptHookSettingsSource;
}): Promise<{ pausedHookKeys: string[] }> {
  validateId(input.projectId, 'projectId');
  validateId(input.worktreeId, 'worktreeId');
  try {
    const { pausedHookKeys, changed } =
      await getDaemonHooksConfigRoute().changePause({
        workspaceId: input.projectId,
        worktreeId: input.worktreeId,
        kind: input.kind,
        selection:
          'hookKey' in input.selection
            ? { kind: 'hook', hookKey: input.selection.hookKey }
            : { kind: 'all' },
        _meta: { idempotencyKey: randomUUID() },
      });
    if (changed && isDaemonHooksConfigPlatformSelected()) {
      await runWorktreeListAfterWriteEffects(input.projectId, [], []);
    }
    return { pausedHookKeys };
  } catch (error) {
    unwrapHookConfigError(error, { mapNotFoundToRemoteControl: true });
  }
}

export async function manualHookRunOptions(
  request: HookRunRequest,
  getWindow: RunHookOptions['getWindow'],
  startedByPerson = false,
): Promise<RunHookOptions | null> {
  const resolved = await resolveHookForRun(request);
  if (!resolved.hook) return null;
  const snapshotRef = await readCurrentPrTrackingSnapshot({
    projectId: resolved.workspaceId,
    worktreeId: request.worktreeId,
    repoStorageKey: resolved.repoStorageKey,
  });
  if (!snapshotRef.snapshot) return null;
  const options = resolvedHookRunOptions({
    projectId: resolved.workspaceId,
    worktreeId: request.worktreeId,
    hook: resolved.hook,
    cwd: resolved.cwd,
    timeoutSeconds: null,
    snapshotRef: { ...snapshotRef, snapshot: snapshotRef.snapshot },
    getWindow,
  });
  return startedByPerson ? { ...options, startedByPerson } : options;
}

export async function resolveHookForRun(
  request: HookRunRequest,
  recoveryConfig?: WorkspaceConfigFile,
): Promise<{
  workspaceId: string;
  hook: HookDescriptor | null;
  cwd: string;
  repoStorageKey: string;
}> {
  const recovery = recoveryConfig
    ? { localConfig: recoveryConfig, readManifest: readBoundedCanopyJson }
    : undefined;
  if (request.target === 'project') {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    const config =
      recoveryConfig ?? (await readWorkspaceConfig(request.projectId));
    const cwd = getWorktreeDir(request.projectId, request.worktreeId);
    const resolvedHooks = await resolveProjectHooks(
      {
        id: request.projectId,
        owner: config.owner,
        repoPath: config.repoPath ?? cwd,
        hooks: config.hooks,
      },
      cwd,
      recovery?.readManifest,
    );
    const actions = getResolvedHookActions(resolvedHooks, request.triggerName);
    return {
      workspaceId: request.projectId,
      hook:
        Array.isArray(actions) && actions.length > 0
          ? createProjectHookDescriptor(
              request.triggerName,
              actions,
              resolvedHooks[request.triggerName].source,
            )
          : null,
      cwd,
      repoStorageKey: getProjectRepoStorageKey(),
    };
  }

  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.target === 'workspace-root') {
    const cwd = getWorkspaceWorktreeRootRepoDir(
      request.workspaceId,
      request.worktreeId,
    );
    const resolvedHooks = await resolveWorkspaceRootHooks(request.workspaceId, {
      ...recovery,
      workspaceRootPath: cwd,
    });
    const actions = getResolvedHookActions(resolvedHooks, request.triggerName);
    return {
      workspaceId: request.workspaceId,
      hook:
        Array.isArray(actions) && actions.length > 0
          ? createWorkspaceRootHookDescriptor(
              request.triggerName,
              actions,
              resolvedHooks[request.triggerName].source,
            )
          : null,
      cwd,
      repoStorageKey: getWorkspaceRootRepoStorageKey(),
    };
  }

  validateId(request.repoId, 'repoId');
  const config =
    recoveryConfig ?? (await readWorkspaceConfig(request.workspaceId));
  const repo = config.repos.find(
    (candidate) => candidate.id === request.repoId,
  );
  if (!repo) {
    throw new RemoteControlServiceError('not_found', 'Repo not found.');
  }
  const workspaceRootPath = getWorkspaceWorktreeRootRepoDir(
    request.workspaceId,
    request.worktreeId,
  );
  const cwd = getWorkspaceWorktreeRepoDir(
    request.workspaceId,
    request.worktreeId,
    request.repoId,
  );
  const resolvedHooks = await resolveWorkspaceRepoHooks(
    request.workspaceId,
    request.repoId,
    { ...recovery, workspaceRootPath, repoPath: cwd },
  );
  const actions = getResolvedHookActions(resolvedHooks, request.triggerName);
  return {
    workspaceId: request.workspaceId,
    hook:
      Array.isArray(actions) && actions.length > 0
        ? createWorkspaceRepoHookDescriptor(
            repo.id,
            repo.name,
            request.triggerName,
            actions,
            resolvedHooks[request.triggerName].source,
          )
        : null,
    cwd,
    repoStorageKey: getWorkspaceRepoStorageKey(request.repoId),
  };
}

function resolvedHookRunOptions(args: {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
  cwd: string;
  timeoutSeconds: number | null;
  snapshotRef: Awaited<ReturnType<typeof readCurrentPrTrackingSnapshot>> & {
    snapshot: NonNullable<
      Awaited<ReturnType<typeof readCurrentPrTrackingSnapshot>>['snapshot']
    >;
  };
  getWindow?: RunHookOptions['getWindow'];
}): RunHookOptions {
  return {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    hook: args.hook,
    cwd: args.cwd,
    invocation: 'manual',
    pause: 'bypass',
    timeoutSeconds: args.timeoutSeconds,
    currentSnapshot: args.snapshotRef.snapshot,
    currentSnapshotPath: args.snapshotRef.currentSnapshotPath,
    previousSnapshotPath: args.snapshotRef.previousSnapshotPath,
    getWindow: args.getWindow ?? ((): null => null),
  };
}

export async function cancelHook(
  request: HookStopRequest,
): Promise<HookRunResponse | null> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  return stopRunningHook({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    hookKey: request.hookKey,
  });
}

const HOOK_CONFIG_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export async function listHooks(input?: {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  workspaceId?: string;
  projectId?: string;
  worktreeId?: string;
}): Promise<RemoteControlHookSummary[]> {
  const workspaceLocalId =
    input?.workspaceLocalId ?? input?.workspaceId ?? input?.projectId;
  const worktreeLocalId = input?.worktreeLocalId ?? input?.worktreeId;
  if (
    !workspaceLocalId ||
    !worktreeLocalId ||
    !HOOK_CONFIG_SLUG_PATTERN.test(workspaceLocalId) ||
    !HOOK_CONFIG_SLUG_PATTERN.test(worktreeLocalId)
  ) {
    return [];
  }
  const { hooks } = await getDaemonHooksConfigRoute().list({
    workspaceId: workspaceLocalId,
    worktreeId: worktreeLocalId,
  });
  return hooks;
}

export async function listHookRuns(input?: {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  workspaceId?: string;
  projectId?: string;
  worktreeId?: string;
}): Promise<RemoteControlHookRun[]> {
  const workspaceLocalId =
    input?.workspaceLocalId ?? input?.workspaceId ?? input?.projectId;
  const worktreeLocalId = input?.worktreeLocalId ?? input?.worktreeId;
  if (!workspaceLocalId || !worktreeLocalId) return [];
  const runs = await readHookRunHistoryInDaemon({
    projectId: workspaceLocalId,
    worktreeId: worktreeLocalId,
    maxLines: 80,
  });
  return runs.map((run): RemoteControlHookRun => ({
    workspaceLocalId,
    worktreeLocalId,
    localId: run.runId,
    runId: run.runId,
    hookId: run.hook.hookKey,
    hookKey: run.hook.hookKey,
    name: run.hook.label,
    triggerName: run.hook.triggerName,
    target: run.hook.target,
    repoId: run.hook.repoId,
    repoName: run.hook.repoName,
    status: run.timedOut ? 'timed_out' : run.status,
    startedAt: run.startedAt,
    finishedAt: run.completedAt,
    outputTail: run.outputLines.join('\n'),
  }));
}

export async function getHookSourceInfo(
  request: HookSourceInfoRequest,
  caller: CanopyCallerDescriptor = HOOK_SOURCE_HOST_CALLER,
): Promise<HookSourceInfoResponse> {
  return getHookSourceInfoThroughCore(
    getDesktopCanopyRuntime(),
    caller,
    request,
  );
}

async function saveSingleTargetHooks(
  workspaceId: string,
  idField: 'projectId' | 'workspaceId',
  kind: 'project' | 'workspace-root',
  hooks: SaveProjectHooksRequest['hooks'],
): Promise<void> {
  validateId(workspaceId, idField);
  const route = getDaemonHooksConfigRoute();
  try {
    if (Object.keys(definedHookEntries(hooks)).length === 0) {
      await route.delete({
        workspaceId,
        target: { kind },
        _meta: { idempotencyKey: randomUUID() },
      });
      return;
    }
    const executionContext =
      (await captureBackgroundExecutionContext()) ?? null;
    await route.save(
      buildHookConfigSaveParams({
        workspaceId,
        target: { kind, hooks },
        executionContext,
      }),
    );
  } catch (error) {
    unwrapHookConfigError(error);
  }
}

export function saveProjectHooksFromService(
  request: SaveProjectHooksRequest,
): Promise<void> {
  return saveSingleTargetHooks(
    request.projectId,
    'projectId',
    'project',
    request.hooks,
  );
}

export function saveWorkspaceHooksFromService(
  request: SaveWorkspaceHooksRequest,
): Promise<void> {
  return saveSingleTargetHooks(
    request.workspaceId,
    'workspaceId',
    'workspace-root',
    request.hooks,
  );
}

export async function saveWorkspaceRepoHooksFromService(
  request: SaveWorkspaceRepoHooksRequest,
): Promise<void> {
  validateId(request.workspaceId, 'workspaceId');
  const route = getDaemonHooksConfigRoute();
  try {
    const setsAny = request.repos.some(
      (repo) => Object.keys(definedHookEntries(repo.hooks)).length > 0,
    );
    if (request.repos.length > 0 && !setsAny) {
      await route.delete({
        workspaceId: request.workspaceId,
        target: {
          kind: 'workspace-repo',
          repoIds: request.repos.map((repo) => repo.repoId),
        },
        _meta: { idempotencyKey: randomUUID() },
      });
      return;
    }
    const executionContext = setsAny
      ? ((await captureBackgroundExecutionContext()) ?? null)
      : undefined;
    await route.save(
      buildHookConfigSaveParams({
        workspaceId: request.workspaceId,
        target: { kind: 'workspace-repo', repos: request.repos },
        executionContext,
      }),
    );
  } catch (error) {
    unwrapHookConfigError(error, { mapNotFoundToRemoteControl: true });
  }
}

export function hookToRemoteControlEntity(
  hook: RemoteControlHookSummary,
): RemoteControlEntityEnvelope {
  return {
    entityType: 'hook_descriptor',
    localId: hook.hookId,
    parentLocalId: worktreeScopedParentLocalId(
      hook.workspaceLocalId,
      hook.worktreeLocalId,
    ),
    payload: hook,
  };
}
