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
  registerDaemonWorktreeCreateRoute,
  type DaemonWorktreeCreateClient,
} from '../lib/daemon-worktree-create-route';
import { resolveProjectHooks, toHookOverrides } from '../lib/hook-resolver';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorktreeDir } from '../lib/paths';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  resolveProjectScripts,
  toScriptOverrides,
} from '../lib/script-resolver';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';
import { publishWorktreeGitReady } from '../lib/worktree-git-ready-hooks';
import {
  publishWorktreeListWrite,
  type WorktreeMembershipRow,
} from '../lib/worktree-lifecycle-signals';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { beginWorktreePostCreateSetup } from '../services/worktree-setup-runtime-projection';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

const WORKTREE_CREATE_CLIENT_ID = 'electron-main:worktree-create';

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
  worktreeId: string,
): Promise<WorktreeEffectiveOverrides | undefined> {
  const { config, authority } = await readWorkspaceConfigDetailed(workspaceId);
  if (authority !== 'ok' || config.type !== 'single-repo' || !config.repoPath) {
    return undefined;
  }
  const worktreePath = getWorktreeDir(workspaceId, worktreeId);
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

/**
 * Registers the production `core.worktree.create` daemon route (CAN-9912 /
 * CAN-10304): macOS, Linux, and Windows (`win32: true`) send eligible
 * single-repository worktree creates from local desktop windows to core-daemon
 * on main's proven peer session (`core.worktree.write`). Registering makes no
 * daemon contact.
 */
export function registerDesktopDaemonWorktreeCreateRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  const base = workspaceMainRouteOptions<DaemonWorktreeCreateClient>(
    workspaceMainSession(WORKTREE_CREATE_CLIENT_ID, ['core.worktree.write']),
    track,
  );
  return registerDaemonWorktreeCreateRoute(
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
        // The daemon reconciled sidebar groups in another process, so notify
        // windows unconditionally rather than relying on a process-local dirty flag.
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
        // Loaded lazily: worktree-service pulls in worktree-live-cleanup and
        // the app-advisor graph, which cycles back into this module's
        // importers at load time.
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
              await startSetup({
                projectId: workspaceId,
                worktreeId,
                project: {
                  repoPath: config.repoPath,
                  scripts: config.scripts,
                },
                getWindow: options.getWindow ?? ((): null => null),
              });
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
}
