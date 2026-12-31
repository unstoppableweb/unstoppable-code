import { createStore } from 'zustand/vanilla';
import type {
  PairedComputerState,
  PairedComputerUpdate,
  PairedComputersApi,
  RemoteHostUpdateStatus,
} from '@canopy/desktop-shared/types';
import {
  parseRemoteControlRepositoryIdentity,
  type RemoteControlWorkspaceLayout,
} from '@canopy/protocol/remote-control/shell';
import type { OrgProjectPlaceholderState } from '@canopy/protocol/org-projects';
import { readProjectedSidebarItemGroups } from '@canopy/protocol/sidebar';
import type { PairedSnapshotWorkspace } from '@canopy/desktop-shared/lib/project-groups';
import type { SnapshotWorktree } from '@canopy/ui-app';
import {
  forgetPairedTaskCatalogs,
  forgetPairedPersistentModels,
  publishPairedComputerProviderAvailability,
  pairedTaskCatalogKey,
  publishPairedTaskCatalog,
  readPairedProviderAvailability,
} from '@/stores/chat/paired-computer/model-catalog';
import {
  readModelCatalogPayload,
  type ModelCatalog,
} from '@canopy/protocol/models';
import {
  isPairedAccountUnconfirmed,
  pairedReadFence,
  subscribePairedAccountConfirmed,
} from '@/stores/chat/paired-computer/account-generation';

export type PairedSidebarComputerStatus =
  | 'connected'
  | 'connecting'
  | 'needs-update';

export interface PairedSidebarTask {
  readonly localId: string;
  readonly workspaceLocalId: string;
  readonly branch: string;
  readonly label?: string;
  readonly displayName?: string;
  readonly order?: number;
  readonly createdAt?: string;
  readonly hidden?: boolean;
  readonly pinned?: boolean;
}

export type PairedSidebarTaskLive = Pick<
  SnapshotWorktree,
  | 'isStreaming'
  | 'busy'
  | 'isRunningRun'
  | 'pipelineStatus'
  | 'backgroundTasks'
  | 'awaitingApproval'
  | 'hasUnread'
  | 'status'
  | 'lastActivityAt'
>;

export interface PairedSidebarStructure {
  readonly workspaces: readonly PairedSnapshotWorkspace[];
  readonly tasks: readonly PairedSidebarTask[];
}

export interface PairedSidebarComputer {
  readonly deviceId: string;
  readonly name: string;
  readonly status: PairedSidebarComputerStatus;
  readonly structure: PairedSidebarStructure | null;
  readonly live: ReadonlyMap<string, PairedSidebarTaskLive>;
  readonly toolApprovals: ReadonlySet<string>;
  readonly update: RemoteHostUpdateStatus | null;
  readonly organize: boolean;
  readonly organizeGroups: boolean;
}

export interface PairedSidebarStructureEntry {
  readonly name: string;
  readonly structure: PairedSidebarStructure | null;
}

export interface PairedSidebarState {
  readonly computers: ReadonlyMap<string, PairedSidebarComputer>;
  readonly structures: ReadonlyMap<string, PairedSidebarStructureEntry>;
}

const EMPTY_LIVE: ReadonlyMap<string, PairedSidebarTaskLive> = new Map();
const EMPTY_TASK_IDS: ReadonlySet<string> = new Set();

export const MAX_PAIRED_SNAPSHOT_WORKSPACES = 256;
export const MAX_PAIRED_SNAPSHOT_TASKS = 4096;

export function pairedTaskKey(
  workspaceLocalId: string,
  taskLocalId: string,
): string {
  return `${workspaceLocalId}\0${taskLocalId}`;
}

export const pairedSidebarStore = createStore<PairedSidebarState>(() => ({
  computers: new Map(),
  structures: new Map(),
}));

function sameStructures(
  a: PairedSidebarState['structures'],
  b: PairedSidebarState['structures'],
): boolean {
  if (a.size !== b.size) return false;
  for (const [deviceId, entry] of a) {
    const other = b.get(deviceId);
    if (
      other === undefined ||
      other.name !== entry.name ||
      other.structure !== entry.structure
    )
      return false;
  }
  return true;
}

function writeComputers(
  next: ReadonlyMap<string, PairedSidebarComputer>,
): void {
  const previous = pairedSidebarStore.getState();
  const structures = new Map(
    Array.from(next, ([deviceId, computer]) => [
      deviceId,
      {
        name: computer.name,
        structure:
          computer.status === 'needs-update' ? null : computer.structure,
      },
    ]),
  );
  pairedSidebarStore.setState({
    computers: next,
    structures: sameStructures(previous.structures, structures)
      ? previous.structures
      : structures,
  });
}

function updateComputer(
  deviceId: string,
  update: (
    current: PairedSidebarComputer | undefined,
  ) => PairedSidebarComputer | null,
): void {
  const computers = pairedSidebarStore.getState().computers;
  const current = computers.get(deviceId);
  const next = update(current);
  if (next === current || (next === null && current === undefined)) return;
  const copy = new Map(computers);
  if (next === null) copy.delete(deviceId);
  else copy.set(deviceId, next);
  writeComputers(copy);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LIVE_KEYS = [
  'isStreaming',
  'busy',
  'isRunningRun',
  'pipelineStatus',
  'backgroundTasks',
  'awaitingApproval',
  'hasUnread',
  'status',
  'lastActivityAt',
] as const satisfies readonly (keyof PairedSidebarTaskLive)[];

function sameUpdateStatus(
  a: RemoteHostUpdateStatus | null,
  b: RemoteHostUpdateStatus | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.target === b.target &&
    a.hostVersion === b.hostVersion &&
    a.localVersion === b.localVersion &&
    a.hostFlavor === b.hostFlavor &&
    a.localFlavor === b.localFlavor &&
    a.phase === b.phase &&
    a.reason === b.reason &&
    a.progress === b.progress &&
    a.detail === b.detail &&
    a.waitingForChats === b.waitingForChats &&
    a.requestedBy === b.requestedBy &&
    a.canCancel === b.canCancel
  );
}

function sameLive(a: PairedSidebarTaskLive, b: PairedSidebarTaskLive): boolean {
  return LIVE_KEYS.every((key) => a[key] === b[key]);
}

function sameTask(a: PairedSidebarTask, b: PairedSidebarTask): boolean {
  return (
    a.localId === b.localId &&
    a.workspaceLocalId === b.workspaceLocalId &&
    a.branch === b.branch &&
    a.label === b.label &&
    a.displayName === b.displayName &&
    a.order === b.order &&
    a.createdAt === b.createdAt &&
    a.hidden === b.hidden &&
    a.pinned === b.pinned
  );
}

function workspaceSignature(workspace: PairedSnapshotWorkspace): string {
  return JSON.stringify([
    workspace.localId,
    workspace.name,
    workspace.type,
    workspace.layout ?? null,
    workspace.color ?? null,
    workspace.owner ?? null,
    workspace.repositoryIdentity ?? null,
    workspace.placeholder ?? null,
    workspace.sharedFrom ?? null,
    workspace.itemGroups ?? null,
  ]);
}

function sameWorkspaces(
  a: readonly PairedSnapshotWorkspace[],
  b: readonly PairedSnapshotWorkspace[],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left === undefined ||
      right === undefined ||
      workspaceSignature(left) !== workspaceSignature(right)
    )
      return false;
  }
  return true;
}

function sameTasks(
  a: readonly PairedSidebarTask[],
  b: readonly PairedSidebarTask[],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined || right === undefined || !sameTask(left, right))
      return false;
  }
  return true;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalPipelineStatus(
  value: unknown,
): SnapshotWorktree['pipelineStatus'] {
  return value === 'running' ||
    value === 'unseen' ||
    value === 'unseen-failure' ||
    value === 'paused'
    ? value
    : undefined;
}

function readTask(
  value: unknown,
): { task: PairedSidebarTask; live: PairedSidebarTaskLive } | null {
  if (!isRecord(value)) return null;
  const { localId, workspaceLocalId, branch } = value;
  if (
    typeof localId !== 'string' ||
    typeof workspaceLocalId !== 'string' ||
    typeof branch !== 'string'
  )
    return null;
  return {
    task: {
      localId,
      workspaceLocalId,
      branch,
      label: optionalString(value.label),
      displayName: optionalString(value.displayName),
      order: optionalNumber(value.order),
      createdAt: optionalString(value.createdAt),
      hidden: optionalBoolean(value.hidden),
      ...(value.pinned === true ? { pinned: true } : {}),
    },
    live: {
      isStreaming: optionalBoolean(value.isStreaming),
      busy: optionalBoolean(value.busy),
      isRunningRun: optionalBoolean(value.isRunningRun),
      pipelineStatus: optionalPipelineStatus(value.pipelineStatus),
      backgroundTasks: optionalNumber(value.backgroundTasks),
      awaitingApproval: optionalBoolean(value.awaitingApproval),
      hasUnread: optionalBoolean(value.hasUnread),
      status: optionalString(value.status),
      lastActivityAt: optionalString(value.lastActivityAt),
    },
  };
}

const PLACEHOLDER_STATES: Record<OrgProjectPlaceholderState, true> = {
  'ready-to-set-up': true,
  'choose-folder': true,
  'needs-github-access': true,
  offline: true,
  'access-changed': true,
  'not-local': true,
};

function isPlaceholderState(
  value: unknown,
): value is OrgProjectPlaceholderState {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(PLACEHOLDER_STATES, value)
  );
}

function readWorkspaceOwner(
  value: unknown,
): { valid: true; owner: PairedSnapshotWorkspace['owner'] } | { valid: false } {
  if (value === undefined) return { valid: true, owner: undefined };
  if (!isRecord(value)) return { valid: false };
  if (value.type === 'personal')
    return { valid: true, owner: { type: 'personal' } };
  if (
    value.type === 'organization' &&
    typeof value.organizationId === 'string' &&
    typeof value.projectId === 'string'
  ) {
    return {
      valid: true,
      owner: {
        type: 'organization',
        organizationId: value.organizationId,
        projectId: value.projectId,
      },
    };
  }
  if (
    value.type === 'cloud-organization' &&
    typeof value.organizationId === 'string'
  ) {
    return {
      valid: true,
      owner: {
        type: 'cloud-organization',
        organizationId: value.organizationId,
      },
    };
  }
  return { valid: false };
}

function readWorkspacePlaceholder(
  value: unknown,
):
  | { valid: true; placeholder: PairedSnapshotWorkspace['placeholder'] }
  | { valid: false } {
  if (value === undefined) return { valid: true, placeholder: undefined };
  if (
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    !isPlaceholderState(value.state)
  )
    return { valid: false };
  return {
    valid: true,
    placeholder: { projectId: value.projectId, state: value.state },
  };
}

function readWorkspaceLayout(
  value: unknown,
):
  | { valid: true; layout: RemoteControlWorkspaceLayout | undefined }
  | { valid: false } {
  if (value === undefined) return { valid: true, layout: undefined };
  if (value === 'tree' || value === 'flat')
    return { valid: true, layout: value };
  return { valid: false };
}

function readSnapshotWorkspace(value: unknown): PairedSnapshotWorkspace | null {
  if (
    !isRecord(value) ||
    typeof value.localId !== 'string' ||
    value.localId.length === 0 ||
    typeof value.name !== 'string' ||
    (value.type !== 'single-repo' &&
      value.type !== 'multi-repo' &&
      value.type !== 'cowork')
  )
    return null;
  const layout = readWorkspaceLayout(value.layout);
  if (!layout.valid) return null;
  if (value.color !== undefined && typeof value.color !== 'string') return null;
  if (value.sharedFrom !== undefined && typeof value.sharedFrom !== 'boolean')
    return null;
  const owner = readWorkspaceOwner(value.owner);
  if (!owner.valid) return null;
  const placeholder = readWorkspacePlaceholder(value.placeholder);
  if (!placeholder.valid) return null;
  const repositoryIdentity =
    value.repositoryIdentity === undefined
      ? undefined
      : parseRemoteControlRepositoryIdentity(value.repositoryIdentity);
  if (
    value.repositoryIdentity !== undefined &&
    repositoryIdentity === undefined
  )
    return null;
  return {
    localId: value.localId,
    name: value.name,
    type: value.type,
    ...(layout.layout === undefined ? {} : { layout: layout.layout }),
    ...(value.color === undefined ? {} : { color: value.color }),
    ...(owner.owner === undefined ? {} : { owner: owner.owner }),
    ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
    ...(placeholder.placeholder === undefined
      ? {}
      : { placeholder: placeholder.placeholder }),
    ...(value.sharedFrom === true ? { sharedFrom: true } : {}),
    ...itemGroupsOf(value.itemGroups),
  };
}

function itemGroupsOf(
  value: unknown,
): Pick<PairedSnapshotWorkspace, 'itemGroups'> {
  if (value === undefined) return {};
  const itemGroups = readProjectedSidebarItemGroups(value);
  return itemGroups.length === 0 ? {} : { itemGroups };
}

export function applyPairedSnapshot(
  deviceId: string,
  reply: unknown,
  onError?: (error: unknown) => void,
): void {
  if (
    !isRecord(reply) ||
    !Array.isArray(reply.workspaces) ||
    !Array.isArray(reply.worktrees)
  )
    return;
  const workspacesTruncated =
    reply.workspaces.length > MAX_PAIRED_SNAPSHOT_WORKSPACES;
  const tasksTruncated = reply.worktrees.length > MAX_PAIRED_SNAPSHOT_TASKS;
  if (workspacesTruncated || tasksTruncated) {
    onError?.(
      new Error(
        `Truncated oversized paired snapshot from ${deviceId}: ${reply.workspaces.length} workspaces (cap ${MAX_PAIRED_SNAPSHOT_WORKSPACES}), ${reply.worktrees.length} tasks (cap ${MAX_PAIRED_SNAPSHOT_TASKS})`,
      ),
    );
  }
  const workspaceLimit = Math.min(
    reply.workspaces.length,
    MAX_PAIRED_SNAPSHOT_WORKSPACES,
  );
  const workspaces: PairedSnapshotWorkspace[] = [];
  const keptWorkspaceIds = new Set<string>();
  for (let index = 0; index < workspaceLimit; index += 1) {
    const workspace = readSnapshotWorkspace(reply.workspaces[index]);
    if (workspace === null) return;
    workspaces.push(workspace);
    keptWorkspaceIds.add(workspace.localId);
  }
  const taskLimit = Math.min(reply.worktrees.length, MAX_PAIRED_SNAPSHOT_TASKS);
  const tasks: PairedSidebarTask[] = [];
  const liveByKey = new Map<string, PairedSidebarTaskLive>();
  for (let index = 0; index < taskLimit; index += 1) {
    const read = readTask(reply.worktrees[index]);
    if (read === null) continue;
    if (
      workspacesTruncated &&
      !keptWorkspaceIds.has(read.task.workspaceLocalId)
    )
      continue;
    const key = pairedTaskKey(read.task.workspaceLocalId, read.task.localId);
    if (liveByKey.has(key)) continue;
    tasks.push(read.task);
    liveByKey.set(key, read.live);
  }
  updateComputer(deviceId, (current) => {
    if (current === undefined) return null;
    const previous = current.structure;
    const structure =
      previous !== null &&
      sameWorkspaces(previous.workspaces, workspaces) &&
      sameTasks(previous.tasks, tasks)
        ? previous
        : { workspaces, tasks };
    const live = new Map<string, PairedSidebarTaskLive>();
    let liveChanged = current.live.size !== liveByKey.size;
    for (const [key, entry] of liveByKey) {
      const kept = current.live.get(key);
      if (kept !== undefined && sameLive(kept, entry)) live.set(key, kept);
      else {
        live.set(key, entry);
        liveChanged = true;
      }
    }
    if (structure === previous && !liveChanged) return current;
    return {
      ...current,
      structure,
      live: liveChanged ? live : current.live,
    };
  });
}

export function pairedComputerUnavailableReason(
  status: PairedSidebarComputerStatus,
): string | undefined {
  if (status === 'connecting') return 'connecting';
  if (status === 'needs-update') return 'needs an update';
  return undefined;
}

export function pairedSidebarStatus(
  state: PairedComputerState,
): PairedSidebarComputerStatus | null {
  switch (state.status) {
    case 'connected':
      return state.capabilities.includes('sidebar')
        ? 'connected'
        : 'needs-update';
    case 'needs-update':
      return 'needs-update';
    case 'idle':
    case 'connecting':
      return 'connecting';
    case 'unavailable':
      return state.reason === 'error' ? 'connecting' : null;
  }
}

export interface PairedComputerToFollow {
  readonly deviceId: string;
  readonly name: string;
}

const SNAPSHOT_CHANNEL = 'desktop:session-snapshot';
const SNAPSHOT_STALE_CHANNEL = 'desktop:session-snapshot-stale';
const APPROVALS_CAPABILITY = 'approvals';
const ORGANIZE_CAPABILITY = 'organize';
const ORGANIZE_GROUPS_CAPABILITY = 'organizeGroups';
const PENDING_APPROVALS_CHANNEL = 'approval:pending-requests';
const APPROVAL_REQUEST_CHANNEL = 'approval:request';
const APPROVAL_GONE_CHANNELS: ReadonlySet<string> = new Set([
  'approval:cancelled',
  'approval:auto-resolved',
]);
const DEFAULT_APPROVAL_JOURNAL_LIMIT = 512;
const DEFAULT_PENDING_APPROVALS_LIMIT = 512;
const DEFAULT_APPROVAL_READ_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_APPROVAL_RESYNCS = 1;

export interface PairedComputersSidebarFollowerOptions {
  readonly approvalJournalLimit?: number;
  readonly approvalReadTimeoutMs?: number;
  readonly isSessionEnded?: (deviceId: string) => boolean;
}

const MAX_APPROVAL_ID_LENGTH = 256;

function isBoundedApprovalId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_APPROVAL_ID_LENGTH
  );
}

function readApprovalRequest(
  value: unknown,
): { requestId: string; taskKey: string } | null {
  if (!isRecord(value)) return null;
  const { requestId, projectId, worktreeId } = value;
  return isBoundedApprovalId(requestId) &&
    isBoundedApprovalId(projectId) &&
    isBoundedApprovalId(worktreeId)
    ? { requestId, taskKey: pairedTaskKey(projectId, worktreeId) }
    : null;
}

function requestIdOf(value: unknown): string | null {
  return isRecord(value) && isBoundedApprovalId(value.requestId)
    ? value.requestId
    : null;
}

type ApprovalChange =
  | {
      readonly kind: 'add';
      readonly requestId: string;
      readonly taskKey: string;
    }
  | { readonly kind: 'remove'; readonly requestId: string };

function applyApprovalChange(
  approvals: Map<string, string>,
  change: ApprovalChange,
): void {
  if (change.kind === 'add') approvals.set(change.requestId, change.taskKey);
  else approvals.delete(change.requestId);
}

function sameTaskIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export interface PairedAvailabilityTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

const availabilityTargets = new Map<string, PairedAvailabilityTarget>();
const availabilityRegistrations = new Map<
  string,
  { readonly target: PairedAvailabilityTarget }[]
>();
const availabilityTargetListeners = new Set<(deviceId: string) => void>();

function settleAvailabilityTarget(deviceId: string): void {
  const list = availabilityRegistrations.get(deviceId) ?? [];
  const next = list.length === 0 ? null : list[list.length - 1].target;
  const current = availabilityTargets.get(deviceId) ?? null;
  if (
    current?.workspaceLocalId === next?.workspaceLocalId &&
    current?.worktreeLocalId === next?.worktreeLocalId
  )
    return;
  if (next === null) availabilityTargets.delete(deviceId);
  else availabilityTargets.set(deviceId, { ...next });
  publishPairedComputerProviderAvailability(deviceId, undefined);
  for (const listener of availabilityTargetListeners) listener(deviceId);
}

export function registerPairedAvailabilityTarget(
  deviceId: string,
  target: PairedAvailabilityTarget,
): () => void {
  const registration = { target };
  const list = availabilityRegistrations.get(deviceId) ?? [];
  availabilityRegistrations.set(deviceId, [...list, registration]);
  settleAvailabilityTarget(deviceId);
  return (): void => {
    const rest = (availabilityRegistrations.get(deviceId) ?? []).filter(
      (each) => each !== registration,
    );
    if (rest.length > 0) availabilityRegistrations.set(deviceId, rest);
    else availabilityRegistrations.delete(deviceId);
    settleAvailabilityTarget(deviceId);
  };
}

const MAX_PAIRED_THINKING_LEVELS = 16;

const boundedLevels = <T>(levels: readonly T[] | undefined): T[] | undefined =>
  levels === undefined
    ? undefined
    : [...new Set(levels)].slice(0, MAX_PAIRED_THINKING_LEVELS);

function boundedCatalog(
  catalog: ModelCatalog | undefined,
): ModelCatalog | undefined {
  return catalog?.map((row) => ({
    ...row,
    ...(row.supportedThinkingLevels === undefined
      ? {}
      : {
          supportedThinkingLevels: boundedLevels(row.supportedThinkingLevels),
        }),
    ...(row.harnessChoices === undefined
      ? {}
      : {
          harnessChoices: row.harnessChoices.map((choice) =>
            choice.supportedThinkingLevels === undefined
              ? choice
              : {
                  ...choice,
                  supportedThinkingLevels: boundedLevels(
                    choice.supportedThinkingLevels,
                  ),
                },
          ),
        }),
  }));
}

const taskKey = (task: PairedAvailabilityTarget): string =>
  pairedTaskCatalogKey(task.workspaceLocalId, task.worktreeLocalId);

function persistentChatModels(
  task: PairedAvailabilityTarget,
  rows: unknown,
): ReadonlyMap<string, string> {
  const models = new Map<string, string>();
  if (!Array.isArray(rows)) return models;
  for (const row of rows) {
    if (
      isRecord(row) &&
      row.scope === 'worktree' &&
      row.workspaceLocalId === task.workspaceLocalId &&
      row.worktreeLocalId === task.worktreeLocalId &&
      row.codexPersistentAvailable === true &&
      row.providerType === 'codex' &&
      row.modelSelectionMode !== 'auto' &&
      typeof row.chatId === 'string' &&
      typeof row.model === 'string'
    )
      models.set(row.chatId, row.model);
  }
  return models;
}

function registeredTasks(deviceId: string): PairedAvailabilityTarget[] {
  const tasks = new Map<string, PairedAvailabilityTarget>();
  for (const { target } of availabilityRegistrations.get(deviceId) ?? [])
    tasks.set(taskKey(target), target);
  return [...tasks.values()];
}

export function readPairedAvailabilityAgain(deviceId: string): void {
  for (const listener of availabilityTargetListeners) listener(deviceId);
}

interface Followed {
  name: string;
  holdId: string | null;
  stopped: boolean;
  dropped: boolean;
  reading: boolean;
  readAgain: boolean;
  readingTasks: Map<string, boolean>;
  readingApprovals: boolean;
  readApprovalsAgain: boolean;
  connected: boolean;
  connectionEpoch: number;
  persistentServed: boolean;
  approvalsServed: boolean;
  approvals: Map<string, string>;
  approvalJournal: ApprovalChange[] | null;
  approvalJournalOverflowed: boolean;
  approvalReadTimer: ReturnType<typeof setTimeout> | null;
  approvalResyncs: number;
  unsubscribe: () => void;
}

const RESTART_PHASES: ReadonlySet<RemoteHostUpdateStatus['phase']> = new Set([
  'waiting',
  'restarting',
  'not-back',
]);

function updatingThroughRestart(deviceId: string): boolean {
  const computer = pairedSidebarStore.getState().computers.get(deviceId);
  return (
    computer?.status === 'needs-update' &&
    computer.update !== null &&
    RESTART_PHASES.has(computer.update.phase)
  );
}

export function isPairedCoworkWorkspace(
  deviceId: string,
  workspaceLocalId: string,
): boolean {
  return (
    pairedSidebarStore
      .getState()
      .computers.get(deviceId)
      ?.structure?.workspaces.some(
        (workspace) =>
          workspace.localId === workspaceLocalId && workspace.type === 'cowork',
      ) === true
  );
}

export class PairedComputersSidebarFollower {
  private readonly followed = new Map<string, Followed>();
  private disposed = false;

  private readonly approvalJournalLimit: number;
  private readonly approvalReadTimeoutMs: number;
  private readonly isSessionEnded: (deviceId: string) => boolean;
  private readonly offAvailabilityTarget: () => void;

  constructor(
    private readonly api: PairedComputersApi,
    private readonly onError: (error: unknown) => void,
    options?: PairedComputersSidebarFollowerOptions,
  ) {
    this.approvalJournalLimit = Math.max(
      1,
      options?.approvalJournalLimit ?? DEFAULT_APPROVAL_JOURNAL_LIMIT,
    );
    this.approvalReadTimeoutMs = Math.max(
      1,
      options?.approvalReadTimeoutMs ?? DEFAULT_APPROVAL_READ_TIMEOUT_MS,
    );
    this.isSessionEnded = options?.isSessionEnded ?? ((): boolean => false);
    const onTarget = (deviceId: string): void => {
      const entry = this.followed.get(deviceId);
      if (entry?.connected === true) this.readAvailability(deviceId, entry);
    };
    availabilityTargetListeners.add(onTarget);
    const offConfirmed = subscribePairedAccountConfirmed(() => {
      for (const deviceId of this.followed.keys()) onTarget(deviceId);
    });
    this.offAvailabilityTarget = (): void => {
      availabilityTargetListeners.delete(onTarget);
      offConfirmed();
    };
  }

  follow(computers: readonly PairedComputerToFollow[]): void {
    if (this.disposed) return;
    const wanted = new Map(computers.map((each) => [each.deviceId, each]));
    for (const deviceId of Array.from(this.followed.keys()))
      if (!wanted.has(deviceId) && !updatingThroughRestart(deviceId))
        this.stop(deviceId);
    for (const computer of wanted.values()) {
      const current = this.followed.get(computer.deviceId);
      if (current === undefined) this.start(computer);
      else if (current.name !== computer.name) {
        current.name = computer.name;
        updateComputer(computer.deviceId, (entry) =>
          entry === undefined || entry.name === computer.name
            ? (entry ?? null)
            : { ...entry, name: computer.name },
        );
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    for (const deviceId of Array.from(this.followed.keys()))
      this.stop(deviceId);
    this.disposed = true;
    this.offAvailabilityTarget();
    writeComputers(new Map());
  }

  private start(computer: PairedComputerToFollow, joinOnly = false): void {
    const { deviceId } = computer;
    const entry: Followed = {
      name: computer.name,
      holdId: null,
      stopped: false,
      dropped: false,
      reading: false,
      readAgain: false,
      readingTasks: new Map(),
      readingApprovals: false,
      readApprovalsAgain: false,
      connected: false,
      connectionEpoch: 0,
      persistentServed: false,
      approvalsServed: false,
      approvals: new Map(),
      approvalJournal: null,
      approvalJournalOverflowed: false,
      approvalReadTimer: null,
      approvalResyncs: 0,
      unsubscribe: () => undefined,
    };
    this.followed.set(deviceId, entry);
    updateComputer(deviceId, () => ({
      deviceId,
      name: computer.name,
      status: 'connecting',
      structure: null,
      live: EMPTY_LIVE,
      toolApprovals: EMPTY_TASK_IDS,
      update: null,
      organize: false,
      organizeGroups: false,
    }));
    const offState = this.api.onStateChanged(deviceId, (state) => {
      this.applyState(deviceId, entry, state);
    });
    const offUpdate = this.api.onUpdate(deviceId, (update) => {
      this.applyUpdate(deviceId, entry, update);
    });
    entry.unsubscribe = (): void => {
      offState();
      offUpdate();
    };
    (joinOnly
      ? this.api.hold(deviceId, { joinOnly })
      : this.api.hold(deviceId)
    ).then(
      (result) => {
        if (entry.stopped || entry.dropped) {
          this.releaseHold(result.holdId);
          return;
        }
        entry.holdId = result.holdId;
        this.applyState(deviceId, entry, result.state);
      },
      (error: unknown) => {
        if (entry.stopped) return;
        this.onError(error);
        this.drop(deviceId, entry);
      },
    );
  }

  private releaseHold(holdId: string): void {
    this.api.release(holdId).then(undefined, this.onError);
  }

  private letGo(entry: Followed): void {
    entry.unsubscribe();
    entry.readAgain = false;
    entry.readApprovalsAgain = false;
    if (entry.approvalReadTimer !== null) {
      clearTimeout(entry.approvalReadTimer);
      entry.approvalReadTimer = null;
    }
    entry.approvalJournal = null;
    if (entry.holdId !== null) this.releaseHold(entry.holdId);
    entry.holdId = null;
  }

  private stop(deviceId: string): void {
    const entry = this.followed.get(deviceId);
    if (entry === undefined) return;
    this.followed.delete(deviceId);
    entry.stopped = true;
    if (entry.dropped) entry.unsubscribe();
    else this.letGo(entry);
    updateComputer(deviceId, () => null);
    publishPairedComputerProviderAvailability(deviceId, undefined);
    forgetPairedTaskCatalogs(deviceId);
  }

  private drop(deviceId: string, entry: Followed): void {
    if (entry.dropped || entry.stopped) return;
    entry.dropped = true;
    this.letGo(entry);
    updateComputer(deviceId, () => null);
    publishPairedComputerProviderAvailability(deviceId, undefined);
    forgetPairedTaskCatalogs(deviceId);
    entry.unsubscribe = this.api.onStateChanged(deviceId, (state) => {
      if (state.status !== 'connected' || this.isSessionEnded(deviceId)) return;
      entry.unsubscribe();
      this.followed.delete(deviceId);
      this.start({ deviceId, name: entry.name }, true);
    });
  }

  private applyState(
    deviceId: string,
    entry: Followed,
    state: PairedComputerState,
  ): void {
    if (entry.stopped || entry.dropped) return;
    const status = pairedSidebarStatus(state);
    if (status === null) {
      this.drop(deviceId, entry);
      return;
    }
    const update = state.status === 'needs-update' ? state.update : null;
    const organize =
      state.status === 'connected' &&
      state.capabilities.includes(ORGANIZE_CAPABILITY);
    const organizeGroups =
      organize && state.capabilities.includes(ORGANIZE_GROUPS_CAPABILITY);
    updateComputer(deviceId, (current) =>
      current === undefined ||
      (current.status === status &&
        sameUpdateStatus(current.update, update) &&
        current.organize === organize &&
        current.organizeGroups === organizeGroups)
        ? (current ?? null)
        : { ...current, status, update, organize, organizeGroups },
    );
    if (state.status === 'connected')
      entry.approvalsServed = state.capabilities.includes(APPROVALS_CAPABILITY);
    const connected = status === 'connected';
    entry.persistentServed =
      state.status === 'connected' && state.codexPersistentEffort === true;
    if (entry.connected && !connected) {
      entry.connectionEpoch += 1;
      publishPairedComputerProviderAvailability(deviceId, undefined);
      forgetPairedTaskCatalogs(deviceId);
    }
    entry.connected = connected;
    if (connected) {
      this.read(deviceId, entry);
      this.readAvailability(deviceId, entry);
    }
  }

  private applyUpdate(
    deviceId: string,
    entry: Followed,
    update: PairedComputerUpdate,
  ): void {
    if (entry.stopped || entry.dropped) return;
    if (update.type === 'push' && entry.approvalsServed) {
      if (update.channel === APPROVAL_REQUEST_CHANNEL) {
        const request = readApprovalRequest(update.args[0]);
        if (request !== null)
          this.changeApprovals(deviceId, entry, { kind: 'add', ...request });
        return;
      }
      if (APPROVAL_GONE_CHANNELS.has(update.channel)) {
        const requestId = requestIdOf(update.args[0]);
        if (requestId !== null)
          this.changeApprovals(deviceId, entry, { kind: 'remove', requestId });
        return;
      }
    }
    if (
      update.type === 'reconnected' ||
      (update.type === 'push' && update.channel === SNAPSHOT_STALE_CHANNEL)
    ) {
      entry.approvalResyncs = 0;
      forgetPairedPersistentModels(deviceId);
      this.read(deviceId, entry);
      this.readAvailability(deviceId, entry);
    }
  }

  private changeApprovals(
    deviceId: string,
    entry: Followed,
    change: ApprovalChange,
  ): void {
    if (
      change.kind === 'remove' ||
      entry.approvals.has(change.requestId) ||
      entry.approvals.size < DEFAULT_PENDING_APPROVALS_LIMIT
    ) {
      applyApprovalChange(entry.approvals, change);
    }
    if (entry.approvalJournal !== null) {
      if (entry.approvalJournal.length < this.approvalJournalLimit) {
        entry.approvalJournal.push(change);
      } else {
        entry.approvalJournalOverflowed = true;
        entry.approvalJournal = null;
      }
    }
    this.publishApprovals(deviceId, entry);
  }

  private publishApprovals(deviceId: string, entry: Followed): void {
    const taskIds = new Set(entry.approvals.values());
    updateComputer(deviceId, (current) =>
      current === undefined || sameTaskIds(current.toolApprovals, taskIds)
        ? (current ?? null)
        : { ...current, toolApprovals: taskIds },
    );
  }

  private discardPartialApprovalsAndResync(
    deviceId: string,
    entry: Followed,
    error: unknown,
    clearApprovals = true,
  ): void {
    this.onError(error);
    entry.approvalJournal = null;
    if (clearApprovals) {
      entry.approvals.clear();
      this.publishApprovals(deviceId, entry);
    }
    if (entry.approvalResyncs < MAX_CONSECUTIVE_APPROVAL_RESYNCS) {
      entry.approvalResyncs += 1;
      entry.readApprovalsAgain = true;
    }
  }

  private readApprovals(deviceId: string, entry: Followed): void {
    if (!entry.approvalsServed) {
      entry.approvalResyncs = 0;
      entry.readApprovalsAgain = false;
      if (entry.approvalReadTimer !== null) {
        clearTimeout(entry.approvalReadTimer);
        entry.approvalReadTimer = null;
      }
      entry.approvalJournal = null;
      entry.approvalJournalOverflowed = false;
      if (entry.approvals.size > 0) {
        entry.approvals.clear();
        this.publishApprovals(deviceId, entry);
      }
      return;
    }
    if (entry.readingApprovals) {
      entry.readApprovalsAgain = true;
      return;
    }
    entry.readingApprovals = true;
    entry.readApprovalsAgain = false;
    const journal: ApprovalChange[] = [];
    entry.approvalJournal = journal;
    entry.approvalJournalOverflowed = false;
    let timedOut = false;
    let settled = false;
    const clearTimerAndJournal = (): void => {
      if (entry.approvalReadTimer === timer) entry.approvalReadTimer = null;
      clearTimeout(timer);
      if (entry.approvalJournal === journal) entry.approvalJournal = null;
    };
    const timer = setTimeout(() => {
      if (settled || entry.stopped || entry.dropped || !entry.approvalsServed) {
        clearTimerAndJournal();
        return;
      }
      timedOut = true;
      clearTimerAndJournal();
      this.discardPartialApprovalsAndResync(
        deviceId,
        entry,
        new Error('Timed out reading pending approvals from paired computer'),
        entry.approvalJournalOverflowed,
      );
    }, this.approvalReadTimeoutMs);
    entry.approvalReadTimer = timer;
    this.api
      .invoke(deviceId, PENDING_APPROVALS_CHANNEL, [])
      .then(
        (reply) => {
          if (
            timedOut ||
            entry.stopped ||
            entry.dropped ||
            !entry.approvalsServed
          )
            return;
          if (entry.approvalJournalOverflowed) {
            this.discardPartialApprovalsAndResync(
              deviceId,
              entry,
              new Error(
                'Approval update journal exceeded limit during pending-requests read',
              ),
            );
            return;
          }
          if (entry.approvalJournal !== journal) return;
          if (!Array.isArray(reply)) return;
          const approvals = new Map<string, string>();
          const limit = Math.min(reply.length, DEFAULT_PENDING_APPROVALS_LIMIT);
          for (let index = 0; index < limit; index += 1) {
            const request = readApprovalRequest(reply[index]);
            if (request !== null)
              approvals.set(request.requestId, request.taskKey);
          }
          for (const change of journal) {
            if (
              change.kind === 'remove' ||
              approvals.has(change.requestId) ||
              approvals.size < DEFAULT_PENDING_APPROVALS_LIMIT
            ) {
              applyApprovalChange(approvals, change);
            }
          }
          entry.approvals = approvals;
          entry.approvalResyncs = 0;
          this.publishApprovals(deviceId, entry);
        },
        (error: unknown) => {
          if (
            timedOut ||
            entry.stopped ||
            entry.dropped ||
            !entry.approvalsServed
          )
            return;
          if (entry.approvalJournalOverflowed) {
            this.discardPartialApprovalsAndResync(deviceId, entry, error);
            return;
          }
          this.onError(error);
        },
      )
      .finally(() => {
        settled = true;
        clearTimerAndJournal();
        entry.readingApprovals = false;
        if (
          entry.readApprovalsAgain &&
          !entry.stopped &&
          !entry.dropped &&
          entry.approvalsServed
        ) {
          this.readApprovals(deviceId, entry);
        }
      });
  }

  private read(deviceId: string, entry: Followed): void {
    if (entry.reading) {
      entry.readAgain = true;
      return;
    }
    entry.reading = true;
    entry.readAgain = false;
    this.api
      .invoke(deviceId, SNAPSHOT_CHANNEL, [{}])
      .then(
        (reply) => {
          if (entry.stopped || entry.dropped) return;
          applyPairedSnapshot(deviceId, reply, this.onError);
          this.readApprovals(deviceId, entry);
        },
        (error: unknown) => {
          if (!entry.stopped && !entry.dropped) this.onError(error);
        },
      )
      .finally(() => {
        entry.reading = false;
        if (entry.readAgain && !entry.stopped && !entry.dropped)
          this.read(deviceId, entry);
      });
  }

  private readAvailability(deviceId: string, entry: Followed): void {
    for (const task of registeredTasks(deviceId))
      this.readTask(deviceId, entry, task);
  }

  private readTask(
    deviceId: string,
    entry: Followed,
    task: PairedAvailabilityTarget,
  ): void {
    const key = taskKey(task);
    if (entry.stopped || entry.dropped) return;
    if (entry.readingTasks.has(key)) {
      entry.readingTasks.set(key, true);
      return;
    }
    entry.readingTasks.set(key, false);
    const epoch = entry.connectionEpoch;
    const fence = pairedReadFence();
    const newest = availabilityTargets.get(deviceId);
    const current = (): boolean =>
      !entry.stopped &&
      !entry.dropped &&
      entry.connectionEpoch === epoch &&
      pairedReadFence() === fence &&
      !isPairedAccountUnconfirmed();
    const open = (): boolean =>
      registeredTasks(deviceId).some((each) => taskKey(each) === key);
    const forAvailability = (): boolean =>
      newest !== undefined &&
      taskKey(newest) === key &&
      availabilityTargets.get(deviceId) === newest;
    this.api
      .invoke(deviceId, SNAPSHOT_CHANNEL, [
        {
          workspaceLocalId: task.workspaceLocalId,
          worktreeLocalId: task.worktreeLocalId,
          ...(entry.persistentServed
            ? { includeChatSummaries: true, compactChats: true }
            : {}),
        },
      ])
      .then(
        (reply) => {
          if (!current()) return;
          const sent: unknown = isRecord(reply) ? reply.availableModels : [];
          const catalog = boundedCatalog(
            isRecord(reply) ? readModelCatalogPayload(reply) : undefined,
          );
          if (open())
            publishPairedTaskCatalog(
              deviceId,
              task,
              Array.isArray(sent) && sent.length > 0 && catalog?.length === 0
                ? undefined
                : catalog,
              entry.persistentServed &&
                !entry.readingTasks.get(key) &&
                isRecord(reply)
                ? persistentChatModels(task, reply.chatSummaries)
                : undefined,
            );
          if (forAvailability())
            publishPairedComputerProviderAvailability(
              deviceId,
              isRecord(reply)
                ? readPairedProviderAvailability(reply.providerAvailability)
                : undefined,
            );
        },
        (error: unknown) => {
          if (!current()) return;
          this.onError(error);
          if (open()) publishPairedTaskCatalog(deviceId, task, undefined);
          if (forAvailability())
            publishPairedComputerProviderAvailability(deviceId, undefined);
        },
      )
      .finally(() => {
        const again = entry.readingTasks.get(key) === true;
        entry.readingTasks.delete(key);
        if (again && entry.connected && open())
          this.readTask(deviceId, entry, task);
      });
  }
}
