import type { DomainEvent, SessionViewModel } from '@canopy/app-core';
import type { RemoteFilesOnlyFeature } from '@canopy/protocol/remote-control';
import {
  worktreeLocalIdFromParent,
  type RemoteControlAppAdvisorChatSummary,
  type RemoteControlAppAdvisorWorkEntry,
  type RemoteControlEntityEnvelope,
} from '@canopy/protocol/remote-control/shell';
import { isCloudLocalId } from './cloud-local-id';

type IdKind = 'container' | 'other';

type IdKey<Row> = Row extends unknown
  ? Extract<keyof Row, 'id' | `${string}Id` | `${string}Ids`>
  : never;

type IdKinds<Row> = { readonly [K in IdKey<Row>]: IdKind };

function containerKeys(kinds: object): readonly string[] {
  return Object.entries(kinds)
    .filter(([, kind]: [string, unknown]) => kind === 'container')
    .map(([key]) => key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCloudId(value: unknown): boolean {
  return typeof value === 'string' && isCloudLocalId(value);
}

function namesCloud(value: unknown, keys: readonly string[]): boolean {
  if (!isRecord(value)) return false;
  for (const key of keys) {
    const id = value[key];
    if (Array.isArray(id) ? id.some(isCloudId) : isCloudId(id)) return true;
  }
  return false;
}

function rows<Row>(kinds: IdKinds<Row>): (value: Row[]) => Row[] {
  const keys = containerKeys(kinds);
  return (value) =>
    Array.isArray(value) && value.some((row) => namesCloud(row, keys))
      ? value.filter((row) => !namesCloud(row, keys))
      : value;
}

function optionalRows<Row>(
  kinds: IdKinds<Row>,
): (value: Row[] | undefined) => Row[] | undefined {
  const guard = rows<Row>(kinds);
  return (value) => (value === undefined ? value : guard(value));
}

function record<T>(value: Record<string, T>): Record<string, T> {
  if (!isRecord(value) || !Object.keys(value).some(isCloudLocalId))
    return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !isCloudLocalId(key)),
  );
}

function optionalRecord<T>(
  value: Record<string, T> | undefined,
): Record<string, T> | undefined {
  return value === undefined ? value : record(value);
}

function same<T>(value: T): T {
  return value;
}

const IN_WORKTREE = {
  localId: 'other',
  workspaceLocalId: 'container',
  worktreeLocalId: 'container',
} as const;

const IN_CHAT = { ...IN_WORKTREE, chatId: 'container' } as const;

const CHAT_SUMMARY = {
  ...IN_CHAT,
  localId: 'container',
  selectedRepoId: 'other',
  waitingDelegationIds: 'other',
} as const;

const ORCHESTRATOR_CHAT: IdKinds<RemoteControlAppAdvisorChatSummary> = {
  ...CHAT_SUMMARY,
  workEntryId: 'container',
};

const ORCHESTRATOR_ENTRY: IdKinds<RemoteControlAppAdvisorWorkEntry> = {
  id: 'container',
};

type ViewField = keyof Required<SessionViewModel>;

type FieldGuards<K extends ViewField = ViewField> = {
  [P in K]: (value: SessionViewModel[P]) => SessionViewModel[P];
};

const FIELD_GUARDS: FieldGuards = {
  w5Recovery: same,
  backgroundService: same,
  autoDeleteAttention: optionalRows({
    id: 'other',
    workspaceId: 'container',
    worktreeId: 'container',
  }),
  providerUsage: same,
  workspaces: rows({ localId: 'container' }),
  worktrees: rows({
    localId: 'container',
    workspaceLocalId: 'container',
    branchGroupingParentWorktreeId: 'container',
    notificationSpaceId: 'other',
  }),
  chatProjects: rows({ localId: 'container' }),
  standaloneChats: rows({
    localId: 'container',
    projectLocalId: 'container',
    workEntryId: 'container',
    runningTurnId: 'other',
    waitingDelegationIds: 'other',
    workEntryNotificationSpaceId: 'other',
  }),
  scriptDescriptors: rows({ ...IN_WORKTREE, repoId: 'other' }),
  scriptRuns: rows({ ...IN_WORKTREE, repoId: 'other' }),
  hookDescriptors: rows({ ...IN_WORKTREE, repoId: 'other' }),
  hookRuns: rows({ ...IN_WORKTREE, repoId: 'other' }),
  mcpServers: optionalRows({
    ...IN_WORKTREE,
    bundleId: 'other',
    collectionId: 'other',
    configId: 'other',
    marketplaceId: 'other',
    serverId: 'other',
  }),
  plans: rows(IN_WORKTREE),
  pipelines: rows({ ...IN_WORKTREE, pipelineId: 'other' }),
  pipelineRuns: rows({
    ...IN_WORKTREE,
    parentExecutionId: 'other',
    pipelineId: 'other',
    pipelineLocalId: 'other',
  }),
  chatMessages: rows({
    workspaceLocalId: 'container',
    worktreeLocalId: 'container',
    localChatId: 'container',
    localMessageId: 'other',
    clientRequestId: 'other',
  }),
  chatTranscripts: optionalRecord,
  chatSummaries: rows(CHAT_SUMMARY),
  appAdvisorChats: optionalRows(ORCHESTRATOR_CHAT),
  appAdvisorWorkEntries: optionalRows(ORCHESTRATOR_ENTRY),
  appAdvisorItemGroups: optionalRows({
    id: 'other',
    emptyAnchorId: 'other',
    memberIds: 'other',
  }),
  todoLists: optionalRows(IN_CHAT),
  backgroundProcesses: optionalRows({
    ...IN_CHAT,
    taskId: 'other',
    toolUseId: 'other',
  }),
  watchers: optionalRows({
    id: 'other',
    projectId: 'container',
    worktreeId: 'container',
    chatId: 'container',
  }),
  terminalSessions: rows({ ...IN_WORKTREE, terminalLocalId: 'container' }),
  terminalBuffers: record,
  changedFiles: record,
  diffSnapshots: record,
  prStatuses: record,
  fileRoots: rows(IN_WORKTREE),
  fileTree: record,
  fileTreeTruncated: optionalRecord,
  fileTreeRevisionByRoot: optionalRecord,
  filePreviews: record,
  worktreeSummaries: optionalRows({ ...IN_WORKTREE, localId: 'container' }),
  viewMode: same,
  availableModels: same,
  providerAvailability: same,
  refreshing: same,
  connectionStatus: same,
};

function isGuardedField(key: string): key is ViewField {
  return Object.hasOwn(FIELD_GUARDS, key);
}

const FIELDS = Object.keys(FIELD_GUARDS).filter(isGuardedField);

function guardField<K extends ViewField>(
  guards: FieldGuards<K>,
  view: SessionViewModel,
  next: SessionViewModel,
  key: K,
): boolean {
  const value = view[key];
  const guarded = guards[key](value);
  if (guarded === value) return false;
  next[key] = guarded;
  return true;
}

export function admitHostSnapshot(view: SessionViewModel): SessionViewModel {
  const next: SessionViewModel = { ...view };
  let changed = false;
  for (const key of FIELDS)
    if (guardField(FIELD_GUARDS, view, next, key)) changed = true;
  return changed ? next : view;
}

const EVENT_IDS: IdKinds<DomainEvent> = {
  projectId: 'container',
  worktreeId: 'container',
  workspaceLocalId: 'container',
  worktreeLocalId: 'container',
  chatId: 'container',
  eventId: 'other',
  gatewayOrganizationId: 'other',
  terminalId: 'other',
  turnUserMessageId: 'other',
};

const EVENT_KEYS = containerKeys(EVENT_IDS);

export function admitsHostEvent(event: unknown): boolean {
  return !namesCloud(event, EVENT_KEYS);
}

const ORCHESTRATOR_CHAT_KEYS = containerKeys(ORCHESTRATOR_CHAT);

export function admitsHostOrchestratorChat(
  chat: RemoteControlAppAdvisorChatSummary,
): boolean {
  return !namesCloud(chat, ORCHESTRATOR_CHAT_KEYS);
}

const ORCHESTRATOR_ENTRY_KEYS = containerKeys(ORCHESTRATOR_ENTRY);

export function admitsHostOrchestratorEntry(
  entry: RemoteControlAppAdvisorWorkEntry,
): boolean {
  return !namesCloud(entry, ORCHESTRATOR_ENTRY_KEYS);
}

export function admitsHostId(id: unknown): boolean {
  return typeof id === 'string' && id !== '' && !isCloudLocalId(id);
}

const ENTITY_KEYS = containerKeys(IN_WORKTREE);

export function admitsHostEntity(entity: RemoteControlEntityEnvelope): boolean {
  const { entityType, localId, parentLocalId, payload } = entity;
  if (namesCloud(payload, ENTITY_KEYS)) return false;
  if (entityType === 'worktree_summary' && isCloudId(localId)) return false;
  const workspace = isRecord(payload) ? payload.workspaceLocalId : undefined;
  return !isCloudId(
    worktreeLocalIdFromParent(
      parentLocalId,
      typeof workspace === 'string' ? workspace : undefined,
    ),
  );
}

export function admitHostFilesOnly(
  listing: RemoteFilesOnlyFeature,
): RemoteFilesOnlyFeature {
  const cloudNamed = listing.projects.some(
    (project): boolean =>
      isCloudLocalId(project.id) ||
      project.worktrees.some((worktree): boolean =>
        isCloudLocalId(worktree.id),
      ),
  );
  if (!cloudNamed) return listing;
  return {
    ...listing,
    projects: listing.projects.flatMap((project) => {
      if (isCloudLocalId(project.id)) return [];
      const worktrees = project.worktrees.filter(
        (worktree): boolean => !isCloudLocalId(worktree.id),
      );
      return project.worktrees.length > 0 && worktrees.length === 0
        ? []
        : [{ ...project, worktrees }];
    }),
  };
}

export const HOST_ORIGIN_GUARD = {
  snapshot: admitHostSnapshot,
  admitsEvent: admitsHostEvent,
  admitsEntity: admitsHostEntity,
  admitsOrchestratorChat: admitsHostOrchestratorChat,
  admitsOrchestratorEntry: admitsHostOrchestratorEntry,
  admitsChatId: admitsHostId,
} as const;
