import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type WorktreeEffectiveOverrides,
} from '@canopy/desktop-shared/types';
import {
  detachedWorkCallback,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';
import { normalizeWorkspaceDefaultLayoutMode } from '@canopy/desktop-shared/node/lib/panel-layout-mode';
import { eagerSeedNewWorktreeCodeGraph } from '../lib/code-graph-eager-seed';
import { deferCodeGraphRefreshUntilPostCreateSetup } from '../lib/code-graph-scheduler';
import {
  createDaemonWorktreeCreateRoute,
  DESKTOP_WORKTREE_CREATE_CLIENT_ID,
  registerDaemonWorktreeCreateRoute,
  type DaemonWorktreeCreateClient,
} from '../lib/daemon-worktree-create-route';
import { followDeferredWorktreeSetup } from '../lib/deferred-worktree-setup';
import { resolveProjectHooks, toHookOverrides } from '../lib/hook-resolver';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorktreeDir } from '../lib/paths';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveProjectReferenceRepoPath } from '../lib/project-reference-repo';
import {
  resolveProjectScripts,
  toScriptOverrides,
} from '../lib/script-resolver';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesUnlocked,
} from '../lib/workspace-persistence';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';
import { publishWorktreeGitReady } from '../lib/worktree-git-ready-hooks';
import { beginWorktreeGitSetup } from '../lib/worktree-git-setup';
import {
  publishWorktreeListWrite,
  type WorktreeMembershipRow,
} from '../lib/worktree-lifecycle-signals';
import { runWorktreeSetupScriptOnce } from '../lib/worktree-setup-script-claim';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { beginWorktreePostCreateSetup } from '../services/worktree-setup-runtime-projection';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

async function readExistingWorktreeNames(
  workspaceId: string,
): Promise<ReadonlySet<string>> {
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  return new Set(rows.map((row) => worktreeNameOf(row)));
}

async function readMembershipRows(
  workspaceId: string,
): Promise<WorktreeMembershipRow[]> {
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  return rows.map((row) => ({
    id: row.uuid,
    ...(row.setupPhase !== undefined && { setupPhase: row.setupPhase }),
  }));
}

async function resolveSingleRepoEffective(
  workspaceId: string,
  worktreeId?: string,
): Promise<WorktreeEffectiveOverrides | undefined> {
  const { config, authority } = await readWorkspaceConfigDetailed(workspaceId);
  if (authority !== 'ok' || config.type !== 'single-repo' || !config.repoPath) {
    return undefined;
  }
  const worktreePath =
    worktreeId === undefined
      ? await resolveProjectReferenceRepoPath(config.repoPath)
      : getWorktreeDir(workspaceId, worktreeId);
  const [resolvedScripts, resolvedHooks] = await Promise.all([
    resolveProjectScripts(
      { repoPath: config.repoPath, scripts: config.scripts },
      worktreePath,
    ).catch(() => ({})),
    resolveProjectHooks(
      {
        id: workspaceId,
        owner: config.owner,
        repoPath: config.repoPath,
        hooks: config.hooks,
      },
      worktreePath,
    ).catch(() => ({})),
  ]);
  return {
    effectiveScripts: toScriptOverrides(resolvedScripts),
    effectiveHooks: toHookOverrides(resolvedHooks),
  };
}

export function registerDesktopDaemonWorktreeCreateRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  const base = workspaceMainRouteOptions<DaemonWorktreeCreateClient>(
    workspaceMainSession(DESKTOP_WORKTREE_CREATE_CLIENT_ID, [
      'core.worktree.write',
    ]),
    track,
  );
  const following = new AbortController();
  const unregister = registerDaemonWorktreeCreateRoute(
    createDaemonWorktreeCreateRoute({
      ...base,
      readMembership: readMembershipRows,
      readExistingWorktreeNames,
      afterWrite: async (workspaceId, context) => {
        markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
        const next = await readMembershipRows(workspaceId).catch(
          (): WorktreeMembershipRow[] => [],
        );
        const previous: readonly WorktreeMembershipRow[] =
          context?.previousMembership ??
          (context?.createdWorktreeId !== undefined
            ? next.filter((row) => row.id !== context.createdWorktreeId)
            : []);
        publishSidebarItemGroupsChangedElsewhere(workspaceId);
        scheduleDesktopStructureChanged(
          'structural.workspace-persistence.worktrees',
        );
        publishWorktreeListWrite(previous, next);
      },
      readCreatedRow: async (workspaceId, worktreeId) => {
        const rows = await readWorkspaceWorktrees(workspaceId, {
          persistRemovalCleanup: false,
        });
        return rows.find((row) => row.uuid === worktreeId);
      },
      seedPanelLayoutMode: async (workspaceId, worktreeId, options) => {
        if (
          options.seedPanelLayoutMode === false ||
          (workspaceId === APP_ADVISOR_PROJECT_ID &&
            worktreeId === APP_ADVISOR_WORKTREE_ID)
        ) {
          return;
        }
        try {
          const preferences = await readPreferencesFile();
          await panelLayoutModePersistenceStore.initialize(
            workspaceId,
            worktreeId,
            normalizeWorkspaceDefaultLayoutMode(
              preferences.workspaceDefaultLayoutMode,
            ),
          );
        } catch (error) {
          logMainProcessWarn('Failed to seed worktree panel layout mode', {
            workspaceId,
            worktreeId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      resolveWorktreeEffective: resolveSingleRepoEffective,
      deferredSetup: {
        begin: ({ workspaceId, worktreeId }) =>
          beginWorktreeGitSetup(workspaceId, worktreeId),
        follow: (target, onSettled) => {
          detachedWorkCallback(() =>
            followDeferredWorktreeSetup({
              target,
              read: () => {
                markDesktopW5ReadCacheDirty([
                  { kind: 'worktrees', workspaceId: target.workspaceId },
                ]);
                return readWorkspaceWorktreesUnlocked(target.workspaceId);
              },
              signal: following.signal,
              onSettled,
            }),
          )();
        },
        resolvePendingEffective: (workspaceId) =>
          resolveSingleRepoEffective(workspaceId),
      },
      afterCheckout: async (workspaceId, worktreeId) => {
        await eagerSeedNewWorktreeCodeGraph({ workspaceId, worktreeId });
      },
      deferCodeGraphRefresh: (workspaceId, worktreeId) =>
        deferCodeGraphRefreshUntilPostCreateSetup(workspaceId, worktreeId),
      beginReadyProjection: (workspaceId, worktreeId) =>
        beginWorktreePostCreateSetup(workspaceId, worktreeId),
      publishGitReady: (event) => {
        trackDetachedWork(() => publishWorktreeGitReady(event));
      },
      recordCreatedUsage: async (workspaceId, worktreeId, createdAt) => {
        const { config, authority } =
          await readWorkspaceConfigDetailed(workspaceId);
        if (authority !== 'ok') return;
        const timestamp = new Date().toISOString();
        const { buildUsageRepoScopes } =
          await import('../lib/worktree-service');
        const repos = await buildUsageRepoScopes(
          workspaceId,
          worktreeId,
          config,
        );
        getExecutionObservabilityIngest().recordUsageMetricEvent({
          version: 1,
          id: `worktree-created:${workspaceId}/${worktreeId}:${timestamp}`,
          type: 'worktree_created',
          timestamp,
          workspaceId,
          workspaceLabel: repos[0]?.workspaceLabel,
          worktreeId,
          worktreeCreatedAt: createdAt,
          repos,
        });
      },
      startPostCreateSetup: ({
        workspaceId,
        worktreeId,
        options,
        claim,
        onFailure,
        onSettled,
      }) => {
        const startSetup = options.startProjectPostCreateSetup;
        if (!startSetup) return false;
        try {
          detachedWorkCallback(() =>
            (async (): Promise<void> => {
              const { config, authority } =
                await readWorkspaceConfigDetailed(workspaceId);
              if (
                authority !== 'ok' ||
                config.type !== 'single-repo' ||
                !config.repoPath
              ) {
                onFailure();
                return;
              }
              const project = {
                repoPath: config.repoPath,
                scripts: config.scripts,
              };
              const run = (): Promise<void> =>
                startSetup({
                  projectId: workspaceId,
                  worktreeId,
                  project,
                  getWindow: options.getWindow ?? ((): null => null),
                });
              if (!claim) await run();
              else if (!(await runWorktreeSetupScriptOnce(claim, run)))
                onFailure();
            })()
              .catch(onFailure)
              .finally(onSettled),
          )();
          return true;
        } catch {
          return false;
        }
      },
    }),
  );
  return () => {
    following.abort();
    unregister();
  };
}
