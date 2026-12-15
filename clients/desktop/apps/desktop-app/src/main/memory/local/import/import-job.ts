import { randomUUID } from 'node:crypto';
import { getClaudeCodeProjectsDir } from '@canopy/execution-engine/node/claude/claude-project-paths';
import { resolveCodexHomeWithoutSpawn } from '@canopy/core-runtime/node/agent/providers/codex';
import { scopeHasPendingStagedImports } from '@canopy/memory-store/import/ledger';
import {
  listLocalMemoryImportSources,
  type LocalMemoryImportSourceTarget,
} from '@canopy/memory-store/import/sources';
import type {
  MemoryImportAutomaticParams,
  MemoryTarget,
} from '@canopy/protocol/canopy-core';
import type {
  LocalMemoryImportResult,
  LocalMemoryScopeRequest,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import { coworkWorkspaceRootDirFor } from '../../../lib/paths';
import { readAllSidebarItems } from '../../../lib/sidebar-items';
import { readWorkspaceConfig } from '../../../lib/workspace-persistence';
import { broadcastLocalMemoryChanged } from '../change-events';
import { requestLocalMemoryConsolidation } from '../consolidation-scheduler';
import { replicaAwareLocalMemoryScopeDir } from '../scope-resolver';

/*
 * INTERIM (CAN-9905, Ruling 19:50 Dec 12): this module is kept only as a thin
 * daemon client because ipc/preferences.ts, which imports
 * enqueueManualLocalMemoryImportBatch from this path, is Val's and is not
 * edited here. Delete it once that caller (and startup-background-tasks.ts,
 * lib/workspace-readiness.ts, ipc/standalone-chat.ts) call the daemon route
 * directly.
 *
 * core-daemon is the one writer of external memory imports; this
 * module only asks it. The startup run, a project opening and Settings'
 * import go to the daemon's trusted trigger (`core.memory.import.automatic`)
 * and confirmed imports to `core.memory.import.external`; nothing is read
 * for an import or staged here, and there is no fallback. Main still tells
 * its windows the memory changed and re-arms consolidation, which it
 * schedules. The list of files a manual import reads is answered here only
 * where the daemon cannot prove the same list (see
 * lib/daemon-memory-maintenance-read-route.ts).
 */

function scopeOf(target: MemoryTarget): LocalMemoryScopeRequest {
  return target.scope === 'user'
    ? { scope: 'user' }
    : { scope: 'workspace', workspaceId: target.workspaceId };
}

async function runOnDaemon(
  params: MemoryImportAutomaticParams,
): Promise<LocalMemoryImportResult> {
  const { importMemoryAutomaticInDaemon } =
    await import('../../../lib/daemon-memory-maintenance-read-route');
  const result = await importMemoryAutomaticInDaemon(params);
  for (const target of result.changed)
    broadcastLocalMemoryChanged(scopeOf(target));
  if (!result.disabled)
    await Promise.all(
      result.rearm.map((target) =>
        requestLocalMemoryConsolidation(scopeOf(target)),
      ),
    );
  return {
    disabled: result.disabled,
    staged: result.staged,
    skipped: result.skipped,
    deferred: result.deferred,
    errors: result.errors,
  };
}

const key = (trigger: string): { idempotencyKey: string } => ({
  idempotencyKey: `memory-import:${trigger}:${randomUUID()}`,
});

/** The startup run: every project's user memory and Codex's, once a day. */
export function enqueueStartupLocalMemoryImportBatch(): Promise<LocalMemoryImportResult> {
  return runOnDaemon({ trigger: 'startup', _meta: key('startup') });
}

/** A project opening: its own memory, once a day per source. */
export function enqueueWorkspaceLocalMemoryImportBatch(
  workspaceId: string,
): Promise<LocalMemoryImportResult> {
  return runOnDaemon({
    trigger: 'workspace',
    workspaceId,
    _meta: key('workspace'),
  });
}

/** Settings' import: what a manual import of the scope reads, now. */
export function enqueueManualLocalMemoryImportBatch(
  workspaceId?: string,
): Promise<LocalMemoryImportResult> {
  return runOnDaemon({
    trigger: 'settings',
    ...(workspaceId === undefined ? {} : { workspaceId }),
    _meta: key('settings'),
  });
}

/**
 * After a confirmed import: the memory it staged into changed, and the
 * consolidation of each memory it involved is re-armed when that memory
 * holds staged imports no consolidation has taken, as the import job always
 * re-armed it. The confirmed result names no scope, so both the user memory
 * and the project's are announced when anything was staged.
 */
export async function settleConfirmedImport(
  workspaceId: string | undefined,
  result: LocalMemoryImportResult,
): Promise<void> {
  if (result.disabled) return;
  const scopes: Array<
    Extract<LocalMemoryScopeRequest, { scope: 'user' | 'workspace' }>
  > = [
    { scope: 'user' },
    ...(workspaceId === undefined
      ? []
      : [{ scope: 'workspace' as const, workspaceId }]),
  ];
  if (result.staged > 0)
    for (const scope of scopes) broadcastLocalMemoryChanged(scope);
  await Promise.all(
    scopes.map(async (scope) => {
      if (
        result.staged > 0 ||
        result.deferred > 0 ||
        (await scopeHasPendingStagedImports(
          replicaAwareLocalMemoryScopeDir(scope),
        ))
      )
        await requestLocalMemoryConsolidation(scope);
    }),
  );
}

function repositoryFolders(
  workspaceId: string,
  workspace: {
    type: WorkspaceConfigFile['type'];
    repoPath?: string;
    sourceRepoPath?: string;
    externalPath?: string;
    repos?: ReadonlyArray<{ id: string; repoPath: string }>;
  },
): LocalMemoryImportSourceTarget[] {
  if (workspace.type === 'cowork')
    // A cowork project is one plain folder, which Claude Code keys its memory
    // by exactly as it does a repository.
    return [
      {
        tool: 'claude-code',
        repoPath: coworkWorkspaceRootDirFor(
          workspaceId,
          workspace.externalPath,
        ),
      },
    ];
  if (workspace.type === 'single-repo')
    return workspace.repoPath
      ? [{ tool: 'claude-code', repoPath: workspace.repoPath }]
      : [];
  return [
    ...(workspace.sourceRepoPath
      ? [{ tool: 'claude-code' as const, repoPath: workspace.sourceRepoPath }]
      : []),
    ...(workspace.repos ?? []).map((repo) => ({
      tool: 'claude-code' as const,
      repoPath: repo.repoPath,
    })),
  ];
}

/** A file a manual import reads, and how a person is shown it. */
export interface LocalMemoryImportSource {
  tool: 'claude-code' | 'codex';
  /** The folder's name and the file within its tool's memory folder. */
  label: string;
  sourcePath: string;
}

/**
 * The files a manual import of the same scope reads, for a person to confirm
 * before it runs (CAN-6005), as main's own homes name them. Each folder is
 * listed once.
 */
export async function listManualLocalMemoryImportSources(
  workspaceId?: string,
): Promise<LocalMemoryImportSource[]> {
  const folders =
    workspaceId === undefined
      ? (await readAllSidebarItems()).items.flatMap((item) =>
          repositoryFolders(item.id, item),
        )
      : repositoryFolders(workspaceId, await readWorkspaceConfig(workspaceId));
  const sources = await listLocalMemoryImportSources({
    targets: [...folders, { tool: 'codex' }],
    claudeProjectsDir: getClaudeCodeProjectsDir(),
    codexHome: await resolveCodexHomeWithoutSpawn(process.env),
  });
  return sources.map(({ tool, label, sourcePath }) => ({
    tool,
    label,
    sourcePath,
  }));
}
