import {
  CORE_SUMMARY_GRANTS,
  CORE_SUMMARY_QUERY_DEFINITIONS,
  CORE_WORKTREE_BASE_BRANCH_GRANTS,
  CORE_WORKTREE_READ_QUERY_DEFINITIONS,
  CORE_WORKTREE_REPO_ENTRIES_GRANTS,
  CORE_WORKTREE_REPO_ENTRIES_MAX,
  CoreWorktreeSummaryDataSchema,
  type CanopyWorkspaceScope,
  type CoreSummaryGetResult,
  type CoreWorktreeBaseBranchGetResult,
  type CoreWorktreeEffectiveGetResult,
  type CoreWorktreeRepoEntriesListResult,
  type CoreWorktreeSlashCommandsListResult,
  type CoreWorktreeSummaryBatchGetResult,
  type CoreWorktreeSummaryData,
  type CoreWorktreeSummaryGetResult,
  type CoreWorkspaceReadinessGetResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isReservedProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { readWorktreeBaseBranchFromDataRoot } from './base-branch-read';
import {
  createWorktreeEffectiveReader,
  type WorktreeEffectiveReaderOptions,
} from './worktree-effective';
import {
  createWorkspaceReadinessReader,
  type WorkspaceReadinessReaderOptions,
} from './workspace-readiness';
import { createWorktreeSlashCommandsReader } from './worktree-slash-commands';
import {
  projectCoreSummaryGetResult,
  readWorktreeSummaryFileFromDataRoot,
} from './summary-read';

/**
 * The daemon's read-only worktree read module (CAN-9912): serves
 * `core.summary.get`, `core.worktree.summary.get`,
 * `core.worktree.summary.batchGet`, and `core.worktree.baseBranch.get` over
 * the canonical data root. Pure read-only; writes nothing and starts no
 * background work.
 */

export const CORE_WORKTREE_READ_OPERATIONS: readonly string[] = [
  'core.summary.get',
  'core.worktree.summary.get',
  'core.worktree.summary.batchGet',
  'core.worktree.baseBranch.get',
  'core.worktree.effective.get',
  'core.worktree.repoEntries.list',
  'core.workspace.readiness.get',
  'core.worktree.slashCommands.list',
];

/** Grants required for the daemon's worktree read module. */
export const CORE_WORKTREE_READ_CALLER_GRANTS = [
  'core.worktree.read',
  CORE_SUMMARY_GRANTS.read,
  CORE_WORKTREE_BASE_BRANCH_GRANTS.read,
  CORE_WORKTREE_REPO_ENTRIES_GRANTS.read,
] as const;

const SUMMARY_BATCH_CONCURRENCY = 8;

const UNSUPPORTED_SUMMARY_WORKSPACES: ReadonlySet<string> = new Set([
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function assertWireSummaryBounds(
  summary: CoreWorktreeSummaryData,
): CoreWorktreeSummaryData {
  const checked = CoreWorktreeSummaryDataSchema.safeParse(summary);
  if (!checked.success) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The persisted worktree summary exceeds daemon protocol limits.',
      retry: { kind: 'never' },
    });
  }
  return checked.data;
}

function assertWorkspaceWorktreeIds(
  workspaceId: string,
  worktreeId: string,
): void {
  try {
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A worktree read needs valid workspace and worktree ids.',
      retry: { kind: 'never' },
    });
  }
}

function assertSupportedSummaryWorkspace(workspaceId: string): void {
  if (
    UNSUPPORTED_SUMMARY_WORKSPACES.has(workspaceId) ||
    isReservedProjectId(workspaceId)
  ) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `Workspace ${workspaceId} is not served by daemon worktree summary reads.`,
      retry: { kind: 'never' },
    });
  }
}

function parseSummaryScope(
  scope: CanopyWorkspaceScope,
  authorityId: string,
): { readonly workspaceId: string; readonly worktreeId: string } {
  const { workspaceId, worktreeId } = scope;
  if (workspaceId === undefined || worktreeId === undefined) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A summary scope needs a workspace and worktree id.',
      retry: { kind: 'never' },
    });
  }
  assertWorkspaceWorktreeIds(workspaceId, worktreeId);
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined && scope.authorityId !== authorityId)
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected summary authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  }
  assertSupportedSummaryWorkspace(workspaceId);
  return { workspaceId, worktreeId };
}

function summaryKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}/${worktreeId}`;
}

/** A code workspace worktree's repositories, as desktop lists them. */
export type WorktreeRepoEntriesLister = (
  workspaceId: string,
  worktreeId: string,
) => Promise<CoreWorktreeRepoEntriesListResult['entries']>;

export interface CoreWorktreeReadModuleOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly effective: Omit<WorktreeEffectiveReaderOptions, 'dataRoot'>;
  readonly readiness: Pick<
    WorkspaceReadinessReaderOptions,
    'worktreeList' | 'instructionFiles' | 'brand' | 'platform' | 'gitReady'
  >;
  /** Absent where this composition cannot list repositories. */
  readonly listRepoEntries?: WorktreeRepoEntriesLister;
  /** Whether a summary regeneration is currently queued or running on the daemon. */
  readonly isSummaryPending?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => boolean;
}

/**
 * `core.summary.get`, `core.worktree.summary.get`,
 * `core.worktree.summary.batchGet`, and `core.worktree.baseBranch.get` over
 * `dataRoot`. Composed in both bundled and split daemon graphs.
 */
export function createCoreWorktreeReadModule(
  options: CoreWorktreeReadModuleOptions,
): RuntimeModule {
  const { dataRoot, authorityId, listRepoEntries, isSummaryPending } = options;
  const readEffective = createWorktreeEffectiveReader({
    dataRoot,
    ...options.effective,
  });
  const readSlashCommands = createWorktreeSlashCommandsReader({ dataRoot });
  const readReadiness = createWorkspaceReadinessReader({
    dataRoot,
    ...options.effective,
    ...options.readiness,
  });
  return defineRuntimeModule({
    name: 'core.worktree.reads',
    plane: 'core',
    definitions: {
      queries: {
        'core.summary.get': CORE_SUMMARY_QUERY_DEFINITIONS['core.summary.get'],
        ...CORE_WORKTREE_READ_QUERY_DEFINITIONS,
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.summary.get': async ({
          scope,
        }): Promise<CoreSummaryGetResult> => {
          const parsed = parseSummaryScope(scope, authorityId);
          const file = await readWorktreeSummaryFileFromDataRoot(
            dataRoot,
            parsed.workspaceId,
            parsed.worktreeId,
          );
          return projectCoreSummaryGetResult(
            parsed,
            file,
            isSummaryPending?.(parsed) ?? false,
          );
        },
        'core.worktree.summary.get': async ({
          workspaceId,
          worktreeId,
        }): Promise<CoreWorktreeSummaryGetResult> => {
          assertWorkspaceWorktreeIds(workspaceId, worktreeId);
          assertSupportedSummaryWorkspace(workspaceId);
          const file = await readWorktreeSummaryFileFromDataRoot(
            dataRoot,
            workspaceId,
            worktreeId,
          );
          return {
            summary: file ? assertWireSummaryBounds(file.summary) : null,
          };
        },
        'core.worktree.summary.batchGet': async ({
          worktrees,
        }): Promise<CoreWorktreeSummaryBatchGetResult> => {
          for (const target of worktrees) {
            assertWorkspaceWorktreeIds(target.workspaceId, target.worktreeId);
            assertSupportedSummaryWorkspace(target.workspaceId);
          }
          const unique = Array.from(
            new Map(
              worktrees.map((target) => [
                summaryKey(target.workspaceId, target.worktreeId),
                target,
              ]),
            ).values(),
          );
          const summaries: CoreWorktreeSummaryBatchGetResult['summaries'] = {};
          let nextIndex = 0;
          const worker = async (): Promise<void> => {
            while (nextIndex < unique.length) {
              const target = unique[nextIndex];
              nextIndex += 1;
              if (!target) return;
              const file = await readWorktreeSummaryFileFromDataRoot(
                dataRoot,
                target.workspaceId,
                target.worktreeId,
              );
              summaries[summaryKey(target.workspaceId, target.worktreeId)] =
                file ? assertWireSummaryBounds(file.summary) : null;
            }
          };
          await Promise.all(
            Array.from(
              { length: Math.min(SUMMARY_BATCH_CONCURRENCY, unique.length) },
              () => worker(),
            ),
          );
          return { summaries };
        },
        'core.worktree.baseBranch.get': async ({
          workspaceId,
          worktreeId,
          repoId,
        }): Promise<CoreWorktreeBaseBranchGetResult> => {
          assertWorkspaceWorktreeIds(workspaceId, worktreeId);
          assertSupportedSummaryWorkspace(workspaceId);
          // Desktop repoIds are repository directory basenames (which may
          // include uppercase letters, dots, or underscores) and are used only
          // as map keys here, never joined into filesystem paths.
          if (
            repoId !== undefined &&
            (repoId.length === 0 || repoId.length > 512)
          ) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'A base branch read needs a valid repoId.',
              retry: { kind: 'never' },
            });
          }
          return readWorktreeBaseBranchFromDataRoot(
            dataRoot,
            workspaceId,
            worktreeId,
            repoId,
          );
        },
        'core.worktree.effective.get': async (
          params,
        ): Promise<CoreWorktreeEffectiveGetResult> => {
          for (const worktreeId of params.worktreeIds ?? [params.workspaceId])
            assertWorkspaceWorktreeIds(params.workspaceId, worktreeId);
          return readEffective(params);
        },
        // CAN-8398: the saved discovery only; the caller filters by provider.
        'core.worktree.slashCommands.list': async ({
          workspaceId,
          worktreeId,
        }): Promise<CoreWorktreeSlashCommandsListResult> => {
          assertWorkspaceWorktreeIds(workspaceId, worktreeId);
          assertSupportedSummaryWorkspace(workspaceId);
          return readSlashCommands({ workspaceId, worktreeId });
        },
        'core.workspace.readiness.get': async (
          params,
        ): Promise<CoreWorkspaceReadinessGetResult> => {
          assertWorkspaceWorktreeIds(
            params.workspaceId,
            params.worktreeId ?? params.workspaceId,
          );
          return readReadiness(params);
        },
        // Peer-gated by its grant: the entries name local checkout paths.
        // Refusals carry no path; over the limit is refused, never partial.
        'core.worktree.repoEntries.list': async ({
          workspaceId,
          worktreeId,
        }): Promise<CoreWorktreeRepoEntriesListResult> => {
          assertWorkspaceWorktreeIds(workspaceId, worktreeId);
          assertSupportedSummaryWorkspace(workspaceId);
          if (!listRepoEntries) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Repository listing is unavailable on this daemon.',
              retry: { kind: 'never' },
            });
          }
          let entries: CoreWorktreeRepoEntriesListResult['entries'];
          try {
            entries = await listRepoEntries(workspaceId, worktreeId);
          } catch (error) {
            if (error instanceof CanopyOperationError) throw error;
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: "The worktree's repositories could not be listed.",
              retry: { kind: 'same_request' },
            });
          }
          if (entries.length > CORE_WORKTREE_REPO_ENTRIES_MAX) {
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              message: 'The worktree has too many repositories to list.',
              retry: { kind: 'never' },
            });
          }
          return { entries };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
