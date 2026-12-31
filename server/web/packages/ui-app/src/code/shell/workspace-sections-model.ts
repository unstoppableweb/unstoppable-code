import {
  isPairedComputerId,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  NEW_WORKTREE_DISPLAY_NAME,
  pickUniqueAnimalName,
} from '@canopy/protocol/worktree-branch-names';
import type { WorktreeRowProps } from '@canopy/ui-shared/components';
import { orderWorktreesForSidebar } from './sidebar-model';
import {
  orderSidebarRows,
  toRecencyMs,
  type SidebarSortMode,
} from './sidebar/sidebar-ordering';
import {
  compareWorkspaces,
  compareWorktrees,
  deriveWorktreeUiStatus,
  isTreeLayout,
  type SnapshotWorkspace,
  type SnapshotWorktree,
} from './worktree-status';

export interface WorkspaceSectionsSnapshot {
  readonly workspaces: readonly SnapshotWorkspace[];
  readonly worktrees: readonly SnapshotWorktree[];
  readonly standaloneChats?: readonly WorkspaceContentChat[];
  readonly chatSummaries?: readonly WorktreeChatAttentionSummary[];
}

export interface WorkspaceContentChat {
  readonly projectLocalId?: string;
  readonly archived?: boolean;
}

export interface WorktreeChatAttentionSummary {
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly pendingQuestions?: readonly { readonly answered: boolean }[];
}

export function worktreeRowKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}/${worktreeLocalId}`;
}

export function rollUpPendingQuestionWorktreeKeys(
  summaries: readonly WorktreeChatAttentionSummary[] | undefined,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const summary of summaries ?? []) {
    if (!summary.workspaceLocalId || !summary.worktreeLocalId) continue;
    if (summary.pendingQuestions?.some((question) => !question.answered)) {
      keys.add(
        worktreeRowKey(summary.workspaceLocalId, summary.worktreeLocalId),
      );
    }
  }
  return keys;
}

export interface WorkspaceSectionsPartition {
  readonly visible: SnapshotWorkspace[];
  readonly hidden: SnapshotWorkspace[];
}

export interface WorktreeSectionsPartition {
  readonly visible: SnapshotWorktree[];
  readonly hidden: SnapshotWorktree[];
}

export type WorktreeRuntimeProjection = Pick<
  WorktreeRowProps,
  | 'uiStatus'
  | 'isStreaming'
  | 'backgroundTasks'
  | 'isRunningRun'
  | 'isDiscovering'
  | 'pipelineStatus'
  | 'terminalStatus'
  | 'scriptStatus'
  | 'hookStatus'
  | 'splitStatus'
  | 'splitStatusMessage'
  | 'awaitingApproval'
  | 'hasPendingQuestion'
  | 'hasUnread'
  | 'healthIssue'
  | 'setupPhase'
  | 'diffStats'
  | 'runtimeState'
>;

export function isTreeWorkspace(workspace: SnapshotWorkspace): boolean {
  return isTreeLayout(workspace);
}

export { compareWorkspaces, compareWorktrees };

export function snapshotWorkspaceMatchesContext(
  workspace: Pick<SnapshotWorkspace, 'owner'> &
    Partial<Pick<SnapshotWorkspace, 'localId'>>,
  context: WorkspaceContext | undefined,
  linkedPersonalWorkspaceIds: readonly string[] = [],
): boolean {
  if (context === undefined) return true;
  const owner = workspace.owner;
  if (context.kind === 'personal') {
    return owner === undefined || owner.type === 'personal';
  }
  if (owner === undefined || owner.type === 'personal') {
    return (
      workspace.localId !== undefined &&
      linkedPersonalWorkspaceIds.includes(workspace.localId)
    );
  }
  return (
    (owner.type === 'organization' || owner.type === 'cloud-organization') &&
    owner.organizationId === context.organizationId
  );
}

function orderPairedWorktrees(
  paired: readonly SnapshotWorktree[],
): SnapshotWorktree[] {
  const computerOf = (worktree: SnapshotWorktree): string =>
    parseAuthorityQualifiedId(worktree.localId)?.authorityId ?? '';
  const firstOrder = new Map<string, number>();
  for (const worktree of paired) {
    const computer = computerOf(worktree);
    const order = worktree.order ?? 0;
    const seen = firstOrder.get(computer);
    if (seen === undefined || order < seen) firstOrder.set(computer, order);
  }
  return [...paired].sort((first, second) => {
    const left = computerOf(first);
    const right = computerOf(second);
    if (left !== right)
      return (
        (firstOrder.get(left) ?? 0) - (firstOrder.get(right) ?? 0) ||
        left.localeCompare(right)
      );
    return compareWorktrees(first, second);
  });
}

export function partitionWorktrees(
  worktrees: readonly SnapshotWorktree[],
  workspaceLocalId: string,
  mode: SidebarSortMode = 'manual',
): WorktreeSectionsPartition {
  const local: SnapshotWorktree[] = [];
  const paired: SnapshotWorktree[] = [];
  for (const worktree of worktrees) {
    if (worktree.workspaceLocalId !== workspaceLocalId) continue;
    if (isPairedComputerId(worktree.localId)) paired.push(worktree);
    else local.push(worktree);
  }
  const ordered = [
    ...orderWorktreesForSidebar(local, mode),
    ...orderPairedWorktrees(paired),
  ];
  return {
    visible: ordered.filter((worktree) => worktree.hidden !== true),
    hidden: ordered.filter((worktree) => worktree.hidden === true),
  };
}

export interface SidebarProjectOrdering {
  readonly mode?: SidebarSortMode;
  readonly recencyMs?: (workspace: SnapshotWorkspace) => number | undefined;
  readonly isPinned?: (workspace: SnapshotWorkspace) => boolean;
}

export function snapshotWorkspaceRecencyMs(
  workspaceLocalId: string,
  worktrees: readonly SnapshotWorktree[],
): number | undefined {
  let latest: number | undefined;
  for (const worktree of worktrees) {
    if (worktree.workspaceLocalId !== workspaceLocalId) continue;
    const recency =
      toRecencyMs(worktree.lastActivityAt) ?? toRecencyMs(worktree.createdAt);
    if (recency !== undefined && (latest === undefined || recency > latest))
      latest = recency;
  }
  return latest;
}

export function orderSidebarProjects<T extends SnapshotWorkspace>(
  workspaces: readonly T[],
  worktrees: readonly SnapshotWorktree[],
  ordering: SidebarProjectOrdering | undefined,
): T[] {
  if (ordering === undefined) return [...workspaces];
  return orderSidebarRows(workspaces, {
    mode: ordering.mode,
    isPinned: (workspace) => ordering.isPinned?.(workspace) === true,
    recencyMs: (workspace) =>
      ordering.recencyMs?.(workspace) ??
      snapshotWorkspaceRecencyMs(workspace.localId, worktrees),
  });
}

export function partitionWorkspaces(
  workspaces: readonly SnapshotWorkspace[],
  worktrees: readonly SnapshotWorktree[],
  options: {
    readonly includeFlat?: boolean;
    readonly visibleWorkspaceIds?: ReadonlySet<string>;
    readonly context?: WorkspaceContext;
    readonly linkedPersonalWorkspaceIds?: readonly string[];
    readonly standaloneChats?: readonly WorkspaceContentChat[];
    readonly ordering?: SidebarProjectOrdering;
  } = {},
): WorkspaceSectionsPartition {
  const manual = workspaces
    .filter(
      (workspace) =>
        workspace.placeholder === undefined &&
        (isTreeWorkspace(workspace) || options.includeFlat === true) &&
        (options.visibleWorkspaceIds === undefined ||
          options.visibleWorkspaceIds.has(workspace.localId)) &&
        snapshotWorkspaceMatchesContext(
          workspace,
          options.context,
          options.linkedPersonalWorkspaceIds,
        ),
    )
    .slice()
    .sort(compareWorkspaces);
  const sorted = orderSidebarProjects(manual, worktrees, options.ordering);
  const flatWorkspacesWithChats = new Set(
    (options.standaloneChats ?? [])
      .filter((chat) => chat.archived !== true)
      .map((chat) => chat.projectLocalId),
  );
  const isVisible = (workspace: SnapshotWorkspace): boolean => {
    if (workspace.hidden === true) return false;
    if (workspace.alwaysShow !== false) return true;
    if (!isTreeWorkspace(workspace)) {
      return flatWorkspacesWithChats.has(workspace.localId);
    }
    return partitionWorktrees(worktrees, workspace.localId).visible.length > 0;
  };
  return {
    visible: sorted.filter(isVisible),
    hidden: sorted.filter((workspace) => !isVisible(workspace)),
  };
}

export function isWorktreeDone(worktree: SnapshotWorktree): boolean {
  if (worktree.status === 'done') return true;
  if (worktree.status !== undefined) return false;
  const repos = worktree.lastKnownPrStatus?.repos ?? [];
  const reposWithPrs = repos.filter((repo) => repo.status !== null);
  return (
    reposWithPrs.length > 0 &&
    reposWithPrs.every((repo) => repo.status?.state === 'merged')
  );
}

export interface WorktreeRuntimeRollups {
  readonly hasPendingQuestion?: boolean;
  readonly spaceMuted?: boolean;
}

function maskMutedSpace(
  worktree: SnapshotWorktree,
  spaceMuted: boolean,
): SnapshotWorktree {
  if (!spaceMuted) return worktree;
  return {
    ...worktree,
    hasUnread: undefined,
    pipelineStatus:
      worktree.pipelineStatus === 'unseen'
        ? undefined
        : worktree.pipelineStatus,
  };
}

export function projectWorktreeRuntime(
  snapshotWorktree: SnapshotWorktree,
  rollups: WorktreeRuntimeRollups = {},
): WorktreeRuntimeProjection {
  const worktree = maskMutedSpace(
    snapshotWorktree,
    rollups.spaceMuted === true,
  );
  const done = isWorktreeDone(worktree);
  return {
    uiStatus: done ? 'done' : deriveWorktreeUiStatus(worktree),
    isStreaming: worktree.isStreaming,
    backgroundTasks: worktree.backgroundTasks,
    isRunningRun: worktree.isRunningRun ?? worktree.busy,
    isDiscovering: worktree.isDiscovering,
    pipelineStatus: worktree.pipelineStatus,
    terminalStatus: worktree.terminalStatus,
    scriptStatus: worktree.scriptStatus,
    hookStatus: worktree.hookStatus,
    splitStatus:
      worktree.splitPrStatus === 'ready'
        ? 'review'
        : worktree.splitPrStatus === 'completed'
          ? 'done'
          : worktree.splitPrStatus
            ? 'active'
            : undefined,
    splitStatusMessage: worktree.splitPrStatusMessage,
    awaitingApproval: worktree.awaitingApproval,
    hasPendingQuestion: rollups.hasPendingQuestion === true,
    hasUnread: worktree.hasUnread,
    healthIssue: worktree.healthIssue,
    setupPhase: worktree.setupPhase,
    diffStats: worktree.diffStats,
    runtimeState: done ? 'done' : undefined,
  };
}

export function workspaceWorktreeIds(
  worktrees: readonly SnapshotWorktree[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const ids = new Map<string, Set<string>>();
  for (const worktree of worktrees) {
    const workspaceIds = ids.get(worktree.workspaceLocalId) ?? new Set();
    workspaceIds.add(worktree.localId);
    ids.set(worktree.workspaceLocalId, workspaceIds);
  }
  return ids;
}

export function newWorktreeIdsAfterSnapshot(
  baseline: ReadonlySet<string>,
  workspaceLocalId: string,
  worktrees: readonly SnapshotWorktree[],
): readonly string[] {
  return worktrees
    .filter(
      (worktree) =>
        worktree.workspaceLocalId === workspaceLocalId &&
        !baseline.has(worktree.localId),
    )
    .map((worktree) => worktree.localId);
}

export interface PendingWorktreeCreate {
  readonly key: string;
  readonly claimed: boolean;
  readonly claimedName?: string;
  readonly baseline: ReadonlySet<string>;
  readonly groupId?: string;
  readonly createdAt: string;
  readonly startedAtMs: number;
  readonly resolvedId?: string;
  readonly completedAtMs?: number;
  readonly snapshotResolves?: boolean;
  readonly selectionKey: string | null;
  readonly attempt: { readonly selectionRevision: number };
}

export interface PendingWorktreeClaim {
  readonly worktreeId: string;
  readonly worktreeName: string;
}

export function claimPendingWorktree(
  workspace: Pick<SnapshotWorkspace, 'worktreeIdClaimPrefix'>,
  existingNames: ReadonlySet<string>,
): PendingWorktreeClaim | undefined {
  const prefix = workspace.worktreeIdClaimPrefix;
  if (prefix === undefined) return undefined;
  return {
    worktreeId: globalThis.crypto.randomUUID(),
    worktreeName: pickUniqueAnimalName(existingNames, { prefix }),
  };
}

export function workspaceWorktreeNames(
  workspaceLocalId: string,
  worktrees: readonly SnapshotWorktree[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const worktree of worktrees) {
    if (worktree.workspaceLocalId !== workspaceLocalId) continue;
    names.add(worktree.displayName ?? worktree.localId);
  }
  return names;
}

export function pendingCreateRowId(entry: PendingWorktreeCreate): string {
  return entry.resolvedId ?? entry.key;
}

export type PendingCreateTarget =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'target'; readonly worktreeId: string };

export function pendingCreateTarget(
  entry: PendingWorktreeCreate,
  workspaceLocalId: string,
  worktrees: readonly SnapshotWorktree[],
): PendingCreateTarget {
  if (entry.resolvedId !== undefined) {
    return { kind: 'target', worktreeId: entry.resolvedId };
  }
  const added = newWorktreeIdsAfterSnapshot(
    entry.baseline,
    workspaceLocalId,
    worktrees,
  );
  if (entry.claimed) {
    if (
      added.includes(entry.key) ||
      added.length === 0 ||
      entry.snapshotResolves !== true
    ) {
      return { kind: 'target', worktreeId: entry.key };
    }
    if (added.length === 1) return { kind: 'target', worktreeId: added[0] };
    return { kind: 'ambiguous' };
  }
  if (entry.snapshotResolves !== true) return { kind: 'waiting' };
  if (added.length === 1) return { kind: 'target', worktreeId: added[0] };
  return added.length > 1 ? { kind: 'ambiguous' } : { kind: 'waiting' };
}

export function buildPendingCreateWorktree(
  workspace: Pick<SnapshotWorkspace, 'localId' | 'backend'>,
  entry: PendingWorktreeCreate,
  worktrees: readonly SnapshotWorktree[],
): SnapshotWorktree {
  let minOrder: number | undefined;
  for (const worktree of worktrees) {
    if (worktree.workspaceLocalId !== workspace.localId) continue;
    const order = worktree.order ?? 0;
    if (minOrder === undefined || order < minOrder) minOrder = order;
  }
  return {
    localId: pendingCreateRowId(entry),
    workspaceLocalId: workspace.localId,
    branch: '',
    label: NEW_WORKTREE_DISPLAY_NAME,
    ...(entry.claimedName === undefined
      ? {}
      : { displayName: entry.claimedName }),
    setupPhase: 'git-pending',
    createdAt: entry.createdAt,
    order: minOrder === undefined ? 0 : minOrder - 1,
    ...(workspace.backend === undefined ? {} : { backend: workspace.backend }),
  };
}

export function mergePendingCreateRows(
  workspaces: readonly Pick<SnapshotWorkspace, 'localId' | 'backend'>[],
  worktrees: readonly SnapshotWorktree[],
  pending: ReadonlyMap<string, PendingWorktreeCreate>,
): readonly SnapshotWorktree[] {
  if (pending.size === 0) return worktrees;
  const synthetic: SnapshotWorktree[] = [];
  const replaced = new Set<string>();
  pending.forEach((entry, workspaceLocalId) => {
    const workspace = workspaces.find(
      (candidate) => candidate.localId === workspaceLocalId,
    );
    if (!workspace) return;
    const target = pendingCreateTarget(entry, workspaceLocalId, worktrees);
    if (target.kind === 'target') {
      replaced.add(worktreeRowKey(workspaceLocalId, target.worktreeId));
    }
    replaced.add(worktreeRowKey(workspaceLocalId, pendingCreateRowId(entry)));
    synthetic.push(buildPendingCreateWorktree(workspace, entry, worktrees));
  });
  if (synthetic.length === 0) return worktrees;
  return [
    ...synthetic,
    ...worktrees.filter(
      (worktree) =>
        !replaced.has(
          worktreeRowKey(worktree.workspaceLocalId, worktree.localId),
        ),
    ),
  ];
}

export function isPendingCreateRow(
  pending: ReadonlyMap<string, PendingWorktreeCreate>,
  workspaceLocalId: string,
  worktreeLocalId: string,
): boolean {
  const entry = pending.get(workspaceLocalId);
  return entry !== undefined && pendingCreateRowId(entry) === worktreeLocalId;
}

export function withPendingGroupMember<
  Group extends { readonly id: string; readonly memberIds: readonly string[] },
>(
  groups: readonly Group[],
  entry: PendingWorktreeCreate | undefined,
): readonly Group[] {
  const groupId = entry?.groupId;
  if (entry === undefined || groupId === undefined) return groups;
  const rowId = pendingCreateRowId(entry);
  if (!groups.some((group) => group.id === groupId)) return groups;
  return groups.map((group) => {
    const others = group.memberIds.filter((id) => id !== rowId);
    if (group.id === groupId)
      return { ...group, memberIds: [rowId, ...others] };
    return others.length === group.memberIds.length
      ? group
      : { ...group, memberIds: others };
  });
}

export const PENDING_CREATE_TIMEOUT_MS = 60_000;
export const COMPLETED_CREATE_TIMEOUT_MS = 15_000;

export const PENDING_CREATE_BACKSTOP_MS = 5 * 60_000;

export function pendingCreateDeadline(entry: PendingWorktreeCreate): number {
  return entry.completedAtMs === undefined
    ? entry.startedAtMs + PENDING_CREATE_TIMEOUT_MS
    : entry.completedAtMs + COMPLETED_CREATE_TIMEOUT_MS;
}

export function pendingCreateBackstop(entry: PendingWorktreeCreate): number {
  return entry.startedAtMs + PENDING_CREATE_BACKSTOP_MS;
}
