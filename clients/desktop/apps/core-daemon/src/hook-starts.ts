import { delimiter, join } from 'node:path';
import { isSea } from 'node:sea';

import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { resolvePackagedRuntimeLayout } from '@canopy/core-platform/packaged-runtime';
import {
  getProjectRepoStorageKey,
  getWorkspaceRepoStorageKey,
  getWorkspaceRootRepoStorageKey,
  PR_ADVANCE_SOURCE,
  readCurrentPrTrackingSnapshot,
  settlePrTrackingState,
} from '@canopy/core-runtime/node/github/pr-state/hook-state';
import {
  createDaemonHookStarts,
  type DaemonHookStartLocation,
  type DaemonHookStarts,
  type DaemonHookStartsOptions,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-starts';
import { DaemonHookSourceRepoNotFoundError } from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import {
  resolveLayeredHookSources,
  type CoreHookSourceHost,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '@canopy/core-runtime/node/ledger/host-ports';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import {
  createW5RecordImageReaders,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { entryPresent } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { HookAction } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import {
  MUTATION_FENCE_HOLDS,
  type CoreHookSourceTarget,
  type MutationFenceHold,
} from '@canopy/protocol/canopy-core';

import {
  createDaemonChatTurnLaunchGuard,
  isDaemonChatSplitLockedError,
} from './chat-turn-split-lock';
import { resolveWorkspaceOwnerBindingFromDataRoot } from './telemetry-sync/data-root-readers';
import type { WorktreeChildEnvironment } from './worktree-setup';

export interface DaemonHookStartsHostOptions extends Pick<
  DaemonHookStartsOptions,
  'operations' | 'runs' | 'app'
> {
  readonly dataRoot: string;
  readonly appGone: () => Promise<boolean>;
  readonly openPullRequestState: () => void;
  readonly workspaceHeld: (
    workspaceId: string,
    hold: MutationFenceHold,
  ) => boolean;
  readonly hookSources: CoreHookSourceHost<HookAction>;
  readonly childEnvironment: WorktreeChildEnvironment['childEnvironment'];
  readonly scriptTimeoutMinutes: () => Promise<number>;
}

function repoStorageKey({ target, repoId }: DaemonHookStartLocation): string {
  if (target === 'project') return getProjectRepoStorageKey();
  if (target === 'workspace-root') return getWorkspaceRootRepoStorageKey();
  if (repoId === undefined)
    throw new Error('A workspace repository hook names no repository.');
  return getWorkspaceRepoStorageKey(repoId);
}

function sourceTarget({
  workspaceId,
  worktreeId,
  target,
  repoId,
}: DaemonHookStartLocation): CoreHookSourceTarget {
  if (target !== 'workspace-repo')
    return { kind: target, workspaceId, worktreeId };
  if (repoId === undefined)
    throw new Error('A workspace repository hook names no repository.');
  return { kind: target, workspaceId, worktreeId, repoId };
}

async function bundledToolsDir(): Promise<string | null> {
  const layout = await resolvePackagedRuntimeLayout({
    isSea: isSea(),
    execPath: process.execPath,
    argv1: process.argv[1],
    cwd: process.cwd(),
    platform: hostPlatformOperatingSystem(),
    arch: process.arch,
  });
  return layout?.binDir ?? null;
}

function needsApp(action: HookAction): boolean {
  return action.type !== 'command' || action.interactive === true;
}

export function createDaemonHookStartsHost(
  options: DaemonHookStartsHostOptions,
): DaemonHookStarts {
  const { dataRoot, operations } = options;
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const splitLock = createDaemonChatTurnLaunchGuard({
    dataRoot,
    getQueue: () => undefined,
  });
  const tracked = (
    location: DaemonHookStartLocation,
  ): { projectId: string; worktreeId: string; repoStorageKey: string } => ({
    projectId: location.workspaceId,
    worktreeId: worktreeIdForSavedReference(
      location.workspaceId,
      location.worktreeId,
    ),
    repoStorageKey: repoStorageKey(location),
  });

  const held = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<boolean> => {
    if (
      MUTATION_FENCE_HOLDS.some(
        (hold) =>
          hold !== 'splitLock' && options.workspaceHeld(workspaceId, hold),
      )
    )
      return true;
    try {
      await splitLock.assertUnlocked({ projectId: workspaceId, worktreeId });
      return false;
    } catch (error) {
      if (isDaemonChatSplitLockedError(error)) return true;
      throw error;
    }
  };

  const pausedHookKeys = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<ReadonlySet<string> | null> => {
    const list = readWorktreeList(
      await readNodeW5File(
        w5WorktreesImagePath(join(dataRoot, 'workspaces'), workspaceId),
      ),
      workspaceId,
    );
    if (list.authority === 'absent') return null;
    if (list.authority === 'unreadable')
      throw new Error('The worktree list could not be read.');
    const id = worktreeIdForSavedReference(workspaceId, worktreeId);
    const row = list.worktrees.find(({ uuid }) => uuid === id);
    if (!row) {
      if (!list.complete)
        throw new Error('The worktree list could not be read.');
      return null;
    }
    const paused: unknown = row.pausedHookKeys ?? [];
    if (
      !Array.isArray(paused) ||
      !paused.every((key): key is string => typeof key === 'string')
    )
      throw new Error("The worktree's paused hooks could not be read.");
    return new Set(paused);
  };

  return createDaemonHookStarts({
    operations,
    runs: options.runs,
    app: options.app,
    ports: {
      localAuthorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      appGone: options.appGone,
      held,
      pausedHookKeys,
      projectOwner: async (projectId, worktreeId) => {
        const owner = await resolveWorkspaceOwnerBindingFromDataRoot(dataRoot, {
          projectId,
          worktreeId,
        });
        return owner.kind === 'organization'
          ? {
              kind: 'organization',
              organizationId: owner.binding.organizationId,
            }
          : owner;
      },
      actions: async (location) => {
        const manifest = await manifests.read(location.workspaceId);
        if (manifest.authority === 'unreadable')
          throw (
            manifest.error ?? new Error('The hook settings are unreadable.')
          );
        try {
          const { layers, bindLocalHooks } =
            await options.hookSources.readLayers(sourceTarget(location));
          const hooks = await resolveLayeredHookSources(layers, bindLocalHooks);
          return (hooks[location.triggerName]?.actions ?? []).map((action) => ({
            type: action.type,
            ...('executionContext' in action &&
              typeof action.executionContext === 'string' && {
                executionContext: action.executionContext,
              }),
            needsApp: needsApp(action),
          }));
        } catch (error) {
          if (error instanceof DaemonHookSourceRepoNotFoundError) return [];
          throw error;
        }
      },
      settlePullRequest: async (location) => {
        options.openPullRequestState();
        await settlePrTrackingState(tracked(location), (subject) =>
          operations.sourceHead(PR_ADVANCE_SOURCE, subject),
        );
      },
      trackedPullRequest: async (location) => {
        options.openPullRequestState();
        const { snapshot, currentSnapshotPath } =
          await readCurrentPrTrackingSnapshot({
            ...tracked(location),
            strict: true,
          });
        if (snapshot)
          return {
            repository: snapshot.repository.fullName,
            number: snapshot.pr.number,
          };
        if (await entryPresent(currentSnapshotPath))
          throw new Error("This hook's pull request could not be read.");
        return null;
      },
      childEnvironment: async ({ workspaceId, worktreeId, repoId }, signal) => {
        const environment = await options.childEnvironment(
          {
            projectId: workspaceId,
            worktreeId,
            ...(repoId !== undefined && { repoId }),
          },
          signal,
        );
        const tools = await bundledToolsDir();
        if (!tools) return environment;
        const { childEnvironment: env } = environment;
        return {
          ...environment,
          childEnvironment: {
            ...env,
            PATH: [tools, env.PATH].filter(Boolean).join(delimiter),
          },
        };
      },
      timeoutSeconds: async () => (await options.scriptTimeoutMinutes()) * 60,
    },
    onError: (error, context): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message: 'hook start failure', context, error: error instanceof Error ? error.name : 'unknown' })}\n`,
      );
    },
  });
}
