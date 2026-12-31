import type {
  SidebarItem,
  WorkspaceReadinessIssue,
  WorkspaceReadinessIssueCode,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import {
  isSavedReferenceOfWorktreeRow,
  savedReferencesOfWorktreeRow,
} from '@canopy/desktop-shared/lib/worktree-saved-references';
import type { ChatTab } from '@/stores/chat/types';
import { workspaceReadinessIssueKey } from '@/lib/workspaceReadinessIssueKey';
import { shouldShowWorktreeMergedState } from '@/lib/worktreeMergedState';

export interface LaunchedReadinessFix {
  workspaceId: string;
  issueKey: string;
  issueCode: WorkspaceReadinessIssueCode;
  baseWorktreeId?: string;
  worktreeId: string;
  chatId: string;
  launchedAt: string;
}

export const WORKSPACE_READINESS_LAUNCHES_STORAGE_KEY =
  'canopy.workspaceReadiness.launchedFixes.v1';

const STORAGE_VERSION = 1;

const ISSUE_CODES: readonly WorkspaceReadinessIssueCode[] = [
  'configure-scripts',
  'configure-hooks',
  'configure-agent-instructions',
  'recovery-required',
];

function isIssueCode(value: string): value is WorkspaceReadinessIssueCode {
  return ISSUE_CODES.some((code) => code === value);
}

export type LaunchedReadinessFixes = Readonly<
  Record<string, LaunchedReadinessFix>
>;

export function workspaceReadinessLaunchKey(
  workspaceId: string,
  baseWorktreeId: string | undefined,
  issueKey: string,
): string {
  return JSON.stringify([workspaceId, baseWorktreeId ?? null, issueKey]);
}

export function launchedReadinessFixKey(record: LaunchedReadinessFix): string {
  return workspaceReadinessLaunchKey(
    record.workspaceId,
    record.baseWorktreeId,
    record.issueKey,
  );
}

export function isSameLaunchedReadinessFix(
  left: LaunchedReadinessFix,
  right: LaunchedReadinessFix,
): boolean {
  return (
    launchedReadinessFixKey(left) === launchedReadinessFixKey(right) &&
    left.worktreeId === right.worktreeId &&
    left.chatId === right.chatId &&
    left.launchedAt === right.launchedAt
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRecord(value: unknown): LaunchedReadinessFix | null {
  if (!isRecordObject(value)) return null;
  const {
    workspaceId,
    issueKey,
    issueCode,
    baseWorktreeId,
    worktreeId,
    chatId,
    launchedAt,
  } = value;
  if (
    !nonEmptyString(workspaceId) ||
    !nonEmptyString(issueKey) ||
    !nonEmptyString(issueCode) ||
    !nonEmptyString(worktreeId) ||
    !nonEmptyString(chatId) ||
    !nonEmptyString(launchedAt)
  ) {
    return null;
  }
  if (!isIssueCode(issueCode)) return null;
  if (baseWorktreeId !== undefined && !nonEmptyString(baseWorktreeId)) {
    return null;
  }
  if (Number.isNaN(Date.parse(launchedAt))) return null;
  return {
    workspaceId,
    issueKey,
    issueCode,
    ...(baseWorktreeId === undefined ? {} : { baseWorktreeId }),
    worktreeId,
    chatId,
    launchedAt,
  };
}

export function parseLaunchedReadinessFixes(
  raw: string | null,
): LaunchedReadinessFixes {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (
    !isRecordObject(parsed) ||
    parsed.version !== STORAGE_VERSION ||
    !Array.isArray(parsed.records)
  ) {
    return {};
  }
  const records: Record<string, LaunchedReadinessFix> = {};
  for (const entry of parsed.records) {
    const record = parseRecord(entry);
    if (record) records[launchedReadinessFixKey(record)] = record;
  }
  return records;
}

export function serializeLaunchedReadinessFixes(
  records: LaunchedReadinessFixes,
): string {
  return JSON.stringify({
    version: STORAGE_VERSION,
    records: Object.values(records),
  });
}

export function launchedReadinessFixesForTarget(
  records: LaunchedReadinessFixes,
  workspaceId: string,
  baseWorktreeId: string | undefined,
  resolver?: WorkspaceReadinessLaunchResolver,
): LaunchedReadinessFix[] {
  if (resolver) {
    return resolver
      .forTarget(records, workspaceId, baseWorktreeId)
      .map((launch) => launch.saved.record);
  }
  return Object.values(records).filter(
    (record) =>
      record.workspaceId === workspaceId &&
      record.baseWorktreeId === baseWorktreeId,
  );
}

export function resolvedLaunchedReadinessFixes(
  snapshot: readonly LaunchedReadinessFix[],
  reportedIssues: readonly WorkspaceReadinessIssue[],
): LaunchedReadinessFix[] {
  const reported = new Set(reportedIssues.map(workspaceReadinessIssueKey));
  return snapshot.filter((record) => !reported.has(record.issueKey));
}

export interface WorkspaceReadinessLaunchInventory {
  projects: readonly SidebarItem[];
  completeProjects?: readonly SidebarItem[];
  readStartedAt?: number;
  complete: boolean;
  failedWorkspaceIds: ReadonlySet<string>;
  prStatuses: Readonly<Record<string, WorktreePrStatus | null>>;
}

export interface SavedReadinessLaunchIdentity {
  key: string;
  record: LaunchedReadinessFix;
}

export interface CurrentReadinessLaunchRoute {
  workspaceId: string;
  baseWorktreeId?: string;
  worktreeId: string;
  worktree: WorktreeData;
}

export type WorkspaceReadinessLaunchResolution =
  | {
      kind: 'live';
      saved: SavedReadinessLaunchIdentity;
      current: CurrentReadinessLaunchRoute;
    }
  | { kind: 'not-live'; saved: SavedReadinessLaunchIdentity };

export interface WorkspaceReadinessLaunchResolver {
  findWorktree(
    workspaceId: string,
    savedWorktreeId: string,
  ): WorktreeData | undefined;
  resolve(
    record: LaunchedReadinessFix,
    storeKey?: string,
  ): WorkspaceReadinessLaunchResolution;
  findForTarget(
    records: LaunchedReadinessFixes,
    workspaceId: string,
    baseWorktreeId: string | undefined,
    issueKey: string,
  ): WorkspaceReadinessLaunchResolution | undefined;
  forTarget(
    records: LaunchedReadinessFixes,
    workspaceId: string,
    baseWorktreeId: string | undefined,
  ): readonly WorkspaceReadinessLaunchResolution[];
}

export function createWorkspaceReadinessLaunchResolver(
  projects: readonly SidebarItem[],
): WorkspaceReadinessLaunchResolver {
  const worktreesBySavedReference = new Map<
    string,
    Map<string, WorktreeData>
  >();
  const worktreesByCurrentId = new Map<string, Map<string, WorktreeData>>();

  for (const project of projects) {
    if (project.type === 'cowork') continue;
    const savedRows = new Map<string, WorktreeData>();
    const currentRows = new Map<string, WorktreeData>();
    for (const worktree of project.worktrees) {
      currentRows.set(worktree.uuid, worktree);
      for (const savedReference of savedReferencesOfWorktreeRow(worktree)) {
        savedRows.set(savedReference, worktree);
      }
    }
    worktreesBySavedReference.set(project.id, savedRows);
    worktreesByCurrentId.set(project.id, currentRows);
  }

  const findWorktree = (
    workspaceId: string,
    savedWorktreeId: string,
  ): WorktreeData | undefined => {
    const worktree = worktreesBySavedReference
      .get(workspaceId)
      ?.get(savedWorktreeId);
    return worktree && isSavedReferenceOfWorktreeRow(worktree, savedWorktreeId)
      ? worktree
      : undefined;
  };

  const baseReferences = (
    workspaceId: string,
    baseWorktreeId: string | undefined,
  ): readonly (string | undefined)[] => {
    if (baseWorktreeId === undefined) return [undefined];
    const baseWorktree =
      worktreesByCurrentId.get(workspaceId)?.get(baseWorktreeId) ??
      findWorktree(workspaceId, baseWorktreeId);
    return baseWorktree
      ? savedReferencesOfWorktreeRow(baseWorktree)
      : [baseWorktreeId];
  };

  const resolve = (
    record: LaunchedReadinessFix,
    storeKey = launchedReadinessFixKey(record),
  ): WorkspaceReadinessLaunchResolution => {
    const saved: SavedReadinessLaunchIdentity = { key: storeKey, record };
    const worktree = findWorktree(record.workspaceId, record.worktreeId);
    if (!worktree) return { kind: 'not-live', saved };

    const baseWorktree =
      record.baseWorktreeId === undefined
        ? undefined
        : findWorktree(record.workspaceId, record.baseWorktreeId);
    return {
      kind: 'live',
      saved,
      current: {
        workspaceId: record.workspaceId,
        ...(baseWorktree ? { baseWorktreeId: baseWorktree.uuid } : {}),
        worktreeId: worktree.uuid,
        worktree,
      },
    };
  };

  return {
    findWorktree,
    resolve,
    findForTarget: (records, workspaceId, baseWorktreeId, issueKey) => {
      for (const savedBaseId of baseReferences(workspaceId, baseWorktreeId)) {
        const key = workspaceReadinessLaunchKey(
          workspaceId,
          savedBaseId,
          issueKey,
        );
        const record = records[key];
        if (record) return resolve(record, key);
      }
      return undefined;
    },
    forTarget: (records, workspaceId, baseWorktreeId) => {
      const launches: WorkspaceReadinessLaunchResolution[] = [];
      const savedBaseIds = new Set(baseReferences(workspaceId, baseWorktreeId));
      for (const [key, record] of Object.entries(records)) {
        if (
          record.workspaceId === workspaceId &&
          savedBaseIds.has(record.baseWorktreeId)
        ) {
          launches.push(resolve(record, key));
        }
      }
      return launches;
    },
  };
}

export function readinessLaunchRoute(
  launch: WorkspaceReadinessLaunchResolution,
): { workspaceId: string; worktreeId: string } {
  return launch.kind === 'live'
    ? {
        workspaceId: launch.current.workspaceId,
        worktreeId: launch.current.worktreeId,
      }
    : {
        workspaceId: launch.saved.record.workspaceId,
        worktreeId: launch.saved.record.worktreeId,
      };
}

export function isLaunchedReadinessFixObsolete(
  record: LaunchedReadinessFix,
  inventory: WorkspaceReadinessLaunchInventory,
  resolver?: WorkspaceReadinessLaunchResolver,
  completeResolver?: WorkspaceReadinessLaunchResolver,
): boolean {
  const currentResolver =
    resolver ?? createWorkspaceReadinessLaunchResolver(inventory.projects);
  const resolution = currentResolver.resolve(record);
  if (resolution.kind === 'live') {
    const { worktree } = resolution.current;
    const live = inventory.prStatuses[`${record.workspaceId}/${worktree.uuid}`];
    return shouldShowWorktreeMergedState(
      worktree.status,
      live === undefined ? worktree.lastKnownPrStatus : live,
    );
  }
  if (
    !inventory.complete ||
    inventory.failedWorkspaceIds.has(record.workspaceId) ||
    (inventory.readStartedAt !== undefined &&
      inventory.readStartedAt <= Date.parse(record.launchedAt))
  ) {
    return false;
  }
  const authoritativeResolver =
    completeResolver ??
    createWorkspaceReadinessLaunchResolver(
      inventory.completeProjects ?? inventory.projects,
    );
  return authoritativeResolver.resolve(record).kind === 'not-live';
}

export type LaunchedReadinessFixStatus =
  | 'in-progress'
  | 'ready-to-review'
  | 'unknown'
  | 'needs-attention'
  | 'chat-missing';

export interface LaunchedReadinessFixStatusInput {
  worktree: Pick<WorktreeData, 'setupPhase'> | undefined;
  tab:
    | Pick<
        ChatTab,
        | 'status'
        | 'queuedMessages'
        | 'sendingLease'
        | 'pendingTurn'
        | 'pendingUserMessages'
      >
    | undefined;
  chatsHydrated: boolean;
  sendPending: boolean;
  sendFailed: boolean;
}

export function resolveLaunchedReadinessFixStatus({
  worktree,
  tab,
  chatsHydrated,
  sendPending,
  sendFailed,
}: LaunchedReadinessFixStatusInput): LaunchedReadinessFixStatus {
  if (sendFailed || tab?.status === 'error') return 'needs-attention';
  if (sendPending || worktree?.setupPhase === 'git-pending') {
    return 'in-progress';
  }
  if (tab) {
    const working =
      tab.status === 'streaming' ||
      tab.queuedMessages.length > 0 ||
      tab.sendingLease?.state === 'pending' ||
      tab.pendingTurn !== undefined ||
      (tab.pendingUserMessages?.length ?? 0) > 0;
    if (working) return 'in-progress';
    return chatsHydrated ? 'ready-to-review' : 'unknown';
  }
  return chatsHydrated ? 'chat-missing' : 'unknown';
}

export function workspaceReadinessLaunchNoun(
  issue: Pick<WorkspaceReadinessIssue, 'code' | 'title'>,
): string {
  switch (issue.code) {
    case 'configure-agent-instructions':
      return 'Agent instructions';
    case 'configure-scripts':
      return 'Setup and launch scripts';
    case 'configure-hooks':
      return 'Repository hooks';
    default:
      return issue.title;
  }
}

export function launchDestinationLabel(
  worktree: Pick<WorktreeData, 'label' | 'branchName'> | undefined,
): string | undefined {
  const label = worktree?.label?.trim();
  if (label) return label;
  const branch = worktree?.branchName.trim();
  return branch ? branch : undefined;
}
