import { MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY } from '@canopy/protocol/models';
import {
  REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
  REMOTE_CONTROL_CAPABILITY_PROJECT_REPOSITORY_IDENTITY,
  REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_CREATE,
  REMOTE_CONTROL_CAPABILITY_TASK_CREATE_EXACT_REFS,
  REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS,
  REMOTE_CONTROL_CAPABILITY_WORKTREE_CREATE_FROM,
  REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING,
  REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
  type RemoteControlChatAgentProviderType,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlTaskFirstChat,
  type RemoteControlTaskSidebarItemGroupName,
  type RemoteControlWorktreeCreatePayload,
  type RemoteControlWorktreeCreateRefusalReason,
  type RemoteControlRepositoryIdentity,
  isExplicitWorktreeBaseBranch,
} from '@canopy/protocol/remote-control/shell';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import {
  parseTaskPullRequestReference,
  type ChatSettings,
  type TaskCreateResult,
} from '@canopy/protocol/portable-tasks';
import {
  type AgentProject,
  type AgentTask,
} from '@/lib/mcp-server/remotes/reads';
import { prisma } from '@/lib/prisma';
import { readChatSendReceipt } from '@/lib/remote-control/chat-send-receipt';
import { recordRemoteTaskOrigin } from '../../remotes/task-origins';
import {
  mintRemoteEntityIds,
  remoteTaskEntityKind,
  workspaceTaskNamespace,
} from '../../remotes/entity-identities';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { admitRemoteTask } from '../../limits/connection-limits';
import { safeDisplayName } from '../../display-name';
import type { ResolvedRemote } from '../../remotes/types';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskCreateResultSchemaForInput,
  type HostTaskCreateInput,
  type HostTaskCreateResult,
} from '../../host-wire/task-chat';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { loggerFor } from '@/lib/logger';
import { openDirectSession, remoteAgentReads } from './target';
import { connectedOrganizationError } from './connected-organization';
import { authorizeConnectedProjectCollection } from './collection-authorization';
import { connectedReceipt } from './connected-receipt';
import { chatParentNamespace, loadConnectedTask } from './projection';
import {
  connectedChatCreateSettingsRefusal,
  connectedChatSettingsToFirstChat,
  connectedChatSettingsToSend,
  connectedProviderType,
  type ConnectedFirstChatSettings,
  type ConnectedSendSettings,
} from './chat-settings';
import {
  readConnectedPluginCatalog,
  resolveConnectedPluginSelections,
} from './plugin-selections';
import {
  applyConnectedTaskUpdateFields,
  type TaskUpdateInputFields,
} from './task-update-support';
import {
  CONNECTED_WRITE_DEADLINE_MS,
  ConnectedCommandEnvelopeConflictError,
  sendDelivery,
  isRecord,
  readConnectedProject,
  readString,
  releasePendingClaim,
  remoteStepFailure,
  type StoredCreateFailure,
  taskCreateStoredFailure,
  runConnectedWriteCommandStep,
  unsupportedSettings,
  withChatId,
} from './create-support';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  resolveActiveRemoteForWrite,
  type RemoteWriteCommandResult,
} from './remote-write';
import {
  connectedRequestedModelPluginProvider,
  connectedWorktreeModelProviderRefusal,
} from './worktree-model-provider';

const TOOL_NAME = 'task_create';
const log = loggerFor('hosted-mcp-task-create');

type TaskKind = 'worktree' | 'work_entry';
type CreatePath =
  | 'worktree_first_chat'
  | 'worktree_steps'
  | 'worktree_empty'
  | 'work_entry_first_chat'
  | 'work_entry_send'
  | 'work_entry';
type Setup = TaskCreateResult['setup'];

type SavedCreateProgress = {
  sessionId: number;
  localWorkspaceId: string;
  kind: TaskKind;
  path: CreatePath;
  localTaskId?: string;
  localChatId?: string;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  setup?: Setup;
  group?: { name: string; outcome: 'applied' | 'failed' };
};

type ProgressRead =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'saved'; value: SavedCreateProgress };

type LocalChat = Pick<
  AgentTask,
  'kind' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
>;

function receiptId(
  context: ServerAuthorizedToolContext,
  operationKey: string,
): string {
  return deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey,
    purpose: 'receipt',
  });
}

function outcomeUnknown(receipt: string, taskId?: string): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The host may have accepted this request. Retry with the same idempotency key.',
    {
      keyedMutation: true,
      ...(taskId === undefined ? {} : { details: { task_id: taskId } }),
    },
  );
  error.receiptId = receipt;
  return error;
}

function idempotencyConflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different task request.',
  );
}

/** Why a create is still in progress: the host, a direct checkout, or a direct status read. */
type InProgressReason = 'create' | 'checkout' | 'read';

const IN_PROGRESS_MESSAGES: Record<InProgressReason, string> = {
  create:
    'The host is still creating this task. Call task_create again with the same idempotency key to get its IDs.',
  // Direct hosts send the first instruction only when the caller retries.
  checkout:
    "The task's checkout is still setting up. Call task_create again with the same idempotency key to create its chat and send the first instruction.",
  read: "The host's checkout status could not be read. Call task_create again with the same idempotency key to create its chat and send the first instruction.",
};

function hostInProgress(
  receipt: string,
  taskId?: string,
  reason: InProgressReason = 'create',
): ToolError {
  const error = toolError('host_in_progress', IN_PROGRESS_MESSAGES[reason], {
    keyedMutation: true,
    ...(taskId === undefined ? {} : { details: { task_id: taskId } }),
  });
  error.receiptId = receipt;
  return error;
}

/** A direct task whose worktree a fresh host read no longer lists. */
function taskWorktreeMissing(receipt: string, taskId: string): ToolError {
  const error = toolError(
    'failed_precondition',
    "This task's worktree is no longer on the host, so no chat was created. Use a new idempotency key to create another task.",
    { details: { task_id: taskId } },
  );
  error.receiptId = receipt;
  return error;
}

/**
 * Reads a direct checkout's readiness without writing. A failed read is
 * returned as a keyed error that names the task and stays retryable.
 */
async function readDirectSetup(
  remote: ResolvedRemote,
  worktree: { projectId: string; worktreeId: string },
  receipt: string,
  taskId: string,
): Promise<
  | { ok: true; setup: 'ready' | 'pending' | 'failed' | 'missing' }
  | { ok: false; error: ToolError }
> {
  const opened = await openDirectSession(remote);
  if (!opened.ok) {
    return {
      ok: false,
      error: {
        ...opened.error,
        receiptId: receipt,
        details: { ...opened.error.details, task_id: taskId },
      },
    };
  }
  try {
    return {
      ok: true,
      setup: await opened.session.host.worktreeSetup(worktree),
    };
  } catch (error) {
    log.warn('direct checkout readiness read failed', {
      receiptId: receipt,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { ok: false, error: hostInProgress(receipt, taskId, 'read') };
  }
}

function capabilityMissing(message: string): ToolError {
  return toolError('capability_missing', message);
}

function createGroupName(
  input: HostTaskCreateInput,
): RemoteControlTaskSidebarItemGroupName | undefined {
  const group = input.group;
  if (group === undefined) return undefined;
  const color =
    group.color === undefined
      ? undefined
      : SIDEBAR_ITEM_GROUP_COLORS.find(
          (candidate) => candidate === group.color,
        );
  return {
    name: group.name,
    ...(color === undefined ? {} : { color }),
  };
}

function setupFromResponse(value: Record<string, unknown>): Setup {
  if (value.setupPhase === 'git-pending') return 'pending';
  if (value.setupPhase === 'git-ready') return 'ready';
  return null;
}

function defaultFrom(input: HostTaskCreateInput): boolean {
  return input.from === undefined || input.from.kind === 'default';
}

const QUALIFIED_PULL_REQUEST_MESSAGE =
  'This host cannot identify the pull request repository.';
const INVALID_PULL_REQUEST_MESSAGE =
  'Use a pull request number such as 123 or #123, or a github.com pull request URL.';

type QualifiedPullRequestReference = {
  number: number;
  repository: RemoteControlRepositoryIdentity;
};

function qualifiedPullRequestReference(
  input: HostTaskCreateInput,
): QualifiedPullRequestReference | null {
  const from = input.from;
  if (from?.kind !== 'pr' && from?.kind !== 'base_pr') return null;
  const reference = parseTaskPullRequestReference(from.target);
  if (
    reference === null ||
    reference.owner === undefined ||
    reference.repo === undefined
  ) {
    return null;
  }
  return {
    number: reference.number,
    repository: { owner: reference.owner, repo: reference.repo },
  };
}

function projectRepositoryRefusal(
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
  project: AgentProject,
): ToolError | null {
  const reference = qualifiedPullRequestReference(input);
  if (reference === null) return null;
  if (
    !remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_PROJECT_REPOSITORY_IDENTITY,
    ) ||
    project.repositoryIdentity === undefined
  ) {
    return capabilityMissing(QUALIFIED_PULL_REQUEST_MESSAGE);
  }
  if (
    reference.repository.owner.toLowerCase() !==
      project.repositoryIdentity.owner.toLowerCase() ||
    reference.repository.repo.toLowerCase() !==
      project.repositoryIdentity.repo.toLowerCase()
  ) {
    return toolError(
      'invalid_argument',
      'The pull request belongs to another repository.',
    );
  }
  return null;
}

function qualifiedPullRequestCapabilityRefusal(
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
): ToolError | null {
  return qualifiedPullRequestReference(input) !== null &&
    !remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_PROJECT_REPOSITORY_IDENTITY,
    )
    ? capabilityMissing(QUALIFIED_PULL_REQUEST_MESSAGE)
    : null;
}

function inputOnlyRefusal(input: HostTaskCreateInput): ToolError | null {
  if (
    input.group?.color !== undefined &&
    !SIDEBAR_ITEM_GROUP_COLORS.some(
      (candidate) => candidate === input.group?.color,
    )
  ) {
    return toolError('invalid_argument', 'Choose a valid task group color.');
  }
  const selectedPluginIds = input.chat?.settings?.plugins;
  if (
    selectedPluginIds !== undefined &&
    (selectedPluginIds.length > 100 ||
      new Set(selectedPluginIds).size !== selectedPluginIds.length)
  ) {
    return toolError(
      'invalid_argument',
      'Plugin selections must contain unique available item IDs.',
    );
  }
  const settings = input.chat?.settings;
  let settingsForRefusal = settings;
  if (settings?.model !== undefined && settings.providerType !== undefined) {
    const { providerType, ...withoutProviderType } = settings;
    if (providerType !== undefined) settingsForRefusal = withoutProviderType;
  }
  const settingsRefusal = connectedChatCreateSettingsRefusal(
    settingsForRefusal,
    'worktree',
    input.chat !== undefined,
  );
  if (settingsRefusal !== null) return settingsRefusal;
  if (input.from?.kind !== 'pr' && input.from?.kind !== 'base_pr') {
    return null;
  }
  const reference = parseTaskPullRequestReference(input.from.target);
  if (reference === null) {
    return toolError('invalid_argument', INVALID_PULL_REQUEST_MESSAGE);
  }
  return null;
}

function preProjectCapabilityRefusal(
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
): ToolError | null {
  const exactRefRefusal = exactBranchTargetRefusal(input, remote);
  if (exactRefRefusal !== null) return exactRefRefusal;
  if (
    input.title !== undefined ||
    input.group !== undefined ||
    (input.from !== undefined &&
      input.from.kind !== 'default' &&
      input.from.kind !== 'base_branch') ||
    unsupportedSettings(input.chat?.settings)
  ) {
    return capabilityMissing(
      'Direct task creation supports the default source or a base branch, and model, plan mode and plugin settings. Titles, groups, other sources and other settings are not available yet.',
    );
  }
  return null;
}

type WorktreeCreateFromFields = Pick<
  RemoteControlWorktreeCreatePayload,
  | 'existingBranch'
  | 'existingBranchEncoding'
  | 'baseBranch'
  | 'baseBranchEncoding'
  | 'pullRequest'
>;

/** A `local:`/`remote:` target names an exact ref; bare targets stay legacy. */
function hasExactBranchTarget(input: HostTaskCreateInput): boolean {
  const from = input.from;
  return (
    (from?.kind === 'branch' || from?.kind === 'base_branch') &&
    isExplicitWorktreeBaseBranch(from.target)
  );
}

function exactBranchTargetRefusal(
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
): ToolError | null {
  return hasExactBranchTarget(input) &&
    !remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_TASK_CREATE_EXACT_REFS,
    )
    ? capabilityMissing('Exact branch targets are unavailable on this host.')
    : null;
}

function createFromFields(
  input: HostTaskCreateInput,
): WorktreeCreateFromFields {
  const from = input.from;
  if (from === undefined || from.kind === 'default') return {};
  const exact = isExplicitWorktreeBaseBranch(from.target);
  if (from.kind === 'branch') {
    return {
      existingBranch: from.target,
      ...(exact
        ? {
            existingBranchEncoding:
              REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING,
          }
        : {}),
    };
  }
  if (from.kind === 'base_branch') {
    return {
      baseBranch: from.target,
      ...(exact
        ? { baseBranchEncoding: REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING }
        : {}),
    };
  }
  const reference = parseTaskPullRequestReference(from.target);
  if (reference === null) {
    throw new Error('Pull request identity was not validated before dispatch.');
  }
  const qualified = qualifiedPullRequestReference(input);
  if (reference.owner !== undefined || reference.repo !== undefined) {
    if (qualified === null) {
      throw new Error(
        'Pull request identity was not validated before dispatch.',
      );
    }
    return {
      pullRequest: {
        number: reference.number,
        as: from.kind === 'pr' ? 'checkout' : 'base',
        repository: qualified.repository,
      },
    };
  }
  return {
    pullRequest: {
      number: reference.number,
      as: from.kind === 'pr' ? 'checkout' : 'base',
    },
  };
}

type ConnectedPluginSelections =
  | { ok: true; selections?: RemoteControlChatTabPluginSelections }
  | { ok: false; error: ToolError };

async function connectedPluginSelections(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localProjectId: string,
  settings: ChatSettings | undefined,
  requestedProviderType?: RemoteControlChatAgentProviderType,
): Promise<ConnectedPluginSelections> {
  const itemIds = settings?.plugins;
  if (itemIds === undefined) return { ok: true };
  let providerType = requestedProviderType;
  if (providerType === undefined) {
    const provider = connectedProviderType(settings?.providerType);
    if (!provider.ok) return provider;
    providerType = provider.providerType;
  }
  const catalog = await readConnectedPluginCatalog(remote, localProjectId);
  if (!catalog.ok) return catalog;
  const resolved = await resolveConnectedPluginSelections(
    context,
    remote,
    itemIds,
    catalog.catalog,
    providerType,
  );
  return resolved.ok ? { ok: true, selections: resolved.selections } : resolved;
}

function createPath(
  kind: TaskKind,
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
): CreatePath {
  if (kind === 'work_entry') {
    if (input.chat === undefined) return 'work_entry';
    return remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS,
    )
      ? 'work_entry_first_chat'
      : 'work_entry_send';
  }
  if (input.chat === undefined) return 'worktree_empty';
  return remote.capabilities.includes(
    REMOTE_CONTROL_CAPABILITY_WORKTREE_CREATE_FROM,
  )
    ? 'worktree_first_chat'
    : 'worktree_steps';
}

function compatiblePath(
  path: CreatePath,
  kind: TaskKind,
  input: HostTaskCreateInput,
): boolean {
  if (kind === 'work_entry') {
    return input.chat === undefined
      ? path === 'work_entry'
      : path === 'work_entry_first_chat' || path === 'work_entry_send';
  }
  if (input.chat === undefined) return path === 'worktree_empty';
  return path === 'worktree_first_chat' || path === 'worktree_steps';
}

function readPluginSelections(
  value: unknown,
): RemoteControlChatTabPluginSelections | null {
  if (!isRecord(value)) return null;
  const collectionIds = Array.isArray(value.collectionIds)
    ? value.collectionIds.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : null;
  const skillRefs = Array.isArray(value.skillRefs)
    ? value.skillRefs.flatMap((item) =>
        isRecord(item) &&
        typeof item.sourceId === 'string' &&
        item.sourceId.length > 0 &&
        typeof item.skillName === 'string' &&
        item.skillName.length > 0
          ? [{ sourceId: item.sourceId, skillName: item.skillName }]
          : [],
      )
    : null;
  const pluginRefs = Array.isArray(value.pluginRefs)
    ? value.pluginRefs.flatMap((item) =>
        isRecord(item) &&
        typeof item.marketplaceId === 'string' &&
        item.marketplaceId.length > 0 &&
        typeof item.pluginName === 'string' &&
        item.pluginName.length > 0
          ? [{ marketplaceId: item.marketplaceId, pluginName: item.pluginName }]
          : [],
      )
    : null;
  const mcpServerRefs =
    value.mcpServerRefs === undefined
      ? undefined
      : Array.isArray(value.mcpServerRefs)
        ? value.mcpServerRefs.flatMap((item) =>
            isRecord(item) &&
            typeof item.serverId === 'string' &&
            item.serverId.length > 0 &&
            typeof item.configId === 'string' &&
            item.configId.length > 0
              ? [{ serverId: item.serverId, configId: item.configId }]
              : [],
          )
        : null;
  if (
    collectionIds === null ||
    !Array.isArray(value.collectionIds) ||
    collectionIds.length !== value.collectionIds.length ||
    skillRefs === null ||
    skillRefs.length !==
      (Array.isArray(value.skillRefs) ? value.skillRefs.length : -1) ||
    pluginRefs === null ||
    pluginRefs.length !==
      (Array.isArray(value.pluginRefs) ? value.pluginRefs.length : -1) ||
    mcpServerRefs === null ||
    (Array.isArray(value.mcpServerRefs) &&
      (!Array.isArray(mcpServerRefs) ||
        mcpServerRefs.length !== value.mcpServerRefs.length))
  ) {
    return null;
  }
  return {
    collectionIds,
    skillRefs,
    pluginRefs,
    ...(mcpServerRefs === undefined ? {} : { mcpServerRefs }),
  };
}

function readCreateProgress(value: unknown): ProgressRead {
  if (!isRecord(value) || value.connectedTaskCreate === undefined) {
    return { kind: 'missing' };
  }
  const saved = value.connectedTaskCreate;
  const savedGroup = isRecord(saved) ? saved.group : undefined;
  const rawPluginSelections = isRecord(saved)
    ? saved.pluginSelections
    : undefined;
  const pluginSelections =
    rawPluginSelections === undefined
      ? undefined
      : readPluginSelections(rawPluginSelections);
  const group: SavedCreateProgress['group'] | null =
    savedGroup === undefined
      ? undefined
      : isRecord(savedGroup) &&
          typeof savedGroup.name === 'string' &&
          savedGroup.name.length > 0 &&
          (savedGroup.outcome === 'applied' || savedGroup.outcome === 'failed')
        ? { name: savedGroup.name, outcome: savedGroup.outcome }
        : null;
  // Direct remotes record session 0; Portal sessions started at 1.
  if (
    !isRecord(saved) ||
    typeof saved.sessionId !== 'number' ||
    !Number.isSafeInteger(saved.sessionId) ||
    saved.sessionId < 0 ||
    typeof saved.localWorkspaceId !== 'string' ||
    saved.localWorkspaceId.length === 0 ||
    (saved.kind !== 'worktree' && saved.kind !== 'work_entry') ||
    (saved.path !== 'worktree_first_chat' &&
      saved.path !== 'worktree_steps' &&
      saved.path !== 'worktree_empty' &&
      saved.path !== 'work_entry_first_chat' &&
      saved.path !== 'work_entry_send' &&
      saved.path !== 'work_entry') ||
    (saved.localTaskId !== undefined &&
      (typeof saved.localTaskId !== 'string' ||
        saved.localTaskId.length === 0)) ||
    (saved.localChatId !== undefined &&
      (typeof saved.localChatId !== 'string' ||
        saved.localChatId.length === 0)) ||
    (saved.setup !== undefined &&
      saved.setup !== null &&
      saved.setup !== 'pending' &&
      saved.setup !== 'ready' &&
      saved.setup !== 'failed') ||
    group === null ||
    (rawPluginSelections !== undefined && pluginSelections === null)
  ) {
    return { kind: 'invalid' };
  }
  const savedPluginSelections = pluginSelections ?? undefined;
  return {
    kind: 'saved',
    value: {
      sessionId: saved.sessionId,
      localWorkspaceId: saved.localWorkspaceId,
      kind: saved.kind,
      path: saved.path,
      ...(typeof saved.localTaskId === 'string'
        ? { localTaskId: saved.localTaskId }
        : {}),
      ...(typeof saved.localChatId === 'string'
        ? { localChatId: saved.localChatId }
        : {}),
      ...(savedPluginSelections === undefined
        ? {}
        : { pluginSelections: savedPluginSelections }),
      ...(saved.setup === undefined ? {} : { setup: saved.setup }),
      ...(group === undefined ? {} : { group }),
    },
  };
}

async function persistCreateProgress(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  saved: SavedCreateProgress,
): Promise<void> {
  const current = await readCloudWriteReceiptProgress(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
  });
  await writeCloudWriteReceiptProgress(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
    progress: {
      ...(isRecord(current) ? current : {}),
      connectedTaskCreate: saved,
    },
  });
}

async function persistCreateGroupOutcome(
  context: ServerAuthorizedToolContext,
  input: HostTaskCreateInput,
  claimToken: string,
  saved: SavedCreateProgress,
  response: Record<string, unknown>,
): Promise<SavedCreateProgress> {
  if (input.group === undefined) return saved;
  const outcome: 'applied' | 'failed' = Object.prototype.hasOwnProperty.call(
    response,
    'groupError',
  )
    ? 'failed'
    : 'applied';
  const updated: SavedCreateProgress = {
    ...saved,
    group: { name: input.group.name, outcome },
  };
  await persistCreateProgress(
    context,
    input.idempotencyKey,
    claimToken,
    updated,
  );
  return updated;
}

function storedSuccess(
  value: unknown,
  receipt: string,
  input: HostTaskCreateInput,
): ToolServiceOutcome<HostTaskCreateResult> {
  const failure = taskCreateStoredFailure(value);
  if (failure !== null) return { ok: false, error: failure };
  const parsed = hostTaskCreateResultSchemaForInput(input).safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: outcomeUnknown(receipt) };
  }
  return {
    ok: true,
    output: parsed.data,
    text:
      parsed.data.setup === 'failed'
        ? `Created task ${parsed.data.taskId}, but setup failed. No chat was created.`
        : `Created task ${parsed.data.taskId}.`,
  };
}

function localChat(
  kind: TaskKind,
  localWorkspaceId: string,
  localTaskId: string,
  localChatId: string,
): LocalChat {
  return {
    kind: kind === 'worktree' ? 'worktree' : 'standalone',
    localWorkspaceId,
    localWorktreeId: kind === 'worktree' ? localTaskId : null,
    localChatId,
  };
}

async function mintTaskId(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  kind: TaskKind,
  localWorkspaceId: string,
  localTaskId: string,
): Promise<string | null> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: remoteTaskEntityKind(kind),
    parentNamespace: workspaceTaskNamespace(localWorkspaceId),
    localIds: [localTaskId],
  });
  return ids.get(localTaskId) ?? null;
}

async function mintChatId(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chat: LocalChat,
): Promise<string | null> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'TASK',
    parentNamespace: chatParentNamespace(chat),
    localIds: [chat.localChatId],
  });
  return ids.get(chat.localChatId) ?? null;
}

async function recordOrigins(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  taskId: string,
  chatId: string | null,
): Promise<void> {
  await recordRemoteTaskOrigin(context, remote, taskId);
  if (chatId !== null) {
    await recordRemoteTaskOrigin(context, remote, chatId);
  }
}

function firstChat(
  context: ServerAuthorizedToolContext,
  input: HostTaskCreateInput,
  localChatId: string,
  settings: ConnectedFirstChatSettings,
): RemoteControlTaskFirstChat | null {
  if (input.chat === undefined) return null;
  return {
    chatId: localChatId,
    userMessageId: deterministicCloudWriteId(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      purpose: 'user-message',
    }),
    text: input.chat.prompt,
    ...settings,
  };
}

function sendPayload(
  kind: TaskKind,
  localWorkspaceId: string,
  localTaskId: string,
  localChatId: string,
  context: ServerAuthorizedToolContext,
  input: HostTaskCreateInput,
  settings: ConnectedSendSettings,
): Record<string, unknown> {
  const chat = input.chat;
  if (chat === undefined) return {};
  const userMessageId = deterministicCloudWriteId(context, {
    toolName: TOOL_NAME,
    operationKey: input.idempotencyKey,
    purpose: 'user-message',
  });
  // The plugins already went on the new chat with `chat.create_tab`; the
  // direct send carries no plugin field.
  const sendSettings = { ...settings };
  delete sendSettings.pluginSelections;
  return kind === 'worktree'
    ? {
        projectId: localWorkspaceId,
        worktreeId: localTaskId,
        chatId: localChatId,
        userMessageId,
        text: chat.prompt,
        ...sendSettings,
      }
    : {
        projectLocalId: localWorkspaceId,
        chatId: localChatId,
        userMessageId,
        message: chat.prompt,
        ...sendSettings,
      };
}

function sendTarget(
  kind: TaskKind,
  localWorkspaceId: string,
  localTaskId: string,
  localChatId: string,
): Record<string, string> {
  return kind === 'worktree'
    ? {
        workspaceLocalId: localWorkspaceId,
        worktreeLocalId: localTaskId,
        chatLocalId: localChatId,
      }
    : { standaloneChatLocalId: localChatId };
}

function worktreeIdFrom(value: Record<string, unknown>): string | null {
  return (
    readString(value, 'id') ??
    readString(value, 'worktreeId') ??
    readString(value, 'localId')
  );
}

function refusalReason(
  value: unknown,
  depth = 0,
): {
  reason: RemoteControlWorktreeCreateRefusalReason;
  existingWorktreeId: string | null;
} | null {
  if (!isRecord(value) || depth > 4) return null;
  const reason = readString(value, 'reason') ?? readString(value, 'code');
  const typedReason = REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS.find(
    (candidate) => candidate === reason,
  );
  if (typedReason !== undefined) {
    return {
      reason: typedReason,
      existingWorktreeId: readString(value, 'existingWorktreeId'),
    };
  }
  for (const key of ['refusal', 'response', 'result', 'error']) {
    const nested = refusalReason(value[key], depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

async function visibleExistingTaskId(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceId: string,
  localWorktreeId: string | null,
): Promise<string | null> {
  if (localWorktreeId === null) return null;
  const taskId = await mintTaskId(
    context,
    remote,
    'worktree',
    localWorkspaceId,
    localWorktreeId,
  );
  if (taskId === null) return null;
  const visible = await loadConnectedTask(
    context,
    remote,
    remoteAgentReads(remote),
    taskId,
    false,
  );
  return visible.ok &&
    visible.value.identity.kind === 'worktree' &&
    visible.value.identity.localWorkspaceId === localWorkspaceId &&
    visible.value.identity.localTaskId === localWorktreeId
    ? taskId
    : null;
}

async function refusalError(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceId: string,
  response: unknown,
  qualifiedPullRequest: boolean,
): Promise<ToolError | null> {
  const refusal = refusalReason(response);
  if (refusal === null) return null;
  switch (refusal.reason) {
    case 'branch_checked_out': {
      const existingTaskId = await visibleExistingTaskId(
        context,
        remote,
        localWorkspaceId,
        refusal.existingWorktreeId,
      );
      return toolError(
        'branch_checked_out',
        'The branch is already checked out.',
        existingTaskId === null
          ? {}
          : { details: { existing_task_id: existingTaskId } },
      );
    }
    case 'branch_not_found':
    case 'base_not_found':
    case 'pr_not_found':
      return toolError(
        'not_found',
        'The selected branch or pull request could not be found.',
      );
    case 'branch_name_in_use':
    case 'checkout_in_use':
      return toolError('conflict', 'The task location is already in use.');
    case 'pr_not_in_repository':
      return qualifiedPullRequest
        ? toolError(
            'invalid_argument',
            'The pull request belongs to another repository.',
          )
        : toolError(
            'invalid_argument',
            'This task request does not suit the project.',
          );
    case 'invalid_branch_name':
    case 'invalid_selection':
    case 'invalid_repository_selection':
    case 'unsupported_project':
      return toolError(
        'invalid_argument',
        'This task request does not suit the project.',
      );
    case 'read_only_project':
    case 'base_task_detached':
      return toolError(
        'failed_precondition',
        'This project cannot create the requested task.',
      );
  }
}

function chatCreateFailure(taskId: string): StoredCreateFailure {
  return {
    kind: 'connected_task_create_failure',
    reason: 'first_message_not_delivered',
    taskId,
  };
}

async function settleKnownFailure(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  failure: StoredCreateFailure,
): Promise<ToolError> {
  const stored = await completeCloudWriteReceipt(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
    result: failure,
  });
  return (
    taskCreateStoredFailure(stored) ??
    toolError('internal_error', 'The task result could not be recorded.')
  );
}

async function createSuccess(
  context: ServerAuthorizedToolContext,
  input: HostTaskCreateInput,
  remote: ResolvedRemote,
  claimToken: string,
  receipt: string,
  taskId: string,
  chatId: string | null,
  setup: Setup,
  delivery: 'started' | 'queued' | undefined,
  saved: SavedCreateProgress,
  deadline: Date,
): Promise<ToolServiceOutcome<HostTaskCreateResult>> {
  if (saved.localTaskId === undefined) {
    return { ok: false, error: outcomeUnknown(receipt, taskId) };
  }
  const requestedFields: TaskUpdateInputFields = {
    ...(input.title === undefined ? {} : { title: input.title }),
  };
  const fieldResults = await applyConnectedTaskUpdateFields({
    context,
    remote,
    kind: saved.kind,
    localWorkspaceId: saved.localWorkspaceId,
    localTaskId: saved.localTaskId,
    taskId,
    receiptId: receipt,
    toolName: TOOL_NAME,
    operationKey: input.idempotencyKey,
    claimToken,
    stepKeyPrefix: 'create-field',
    input: requestedFields,
    deadline,
  });
  if (fieldResults.failure !== undefined) {
    return { ok: false, error: fieldResults.failure };
  }
  if (fieldResults.fields.title === 'failed') {
    const error = await settleKnownFailure(
      context,
      input.idempotencyKey,
      claimToken,
      {
        kind: 'connected_task_create_failure',
        reason: 'title_not_set',
        taskId,
      },
    );
    return { ok: false, error };
  }
  if (input.group !== undefined && saved.group === undefined) {
    return { ok: false, error: outcomeUnknown(receipt, taskId) };
  }
  const result: HostTaskCreateResult = {
    host: input.host,
    taskId,
    chatId,
    setup,
    ...(delivery === undefined ? {} : { delivery }),
    ...(input.group === undefined ? {} : { group: saved.group }),
    receipt: connectedReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: input.projectId,
      taskId,
      chatId,
    }),
  };
  const stored = await completeCloudWriteReceipt(context, {
    toolName: TOOL_NAME,
    operationKey: input.idempotencyKey,
    claimToken,
    result: hostTaskCreateResultSchemaForInput(input).parse(result),
  });
  return storedSuccess(stored, receipt, input);
}

async function stepFailure(
  context: ServerAuthorizedToolContext,
  input: HostTaskCreateInput,
  claimToken: string,
  receipt: string,
  result: RemoteWriteCommandResult,
  taskId?: string,
  chatId?: string,
): Promise<{ ok: false; error: ToolError }> {
  await releasePendingClaim(
    context,
    {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      claimToken,
    },
    result,
  );
  const error = remoteStepFailure(result, receipt, taskId);
  return {
    ok: false,
    error: withChatId(error, chatId),
  };
}

function taskCreateArguments(input: HostTaskCreateInput): unknown {
  return {
    host: input.host,
    organizationId: input.organizationId ?? null,
    projectId: input.projectId,
    idempotencyKey: input.idempotencyKey,
    title: input.title ?? null,
    group: input.group ?? null,
    from: input.from ?? { kind: 'default' },
    chat:
      input.chat === undefined
        ? null
        : {
            prompt: input.chat.prompt,
            settings: input.chat.settings ?? null,
          },
  };
}

async function runCreate(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskCreateResult>> {
  // Capability refusals wait for the claim, so a same-key retry still replays
  // its stored result after the host's route or capabilities change.
  const preflightRefusal = inputOnlyRefusal(input);
  if (preflightRefusal !== null) {
    return { ok: false, error: preflightRefusal };
  }
  const qualifiedCapabilityRefusal = qualifiedPullRequestCapabilityRefusal(
    input,
    remote,
  );
  if (qualifiedCapabilityRefusal !== null) {
    return { ok: false, error: qualifiedCapabilityRefusal };
  }
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const operationKey = input.idempotencyKey;
  const argumentsHash = cloudWriteArgumentsHash(taskCreateArguments(input));
  const receipt = receiptId(context, operationKey);
  let claim: Awaited<ReturnType<typeof claimCloudWriteReceipt>>;
  try {
    claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey,
      argumentsHash,
    });
  } catch {
    return { ok: false, error: outcomeUnknown(receipt) };
  }
  if (claim.kind === 'conflict') {
    return { ok: false, error: idempotencyConflict() };
  }
  if (claim.kind === 'replay') {
    return storedSuccess(claim.result, receipt, input);
  }
  if (claim.kind === 'in_progress') {
    return { ok: false, error: hostInProgress(receipt) };
  }
  const claimToken = claim.claimToken;
  const releaseBeforeExecution = async (error: ToolError) => {
    try {
      if (claim.kind === 'new') {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
      } else {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
      }
      return { ok: false as const, error };
    } catch {
      return { ok: false as const, error: outcomeUnknown(receipt) };
    }
  };
  const inputRefusal = inputOnlyRefusal(input);
  if (inputRefusal !== null) return releaseBeforeExecution(inputRefusal);
  const capabilityRefusal = preProjectCapabilityRefusal(input, remote);
  if (capabilityRefusal !== null) {
    return releaseBeforeExecution(capabilityRefusal);
  }
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return releaseBeforeExecution(active.error);
  const projectRead = await readConnectedProject(
    context,
    active.remote,
    input.projectId,
  );
  if (!projectRead.ok) return releaseBeforeExecution(projectRead.error);

  const repositoryRefusal = projectRepositoryRefusal(
    input,
    active.remote,
    projectRead.value.project,
  );
  if (repositoryRefusal !== null) {
    return releaseBeforeExecution(repositoryRefusal);
  }

  const projectKind = projectRead.value.project.kind;
  if (projectKind === null || projectKind === undefined) {
    return releaseBeforeExecution(
      toolError(
        'failed_precondition',
        'The project type could not be confirmed for task creation.',
      ),
    );
  }
  const kind: TaskKind =
    projectKind === 'no_repository' ? 'work_entry' : 'worktree';
  const settings = input.chat?.settings;
  const chosenPath = createPath(kind, input, active.remote);
  if (
    claim.kind === 'new' &&
    chosenPath === 'worktree_steps' &&
    settings?.model !== undefined &&
    settings.providerType !== undefined
  ) {
    const providerRefusal = await connectedWorktreeModelProviderRefusal(
      settings,
      { host: input.host, projectId: input.projectId },
      context,
      active.remote,
    );
    if (providerRefusal !== null) {
      return releaseBeforeExecution(providerRefusal);
    }
  }
  const settingsRefusal = connectedChatCreateSettingsRefusal(
    settings,
    kind,
    input.chat !== undefined,
  );
  if (settingsRefusal !== null) {
    return releaseBeforeExecution(settingsRefusal);
  }
  if (!defaultFrom(input)) {
    if (kind === 'work_entry') {
      return releaseBeforeExecution(
        toolError(
          'invalid_argument',
          'Cowork tasks support only the default source.',
        ),
      );
    }
  }
  const activeExactRefRefusal = exactBranchTargetRefusal(input, active.remote);
  if (activeExactRefRefusal !== null) {
    return releaseBeforeExecution(activeExactRefRefusal);
  }
  if (
    settings?.model !== undefined &&
    !active.remote.capabilities.includes(
      MODEL_LIBRARY_REMOTE_CONTROL_CAPABILITY,
    )
  ) {
    return releaseBeforeExecution(
      capabilityMissing('Selecting a model is not supported on this host.'),
    );
  }
  if (
    kind === 'work_entry' &&
    !active.remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_CREATE,
    )
  ) {
    return releaseBeforeExecution(
      capabilityMissing('Creating cowork tasks is not supported on this host.'),
    );
  }
  if (
    input.group !== undefined &&
    ((kind === 'worktree' &&
      !active.remote.capabilities.includes(
        REMOTE_CONTROL_CAPABILITY_WORKTREE_CREATE_FROM,
      )) ||
      (kind === 'work_entry' &&
        !active.remote.capabilities.includes(
          REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS,
        )))
  ) {
    return releaseBeforeExecution(
      capabilityMissing('Creating a task with a group is not available yet.'),
    );
  }
  if (
    input.title !== undefined &&
    kind === 'work_entry' &&
    !active.remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS,
    )
  ) {
    return releaseBeforeExecution(
      capabilityMissing('Setting a cowork task title is not available yet.'),
    );
  }
  if (
    chosenPath === 'worktree_steps' &&
    (settings?.model !== undefined ||
      settings?.providerType !== undefined ||
      settings?.plugins !== undefined) &&
    !active.remote.capabilities.includes(
      REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS,
    )
  ) {
    return releaseBeforeExecution(
      capabilityMissing(
        'This host cannot apply the selected chat settings to a new task chat.',
      ),
    );
  }
  let savedRead: ProgressRead;
  try {
    savedRead = readCreateProgress(
      await readCloudWriteReceiptProgress(context, {
        toolName: TOOL_NAME,
        operationKey,
        claimToken,
      }),
    );
  } catch {
    return releaseBeforeExecution(outcomeUnknown(receipt));
  }
  if (savedRead.kind === 'invalid') {
    return releaseBeforeExecution(outcomeUnknown(receipt));
  }
  const localChatId =
    kind === 'work_entry' || input.chat !== undefined
      ? deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey,
          purpose: 'chat',
        })
      : undefined;
  let saved: SavedCreateProgress;
  if (savedRead.kind === 'missing') {
    saved = {
      sessionId: active.remote.sessionId,
      localWorkspaceId: projectRead.value.localWorkspaceId,
      kind,
      path: chosenPath,
      ...(localChatId === undefined ? {} : { localChatId }),
      setup: null,
    };
    try {
      await persistCreateProgress(context, operationKey, claimToken, saved);
    } catch {
      return releaseBeforeExecution(outcomeUnknown(receipt));
    }
  } else {
    saved = savedRead.value;
    if (
      saved.localWorkspaceId !== projectRead.value.localWorkspaceId ||
      saved.kind !== kind ||
      !compatiblePath(saved.path, kind, input) ||
      (localChatId !== undefined && saved.localChatId !== localChatId) ||
      (settings?.plugins === undefined && saved.pluginSelections !== undefined)
    ) {
      return releaseBeforeExecution(outcomeUnknown(receipt));
    }
  }

  let pluginSelections = saved.pluginSelections;
  if (settings?.plugins !== undefined && pluginSelections === undefined) {
    let requestedProviderType: RemoteControlChatAgentProviderType | undefined;
    if (settings.model !== undefined && (settings.plugins?.length ?? 0) > 0) {
      const provider = await connectedRequestedModelPluginProvider(
        settings,
        { host: input.host, projectId: input.projectId },
        context,
        active.remote,
        chosenPath === 'worktree_steps' ? settings.providerType : undefined,
      );
      if (!provider.ok) return releaseBeforeExecution(provider.error);
      requestedProviderType = provider.providerType;
    }
    const resolvedPlugins = await connectedPluginSelections(
      context,
      active.remote,
      projectRead.value.localWorkspaceId,
      settings,
      requestedProviderType,
    );
    if (!resolvedPlugins.ok) {
      return releaseBeforeExecution(resolvedPlugins.error);
    }
    if (resolvedPlugins.selections === undefined) {
      return releaseBeforeExecution(outcomeUnknown(receipt));
    }
    pluginSelections = resolvedPlugins.selections;
    saved = { ...saved, pluginSelections };
    try {
      await persistCreateProgress(context, operationKey, claimToken, saved);
    } catch {
      return releaseBeforeExecution(outcomeUnknown(receipt));
    }
  }
  const firstChatTranslation = connectedChatSettingsToFirstChat(
    settings,
    pluginSelections,
  );
  if (!firstChatTranslation.ok) {
    return releaseBeforeExecution(firstChatTranslation.error);
  }
  const sendSettingsTranslation = connectedChatSettingsToSend(
    settings,
    pluginSelections,
  );
  if (!sendSettingsTranslation.ok) {
    return releaseBeforeExecution(sendSettingsTranslation.error);
  }
  const firstChatSettings = firstChatTranslation.value;
  const sendSettings = sendSettingsTranslation.value;
  if (!context.openFeatureGates.has('remote:control')) {
    return releaseBeforeExecution(
      capabilityMissing('This host capability is not available.'),
    );
  }
  const authorization = await authorizeRemoteProjectWrite(
    context,
    projectRead.value.project,
  );
  if (!authorization.ok) return releaseBeforeExecution(authorization.error);

  const admission = await admitRemoteTask(context, {
    toolName: TOOL_NAME,
    operationKey,
  });
  if (!admission.ok) return releaseBeforeExecution(admission.error);

  let knownTaskId: string | undefined;
  try {
    const deadline = new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS);
    let localTaskId = saved.localTaskId ?? null;
    let setup: Setup = saved.setup ?? null;
    let delivery: 'started' | 'queued' | undefined;

    if (
      kind === 'work_entry' &&
      (localTaskId === null || saved.path === 'work_entry_first_chat')
    ) {
      const previousLocalTaskId = localTaskId;
      const chatLocalId = saved.localChatId;
      if (chatLocalId === undefined) {
        return { ok: false, error: outcomeUnknown(receipt) };
      }
      const initialChat =
        saved.path === 'work_entry_first_chat'
          ? firstChat(context, input, chatLocalId, firstChatSettings)
          : null;
      const result = await runConnectedWriteCommandStep(
        context,
        active.remote,
        {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
          stepKey: 'standalone-create',
          type: 'portal.standalone_chat.create',
          target: { standaloneChatLocalId: chatLocalId },
          payload: {
            projectLocalId: saved.localWorkspaceId,
            chatId: chatLocalId,
            ...(createGroupName(input) === undefined
              ? {}
              : { sidebarItemGroupName: createGroupName(input) }),
            ...(initialChat === null ? {} : { firstChat: initialChat }),
          },
          deadline,
        },
      );
      if (result.kind !== 'completed') {
        return await stepFailure(context, input, claimToken, receipt, result);
      }
      const response = isRecord(result.response) ? result.response : {};
      saved = await persistCreateGroupOutcome(
        context,
        input,
        claimToken,
        saved,
        response,
      );
      // Some older hosts publish the single Work Entry through chatId only;
      // task-entities uses the standalone entity localId as the same fallback.
      const createdLocalTaskId = readString(response, 'workEntryId');
      if (
        createdLocalTaskId === null ||
        (previousLocalTaskId !== null &&
          previousLocalTaskId !== createdLocalTaskId)
      ) {
        return { ok: false, error: outcomeUnknown(receipt) };
      }
      localTaskId = createdLocalTaskId;
      saved = { ...saved, localTaskId, localChatId: chatLocalId, setup: null };
      await persistCreateProgress(context, operationKey, claimToken, saved);

      if (saved.path === 'work_entry_first_chat' && input.chat !== undefined) {
        const taskId = await mintTaskId(
          context,
          active.remote,
          kind,
          saved.localWorkspaceId,
          localTaskId,
        );
        if (taskId === null) {
          return { ok: false, error: outcomeUnknown(receipt) };
        }
        const externalChatId = await mintChatId(
          context,
          active.remote,
          localChat(kind, saved.localWorkspaceId, localTaskId, chatLocalId),
        );
        if (externalChatId === null) {
          return { ok: false, error: outcomeUnknown(receipt, taskId) };
        }
        await recordOrigins(context, active.remote, taskId, externalChatId);
        if (readString(response, 'chatError') !== null) {
          const error = await settleKnownFailure(
            context,
            operationKey,
            claimToken,
            chatCreateFailure(taskId),
          );
          return { ok: false, error };
        }
        const firstChatResult = isRecord(response.chat) ? response.chat : null;
        const expectedMessageId = deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey,
          purpose: 'user-message',
        });
        if (
          firstChatResult === null ||
          firstChatResult.chatId !== chatLocalId ||
          firstChatResult.userMessageId !== expectedMessageId ||
          (firstChatResult.delivery !== 'started' &&
            firstChatResult.delivery !== 'queued')
        ) {
          return { ok: false, error: outcomeUnknown(receipt, taskId) };
        }
        return await createSuccess(
          context,
          input,
          active.remote,
          claimToken,
          receipt,
          taskId,
          externalChatId,
          null,
          firstChatResult.delivery,
          saved,
          deadline,
        );
      }
    }

    if (
      kind === 'worktree' &&
      (localTaskId === null || saved.path === 'worktree_first_chat')
    ) {
      const previousLocalTaskId = localTaskId;
      const chat = firstChat(
        context,
        input,
        saved.localChatId ?? '',
        firstChatSettings,
      );
      const combined = saved.path === 'worktree_first_chat';
      const result = await runConnectedWriteCommandStep(
        context,
        active.remote,
        {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
          stepKey: combined ? 'worktree-create-first-chat' : 'worktree-create',
          type: 'portal.worktree.create',
          target: { workspaceLocalId: saved.localWorkspaceId },
          payload: {
            workspaceId: saved.localWorkspaceId,
            ...createFromFields(input),
            ...(createGroupName(input) === undefined
              ? {}
              : { sidebarItemGroupName: createGroupName(input) }),
            ...(combined && chat !== null ? { firstChat: chat } : {}),
          },
          deadline,
        },
      );
      if (result.kind === 'failed') {
        const refused = await refusalError(
          context,
          active.remote,
          saved.localWorkspaceId,
          result.response,
          qualifiedPullRequestReference(input) !== null,
        );
        if (refused !== null) return { ok: false, error: refused };
      }
      if (result.kind !== 'completed') {
        return await stepFailure(context, input, claimToken, receipt, result);
      }
      const response = isRecord(result.response) ? result.response : {};
      saved = await persistCreateGroupOutcome(
        context,
        input,
        claimToken,
        saved,
        response,
      );
      const createdLocalTaskId = worktreeIdFrom(response);
      if (
        createdLocalTaskId === null ||
        (previousLocalTaskId !== null &&
          previousLocalTaskId !== createdLocalTaskId)
      ) {
        return { ok: false, error: outcomeUnknown(receipt) };
      }
      localTaskId = createdLocalTaskId;
      setup = setupFromResponse(response);
      saved = {
        ...saved,
        localTaskId,
        ...(input.chat === undefined
          ? {}
          : {
              localChatId: deterministicCloudWriteId(context, {
                toolName: TOOL_NAME,
                operationKey,
                purpose: 'chat',
              }),
            }),
        setup,
      };
      await persistCreateProgress(context, operationKey, claimToken, saved);

      const taskId = await mintTaskId(
        context,
        active.remote,
        kind,
        saved.localWorkspaceId,
        localTaskId,
      );
      if (taskId === null) {
        return { ok: false, error: outcomeUnknown(receipt) };
      }
      const actualChatId = combined ? (saved.localChatId ?? null) : null;
      const externalChatId =
        actualChatId === null
          ? null
          : await mintChatId(
              context,
              active.remote,
              localChat(
                kind,
                saved.localWorkspaceId,
                localTaskId,
                actualChatId,
              ),
            );
      if (actualChatId !== null && externalChatId === null) {
        return { ok: false, error: outcomeUnknown(receipt, taskId) };
      }
      await recordOrigins(context, active.remote, taskId, externalChatId);

      if (combined && input.chat !== undefined) {
        const chatError = readString(response, 'chatError');
        if (chatError !== null) {
          const error = await settleKnownFailure(
            context,
            operationKey,
            claimToken,
            chatCreateFailure(taskId),
          );
          return { ok: false, error };
        }
        const firstChatResult = isRecord(response.chat) ? response.chat : null;
        const expectedMessageId = deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey,
          purpose: 'user-message',
        });
        if (
          firstChatResult === null ||
          firstChatResult.chatId !== actualChatId ||
          firstChatResult.userMessageId !== expectedMessageId ||
          (firstChatResult.delivery !== 'started' &&
            firstChatResult.delivery !== 'queued')
        ) {
          return { ok: false, error: outcomeUnknown(receipt, taskId) };
        }
        delivery = firstChatResult.delivery;
        return await createSuccess(
          context,
          input,
          active.remote,
          claimToken,
          receipt,
          taskId,
          externalChatId,
          setup,
          delivery,
          saved,
          deadline,
        );
      }
    }

    if (localTaskId === null) {
      return { ok: false, error: outcomeUnknown(receipt) };
    }
    const taskId = await mintTaskId(
      context,
      active.remote,
      kind,
      saved.localWorkspaceId,
      localTaskId,
    );
    if (taskId === null) {
      return { ok: false, error: outcomeUnknown(receipt) };
    }
    knownTaskId = taskId;
    await recordRemoteTaskOrigin(context, active.remote, taskId);
    // A first chat waits for its checkout. An empty create returns its
    // current setup, as the Portal path does.
    if (
      kind === 'worktree' &&
      input.chat !== undefined &&
      setup === 'pending'
    ) {
      const read = await readDirectSetup(
        active.remote,
        { projectId: saved.localWorkspaceId, worktreeId: localTaskId },
        receipt,
        taskId,
      );
      if (!read.ok || read.setup === 'pending' || read.setup === 'missing') {
        // Reading readiness wrote nothing, so nothing is settled: the same key
        // stays retryable, and a worktree that reappears is not lost.
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
        });
        return {
          ok: false,
          error: !read.ok
            ? read.error
            : read.setup === 'missing'
              ? taskWorktreeMissing(receipt, taskId)
              : hostInProgress(receipt, taskId, 'checkout'),
        };
      }
      setup = read.setup;
      saved = { ...saved, setup };
      await persistCreateProgress(context, operationKey, claimToken, saved);
      if (setup === 'failed') {
        return await createSuccess(
          context,
          input,
          active.remote,
          claimToken,
          receipt,
          taskId,
          null,
          setup,
          undefined,
          saved,
          deadline,
        );
      }
    }
    let externalChatIdForOutput: string | null = null;
    if (input.chat !== undefined) {
      const chatLocalId = saved.localChatId;
      if (chatLocalId === undefined) {
        return { ok: false, error: outcomeUnknown(receipt, taskId) };
      }
      if (saved.path === 'worktree_steps' || kind === 'work_entry') {
        const tab = await runConnectedWriteCommandStep(context, active.remote, {
          toolName: TOOL_NAME,
          operationKey,
          claimToken,
          stepKey: 'chat-create',
          type: 'portal.chat.create_tab',
          target: {
            workspaceLocalId: saved.localWorkspaceId,
            worktreeLocalId: localTaskId,
            chatLocalId: chatLocalId,
          },
          payload: {
            projectId: saved.localWorkspaceId,
            worktreeId: localTaskId,
            chatId: chatLocalId,
            ...(settings?.model === undefined ? {} : { model: settings.model }),
            ...(settings?.planMode === undefined
              ? {}
              : { planMode: settings.planMode }),
            ...(firstChatSettings.pluginSelections === undefined
              ? {}
              : { pluginSelections: firstChatSettings.pluginSelections }),
          },
          deadline,
        });
        if (tab.kind !== 'completed') {
          return await stepFailure(
            context,
            input,
            claimToken,
            receipt,
            tab,
            taskId,
          );
        }
      }

      externalChatIdForOutput = await mintChatId(
        context,
        active.remote,
        localChat(kind, saved.localWorkspaceId, localTaskId, chatLocalId),
      );
      if (externalChatIdForOutput === null) {
        return { ok: false, error: outcomeUnknown(receipt, taskId) };
      }
      await recordOrigins(
        context,
        active.remote,
        taskId,
        externalChatIdForOutput,
      );

      if (saved.path === 'worktree_steps' || kind === 'work_entry') {
        const wireKind = 'worktree';
        const payload = sendPayload(
          wireKind,
          saved.localWorkspaceId,
          localTaskId,
          chatLocalId,
          context,
          input,
          sendSettings,
        );
        const send = await runConnectedWriteCommandStep(
          context,
          active.remote,
          {
            toolName: TOOL_NAME,
            operationKey,
            claimToken,
            stepKey: 'task-send',
            type:
              wireKind === 'worktree'
                ? 'portal.chat.send'
                : 'portal.standalone_chat.send',
            target: sendTarget(
              wireKind,
              saved.localWorkspaceId,
              localTaskId,
              chatLocalId,
            ),
            payload,
            deadline,
          },
        );
        if (send.kind !== 'completed') {
          return await stepFailure(
            context,
            input,
            claimToken,
            receipt,
            send,
            taskId,
            externalChatIdForOutput,
          );
        }
        const parsedSend = readChatSendReceipt(send.response, {
          commandId: send.commandId,
          payload,
        });
        if (parsedSend === null || parsedSend.chatId !== chatLocalId) {
          return { ok: false, error: outcomeUnknown(receipt, taskId) };
        }
        const sendResult = parsedSend.result;
        delivery = sendDelivery(active.remote, sendResult);
      }
    } else if (kind === 'worktree' && saved.path === 'worktree_steps') {
      // This path is selected only when the request includes a first chat.
      return { ok: false, error: outcomeUnknown(receipt, taskId) };
    }

    const outputChatId =
      input.chat === undefined ? null : externalChatIdForOutput;
    if (input.chat !== undefined && outputChatId === null) {
      return { ok: false, error: outcomeUnknown(receipt, taskId) };
    }
    const currentSetup = kind === 'worktree' ? setup : null;
    return await createSuccess(
      context,
      input,
      active.remote,
      claimToken,
      receipt,
      taskId,
      outputChatId,
      currentSetup,
      delivery,
      saved,
      deadline,
    );
  } catch (error) {
    if (error instanceof ConnectedCommandEnvelopeConflictError) {
      return releaseBeforeExecution(idempotencyConflict());
    }
    return { ok: false, error: outcomeUnknown(receipt, knownTaskId) };
  }
}

async function prepareConnectedTaskCreate(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null)
    return { ok: false, error: organizationError };
  const receipt = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst(
    {
      where: {
        agentConnectionId: context.connection.id,
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
      },
      select: { argumentsHash: true, status: true, resultJson: true },
    },
  );
  if (receipt !== null) {
    if (
      receipt.argumentsHash !==
      cloudWriteArgumentsHash(taskCreateArguments(input))
    ) {
      return { ok: false, error: idempotencyConflict() };
    }
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_project', displayName: 'Project' },
      ],
    };
  }
  const inputRefusal = inputOnlyRefusal(input);
  if (inputRefusal !== null) return { ok: false, error: inputRefusal };
  const capabilityRefusal = preProjectCapabilityRefusal(input, remote);
  if (capabilityRefusal !== null) {
    return { ok: false, error: capabilityRefusal };
  }
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const projectRead = await readConnectedProject(
    context,
    active.remote,
    input.projectId,
  );
  if (!projectRead.ok) return projectRead;
  const repositoryRefusal = projectRepositoryRefusal(
    input,
    active.remote,
    projectRead.value.project,
  );
  if (repositoryRefusal !== null) {
    return { ok: false, error: repositoryRefusal };
  }
  if (projectRead.value.project.kind == null) {
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'The project type could not be confirmed for task creation.',
      ),
    };
  }
  const kind: TaskKind =
    projectRead.value.project.kind === 'no_repository'
      ? 'work_entry'
      : 'worktree';
  const settings = input.chat?.settings;
  const chosenPath = createPath(kind, input, active.remote);
  if (
    chosenPath === 'worktree_steps' &&
    settings?.model !== undefined &&
    settings.providerType !== undefined
  ) {
    const providerRefusal = await connectedWorktreeModelProviderRefusal(
      settings,
      { host: input.host, projectId: input.projectId },
      context,
      active.remote,
    );
    if (providerRefusal !== null) {
      return { ok: false, error: providerRefusal };
    }
  }
  const settingsRefusal = connectedChatCreateSettingsRefusal(
    settings,
    kind,
    input.chat !== undefined,
  );
  if (settingsRefusal !== null) {
    return { ok: false, error: settingsRefusal };
  }
  if (settings?.model !== undefined && (settings.plugins?.length ?? 0) > 0) {
    const provider = await connectedRequestedModelPluginProvider(
      settings,
      { host: input.host, projectId: input.projectId },
      context,
      active.remote,
      chosenPath === 'worktree_steps' ? settings.providerType : undefined,
    );
    if (!provider.ok) return { ok: false, error: provider.error };
    const resolvedPlugins = await connectedPluginSelections(
      context,
      active.remote,
      projectRead.value.localWorkspaceId,
      settings,
      provider.providerType,
    );
    if (!resolvedPlugins.ok) {
      return { ok: false, error: resolvedPlugins.error };
    }
  }
  const authorization = await authorizeRemoteProjectWrite(
    context,
    projectRead.value.project,
  );
  return authorization.ok
    ? {
        ok: true,
        resolvedTargets: [
          {
            resourceKind: 'remote_project',
            displayName: safeDisplayName(projectRead.value.project.name),
          },
        ],
      }
    : authorization;
}

async function reconcileConnectedTaskCreate(
  input: HostTaskCreateInput,
  context: ServerAuthorizedToolContext,
) {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) return toolErrorResult(organizationError);
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null) return null;
  if (
    row.argumentsHash !== cloudWriteArgumentsHash(taskCreateArguments(input))
  ) {
    return toolErrorResult(idempotencyConflict());
  }
  if (row.status !== 'COMPLETED') return null;
  const result = storedSuccess(
    row.resultJson,
    receiptId(context, input.idempotencyKey),
    input,
  );
  return result.ok
    ? toolSuccessResult(result.output, result.text)
    : toolErrorResult(result.error);
}

export const connectedTaskCreateRoute: ConnectedHostRoute<
  HostTaskCreateInput,
  HostTaskCreateResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await runCreate(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ...outcome,
      output: { ...outcome.output, host: input.host },
    };
  },
  connectedPrepare: prepareConnectedTaskCreate,
  connectedReconcile: reconcileConnectedTaskCreate,
  connectedAuthorizeCollection: (input, context, remote) => {
    const inputRefusal = inputOnlyRefusal(input);
    if (inputRefusal !== null) {
      return Promise.resolve({ ok: false, error: inputRefusal });
    }
    const capabilityRefusal = preProjectCapabilityRefusal(input, remote);
    return capabilityRefusal === null
      ? authorizeConnectedProjectCollection(input, context, remote)
      : Promise.resolve({ ok: false, error: capabilityRefusal });
  },
};
