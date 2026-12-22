import { createHash, randomUUID } from 'node:crypto';
import { join, sep, win32 } from 'node:path';
import {
  CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS,
  type CoreWorkspaceSplitTemporaryApproveDestructiveResult,
  type CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult,
  type CoreWorkspaceSplitTemporaryPreviewItemSummary,
  type CoreWorkspaceSplitTemporaryPreviewItemSummaryEntry,
  type CoreWorkspaceSplitTemporaryPreviewRepo,
  type CoreWorkspaceSplitTemporaryPreviewResult,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  createSplitPreviewChatStoreReaders,
  seedSplitPreviewV2ChatScopeForTest,
  type SplitPreviewArchivedChatRecord,
  type SplitPreviewChatStoreReaders,
  type SplitPreviewChatTabRecord,
} from '../chat/split-preview-chat-store';
import { isValidId } from '../identifiers';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type {
  W5WorktreeListReadRow,
  W5WorktreeListRow,
} from '../w5/worktree-list-repository';
import {
  worktreeCheckoutNameOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';

export const CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_OPERATIONS: readonly string[] =
  ['core.workspace.splitTemporary.preview'];

export const CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_OPERATIONS: readonly string[] =
  [
    'core.workspace.splitTemporary.approveDestructive',
    'core.workspace.splitTemporary.consumeDestructiveApproval',
  ];

export const SPLIT_DESTRUCTIVE_APPROVAL_REQUIRED_MESSAGE =
  'Permanent deletion must be confirmed in the Split project dialog. Review the current preview and confirm the operation there.';

const SPLIT_DESTRUCTIVE_APPROVAL_TTL_MS = 60_000;
const SPLIT_DESTRUCTIVE_APPROVAL_MAX_ENTRIES = 1_000;

const SPLIT_ITEM_SUMMARY_TITLE_LIMIT = 4;

export {
  createSplitPreviewChatStoreReaders,
  seedSplitPreviewV2ChatScopeForTest,
  type SplitPreviewArchivedChatRecord,
  type SplitPreviewChatStoreReaders,
  type SplitPreviewChatTabRecord,
};

export interface SplitPreviewExecutionRecord {
  readonly id: string;
  readonly pipeline_id: string;
  readonly pipeline_name?: string;
  readonly cwd?: string;
}

export interface SplitPreviewPlanRecord {
  readonly id: string;
  readonly title: string;
  readonly sourceRepoId?: string;
  readonly linkedExecutionIds: readonly string[];
  readonly [key: string]: unknown;
}

export interface SplitPreviewRepoItemsBucket {
  readonly chatTabs: SplitPreviewChatTabRecord[];
  readonly fileTabs: SplitPreviewChatTabRecord[];
  readonly archivedChats: SplitPreviewArchivedChatRecord[];
  readonly executions: SplitPreviewExecutionRecord[];
  readonly plans: SplitPreviewPlanRecord[];
  readonly attachmentNames: string[];
}

export interface SplitPreviewItemsAnalysis {
  readonly perRepo: Map<string, SplitPreviewRepoItemsBucket>;
  readonly root: SplitPreviewRepoItemsBucket;
}

export interface CoreWorkspaceSplitTemporaryPreviewModuleOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The manifest normalizer Electron main reads with. */
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  /** Path flavor of the serving host. */
  readonly pathFlavor?: 'posix' | 'win32';
  /** Flushes in-memory chat state for a worktree scope when chat host is active. */
  readonly flushChatScope?: (
    workspaceId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Reads persisted chat tabs for a worktree; returns empty array when absent. */
  readonly readChatTabs: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewChatTabRecord[]>;
  /** Reads persisted archived chats for a worktree; returns empty array when absent. */
  readonly readChatArchives: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewArchivedChatRecord[]>;
  /** Reads tracked plans for a worktree; returns empty array when absent. */
  readonly readTrackedPlans: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewPlanRecord[]>;
  /** Lists pipeline execution summaries belonging to a worktree (matched on `worktreeId` only). */
  readonly listWorktreeExecutions: (
    workspaceId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ) => Promise<readonly SplitPreviewExecutionRecord[]>;
  /** Lists flat attachment filenames under a worktree's attachments directory. */
  readonly listWorktreeAttachmentNames: (
    workspaceId: string,
    worktreeStorageKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  /** Reads attachment paths referenced by a canonical V2 chat transcript. */
  readonly readChatTranscriptAttachmentPaths?: (
    workspaceId: string,
    worktreeId: string,
    worktreeStorageKey: string,
    tab: SplitPreviewChatTabRecord,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  /**
   * Resolves canonical `git rev-parse --git-common-dir` via the daemon's
   * trusted Git read host. Returns `null` on failure.
   */
  readonly readGitCommonDir: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  /** Clock for destructive approval TTL evaluation; defaults to `Date.now`. */
  readonly now?: () => number;
}

interface LoadedSingleRepoWorkspace {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
}

interface SplitPreviewWorktreeRow extends W5WorktreeListRow {
  readonly setupPhase?: string;
  readonly status?: string;
  readonly checkoutName: string;
  readonly resolvedStorageKey: string;
}

function mapSplitPreviewWorktreeRow(
  row: W5WorktreeListReadRow,
): SplitPreviewWorktreeRow {
  const setupPhase =
    typeof row.setupPhase === 'string' ? row.setupPhase : undefined;
  const status = typeof row.status === 'string' ? row.status : undefined;
  return {
    ...row,
    ...(setupPhase !== undefined ? { setupPhase } : {}),
    ...(status !== undefined ? { status } : {}),
    checkoutName: worktreeCheckoutNameOfRow(row),
    resolvedStorageKey: worktreeStorageKeyOfRow(row),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Split temporary workspace preview was cancelled.',
    retry: { kind: 'never' },
  });
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(val).sort()) {
        sorted[key] = Reflect.get(val, key);
      }
      return sorted;
    }
    return val;
  });
}

function emptyBucket(): SplitPreviewRepoItemsBucket {
  return {
    chatTabs: [],
    fileTabs: [],
    archivedChats: [],
    executions: [],
    plans: [],
    attachmentNames: [],
  };
}

function isPathInsideOrEqual(
  candidate: string,
  root: string,
  pathFlavor: 'posix' | 'win32',
): boolean {
  if (pathFlavor === 'win32') {
    const left = candidate.toLowerCase();
    const right = root.toLowerCase();
    return (
      left === right ||
      left.startsWith(`${right}\\`) ||
      left.startsWith(`${right}/`)
    );
  }
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function chatAttachmentPaths(tab: SplitPreviewChatTabRecord): string[] {
  const paths: string[] = [];
  if (tab.pendingRevertAttachmentPath) {
    paths.push(tab.pendingRevertAttachmentPath);
  }
  for (const message of tab.messages ?? []) {
    if (message.attachmentPaths) {
      paths.push(...message.attachmentPaths);
    }
    for (const context of message.attachmentPromptContexts ?? []) {
      paths.push(context.attachmentPath);
    }
    for (const block of message.blocks ?? []) {
      if (block.type === 'revert_info' && block.attachmentPath) {
        paths.push(block.attachmentPath);
      }
    }
  }
  return paths;
}

/**
 * Pure item ownership partitioning matching `partitionSplitWorktreeItems` in
 * `apps/desktop-app/src/main/lib/split-temporary-workspace-items.ts`.
 */
export function partitionSplitPreviewItems(input: {
  readonly repoIds: readonly string[];
  readonly repoCheckoutPathById: ReadonlyMap<string, string>;
  readonly chatTabs: readonly SplitPreviewChatTabRecord[];
  readonly archivedChats: readonly SplitPreviewArchivedChatRecord[];
  readonly executions: readonly SplitPreviewExecutionRecord[];
  readonly plans: readonly SplitPreviewPlanRecord[];
  readonly attachmentNames?: readonly string[];
  readonly attachmentsDir?: string;
  readonly attachmentPathsByChatId?: ReadonlyMap<string, readonly string[]>;
  readonly pathFlavor?: 'posix' | 'win32';
}): SplitPreviewItemsAnalysis {
  const pathFlavor = input.pathFlavor ?? 'posix';
  const repoIdSet = new Set(input.repoIds);
  const perRepo = new Map<string, SplitPreviewRepoItemsBucket>();
  for (const repoId of input.repoIds) {
    perRepo.set(repoId, emptyBucket());
  }
  const root = emptyBucket();
  const repoCheckoutEntries = Array.from(input.repoCheckoutPathById.entries());

  const tabOwner = (tab: SplitPreviewChatTabRecord): string | undefined => {
    if (tab.kind === 'file') {
      if (!tab.filePath) return undefined;
      for (const [repoId, checkoutPath] of repoCheckoutEntries) {
        if (isPathInsideOrEqual(tab.filePath, checkoutPath, pathFlavor)) {
          return repoId;
        }
      }
      return undefined;
    }
    const repoId = tab.selectedRepoId;
    return repoId && repoId !== WORKSPACE_ROOT_REPO_ID && repoIdSet.has(repoId)
      ? repoId
      : undefined;
  };

  for (const tab of input.chatTabs) {
    const owner = tabOwner(tab);
    const bucket = owner ? (perRepo.get(owner) ?? root) : root;
    if (tab.kind === 'file') {
      bucket.fileTabs.push(tab);
    } else {
      bucket.chatTabs.push(tab);
    }
  }

  for (const entry of input.archivedChats) {
    const owner = tabOwner(entry.tab);
    const bucket = owner ? (perRepo.get(owner) ?? root) : root;
    bucket.archivedChats.push(entry);
  }

  const executionRepoById = new Map<string, string>();
  for (const execution of input.executions) {
    let owner: string | undefined;
    for (const [repoId, checkoutPath] of repoCheckoutEntries) {
      if (
        execution.cwd &&
        isPathInsideOrEqual(execution.cwd, checkoutPath, pathFlavor)
      ) {
        owner = repoId;
        break;
      }
    }
    if (owner) {
      executionRepoById.set(execution.id, owner);
      perRepo.get(owner)?.executions.push(execution);
    } else {
      root.executions.push(execution);
    }
  }

  for (const plan of input.plans) {
    let owner: string | undefined;
    if (
      plan.sourceRepoId &&
      plan.sourceRepoId !== WORKSPACE_ROOT_REPO_ID &&
      repoIdSet.has(plan.sourceRepoId)
    ) {
      owner = plan.sourceRepoId;
    } else if (plan.sourceRepoId === undefined) {
      for (const executionId of plan.linkedExecutionIds) {
        const executionOwner = executionRepoById.get(executionId);
        if (executionOwner) {
          owner = executionOwner;
          break;
        }
      }
    }
    if (owner) {
      perRepo.get(owner)?.plans.push(plan);
    } else {
      root.plans.push(plan);
    }
  }

  if (input.attachmentsDir) {
    const joinPath = (dir: string, file: string): string =>
      pathFlavor === 'win32' ? win32.join(dir, file) : join(dir, file);
    const buckets = [root, ...Array.from(perRepo.values())];
    const referencedPathsByBucket = new Map(
      buckets.map((bucket) => [
        bucket,
        new Set(
          [
            ...bucket.chatTabs,
            ...bucket.archivedChats.map((entry) => entry.tab),
          ].flatMap(
            (tab) =>
              input.attachmentPathsByChatId?.get(tab.id) ??
              chatAttachmentPaths(tab),
          ),
        ),
      ]),
    );
    for (const name of input.attachmentNames ?? []) {
      const sourcePath = joinPath(input.attachmentsDir, name);
      const owners = buckets.filter((bucket) =>
        referencedPathsByBucket.get(bucket)?.has(sourcePath),
      );
      if (owners.length === 0) {
        root.attachmentNames.push(name);
        continue;
      }
      for (const owner of owners) {
        owner.attachmentNames.push(name);
      }
    }
  } else {
    root.attachmentNames.push(...(input.attachmentNames ?? []));
  }

  return { perRepo, root };
}

function toItemSummary(
  entries: readonly CoreWorkspaceSplitTemporaryPreviewItemSummaryEntry[],
): CoreWorkspaceSplitTemporaryPreviewItemSummary {
  return {
    count: entries.length,
    entries: entries.slice(0, SPLIT_ITEM_SUMMARY_TITLE_LIMIT),
  };
}

function repoItemSummaries(items: SplitPreviewRepoItemsBucket | undefined): {
  chats: CoreWorkspaceSplitTemporaryPreviewItemSummary;
  pipelines: CoreWorkspaceSplitTemporaryPreviewItemSummary;
  plans: CoreWorkspaceSplitTemporaryPreviewItemSummary;
} {
  return {
    chats: toItemSummary([
      ...(items?.chatTabs.map((tab) => ({ title: tab.title })) ?? []),
      ...(items?.archivedChats.map((entry) => ({
        title: entry.tab.title,
        archived: true,
      })) ?? []),
    ]),
    pipelines: toItemSummary(
      items?.executions.map((execution) => ({
        title: execution.pipeline_name ?? execution.pipeline_id,
      })) ?? [],
    ),
    plans: toItemSummary(
      items?.plans.map((plan) => ({ title: plan.title })) ?? [],
    ),
  };
}

function orderedSplitItems(items: SplitPreviewRepoItemsBucket): object {
  const byId = <T extends { readonly id: string }>(
    entries: readonly T[],
  ): T[] => [...entries].sort((left, right) => left.id.localeCompare(right.id));
  return {
    chatTabs: byId(items.chatTabs),
    fileTabs: byId(items.fileTabs),
    archivedChats: [...items.archivedChats].sort((left, right) =>
      left.tab.id.localeCompare(right.tab.id),
    ),
    executions: byId(items.executions),
    plans: byId(items.plans),
    attachmentNames: [...items.attachmentNames].sort(),
  };
}

function buildSplitPreviewRevision(input: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly reposWithLocalPaths: readonly (CoreWorkspaceSplitTemporaryPreviewRepo & {
    readonly repoPath: string;
  })[];
  readonly root: CoreWorkspaceSplitTemporaryPreviewResult['root'];
  readonly analysis: SplitPreviewItemsAnalysis;
}): string {
  const canonical = {
    workspaceId: input.workspaceId,
    worktreeId: input.worktreeId,
    repos: [...input.reposWithLocalPaths]
      .sort((left, right) => left.repoId.localeCompare(right.repoId))
      .map((repo) => ({
        ...repo,
        items: orderedSplitItems(
          input.analysis.perRepo.get(repo.repoId) ?? emptyBucket(),
        ),
      })),
    root: {
      ...input.root,
      items: orderedSplitItems(input.analysis.root),
    },
  };
  return createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

/**
 * The daemon's `core.workspace.splitTemporary.preview` (CAN-9912):
 * computes the read-only split preview for a temporary multi-repo workspace
 * worktree using W5 workspace records, worktree item stores, and trusted Git
 * common-dir matching, omitting host filesystem paths from the wire response.
 */
export function createCoreWorkspaceSplitTemporaryPreviewModule(
  options: CoreWorkspaceSplitTemporaryPreviewModuleOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const pathFlavor = options.pathFlavor ?? 'posix';
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifestReader = readers.manifest();
  const worktreeReader = readers.worktrees(mapSplitPreviewWorktreeRow);

  async function resolveDestinationWorkspace(
    repoPath: string,
    singleRepoWorkspaces: readonly LoadedSingleRepoWorkspace[],
    commonDirCache: Map<string, string | null>,
    signal: AbortSignal | undefined,
  ): Promise<LoadedSingleRepoWorkspace | undefined> {
    throwIfAborted(signal);
    const exact = singleRepoWorkspaces.find(
      (item) => item.repoPath === repoPath,
    );
    if (exact) return exact;
    const readCommonDir = async (
      targetPath: string,
    ): Promise<string | null> => {
      if (commonDirCache.has(targetPath)) {
        return commonDirCache.get(targetPath) ?? null;
      }
      const resolved = await options.readGitCommonDir(targetPath, signal);
      commonDirCache.set(targetPath, resolved);
      return resolved;
    };
    const sourceCommonDir = await readCommonDir(repoPath);
    if (!sourceCommonDir) return undefined;
    for (const item of singleRepoWorkspaces) {
      throwIfAborted(signal);
      const itemCommonDir = await readCommonDir(item.repoPath);
      if (itemCommonDir !== null && itemCommonDir === sourceCommonDir) {
        return item;
      }
    }
    return undefined;
  }

  const clock = options.now ?? Date.now;
  const approvals = new Map<
    string,
    { readonly fingerprint: string; readonly expiresAt: number }
  >();

  function pruneExpiredApprovals(nowMs: number): void {
    for (const [token, approval] of approvals) {
      if (approval.expiresAt <= nowMs) {
        approvals.delete(token);
      }
    }
  }

  function destructiveApprovalRequiredError(): CanopyOperationError {
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.splitDestructiveApprovalRequired',
      message: SPLIT_DESTRUCTIVE_APPROVAL_REQUIRED_MESSAGE,
      retry: { kind: 'never' },
    });
  }

  function validateSelectionKeys(
    selections: Readonly<Record<string, 'split' | 'remove'>>,
  ): void {
    for (const repoId of Object.keys(selections)) {
      if (!isValidId(repoId)) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid selections repoId.',
          retry: { kind: 'never' },
        });
      }
    }
  }

  function approvalFingerprint(
    input: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly selections: Readonly<Record<string, 'split' | 'remove'>>;
      readonly rootAction?: 'archive' | 'delete';
    },
    preview: {
      readonly previewRevision: string;
      readonly root: {
        readonly present: boolean;
        readonly canArchive: boolean;
      };
      readonly repos: readonly {
        readonly repoId: string;
        readonly removalMode: 'archive' | 'delete';
        readonly destinationWorkspaceId?: string;
      }[];
    },
  ): { readonly destructive: boolean; readonly value: string } {
    const rootAction = input.rootAction ?? 'delete';
    const repos = preview.repos
      .map((repo) => ({
        repoId: repo.repoId,
        selection: input.selections[repo.repoId] ?? 'split',
        removalMode: repo.removalMode,
        destinationWorkspaceId: repo.destinationWorkspaceId ?? null,
      }))
      .sort((left, right) => left.repoId.localeCompare(right.repoId));
    const destructive =
      (preview.root.present && rootAction === 'delete') ||
      repos.some(
        (repo) => repo.selection === 'remove' && repo.removalMode === 'delete',
      );
    return {
      destructive,
      value: JSON.stringify({
        workspaceId: input.workspaceId,
        worktreeId: input.worktreeId,
        previewRevision: preview.previewRevision,
        rootAction,
        root: {
          present: preview.root.present,
          canArchive: preview.root.canArchive,
        },
        repos,
      }),
    };
  }

  async function computePreview(
    params: { readonly workspaceId: string; readonly worktreeId: string },
    context: { readonly signal?: AbortSignal },
  ): Promise<CoreWorkspaceSplitTemporaryPreviewResult> {
    throwIfAborted(context.signal);
    if (!isValidId(params.workspaceId)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid workspaceId.',
        retry: { kind: 'never' },
      });
    }
    if (!isValidId(params.worktreeId)) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid worktreeId.',
        retry: { kind: 'never' },
      });
    }

    const indexRead = await indexReader.readStored();
    throwIfAborted(context.signal);
    if (indexRead.authority !== 'ok' && indexRead.authority !== 'absent') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: 'Workspace index is unreadable.',
        retry: { kind: 'never' },
      });
    }

    const indexEntries = indexRead.entries;
    const sourceIndexEntry = indexEntries.find(
      (entry) => entry.id === params.workspaceId,
    );
    if (!sourceIndexEntry) {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.notFound',
        message: `Project ${params.workspaceId} not found`,
        retry: { kind: 'never' },
      });
    }
    if (sourceIndexEntry.type !== 'multi-repo') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: `Project ${params.workspaceId} is not a multi-repo project`,
        retry: { kind: 'never' },
      });
    }

    const sourceManifestRead = await manifestReader.read(params.workspaceId);
    throwIfAborted(context.signal);
    if (sourceManifestRead.authority !== 'ok') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: `Project ${params.workspaceId} configuration is unreadable`,
        retry: { kind: 'never' },
      });
    }
    const sourceNormalized =
      options.normalizer.normalizeWorkspaceConfig(sourceManifestRead);
    if (sourceNormalized.authority !== 'ok') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: `Project ${params.workspaceId} configuration is unreadable`,
        retry: { kind: 'never' },
      });
    }
    if (sourceNormalized.config.temporary !== true) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message:
          'Split project is only available for temporary multi-repo projects',
        retry: { kind: 'never' },
      });
    }

    const sourceWorktreesRead = await worktreeReader.read(params.workspaceId);
    throwIfAborted(context.signal);
    if (
      sourceWorktreesRead.authority !== 'ok' &&
      sourceWorktreesRead.authority !== 'absent'
    ) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: `Project ${params.workspaceId} worktrees are unreadable`,
        retry: { kind: 'never' },
      });
    }
    const worktrees =
      sourceWorktreesRead.authority === 'ok'
        ? sourceWorktreesRead.worktrees
        : [];
    const worktree = worktrees.find(
      (entry) => entry.uuid === params.worktreeId,
    );
    if (!worktree) {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.worktreeNotFound',
        message: `Worktree ${params.worktreeId} not found`,
        retry: { kind: 'never' },
      });
    }
    if (worktree.setupPhase === 'git-pending') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: 'Cannot split while worktree setup is pending.',
        retry: { kind: 'never' },
      });
    }
    if (worktree.status === 'done') {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: 'Cannot split a completed worktree.',
        retry: { kind: 'never' },
      });
    }

    const childRepos = sourceNormalized.config.repos.filter(
      (repo) => repo.id !== WORKSPACE_ROOT_REPO_ID,
    );
    if (childRepos.length === 0) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: `Project ${params.workspaceId} has no repos to split`,
        retry: { kind: 'never' },
      });
    }

    if (options.flushChatScope) {
      await options.flushChatScope(
        params.workspaceId,
        params.worktreeId,
        context.signal,
      );
    }
    throwIfAborted(context.signal);

    const storageKey = worktree.resolvedStorageKey;
    const [chatTabs, archivedChats, plans, executions, attachmentNames] =
      await Promise.all([
        options.readChatTabs(params.workspaceId, storageKey, context.signal),
        options.readChatArchives(
          params.workspaceId,
          storageKey,
          context.signal,
        ),
        options.readTrackedPlans(
          params.workspaceId,
          storageKey,
          context.signal,
        ),
        options.listWorktreeExecutions(
          params.workspaceId,
          params.worktreeId,
          context.signal,
        ),
        options.listWorktreeAttachmentNames(
          params.workspaceId,
          storageKey,
          context.signal,
        ),
      ]);
    throwIfAborted(context.signal);

    const attachmentPathsByChatId = new Map<string, readonly string[]>();
    if (options.readChatTranscriptAttachmentPaths) {
      for (const tab of [
        ...chatTabs,
        ...archivedChats.map((entry) => entry.tab),
      ]) {
        if (!tab.transcript) continue;
        throwIfAborted(context.signal);
        const paths = await options.readChatTranscriptAttachmentPaths(
          params.workspaceId,
          params.worktreeId,
          storageKey,
          tab,
          context.signal,
        );
        attachmentPathsByChatId.set(tab.id, paths);
      }
    }

    const worktreeCheckoutDir = join(
      workspacesRoot,
      params.workspaceId,
      'worktrees',
      worktree.checkoutName,
    );
    const repoCheckoutPathById = new Map<string, string>(
      childRepos.map((repo) => [
        repo.id,
        join(worktreeCheckoutDir, 'repos', repo.id),
      ]),
    );
    const attachmentsDir = join(
      workspacesRoot,
      params.workspaceId,
      'attachments',
      storageKey,
    );
    const analysis = partitionSplitPreviewItems({
      repoIds: childRepos.map((repo) => repo.id),
      repoCheckoutPathById,
      chatTabs,
      archivedChats,
      executions,
      plans,
      attachmentNames,
      attachmentsDir,
      attachmentPathsByChatId,
      pathFlavor,
    });

    const singleRepoWorkspaces: LoadedSingleRepoWorkspace[] = [];
    for (const entry of indexEntries) {
      throwIfAborted(context.signal);
      if (entry.type !== 'single-repo' || !isValidId(entry.id)) continue;
      const manifestRead = await manifestReader.read(entry.id);
      if (manifestRead.authority !== 'ok') continue;
      const normalized =
        options.normalizer.normalizeWorkspaceConfig(manifestRead);
      if (
        normalized.authority === 'ok' &&
        typeof normalized.config.repoPath === 'string' &&
        normalized.config.repoPath.length > 0
      ) {
        singleRepoWorkspaces.push({
          id: entry.id,
          name: entry.name,
          repoPath: normalized.config.repoPath,
        });
      }
    }

    const commonDirCache = new Map<string, string | null>();
    const reposWithLocalPaths: (CoreWorkspaceSplitTemporaryPreviewRepo & {
      readonly repoPath: string;
    })[] = [];
    const wireRepos: CoreWorkspaceSplitTemporaryPreviewRepo[] = [];
    for (const repo of childRepos) {
      const destination = await resolveDestinationWorkspace(
        repo.repoPath,
        singleRepoWorkspaces,
        commonDirCache,
        context.signal,
      );
      const summaries = repoItemSummaries(analysis.perRepo.get(repo.id));
      const wireRepo: CoreWorkspaceSplitTemporaryPreviewRepo = {
        repoId: repo.id,
        repoName: repo.name,
        ...(destination ? { destinationWorkspaceId: destination.id } : {}),
        destinationWorkspaceName: destination?.name ?? repo.name,
        removalMode: 'archive',
        ...summaries,
      };
      wireRepos.push(wireRepo);
      reposWithLocalPaths.push({
        ...wireRepo,
        repoPath: repo.repoPath,
      });
    }

    const rootSummaries = repoItemSummaries(analysis.root);
    const root: CoreWorkspaceSplitTemporaryPreviewResult['root'] = {
      present: true,
      canArchive: true,
      ...rootSummaries,
      attachments: toItemSummary(
        analysis.root.attachmentNames.map((name) => ({ title: name })),
      ),
    };
    const previewRevision = buildSplitPreviewRevision({
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      reposWithLocalPaths,
      root,
      analysis,
    });

    return {
      previewRevision,
      repos: wireRepos,
      root,
    };
  }

  return defineRuntimeModule({
    name: 'core.workspace.splitTemporary.preview',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS,
      instructions:
        CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.splitTemporary.preview': (params, context) =>
          computePreview(params, context),
      },
      instructions: {
        'core.workspace.splitTemporary.approveDestructive': async (
          params,
          context,
        ): Promise<CoreWorkspaceSplitTemporaryApproveDestructiveResult> => {
          throwIfAborted(context.signal);
          if (!isValidId(params.workspaceId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid workspaceId.',
              retry: { kind: 'never' },
            });
          }
          if (!isValidId(params.worktreeId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid worktreeId.',
              retry: { kind: 'never' },
            });
          }
          validateSelectionKeys(params.selections);

          const preview = await computePreview(
            { workspaceId: params.workspaceId, worktreeId: params.worktreeId },
            context,
          );
          throwIfAborted(context.signal);

          const nowMs = clock();
          pruneExpiredApprovals(nowMs);
          const fingerprint = approvalFingerprint(params, preview);
          if (!fingerprint.destructive) {
            return { approvalToken: null };
          }
          if (params.previewRevision !== preview.previewRevision) {
            throw destructiveApprovalRequiredError();
          }

          if (approvals.size >= SPLIT_DESTRUCTIVE_APPROVAL_MAX_ENTRIES) {
            const oldestKey = approvals.keys().next().value;
            if (oldestKey !== undefined) {
              approvals.delete(oldestKey);
            }
          }
          const approvalToken = randomUUID();
          approvals.set(approvalToken, {
            fingerprint: fingerprint.value,
            expiresAt: nowMs + SPLIT_DESTRUCTIVE_APPROVAL_TTL_MS,
          });
          return { approvalToken };
        },
        'core.workspace.splitTemporary.consumeDestructiveApproval': (
          params,
          context,
        ): Promise<CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult> => {
          throwIfAborted(context.signal);
          if (!isValidId(params.workspaceId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid workspaceId.',
              retry: { kind: 'never' },
            });
          }
          if (!isValidId(params.worktreeId)) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid worktreeId.',
              retry: { kind: 'never' },
            });
          }
          validateSelectionKeys(params.selections);
          for (const repo of params.preview.repos) {
            if (!isValidId(repo.repoId)) {
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                message: 'Invalid preview repoId.',
                retry: { kind: 'never' },
              });
            }
            if (
              repo.destinationWorkspaceId !== undefined &&
              !isValidId(repo.destinationWorkspaceId)
            ) {
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                message: 'Invalid preview destinationWorkspaceId.',
                retry: { kind: 'never' },
              });
            }
          }

          const nowMs = clock();
          pruneExpiredApprovals(nowMs);
          const fingerprint = approvalFingerprint(params, params.preview);
          if (!fingerprint.destructive) {
            return Promise.resolve({ consumed: false });
          }
          const token = params.destructiveApprovalToken;
          const approval = token ? approvals.get(token) : undefined;
          if (token) {
            approvals.delete(token);
          }
          if (
            !approval ||
            approval.expiresAt <= nowMs ||
            params.previewRevision !== params.preview.previewRevision ||
            approval.fingerprint !== fingerprint.value
          ) {
            throw destructiveApprovalRequiredError();
          }
          return Promise.resolve({ consumed: true });
        },
      },
      streams: {},
    },
  });
}
