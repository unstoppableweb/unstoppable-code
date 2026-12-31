import {
  applyPullRequestStatus,
  areEquivalentPrStatuses,
  planMergedBaseRetarget as planMergedBaseRetargetRows,
  type MergedBaseRetargetUpdate,
} from '@canopy/core-runtime/node/github/pr-poller-records';
import { syncSourceChangeRepoBindings } from '@canopy/core-runtime/node/w5/workspace-metadata/source-change-bindings';
import {
  getChatHookActionOverlayKey,
  normalizeHookInputMap,
  type HookAction,
  type HookOverrides,
} from '@canopy/desktop-shared/hooks';
import { canGenerateWorktreeLabel } from '@canopy/protocol/worktree-display-labels';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  completeSourceRootRepair,
  recordCheckoutRepository,
} from '@canopy/core-runtime/node/worktree/repair-decisions';
import type {
  CoworkSidebarItem,
  CoworkWorkspaceSettings,
  WorkspaceConfigFile,
  WorkspaceIndexEntry,
  WorkspaceOwnerBinding,
  WorkspaceDetachedOwner,
  WorkspaceOwnershipTransfer,
  WorktreeChatBadgeChatRef,
  WorktreeChatBadgesSummary,
  WorktreeCompatibilitySymlink,
  WorktreeData,
  WorktreeHealthIssue,
  WorktreeHealthRepoIssue,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types';
import type {
  SourceInitializationDecision,
  WorkspaceConversionManifestDecision,
  SourceChangeBindingsDecision,
  SourceChangeTargetRecordDecision,
  SourceChangeTargetRemovalDecision,
  SplitDestinationDecision,
  SplitDestinationRemovalDecision,
  AdoptedWorkspaceIndexReleaseDecision,
  AdoptedWorkspaceReleaseCheck,
  AdoptedWorkspaceReleaseDecision,
  CoworkMigrationDecision,
  CoworkMigrationManifestDecision,
  HookExecutionContextsRebindDecision,
  OrganizationOwnerBinding,
  OrganizationOwnerRefreshDecision,
  OrganizationPrivateMemoryDecision,
  OrganizationPrivateMemoryStatus,
  W5ManifestRead,
  WorkspaceOwnerDecision,
  WorkspaceOwnershipSnapshot,
  CompositionJoinRecordDecision,
  CompositionJoinRecorded,
  CompositionJoinUndoDecision,
  CompositionPromotionDecision,
  CompositionRepositoriesUndoDecision,
  CompositionRowRemoveDecision,
  CompositionRowsRestoreDecision,
  CompositionSourceFields,
  CompositionSourceRecordDecision,
  CompositionSourceRecorded,
  CompositionSourceUndoDecision,
  CoworkCreationAllocationDecision,
  CoworkCreationDecision,
  CoworkCreationManifestDecision,
  CoworkDiscardDecision,
  CoworkDiscardManifestRead,
  CoworkDiscardStatus,
  CoworkMetadataDecision,
  CoworkPublishDecision,
  CoworkPublishOutcome,
  CoworkStageDecision,
  TemporaryCompositionManifestDecision,
  W5RecordReadAuthority,
  WorkspaceIndexDecision,
  WorktreeChatBadgesBackfillDecision,
  WorktreeChatBadgesDecision,
  WorktreeDecisionContext,
  WorktreeDiscoveryDecision,
  WorktreeGeneratedLabelDecision,
  WorktreeGitRowDecision,
  WorktreeHealthDecision,
  WorktreeIncarnation,
  WorktreeListDecision,
  WorktreeMergedBaseRetargetDecision,
  WorktreeRecoveryDecision,
  WorktreeRowDecision,
  WorktreeBranchRenameDecision,
  ArchiveRestoreRecordDecided,
  ArchiveRestoreRecordDecision,
  ArchiveRestoreRemovalDecision,
  ArchiveJournalDecision,
} from './worktree-record-decisions';

export {
  workspaceAdditionWriteFor,
  workspaceCreationWriteFor,
  workspaceCreationIds,
  applyWorktreeCreationReservationTo,
  applyWorktreeCreationSetupTo,
  applyReservedWorktreeRecordTo,
  removesReservedWorktree,
} from '@canopy/desktop-shared/node/worktree-record-decision-apply';
export type { WorktreeCreationRecordRefusal } from '@canopy/desktop-shared/node/worktree-record-decision-apply';

export function applyWorktreeRowDecisionTo(
  current: WorktreeData,
  decision: WorktreeRowDecision,
  context: WorktreeDecisionContext,
): WorktreeData | null {
  switch (decision.kind) {
    case 'activity.watermark':
      return advanceWatermark(current, decision.touchedAt);
    case 'chatBadges':
      return applyChatBadges(current, decision);
    case 'git.branch':
    case 'git.pr-status':
    case 'git.split-child-grouping':
    case 'git.split-original-retarget':
      return applyGitRow(current, decision);
    case 'health':
      return applyHealth(current, decision);
    case 'discovery.environment':
    case 'discovery.branch-prompt':
      return applyDiscovery(current, decision);
    case 'label.generated':
      return applyGeneratedLabel(current, decision);
    case 'recovery.promote-pending':
    case 'recovery.complete-source-root-repair':
    case 'recovery.expose-create-reservation':
    case 'recovery.expose-split-reservation':
    case 'recovery.record-checkout-repository':
      return current.createdAt === decision.createdAt
        ? applyRecovery(current, decision, context)
        : null;
  }
}

export function applyWorktreeListDecisionTo(
  current: WorktreeData[],
  decision: WorktreeListDecision,
): WorktreeData[] {
  switch (decision.kind) {
    case 'activity.auto-delete-baseline': {
      const next = current.map((worktree) =>
        advanceWatermark(worktree, decision.touchedAt),
      );
      return next.some((worktree, index) => worktree !== current[index])
        ? next
        : current;
    }
    case 'git.merged-base-retarget':
      return planMergedBaseRetarget(current, decision).worktrees;
    case 'chatBadges.backfill':
      return applyChatBadgesBackfill(current, decision);
  }
}

function applyGeneratedLabel(
  worktree: WorktreeData,
  decision: WorktreeGeneratedLabelDecision,
): WorktreeData {
  if (!canGenerateWorktreeLabel(worktree)) return worktree;
  if (
    worktree.labelSource === 'generated' &&
    worktree.label === decision.label &&
    (worktree.labelProvisional === true) === decision.provisional
  ) {
    return worktree;
  }
  const next: WorktreeData = {
    ...worktree,
    label: decision.label,
    labelSource: 'generated',
  };
  if (decision.provisional) next.labelProvisional = true;
  else delete next.labelProvisional;
  return next;
}

function advanceWatermark(
  worktree: WorktreeData,
  touchedAt: string,
): WorktreeData {
  return Date.parse(worktree.lastTouchedAt ?? '') >= Date.parse(touchedAt)
    ? worktree
    : { ...worktree, lastTouchedAt: touchedAt };
}

export const CHAT_BADGES_SUMMARY_VERSION = 2;

function badgeRefsEqual(
  left: WorktreeChatBadgeChatRef[],
  right: WorktreeChatBadgeChatRef[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((ref, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      ref.chatId === other.chatId &&
      ref.title === other.title &&
      ref.providerType === other.providerType &&
      ref.preview === other.preview &&
      ref.markedUnread === other.markedUnread
    );
  });
}

export function chatBadgesSummariesEquivalent(
  left: WorktreeChatBadgesSummary | undefined,
  right: WorktreeChatBadgesSummary,
): boolean {
  if (!left) {
    return (
      right.unreadChats.length === 0 &&
      right.approvalChats.length === 0 &&
      !right.needsHydration &&
      right.chatName === undefined
    );
  }
  return (
    left.version === right.version &&
    left.chatName === right.chatName &&
    left.needsHydration === right.needsHydration &&
    badgeRefsEqual(left.unreadChats, right.unreadChats) &&
    badgeRefsEqual(left.approvalChats, right.approvalChats)
  );
}

function applyChatBadges(
  worktree: WorktreeData,
  decision: WorktreeChatBadgesDecision,
): WorktreeData {
  const current = worktree.chatBadges;
  const { summary } = decision;
  if (decision.source === 'chat_commit') {
    return chatBadgesSummariesEquivalent(current, summary)
      ? worktree
      : { ...worktree, chatBadges: summary };
  }
  if (current === undefined) return { ...worktree, chatBadges: summary };
  if (current.version >= CHAT_BADGES_SUMMARY_VERSION) return worktree;
  return {
    ...worktree,
    chatBadges: {
      ...current,
      version: CHAT_BADGES_SUMMARY_VERSION,
      ...(summary.chatName ? { chatName: summary.chatName } : {}),
    },
  };
}

function applyChatBadgesBackfill(
  current: WorktreeData[],
  decision: WorktreeChatBadgesBackfillDecision,
): WorktreeData[] {
  const summaries = new Map(
    decision.summaries.map(({ worktreeId, summary }) => [worktreeId, summary]),
  );
  const next = current.map((worktree) => {
    const summary = summaries.get(worktree.uuid);
    return summary === undefined
      ? worktree
      : applyChatBadges(worktree, {
          kind: 'chatBadges',
          source: 'launch_backfill',
          summary,
        });
  });
  return next.some((worktree, index) => worktree !== current[index])
    ? next
    : current;
}

function applyGitRow(
  current: WorktreeData,
  decision: WorktreeGitRowDecision,
): WorktreeData {
  switch (decision.kind) {
    case 'git.branch':
      return applyWorktreeBranchChange(
        current,
        decision.branchName,
        decision.updatesSidebarBranch,
      );
    case 'git.pr-status':
      return applyPrStatus(current, decision.status);
    case 'git.split-child-grouping':
      return current.branchGroupingOverride === 'group'
        ? current
        : { ...current, branchGroupingOverride: 'group' };
    case 'git.split-original-retarget': {
      const { branchName, trackedBaseBranch } = decision;
      return current.branchName === branchName &&
        current.trackedBaseBranch === trackedBaseBranch
        ? current
        : { ...current, branchName, trackedBaseBranch };
    }
  }
}

export function applyWorktreeBranchChange(
  current: WorktreeData,
  branchName: string,
  updatesSidebarBranch: boolean,
): WorktreeData {
  const nextBranchName = updatesSidebarBranch ? branchName : current.branchName;
  if (
    current.branchName === nextBranchName &&
    current.lastKnownPrStatus === null &&
    current.status === undefined
  ) {
    return current;
  }
  const next: WorktreeData = {
    ...current,
    branchName: nextBranchName,
    lastKnownPrStatus: null,
  };
  delete next.status;
  return next;
}

export { areEquivalentPrStatuses };

function applyPrStatus(
  current: WorktreeData,
  status: WorktreePrStatus | null,
): WorktreeData {
  return applyPullRequestStatus(current, status);
}

export function planMergedBaseRetarget(
  worktrees: WorktreeData[],
  decision: WorktreeMergedBaseRetargetDecision,
): { worktrees: WorktreeData[]; updates: MergedBaseRetargetUpdate[] } {
  const { rows, updates } = planMergedBaseRetargetRows(worktrees, decision);
  return { worktrees: updates.length > 0 ? rows : worktrees, updates };
}

function compareRepoIssues(
  left: WorktreeHealthRepoIssue,
  right: WorktreeHealthRepoIssue,
): number {
  const key = (issue: WorktreeHealthRepoIssue): string =>
    [
      issue.repoId,
      issue.repoName,
      issue.repoPath,
      issue.code,
      issue.message,
      issue.gitError ?? '',
    ].join('\u0000');
  return key(left).localeCompare(key(right));
}

function repoIssuesEqual(
  left: WorktreeHealthRepoIssue[] | undefined,
  right: WorktreeHealthRepoIssue[] | undefined,
): boolean {
  const leftIssues = [...(left ?? [])].sort(compareRepoIssues);
  const rightIssues = [...(right ?? [])].sort(compareRepoIssues);
  return (
    leftIssues.length === rightIssues.length &&
    leftIssues.every((issue, index) => {
      const other = rightIssues[index];
      return other !== undefined && compareRepoIssues(issue, other) === 0;
    })
  );
}

function sameHealthIssue(
  stored: WorktreeHealthIssue | undefined,
  issue: WorktreeHealthIssue,
): boolean {
  return (
    stored?.status === 'broken' &&
    stored.code === issue.code &&
    stored.message === issue.message &&
    stored.worktreePath === issue.worktreePath &&
    (stored.gitError ?? null) === (issue.gitError ?? null) &&
    repoIssuesEqual(stored.repoIssues, issue.repoIssues)
  );
}

function applyHealth(
  current: WorktreeData,
  decision: WorktreeHealthDecision,
): WorktreeData {
  const { issue } = decision;
  if (issue === null) {
    if (!current.healthIssue && current.splitRecoveryRequired !== true) {
      return current;
    }
    const next: WorktreeData = { ...current };
    delete next.healthIssue;
    delete next.splitRecoveryRequired;
    return next;
  }
  if (
    decision.source === 'diff-stats' &&
    sameHealthIssue(current.healthIssue, issue)
  ) {
    return current;
  }
  return { ...current, healthIssue: issue };
}

function applyDiscovery(
  current: WorktreeData,
  decision: WorktreeDiscoveryDecision,
): WorktreeData {
  if (decision.kind === 'discovery.environment') {
    const { discoveredAt: _stored, ...stored } = current.discovery ?? {};
    const { discoveredAt: _next, ...next } = decision.discovery;
    void _stored;
    void _next;
    return current.discovery && isDeepStrictEqualData(stored, next)
      ? current
      : { ...current, discovery: decision.discovery };
  }
  const { sent } = decision;
  return current.branchPromptSent === sent
    ? current
    : { ...current, branchPromptSent: sent };
}

const CREATE_RESERVATION_MESSAGE =
  'Worktree creation was interrupted. Review the retained checkout before continuing.';

const SPLIT_RESERVATION_MESSAGE =
  'A split was interrupted after destination data was reserved. This worktree was retained for explicit recovery.';

function applyRecovery(
  current: WorktreeData,
  decision: WorktreeRecoveryDecision,
  { now }: WorktreeDecisionContext,
): WorktreeData | null {
  switch (decision.kind) {
    case 'recovery.complete-source-root-repair':
      return completeSourceRootRepair(current, decision.operationId);
    case 'recovery.expose-create-reservation':
      if (
        !current.creation ||
        current.creation.operationId !== decision.operationId ||
        current.creation.state === 'complete' ||
        current.creation.state === 'recovery-required'
      )
        return current;
      return {
        ...current,
        creation: { ...current.creation, state: 'recovery-required' },
        healthIssue: {
          status: 'broken',
          code: 'git-error',
          message: CREATE_RESERVATION_MESSAGE,
          checkedAt: now.toISOString(),
          worktreePath: decision.worktreePath,
        },
      };
    case 'recovery.promote-pending':
      return current.setupPhase === 'git-pending' && !current.creation
        ? {
            ...current,
            branchName: decision.branchName,
            setupPhase: 'git-ready',
          }
        : current;
    case 'recovery.expose-split-reservation': {
      const recovered: WorktreeData = { ...current };
      delete recovered.hidden;
      delete recovered.setupPhase;
      return {
        ...recovered,
        splitRecoveryRequired: true,
        healthIssue: {
          status: 'broken',
          code: 'git-error',
          message: current.splitRecoveryRequired
            ? SPLIT_RESERVATION_MESSAGE
            : CREATE_RESERVATION_MESSAGE,
          checkedAt: now.toISOString(),
          worktreePath: decision.worktreePath,
          gitError: current.splitRecoveryRequired
            ? 'Split transaction did not reach background completion.'
            : undefined,
        },
      };
    }
    case 'recovery.record-checkout-repository':
      return recordCheckoutRepository(
        current,
        decision.checkoutPath,
        decision.repositoryPath,
      );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isDeepStrictEqualData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!isRecord(left) || !isRecord(right)) return false;
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right))
    return false;
  if (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length !== right.length
  )
    return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        isDeepStrictEqualData(left[key], right[key]),
    )
  );
}

function isStoredAs(stored: unknown, written: unknown): boolean {
  const asStored = (value: unknown): unknown =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  return isDeepStrictEqualData(asStored(stored), asStored(written));
}

export type CompositionRecordRefusal =
  | 'invalid-request'
  | 'identity-changed'
  | 'name-taken'
  | 'not-found'
  | 'worktrees-unavailable'
  | 'configuration-unavailable'
  | 'index-unavailable'
  | 'not-temporary';

export class CompositionRecordRefusedError extends Error {
  constructor(
    readonly reason: CompositionRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'CompositionRecordRefusedError';
  }
}

function refuse(
  reason: CompositionRecordRefusal,
  message: string,
): CompositionRecordRefusedError {
  return new CompositionRecordRefusedError(reason, message);
}

export function isSameIncarnation(
  row: WorktreeData | WorktreeIncarnation,
  identity: WorktreeIncarnation,
): boolean {
  return row.uuid === identity.uuid && row.createdAt === identity.createdAt;
}

export function compositionIdentityChanged(
  id: string,
): CompositionRecordRefusedError {
  return refuse(
    'identity-changed',
    `Worktree ${id} no longer matches its composition identity`,
  );
}

export function mapTrackedRepoBaseBranches(
  source: WorktreeData,
  repoIdRewrites: Record<string, string>,
): Record<string, string> | undefined {
  const fallbackBranch =
    typeof source.trackedBaseBranch === 'string' &&
    source.trackedBaseBranch.trim()
      ? source.trackedBaseBranch.trim()
      : undefined;
  const mapped: Record<string, string> = {};
  for (const [sourceRepoId, destinationRepoId] of Object.entries(
    repoIdRewrites,
  )) {
    const mappedBranch =
      source.trackedRepoBaseBranches?.[sourceRepoId]?.trim() || undefined;
    const branch = mappedBranch ?? fallbackBranch;
    if (branch) {
      mapped[destinationRepoId] = branch;
    }
  }
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

export function buildDestinationWorktree(params: {
  id: string;
  displayName: string;
  sourceWorktree: WorktreeData;
  consumedWorktrees?: readonly WorktreeData[];
  repoIdRewrites: Record<string, string>;
  compatibilitySymlinks: WorktreeCompatibilitySymlink[];
  existingDestinationWorktree?: WorktreeData;
}): WorktreeData {
  const metadataWorktrees = [
    params.sourceWorktree,
    ...(params.consumedWorktrees ?? []),
    ...(params.existingDestinationWorktree
      ? [params.existingDestinationWorktree]
      : []),
  ];
  const seenPipelineExecutionIds = Array.from(
    new Set(
      [
        ...(params.existingDestinationWorktree
          ? [params.existingDestinationWorktree]
          : []),
        params.sourceWorktree,
        ...(params.consumedWorktrees ?? []),
      ].flatMap((worktree) => worktree.seenPipelineExecutionIds ?? []),
    ),
  );
  const lastTouchedAt = metadataWorktrees.reduce<string | undefined>(
    (latest, worktree) => {
      const candidate = worktree.lastTouchedAt;
      if (!candidate || !Number.isFinite(Date.parse(candidate))) return latest;
      return !latest || Date.parse(candidate) >= Date.parse(latest)
        ? candidate
        : latest;
    },
    undefined,
  );
  return {
    uuid: params.id,
    displayName: params.displayName,
    branchName: params.sourceWorktree.branchName,
    createdAt: params.sourceWorktree.createdAt,
    restoredFromFilesOnlyArchiveId: undefined,
    lastTouchedAt,
    discovery: params.sourceWorktree.discovery,
    branchPromptSent: params.sourceWorktree.branchPromptSent,
    status: params.sourceWorktree.status,
    label: params.sourceWorktree.label,
    labelSource: params.sourceWorktree.labelSource,
    labelProvisional: params.sourceWorktree.labelProvisional,
    pausedHookKeys: params.sourceWorktree.pausedHookKeys,
    seenPipelineExecutionIds:
      seenPipelineExecutionIds.length > 0
        ? seenPipelineExecutionIds
        : undefined,
    healthIssue: params.sourceWorktree.healthIssue,
    lastKnownPrStatus: params.sourceWorktree.lastKnownPrStatus,
    trackedBaseBranch: params.sourceWorktree.trackedBaseBranch,
    trackedRepoBaseBranches: mapTrackedRepoBaseBranches(
      params.sourceWorktree,
      params.repoIdRewrites,
    ),
    branchGroupingOverride: params.sourceWorktree.branchGroupingOverride,
    branchGroupingParentWorktreeId:
      params.sourceWorktree.branchGroupingParentWorktreeId,
    setupPhase: 'git-ready',
    splitRecoveryRequired: undefined,
    compatibilitySymlinks: params.compatibilitySymlinks,
    chatBadges: params.sourceWorktree.chatBadges,
    includedRepoIds: undefined,
  };
}

export interface CompositionListPass<R> {
  worktrees: WorktreeData[];
  recorded?: R;
}

export function applyCompositionJoinRecordTo(
  rows: WorktreeData[],
  decision: CompositionJoinRecordDecision,
): CompositionListPass<CompositionJoinRecorded> {
  const identity = {
    uuid: decision.worktreeId,
    createdAt: decision.sourceWorktree.createdAt,
  };
  const existing = rows.find((row) => row.uuid === identity.uuid);
  if (existing) {
    if (
      !isSameIncarnation(existing, identity) ||
      existing.displayName !== decision.displayName
    )
      throw compositionIdentityChanged(identity.uuid);
    const transition = existing.adhocTransitionSource;
    if (transition) {
      if (
        transition.sourceWorkspaceId !==
          decision.transition.sourceWorkspaceId ||
        transition.sourceWorktreeId !== decision.transition.sourceWorktreeId ||
        transition.joinedWorktreeMigration?.workspaceId !==
          decision.transition.joinedWorktreeMigration?.workspaceId ||
        transition.joinedWorktreeMigration?.worktreeId !==
          decision.transition.joinedWorktreeMigration?.worktreeId
      )
        throw compositionIdentityChanged(identity.uuid);
      return { worktrees: rows };
    }
  } else if (rows.some((row) => worktreeNameOf(row) === decision.displayName))
    throw refuse(
      'name-taken',
      `Couldn't combine because another worktree in the combined project uses the folder "${decision.displayName}". Try again.`,
    );
  const row = buildDestinationWorktree({
    id: decision.worktreeId,
    displayName: decision.displayName,
    sourceWorktree: decision.sourceWorktree,
    consumedWorktrees: decision.consumedWorktrees,
    repoIdRewrites: decision.repoIdRewrites,
    compatibilitySymlinks: decision.compatibilitySymlinks,
    existingDestinationWorktree: existing,
  });
  const next: WorktreeData = existing
    ? {
        ...existing,
        setupPhase: row.setupPhase,
        splitRecoveryRequired: row.splitRecoveryRequired,
        includedRepoIds: row.includedRepoIds,
        lastTouchedAt: row.lastTouchedAt,
        seenPipelineExecutionIds: row.seenPipelineExecutionIds,
        trackedRepoBaseBranches: {
          ...existing.trackedRepoBaseBranches,
          ...row.trackedRepoBaseBranches,
        },
        compatibilitySymlinks: [
          ...(existing.compatibilitySymlinks ?? []),
          ...decision.compatibilitySymlinks,
        ],
      }
    : row;
  if (decision.joinedTrackedBranches)
    next.trackedRepoBaseBranches = {
      ...next.trackedRepoBaseBranches,
      ...decision.joinedTrackedBranches,
    };
  next.adhocTransitionSource = decision.transition;
  return {
    worktrees: existing
      ? rows.map((current) => (current === existing ? next : current))
      : [...rows, next],
    recorded: { before: existing, written: next },
  };
}

const DESTINATION_FIELDS = [
  'setupPhase',
  'splitRecoveryRequired',
  'includedRepoIds',
  'lastTouchedAt',
  'seenPipelineExecutionIds',
  'adhocTransitionSource',
] as const satisfies readonly (keyof WorktreeData)[];

function undoRowField<K extends keyof WorktreeData>(
  next: WorktreeData,
  target: WorktreeData,
  key: K,
  before: WorktreeData,
  written: WorktreeData,
): void {
  if (isStoredAs(target[key], written[key])) next[key] = before[key];
}

function undoCompositionFields(
  next: WorktreeData,
  target: WorktreeData,
  before: CompositionSourceFields,
  written: CompositionSourceFields,
): void {
  const branches = { ...target.trackedRepoBaseBranches };
  for (const [key, value] of Object.entries(
    written.trackedRepoBaseBranches ?? {},
  )) {
    if (isDeepStrictEqualData(value, before.trackedRepoBaseBranches?.[key]))
      continue;
    if (branches[key] === value) {
      const previous = before.trackedRepoBaseBranches?.[key];
      if (previous === undefined) delete branches[key];
      else branches[key] = previous;
    }
  }
  next.trackedRepoBaseBranches = Object.keys(branches).length
    ? branches
    : undefined;
  const added =
    written.compatibilitySymlinks?.filter(
      (link) =>
        !before.compatibilitySymlinks?.some((old) =>
          isDeepStrictEqualData(old, link),
        ),
    ) ?? [];
  const links = target.compatibilitySymlinks?.filter(
    (link) => !added.some((own) => isStoredAs(link, own)),
  );
  next.compatibilitySymlinks = links?.length
    ? links
    : before.compatibilitySymlinks === undefined
      ? undefined
      : links;
}

export function applyCompositionJoinUndoTo(
  rows: WorktreeData[],
  decision: CompositionJoinUndoDecision,
): WorktreeData[] {
  const target = rows.find((row) => isSameIncarnation(row, decision.worktree));
  if (!target) return rows;
  const next = { ...target };
  undoCompositionFields(next, target, decision.before, decision.written);
  for (const key of DESTINATION_FIELDS)
    undoRowField(next, target, key, decision.before, decision.written);
  return isDeepStrictEqualData(next, target)
    ? rows
    : rows.map((row) => (row === target ? next : row));
}

export function applyCompositionSourceRecordTo(
  rows: WorktreeData[],
  decision: CompositionSourceRecordDecision,
): CompositionListPass<CompositionSourceRecorded> {
  const target = rows.find((row) => row.uuid === decision.worktree.uuid);
  if (!target)
    throw refuse('not-found', `Worktree ${decision.worktree.uuid} not found`);
  if (!isSameIncarnation(target, decision.worktree))
    throw compositionIdentityChanged(target.uuid);
  const before: CompositionSourceFields = {
    trackedRepoBaseBranches: target.trackedRepoBaseBranches,
    compatibilitySymlinks: target.compatibilitySymlinks,
    adhocTransitionSource: target.adhocTransitionSource,
  };
  const written: CompositionSourceFields = {
    trackedRepoBaseBranches: decision.trackedBranches
      ? {
          ...target.trackedRepoBaseBranches,
          ...decision.trackedBranches,
        }
      : target.trackedRepoBaseBranches,
    compatibilitySymlinks: [
      ...(target.compatibilitySymlinks ?? []),
      ...decision.compatibilitySymlinks.filter(
        (link) =>
          !target.compatibilitySymlinks?.some((current) =>
            isDeepStrictEqualData(current, link),
          ),
      ),
    ],
    adhocTransitionSource: decision.transition,
  };
  return {
    worktrees: rows.map((row) =>
      row === target ? { ...row, ...written } : row,
    ),
    recorded: { before, written },
  };
}

export function applyCompositionSourceUndoTo(
  rows: WorktreeData[],
  decision: CompositionSourceUndoDecision,
): WorktreeData[] {
  const target = rows.find((row) => isSameIncarnation(row, decision.worktree));
  if (!target) return rows;
  const next = { ...target };
  undoCompositionFields(next, target, decision.before, decision.written);
  if (
    isStoredAs(
      target.adhocTransitionSource,
      decision.written.adhocTransitionSource,
    )
  )
    next.adhocTransitionSource = decision.before.adhocTransitionSource;
  return isDeepStrictEqualData(next, target)
    ? rows
    : rows.map((row) => (row === target ? next : row));
}

export function applyCompositionRowsRestoreTo(
  rows: WorktreeData[],
  decision: CompositionRowsRestoreDecision,
): WorktreeData[] {
  const missing: WorktreeData[] = [];
  for (const removed of decision.rows) {
    const existing = rows.find((row) => row.uuid === removed.uuid);
    if (existing && !isSameIncarnation(existing, removed))
      throw compositionIdentityChanged(removed.uuid);
    if (!existing) missing.push(removed);
  }
  if (!missing.length) return rows;
  const restored = [...rows];
  for (const removed of missing) {
    const order = decision.order ?? [];
    const position = order.indexOf(removed.uuid);
    const nextId =
      position < 0
        ? undefined
        : order
            .slice(position + 1)
            .find((id) => restored.some((row) => row.uuid === id));
    const nextIndex =
      nextId === undefined
        ? -1
        : restored.findIndex((row) => row.uuid === nextId);
    restored.splice(nextIndex < 0 ? restored.length : nextIndex, 0, removed);
  }
  return restored;
}

export function removesCompositionRow(
  row: WorktreeData,
  decision: CompositionRowRemoveDecision,
): boolean {
  if (row.uuid !== decision.worktree.uuid) return false;
  if (!isSameIncarnation(row, decision.worktree))
    throw compositionIdentityChanged(row.uuid);
  return true;
}

export function admitTemporaryCompositionList(
  workspaceId: string,
  authority: W5RecordReadAuthority | undefined,
): void {
  if (authority !== 'absent')
    throw refuse(
      'identity-changed',
      `Project ${workspaceId} already has a worktree list`,
    );
}

function requireManifest(
  workspaceId: string,
  authority: W5RecordReadAuthority,
): void {
  if (authority === 'absent')
    throw refuse('not-found', `Project ${workspaceId} not found`);
}

export function applyCompositionRepositoriesUndoTo(
  workspaceId: string,
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
  decision: CompositionRepositoriesUndoDecision,
): boolean {
  requireManifest(workspaceId, authority);
  const remaining = config.repos.filter(
    (repo) =>
      !decision.repositories.some(
        (own) => own.id === repo.id && own.repoPath === repo.repoPath,
      ),
  );
  if (remaining.length === config.repos.length) return false;
  config.repos = remaining;
  return true;
}

export function applyTemporaryCompositionManifestTo(
  workspaceId: string,
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
  decision: TemporaryCompositionManifestDecision,
): void {
  if (authority !== 'absent')
    throw refuse('identity-changed', `Project ${workspaceId} already exists`);
  const created: WorkspaceConfigFile = {
    version: 1,
    type: 'multi-repo',
    repos: decision.repos,
    temporary: true,
    alwaysShow: false,
    temporarySourceWorkspaceIds: decision.temporarySourceWorkspaceIds,
    temporaryRepoIdentityKeys: decision.temporaryRepoIdentityKeys,
  };
  Object.assign(config, created);
}

export function admitCompositionPromotion(
  workspaceId: string,
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
): void {
  requireManifest(workspaceId, authority);
  if (config.type !== 'multi-repo')
    throw refuse(
      'not-found',
      `Project ${workspaceId} is not a multi-repo project`,
    );
  if (config.temporary !== true)
    throw refuse('not-temporary', `Project ${workspaceId} is not temporary`);
}

export function applyCompositionPromotionTo(
  config: WorkspaceConfigFile,
  decision: CompositionPromotionDecision,
): void {
  config.sourceRepoPath = decision.sourceRepoPath;
  delete config.temporary;
  delete config.temporarySourceWorkspaceIds;
  delete config.temporaryRepoIdentityKeys;
}

export function applyWorkspaceIndexDecisionTo(
  entries: WorkspaceIndexEntry[],
  authority: W5RecordReadAuthority,
  decision: WorkspaceIndexDecision,
): WorkspaceIndexEntry[] | null {
  if (decision.kind === 'workspace.conversion.index') {
    const target = entries.find((entry) => entry.id === decision.workspaceId);
    if (!target)
      throw new WorkspaceTypeConversionRefusedError(
        'not-found',
        `Project ${decision.workspaceId} not found`,
      );
    return entries.map((entry) =>
      entry === target ? { ...entry, type: decision.type } : entry,
    );
  }
  if (authority === 'unreadable') return null;
  switch (decision.kind) {
    case 'composition.temporary.index': {
      if (authority === 'partial') return null;
      const { entry } = decision;
      if (entries.some((current) => current.id === entry.id))
        throw refuse('identity-changed', `Project ${entry.id} already exists`);
      return [
        ...entries,
        {
          id: entry.id,
          name: entry.name,
          type: entry.type,
          color: entry.color,
          collapsed: entry.collapsed,
          order: entries.length,
        },
      ];
    }
    case 'composition.promote.index': {
      const target = entries.find((entry) => entry.id === decision.workspaceId);
      if (!target || target.type !== 'multi-repo')
        throw refuse(
          'not-found',
          `Project ${decision.workspaceId} is not a multi-repo project`,
        );
      return entries.map((entry) =>
        entry === target ? { ...entry, name: decision.name } : entry,
      );
    }
  }
}

export function applyWorkspaceOwnerDecisionTo(
  decision: WorkspaceOwnerDecision,
): {
  detachedOwner?: WorkspaceDetachedOwner;
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
} {
  return {
    owner: decision.owner,
    ownershipTransfer: decision.ownershipTransfer,
    ...(Object.prototype.hasOwnProperty.call(decision, 'detachedOwner')
      ? { detachedOwner: decision.detachedOwner }
      : {}),
  };
}

export function decideOrganizationOwnerRefresh(
  current: WorkspaceOwnershipSnapshot,
  decision: OrganizationOwnerRefreshDecision,
): {
  held?: OrganizationOwnerBinding;
  replacement: WorkspaceOwnerDecision | null;
} {
  const { owner } = decision;
  const persisted =
    current.owner?.type === 'organization' ? current.owner : undefined;
  if (
    !persisted ||
    persisted.organizationId !== owner.organizationId ||
    persisted.projectId !== owner.projectId ||
    persisted.instanceId !== owner.instanceId
  )
    return { replacement: null };
  if (persisted.bindingGeneration >= owner.bindingGeneration)
    return { held: persisted, replacement: null };
  return {
    held: owner,
    replacement: {
      kind: 'ownership.owner',
      owner,
      ownershipTransfer: current.ownershipTransfer,
    },
  };
}

export function rebindHookExecutionContexts(
  hooks: WorkspaceConfigFile['hooks'],
  previousContext: string,
  nextContext: string,
  scope: string,
): string[] {
  if (hooks === undefined) return [];
  const rebound: string[] = [];
  for (const [trigger, actions] of Object.entries(hooks)) {
    const executableActions = actions ?? [];
    for (let index = 0; index < executableActions.length; index += 1) {
      const action = executableActions[index];
      if (action === undefined) continue;
      if (action.type !== 'pipeline' && action.type !== 'chat') continue;
      if (
        action.type === 'chat' &&
        action.localPluginSelectionOverlay === true &&
        action.localExecutionContextOverlay !== true
      )
        continue;
      if (
        action.executionContext !== undefined &&
        action.executionContext !== previousContext
      )
        continue;
      action.executionContext = nextContext;
      rebound.push(`${scope}:${trigger}:${index}`);
    }
  }
  return rebound;
}

export function applyHookExecutionContextsRebindTo(
  config: WorkspaceConfigFile,
  decision: HookExecutionContextsRebindDecision,
): string[] {
  const ids = rebindHookExecutionContexts(
    config.hooks,
    decision.previousContext,
    decision.nextContext,
    'workspace-root',
  );
  for (const repo of config.repos)
    ids.push(
      ...rebindHookExecutionContexts(
        repo.hooks,
        decision.previousContext,
        decision.nextContext,
        `workspace-repo:${repo.id}`,
      ),
    );
  return ids;
}

export function checkAdoptedWorkspaceRelease(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  decision: AdoptedWorkspaceReleaseDecision,
): AdoptedWorkspaceReleaseCheck {
  if (read.authority === 'absent') return 'absent';
  if (read.ownerMalformed) return 'owner-unreadable';
  const owner = config.owner;
  return owner?.type === 'organization' &&
    owner.instanceId === decision.instanceId
    ? 'bound'
    : 'bound-elsewhere';
}

export function applyAdoptedWorkspaceIndexReleaseTo(
  entries: WorkspaceIndexEntry[],
  decision: AdoptedWorkspaceIndexReleaseDecision,
): WorkspaceIndexEntry[] | null {
  const remaining = entries.filter(
    (entry) => entry.id !== decision.workspaceId,
  );
  return remaining.length === entries.length ? null : remaining;
}

export function applyOrganizationPrivateMemoryTo(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  decision: OrganizationPrivateMemoryDecision,
): OrganizationPrivateMemoryStatus {
  if (
    read.authority === 'absent' ||
    read.memoryMalformed ||
    read.ownerMalformed
  )
    return 'refused';
  const owner = config.owner;
  if (
    owner?.type !== 'organization' ||
    owner.organizationId !== decision.organizationId ||
    owner.projectId !== decision.projectId
  )
    return 'refused';
  if (
    config.privateMemory === decision.privateMemory &&
    config.privateMemoryManagedBy === 'organization'
  )
    return 'unchanged';
  config.privateMemory = decision.privateMemory;
  config.privateMemoryManagedBy = 'organization';
  return 'recorded';
}

export type CoworkWorkspaceRecordRefusal =
  | 'invalid-request'
  | 'not-found'
  | 'index-unavailable'
  | 'configuration-unavailable'
  | 'identity-changed'
  | 'activity-unavailable';
export class CoworkWorkspaceRecordRefusedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly reason: CoworkWorkspaceRecordRefusal,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'CoworkWorkspaceRecordRefusedError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        configurable: true,
        writable: true,
      });
  }
}
function refuseCowork(
  reason: CoworkWorkspaceRecordRefusal,
  message: string,
): never {
  throw new CoworkWorkspaceRecordRefusedError(reason, message);
}
const COWORK_IDENTITY_IN_USE = 'The local workspace id is already in use';
export function admitCoworkIndex(
  authority: W5RecordReadAuthority,
  unserved?: Error,
): void {
  if (authority !== 'ok' && authority !== 'absent') {
    refuseCowork(
      'index-unavailable',
      unserved?.message ?? 'The workspace index is unavailable',
    );
  }
}

export function coworkConfigFor(item: CoworkSidebarItem): WorkspaceConfigFile {
  return {
    version: 1,
    type: 'cowork',
    repos: [],
    externalPath: item.externalPath,
    cowork: item.cowork,
    defaultPluginSelections: item.defaultPluginSelections,
    installedFromTemplateExternalId: item.installedFromTemplateExternalId,
    seededFromBlueprintExternalId: item.seededFromBlueprintExternalId,
    owner: item.owner,
  };
}
export function coworkEntryFor(item: CoworkSidebarItem): WorkspaceIndexEntry {
  return {
    id: item.id,
    name: item.name,
    type: 'cowork',
    color: item.color,
    collapsed: item.collapsed,
    order: item.order,
  };
}
export function projectedCoworkItem(
  entry: WorkspaceIndexEntry,
  config: WorkspaceConfigFile,
): CoworkSidebarItem {
  return { ...config, ...entry, type: 'cowork' };
}
export function sameCoworkOwner(
  owner: WorkspaceOwnerBinding | undefined,
  expected: WorkspaceOwnerBinding,
): boolean {
  return (
    owner?.type === 'organization' &&
    expected.type === 'organization' &&
    owner.organizationId === expected.organizationId &&
    owner.projectId === expected.projectId
  );
}

export const COWORK_FIELDS = [
  'createdAt',
  'description',
  'defaultModel',
  'defaultPresetId',
  'presets',
  'archiveRetentionDays',
  'autoArchiveDays',
  'starterPrompts',
  'startPage',
] as const satisfies ReadonlyArray<keyof CoworkWorkspaceSettings>;

export function withUnknownCoworkFields(
  rawCowork: unknown,
  config: WorkspaceConfigFile,
): CoworkWorkspaceSettings {
  const known: ReadonlySet<string> = new Set(COWORK_FIELDS);
  const unknown =
    isRecord(rawCowork) && !Array.isArray(rawCowork)
      ? Object.fromEntries(
          Object.entries(rawCowork).filter(([key]) => !known.has(key)),
        )
      : {};
  const settings: CoworkWorkspaceSettings = { ...unknown, ...config.cowork };
  if (config.cowork !== undefined) config.cowork = settings;
  return settings;
}

export interface CoworkIndexContext {
  entry: WorkspaceIndexEntry | undefined;
  count: number;
  color: string;
}

export function allocateCoworkMigrationTo(
  entries: WorkspaceIndexEntry[],
  decision: CoworkMigrationDecision,
  nextColor: string,
): { id: string; entries?: WorkspaceIndexEntry[] } {
  let id = decision.candidateId;
  let suffix = 2;
  let entry = entries.find((candidate) => candidate.id === id);
  while (entry && entry.type !== 'cowork') {
    id = `${decision.candidateId}-${suffix++}`;
    entry = entries.find((candidate) => candidate.id === id);
  }
  if (entry) return { id };
  const item: CoworkSidebarItem = {
    id,
    name: decision.name,
    type: 'cowork',
    color: decision.color ?? nextColor,
    collapsed: false,
    order: entries.length,
    cowork: decision.cowork,
  };
  return { id, entries: [...entries, coworkEntryFor(item)] };
}

export function applyCoworkMigrationManifestTo(
  config: WorkspaceConfigFile,
  current: CoworkWorkspaceSettings,
  decision: CoworkMigrationManifestDecision,
): void {
  const next = { ...current, ...decision.cowork };
  for (const key of COWORK_FIELDS)
    if (decision.cowork?.[key] === undefined) delete next[key];
  config.type = 'cowork';
  config.repos = [];
  config.cowork = Object.keys(next).length > 0 ? next : undefined;
}

export function pipelineExecutionIds(
  ids: readonly unknown[] | undefined,
): string[] {
  return (ids ?? []).filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
}

export function markWorktreePipelineResultsSeen(
  worktree: WorktreeData,
  change: { seen: readonly string[]; unseen: readonly string[] },
): { worktree: WorktreeData; newlySeen: string[] } {
  const current = pipelineExecutionIds(worktree.seenPipelineExecutionIds);
  const unseen = new Set(change.unseen);
  const kept = current.filter((id) => !unseen.has(id));
  const keptSet = new Set(kept);
  const newlySeen: string[] = [];
  for (const id of pipelineExecutionIds(change.seen)) {
    if (keptSet.has(id)) continue;
    keptSet.add(id);
    newlySeen.push(id);
  }
  const next = [...kept, ...newlySeen];
  const unchanged =
    next.length === current.length &&
    next.every((id, index) => id === current[index]) &&
    (next.length > 0 || worktree.seenPipelineExecutionIds === undefined);
  if (unchanged) return { worktree, newlySeen };
  const updated: WorktreeData = { ...worktree };
  if (next.length > 0) updated.seenPipelineExecutionIds = next;
  else delete updated.seenPipelineExecutionIds;
  return { worktree: updated, newlySeen };
}

const COWORK_NOT_FOUND = 'Chat project not found';
const COWORK_STAGED_UNAVAILABLE = 'The staged Cowork workspace is unavailable';

export function coworkCreationTaken(
  entries: WorkspaceIndexEntry[],
  decision: CoworkCreationAllocationDecision,
): Set<string> {
  return new Set([...entries.map((entry) => entry.id), ...decision.pendingIds]);
}

export function coworkCreationItemFor(
  id: string,
  index: Omit<CoworkIndexContext, 'entry'>,
  decision: CoworkCreationAllocationDecision,
): CoworkSidebarItem {
  return {
    id,
    name: decision.name,
    type: 'cowork',
    color: index.color,
    collapsed: false,
    order: index.count,
    externalPath: decision.externalPath,
    installedFromTemplateExternalId: decision.installedFromTemplateExternalId,
    cowork: { createdAt: decision.createdAt, archiveRetentionDays: 7 },
    ...(decision.owner ? { owner: decision.owner } : {}),
  };
}

export function applyCoworkCreationIndexTo(
  entries: WorkspaceIndexEntry[],
  decision: CoworkCreationDecision,
): WorkspaceIndexEntry[] {
  if (entries.some((entry) => entry.id === decision.item.id))
    refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
  return [...entries, coworkEntryFor(decision.item)];
}

export function coworkCreationScaffolds(
  decision: CoworkCreationDecision,
): boolean {
  return !decision.item.externalPath;
}

export function applyCoworkCreationManifestTo(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  decision: CoworkCreationManifestDecision,
): void {
  if (read.authority !== 'absent')
    refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
  Object.assign(config, coworkConfigFor(decision.item));
}

export function admitCoworkStageEntry(
  entries: WorkspaceIndexEntry[],
  decision: CoworkStageDecision,
): WorkspaceIndexEntry | undefined {
  const indexed = entries.find((entry) => entry.id === decision.item.id);
  if (indexed && indexed.type !== 'cowork')
    refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
  return indexed;
}

export function admitCoworkStageManifest(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  decision: CoworkStageDecision,
): void {
  if (
    read.authority !== 'absent' &&
    (config.type !== 'cowork' ||
      read.ownerMalformed ||
      !sameCoworkOwner(config.owner, decision.owner))
  )
    refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
}

export function applyCoworkStageManifestTo(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  indexed: boolean,
  decision: CoworkStageDecision,
): boolean {
  if (read.authority !== 'absent') {
    config.owner = decision.owner;
    return false;
  }
  if (indexed) refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
  Object.assign(config, coworkConfigFor(decision.item));
  config.ownershipTransfer = undefined;
  return true;
}

export function admitCoworkPublishEntry(
  entries: WorkspaceIndexEntry[],
  decision: CoworkPublishDecision,
): WorkspaceIndexEntry | undefined {
  const entry = entries.find(
    (candidate) => candidate.id === decision.workspaceId,
  );
  if (entry && entry.type !== 'cowork')
    refuseCowork('identity-changed', COWORK_IDENTITY_IN_USE);
  return entry;
}

export function admitCoworkPublishManifest(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
  decision: CoworkPublishDecision,
): void {
  if (
    read.authority === 'absent' ||
    config.type !== 'cowork' ||
    read.ownerMalformed ||
    !sameCoworkOwner(config.owner, decision.owner)
  )
    refuseCowork('configuration-unavailable', COWORK_STAGED_UNAVAILABLE);
}

export function applyCoworkPublishManifestTo(
  config: WorkspaceConfigFile,
  index: CoworkIndexContext,
  decision: CoworkPublishDecision,
): CoworkPublishOutcome {
  const { entry } = index;
  const alreadyPublished =
    entry?.name === decision.name &&
    config.owner?.type === 'organization' &&
    decision.owner.type === 'organization' &&
    config.owner.instanceId === decision.owner.instanceId &&
    config.owner.bindingGeneration === decision.owner.bindingGeneration;
  const item = projectedCoworkItem(
    entry ?? {
      id: decision.workspaceId,
      name: decision.name,
      type: 'cowork',
      color: index.color,
      collapsed: false,
      order: index.count,
    },
    config,
  );
  item.name = decision.name;
  item.owner = decision.owner;
  if (!alreadyPublished) {
    config.owner = decision.owner;
    config.ownershipTransfer = undefined;
  }
  return { item, changed: !alreadyPublished };
}

export function applyCoworkPublishIndexTo(
  entries: WorkspaceIndexEntry[],
  entry: WorkspaceIndexEntry | undefined,
  outcome: CoworkPublishOutcome,
): WorkspaceIndexEntry[] | undefined {
  if (!outcome.changed) return undefined;
  return entry
    ? entries.map((candidate) =>
        candidate === entry ? { ...entry, name: outcome.item.name } : candidate,
      )
    : [...entries, coworkEntryFor(outcome.item)];
}

export function admitCoworkMetadataEntry(
  entries: WorkspaceIndexEntry[],
  decision: CoworkMetadataDecision,
): WorkspaceIndexEntry {
  const entry = entries.find(
    (candidate) =>
      candidate.id === decision.workspaceId && candidate.type === 'cowork',
  );
  if (!entry) refuseCowork('not-found', COWORK_NOT_FOUND);
  return entry;
}

export function admitCoworkMetadataManifest(
  config: WorkspaceConfigFile,
  read: W5ManifestRead,
): void {
  if (read.authority === 'absent' || config.type !== 'cowork')
    refuseCowork('not-found', COWORK_NOT_FOUND);
}

export function applyCoworkMetadataTo(
  config: WorkspaceConfigFile,
  settings: CoworkWorkspaceSettings,
  decision: CoworkMetadataDecision,
): void {
  switch (decision.kind) {
    case 'cowork.metadata.import':
      if (decision.cowork !== undefined) {
        const next = { ...settings, ...decision.cowork };
        for (const key of COWORK_FIELDS) {
          if (decision.cowork[key] === undefined) delete next[key];
        }
        config.cowork = next;
      }
      if (decision.defaultPluginSelections !== undefined)
        config.defaultPluginSelections = decision.defaultPluginSelections;
      return;
    case 'cowork.metadata.install':
      config.installedFromTemplateExternalId = decision.externalId;
      config.installedFromTemplateContentHash = decision.contentHash;
      config.cowork = settings;
      return;
    case 'cowork.metadata.blueprint':
      config.seededFromBlueprintExternalId = decision.externalId;
      config.cowork = settings;
      return;
  }
}

export function applyCoworkMetadataIndexTo(
  entries: WorkspaceIndexEntry[],
  entry: WorkspaceIndexEntry,
  decision: CoworkMetadataDecision,
): WorkspaceIndexEntry[] | undefined {
  if (decision.kind !== 'cowork.metadata.import') return undefined;
  const { name, color } = decision;
  if (name === undefined && color === undefined) return undefined;
  return entries.map((candidate) =>
    candidate === entry
      ? {
          ...entry,
          ...(name !== undefined ? { name: name.trim() } : {}),
          ...(color !== undefined ? { color } : {}),
        }
      : candidate,
  );
}

export function checkCoworkDiscardIndex(
  authority: W5RecordReadAuthority,
  entries: WorkspaceIndexEntry[],
  decision: CoworkDiscardDecision,
): Exclude<CoworkDiscardStatus, 'removed' | 'kept'> | null {
  if (authority !== 'ok' && authority !== 'absent') return 'index-unavailable';
  if (entries.some((entry) => entry.id === decision.workspaceId))
    return 'published';
  return null;
}

export function discardsCoworkStaging(
  read: CoworkDiscardManifestRead,
  decision: CoworkDiscardDecision,
): boolean {
  return (
    read.authority === 'ok' &&
    !read.ownerMalformed &&
    read.type === 'cowork' &&
    read.owner?.type === 'organization' &&
    read.owner.projectId === decision.projectId
  );
}

export function applyWorktreeBranchRename(
  current: WorktreeData,
  decision: WorktreeBranchRenameDecision,
): WorktreeData {
  return applyWorktreeBranchChange(
    current,
    decision.branchName,
    decision.updatesSidebarBranch,
  );
}

export function applyArchiveRestoreRecordTo(
  worktrees: WorktreeData[],
  decision: ArchiveRestoreRecordDecision,
): { worktrees: WorktreeData[]; decided: ArchiveRestoreRecordDecided } {
  const existing = worktrees.find(
    (worktree) => worktree.uuid === decision.worktree.uuid,
  );
  if (!existing)
    return {
      worktrees: [...worktrees, decision.worktree],
      decided: { status: 'recorded', worktree: decision.worktree },
    };
  return {
    worktrees,
    decided: {
      status:
        existing.createdAt === decision.worktree.createdAt &&
        existing.displayName === decision.worktree.displayName
          ? 'already-recorded'
          : 'identity-changed',
      worktree: existing,
    },
  };
}

export function applyArchiveRestoreRemovalTo(
  worktrees: WorktreeData[],
  decision: ArchiveRestoreRemovalDecision,
): { worktrees: WorktreeData[]; removed: boolean } {
  const destination = worktrees.find(
    (worktree) => worktree.uuid === decision.worktree.uuid,
  );
  if (!destination || !isSameIncarnation(destination, decision.worktree))
    return { worktrees, removed: false };
  return {
    worktrees: worktrees.filter((worktree) => worktree !== destination),
    removed: true,
  };
}

export type SplitRecordRefusal =
  | 'invalid-request'
  | 'identity-changed'
  | 'not-found'
  | 'worktrees-unavailable'
  | 'index-unavailable';

export class SplitRecordRefusedError extends Error {
  constructor(
    readonly reason: SplitRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'SplitRecordRefusedError';
  }
}

export function splitReservationNotFound(
  workspaceId: string,
  worktreeId: string,
): SplitRecordRefusedError {
  return new SplitRecordRefusedError(
    'not-found',
    `Split destination reservation ${workspaceId}/${worktreeId} disappeared before promotion.`,
  );
}

export function applySplitDestinationTo(
  workspaceId: string,
  rows: WorktreeData[],
  decision: SplitDestinationDecision,
  recentlyRemoved: boolean,
): WorktreeData[] {
  const identity = decision.worktree;
  const identityId = identity.uuid;
  const current = rows.find((row) => row.uuid === identityId);
  if (current && current.createdAt !== identity.createdAt)
    throw new SplitRecordRefusedError(
      'identity-changed',
      `Destination worktree id "${identityId}" is already reserved.`,
    );
  if (!current && recentlyRemoved)
    throw splitReservationNotFound(workspaceId, identityId);
  switch (decision.kind) {
    case 'split.destination.reserve':
      return current ? rows : [...rows, decision.worktree];
    case 'split.destination.recovery': {
      const recovered: WorktreeData = {
        ...(current ?? decision.fallbackWorktree),
        splitRecoveryRequired: true,
        healthIssue: decision.healthIssue,
      };
      delete recovered.hidden;
      recovered.setupPhase = undefined;
      return current
        ? rows.map((row) => (row === current ? recovered : row))
        : [...rows, recovered];
    }
    case 'split.destination.promote': {
      if (!current) throw splitReservationNotFound(workspaceId, identityId);
      const ready: WorktreeData = {
        ...current,
        branchName: decision.branchName,
        setupPhase: 'git-ready',
      };
      delete ready.splitRecoveryRequired;
      return rows.map((row) => (row === current ? ready : row));
    }
    case 'split.destination.archive': {
      const recorded: WorktreeData = current
        ? { ...current, branchName: decision.worktree.branchName }
        : { ...decision.worktree };
      if (decision.worktree.status !== undefined)
        recorded.status = decision.worktree.status;
      delete recorded.hidden;
      delete recorded.setupPhase;
      delete recorded.splitRecoveryRequired;
      return current
        ? rows.map((row) => (row === current ? recorded : row))
        : [...rows, recorded];
    }
  }
}

export function removesSplitDestination(
  row: WorktreeData,
  decision: SplitDestinationRemovalDecision,
): boolean {
  return (
    row.uuid === decision.worktree.uuid &&
    row.createdAt === decision.worktree.createdAt
  );
}

export type WorkspaceSourceRepoRefusal =
  | 'invalid-request'
  | 'not-found'
  | 'temporary'
  | 'already-initialized'
  | 'configuration-unavailable';

export class WorkspaceSourceRepoRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceSourceRepoRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceSourceRepoRefusedError';
  }
}

export type WorkspaceTypeConversionRefusal =
  | 'not-found'
  | 'organization-owned'
  | 'has-worktrees'
  | 'no-source-repository'
  | 'configuration-unavailable'
  | 'worktrees-unavailable';

export class WorkspaceTypeConversionRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceTypeConversionRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceTypeConversionRefusedError';
  }
}

export function admitSourceInitializationRecord(
  workspaceId: string,
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
): void {
  if (authority === 'absent')
    throw new WorkspaceSourceRepoRefusedError(
      'not-found',
      `Project ${workspaceId} not found`,
    );
  if (config.sourceRepoPath)
    throw new WorkspaceSourceRepoRefusedError(
      'already-initialized',
      'Project already has a source repository',
    );
}

export function applySourceInitializationTo(
  config: WorkspaceConfigFile,
  decision: SourceInitializationDecision,
  pipelineBindingsEnabled: boolean,
): void {
  const localized = new Map(
    decision.repositories.map((repo) => [repo.id, repo]),
  );
  config.repos = config.repos.map((repo) => {
    const decided = localized.get(repo.id);
    if (!decided) return repo;
    return decided.source === 'manifest'
      ? {
          ...repo,
          source: 'manifest',
          manifestUrl: decided.manifestUrl,
          scripts: undefined,
          hooks: sourceInitializationHookOverlays(
            repo.hooks,
            pipelineBindingsEnabled,
          ),
        }
      : { ...repo, source: 'local', manifestUrl: undefined };
  });
  config.scripts = undefined;
  config.hooks = sourceInitializationHookOverlays(
    config.hooks,
    pipelineBindingsEnabled,
  );
  config.sourceRepoPath = decision.sourceRepoPath;
}

export function applyWorkspaceConversionManifestTo(
  workspaceId: string,
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
  decision: WorkspaceConversionManifestDecision,
): void {
  if (authority === 'absent')
    throw new WorkspaceTypeConversionRefusedError(
      'not-found',
      `Project ${workspaceId} not found`,
    );
  for (const key of decision.clear) Reflect.set(config, key, undefined);
  Object.assign(config, decision.config);
}

export function sourceInitializationHookOverlays(
  hooks: WorkspaceConfigFile['hooks'],
  pipelineBindingsEnabled: boolean,
): HookOverrides | undefined {
  const normalized = normalizeHookInputMap(hooks);
  if (!normalized) {
    return undefined;
  }

  const overlays: HookOverrides = {};
  for (const [triggerName, actions] of Object.entries(normalized)) {
    if (actions === null) {
      overlays[triggerName] = null;
      continue;
    }
    if (!Array.isArray(actions)) {
      continue;
    }

    const actionOverlays: HookAction[] = actions.flatMap(
      (action): HookAction[] => {
        if (
          action.type === 'pipeline' &&
          action.executionContext !== undefined &&
          pipelineBindingsEnabled
        ) {
          return [
            {
              type: 'pipeline',
              source: action.source,
              id: action.id,
              executionContext: action.executionContext,
              localExecutionContextOverlay: true,
            },
          ];
        }
        if (action.type !== 'chat') return [];
        const hasExecutionContext =
          action.executionContext !== undefined && pipelineBindingsEnabled;
        const hasLocalPluginState =
          action.pluginSelections ||
          action.promptReferences?.some(
            (reference) =>
              reference.kind === 'plugin' &&
              reference.plugin.kind === 'installed',
          );
        return hasExecutionContext || hasLocalPluginState
          ? [
              {
                type: 'chat',
                prompt: action.prompt,
                ...(hasExecutionContext
                  ? {
                      executionContext: action.executionContext,
                      localExecutionContextOverlay: true as const,
                    }
                  : {}),
                ...(hasLocalPluginState
                  ? {
                      localPluginSelectionOverlay: true as const,
                      localPluginSelectionOverlayKey:
                        getChatHookActionOverlayKey(action),
                    }
                  : {}),
                ...(action.pluginSelections
                  ? { pluginSelections: action.pluginSelections }
                  : {}),
                ...(action.promptReferences
                  ? { promptReferences: action.promptReferences }
                  : {}),
              },
            ]
          : [];
      },
    );
    if (actionOverlays.length > 0) {
      overlays[triggerName] = actionOverlays;
    }
  }

  return Object.keys(overlays).length > 0 ? overlays : undefined;
}

export function applySourceChangeTargetRecordTo(
  rows: WorktreeData[],
  decision: SourceChangeTargetRecordDecision,
): WorktreeData[] {
  if (
    rows.some(
      (row) =>
        row.uuid === decision.worktree.uuid ||
        worktreeNameOf(row) === worktreeNameOf(decision.worktree),
    )
  ) {
    throw new Error(
      `Project worktree ${worktreeNameOf(decision.worktree)} already exists`,
    );
  }
  return [...rows, decision.worktree];
}

export function removesSourceChangeTarget(
  row: WorktreeData,
  decision: SourceChangeTargetRemovalDecision,
): boolean {
  return row.uuid === decision.worktreeId;
}

export function applySourceChangeBindingsTo(
  config: WorkspaceConfigFile,
  authority: W5RecordReadAuthority,
  decision: SourceChangeBindingsDecision,
): boolean {
  if (authority === 'absent') return false;
  const current = syncSourceChangeRepoBindings(config.repos, decision);
  if (!current.updated) return false;
  config.repos = current.repos;
  return true;
}

export function applyArchiveJournalTo(
  row: WorktreeData,
  decision: ArchiveJournalDecision,
): WorktreeData {
  if (decision.kind === 'worktree.archive.journal.record')
    return decision.workspaceKind === 'single-repo'
      ? { ...row, pendingArchiveBranchDeletion: decision.pendingBranchDeletion }
      : {
          ...row,
          pendingArchiveBranchDeletions: decision.pendingBranchDeletions,
        };
  if (decision.workspaceKind === 'single-repo') {
    const { pendingArchiveBranchDeletion: _cleared, ...kept } = row;
    void _cleared;
    return kept;
  }
  const { pendingArchiveBranchDeletions: _cleared, ...kept } = row;
  void _cleared;
  return kept;
}

export function removesArchivedWorktree(
  row: WorktreeData,
  worktreeId: string,
): boolean {
  return row.uuid === worktreeId;
}
