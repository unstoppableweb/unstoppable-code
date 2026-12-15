import { randomUUID } from 'node:crypto';
import { getClaudeCodeProjectsDir } from '@canopy/execution-engine/node/claude/claude-project-paths';
import { resolveCodexHomeWithoutSpawn } from '@canopy/core-runtime/node/agent/providers/codex';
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

/*
 * core-daemon is the one writer of external memory imports; this
 * module only asks it. Startup and project opens use the trusted trigger
 * (`core.memory.import.automatic`). Confirmed imports use
 * `core.memory.import.external`. Main tells its windows the memory changed.
 * The list of files a manual import reads is answered here only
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
  // core-daemon re-arms consolidation itself (CAN-9910 O6).
  for (const target of result.changed)
    broadcastLocalMemoryChanged(scopeOf(target));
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

/**
 * After a confirmed import: the memory it staged into changed. The confirmed
 * result names no scope, so both the user memory and the project's are
 * announced when anything was staged. core-daemon re-arms consolidation
 * itself (CAN-9910 O6).
 */
export function settleConfirmedImport(
  workspaceId: string | undefined,
  result: LocalMemoryImportResult,
): Promise<void> {
  if (result.disabled) return Promise.resolve();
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
  return Promise.resolve();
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
