import {
  EMPTY_AGENT_TASK_FOLD,
  agentTaskFoldFromHistory,
  projectAgentParts,
  type AgentTaskFoldState,
} from '@/lib/cloud/agent-task-fold';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type { ModelCatalog } from '@canopy/protocol/models';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import type {
  RemoteControlChatMessageView,
  RemoteControlChatPart,
  RemoteControlChatProviderAvailability,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatUsage,
} from '@canopy/protocol/remote-control/shell';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  foldChatUsage,
  resolveChatContextWindow as resolveSharedChatContextWindow,
  type ChatUsageAnswer,
} from '@canopy/protocol/cloud-session';
import {
  emptyRemoteControlShellState,
  type RemoteControlChatSummaryEntity,
  type RemoteControlPrStatusEntity,
  type RemoteControlScriptDescriptorEntity,
  type RemoteControlScriptRunEntity,
  type RemoteControlSessionShellState,
  type RemoteControlWorkspaceEntity,
  type RemoteControlWorktreeEntity,
  type RemoteControlWorktreeSetupPhase,
} from '@/components/remote-control/remote-control-types';
import { coreArtifactToAttachmentPart } from '@/lib/cloud/core-artifact-part';
import {
  composeParts,
  createMapperState,
  foldToolActivityHistory,
  mapCoreFrame,
} from '@/lib/cloud/core-event-mapper';
import type {
  CloudCoreModelRef,
  CloudCoreToolActivity,
  CloudAgentTaskError,
  CloudCoreUsage,
} from '@/lib/cloud/core-wire';
import type { CoreMessage } from '@/lib/agentic-core/types';
import type {
  CloudChatCompaction,
  CloudChatHarnessWarning,
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import type {
  CloudWorktreeRepositoryDto,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeSetupScripts,
  type CloudWorktreeSetupScript,
} from '@/lib/cloud/cloud-worktree-setup-scripts';
import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import { CLOUD_ID_PREFIX } from '@/lib/canopy-client/workspaces-canopy-client';
import { isCloudRepositoryWorkspaceType } from '@/lib/canopy-client/cloud-repository-workspace-type';
import { clientLoggerFor } from '@/lib/client-logger';
import {
  cloudWorktreeHealthIssue,
  cloudWorktreeSetupPhase,
} from '@/components/chat/cloud-worktree-presentation';

const WORKSPACE_SEGMENT = 'ws:';
const WORKTREE_SEGMENT = 'task:';

export function cloudWorkspaceLocalId(workspaceExternalId: string): string {
  return `${CLOUD_ID_PREFIX}${WORKSPACE_SEGMENT}${workspaceExternalId}`;
}

export function cloudWorktreeLocalId(externalId: string): string {
  return `${CLOUD_ID_PREFIX}${WORKTREE_SEGMENT}${externalId}`;
}

export function cloudChatLocalId(chatExternalId: string): string {
  return `${CLOUD_ID_PREFIX}${chatExternalId}`;
}

export function cloudAgentSentForDisplay(
  agentSent: AgentSentInfo | undefined,
): AgentSentInfo | undefined {
  if (
    agentSent === undefined ||
    !('sender' in agentSent) ||
    agentSent.sender.kind !== 'cloud_chat'
  ) {
    return agentSent;
  }
  return {
    ...agentSent,
    sender: {
      ...agentSent.sender,
      projectId: cloudWorkspaceLocalId(agentSent.sender.projectId),
    },
  };
}

export function toCloudChatLocalId(chatId: string): string {
  return chatId.startsWith(CLOUD_ID_PREFIX) ? chatId : cloudChatLocalId(chatId);
}

export function cloudExternalIdOf(localId: string): string {
  if (!localId.startsWith(CLOUD_ID_PREFIX)) return localId;
  const rest = localId.slice(CLOUD_ID_PREFIX.length);
  if (rest.startsWith(WORKSPACE_SEGMENT)) {
    return rest.slice(WORKSPACE_SEGMENT.length);
  }
  if (rest.startsWith(WORKTREE_SEGMENT)) {
    return rest.slice(WORKTREE_SEGMENT.length);
  }
  return rest;
}

interface ProjectableChat {
  readonly externalId: string;
  readonly title: string | null;
  readonly taskChatExternalId: string | null;
  readonly worktreeId?: string | null;
  readonly modelDefinitionId: string | null;
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel: string | null;
  readonly fastMode?: boolean;
  readonly createdAtMs: number;
  readonly coreAgentSessionId?: string;
  readonly usage?: RemoteControlChatUsage;
  readonly executionHarness?: AgentExecutionHarness;
  readonly lastActivityAtMs?: number;
  readonly capabilityBundles?: {
    readonly activeBundle?: { readonly digest: string };
    readonly pendingBundle?: { readonly digest: string };
  };
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  readonly capabilityDefaultsRevision?: string;
  readonly capabilityWarnings?: readonly string[];
  readonly capabilityUnavailable?: readonly CapabilityUnavailable[];
}

function capabilityEntityStateOf(
  chat: ProjectableChat,
):
  | NonNullable<RemoteControlChatSummaryEntity['capabilityBundles']>
  | undefined {
  const activeDigest = chat.capabilityBundles?.activeBundle?.digest;
  const pendingDigest = chat.capabilityBundles?.pendingBundle?.digest;
  if (activeDigest === undefined && pendingDigest === undefined) {
    return undefined;
  }
  const warnings = chat.capabilityWarnings;
  const unavailable = chat.capabilityUnavailable;
  return {
    ...(activeDigest !== undefined ? { activeDigest } : {}),
    ...(pendingDigest !== undefined ? { pendingDigest } : {}),
    ...(unavailable !== undefined && unavailable.length > 0
      ? { unavailable: [...unavailable] }
      : {}),
    ...(warnings !== undefined && warnings.length > 0
      ? { warnings: [...warnings] }
      : {}),
  };
}

const UNTITLED_TASK_TITLE = 'New task';

function titleOf(chat: ProjectableChat, ownsWorktree: boolean): string {
  return chat.title ?? (ownsWorktree ? UNTITLED_TASK_TITLE : 'New chat');
}

export function retainedTaskTitle(title: string): string {
  return title.trim() || UNTITLED_TASK_TITLE;
}

export interface CoreRemoteControlChatMessageView extends Omit<
  RemoteControlChatMessageView,
  'parts'
> {
  parts?: RemoteControlChatPart[];
}

export function coreMessageToRemoteControlView(
  chatId: string,
  message: CoreMessage,
  routing?: { workspaceLocalId: string; worktreeLocalId: string },
  toolActivity?: readonly CloudCoreToolActivity[],
  agentTasks: AgentTaskFoldState = EMPTY_AGENT_TASK_FOLD,
): CoreRemoteControlChatMessageView {
  const rootActivity = (toolActivity ?? []).filter(
    (entry) => taskIdOf(entry) === undefined,
  );
  const parts = composeParts(
    message.reasoningText ?? '',
    projectAgentParts(
      [
        ...message.artifacts.map(coreArtifactToAttachmentPart),
        ...foldToolActivityHistory(rootActivity),
      ],
      agentTasks,
      message.turnId ?? message.sourceKey,
    ),
  );
  const agentSent = cloudAgentSentForDisplay(message.agentSent);
  const view: CoreRemoteControlChatMessageView = {
    scope: 'worktree',
    localChatId: chatId,
    localMessageId: message.id,
    workspaceLocalId: routing?.workspaceLocalId ?? chatId,
    worktreeLocalId: routing?.worktreeLocalId ?? chatId,
    role: message.role === 'USER' ? 'user' : 'assistant',
    status: 'complete',
    content: message.text,
    ...(message.clientRequestId === undefined
      ? {}
      : { clientRequestId: message.clientRequestId }),
    ...(message.sourceKey !== undefined
      ? { sourceKey: message.sourceKey }
      : {}),
    ...(message.attachments !== undefined && message.attachments.length > 0
      ? { attachments: [...message.attachments] }
      : {}),
    ...(agentSent === undefined ? {} : { agentSent }),
    occurredAt: new Date(message.createdAtMs).toISOString(),
  };
  if (message.watcherFired !== undefined || message.agentSent !== undefined) {
    parts.push({
      kind: 'prompt_source',
      data: {
        source: 'automated',
        ...(message.watcherFired === undefined
          ? {}
          : { watcherFired: message.watcherFired }),
      },
    });
  }
  if (parts.length > 0) {
    view.parts = parts;
  }
  return view;
}

interface AssistantContentStep {
  text: string;
  parts: RemoteControlChatPart[];
}

function taskIdOf(activity: CloudCoreToolActivity): string | undefined {
  return activity.kind === 'call'
    ? activity.call.taskId
    : activity.result.taskId;
}

function toolCallIdOf(activity: CloudCoreToolActivity): string | undefined {
  return activity.kind === 'call'
    ? activity.call.toolCallId
    : activity.result.toolCallId;
}

function partsForToolBlock(
  toolCallId: string,
  toolName: string,
  toolActivity: readonly CloudCoreToolActivity[],
): RemoteControlChatPart[] {
  const matching = toolActivity.filter(
    (activity) => toolCallIdOf(activity) === toolCallId,
  );
  if (matching.some((activity) => activity.kind === 'call')) {
    return foldToolActivityHistory(matching);
  }
  return foldToolActivityHistory([
    ...matching,
    {
      kind: 'call',
      call: { toolCallId, toolName, input: '' },
    },
  ]);
}

function contentBlockSteps(
  message: CoreMessage,
  toolActivity: readonly CloudCoreToolActivity[],
  artifactParts: readonly RemoteControlChatPart[],
  agentTasks: AgentTaskFoldState,
): AssistantContentStep[] {
  const deliverableParts = artifactParts.filter((part) => {
    if (part.kind !== 'attachment' || part.data === null) return false;
    return (
      typeof part.data === 'object' &&
      !Array.isArray(part.data) &&
      'deliverable' in part.data
    );
  });
  const seedArtifactParts = artifactParts.filter(
    (part) => !deliverableParts.includes(part),
  );
  let step: AssistantContentStep = {
    text: '',
    parts: [...seedArtifactParts],
  };
  const steps: AssistantContentStep[] = [step];
  const referencedToolCallIds = new Set<string>();
  let reasoning = '';
  const turnKey = message.turnId ?? message.sourceKey;

  for (const block of message.contentBlocks ?? []) {
    if (block.type === 'reasoning') {
      reasoning += block.text;
      continue;
    }

    if (block.type === 'text') {
      if (block.text.length === 0) continue;
      if (step.parts.some((part) => part.kind === 'tool_use')) {
        step = { text: '', parts: [] };
        steps.push(step);
      }
      step.text =
        step.text.length > 0 ? `${step.text}\n\n${block.text}` : block.text;
      continue;
    }

    referencedToolCallIds.add(block.toolCallId);
    const parts = partsForToolBlock(
      block.toolCallId,
      block.toolName,
      toolActivity,
    );
    if (projectAgentParts(parts, agentTasks, turnKey).length === 0) continue;
    if (step.text.length > 0) {
      step = { text: '', parts: [] };
      steps.push(step);
    }
    step.parts.push(...parts);
  }

  const unreferencedActivity = toolActivity.filter((activity) => {
    const toolCallId = toolCallIdOf(activity);
    return toolCallId === undefined || !referencedToolCallIds.has(toolCallId);
  });
  if (unreferencedActivity.length > 0) {
    steps.at(-1)?.parts.push(...foldToolActivityHistory(unreferencedActivity));
  }

  for (const step of steps)
    step.parts = [...projectAgentParts(step.parts, agentTasks, turnKey)];
  const thinking = reasoning || message.reasoningText || '';
  if (thinking.length > 0) {
    steps[0].parts = composeParts(thinking, steps[0].parts);
  }
  steps.at(-1)?.parts.push(...deliverableParts);
  return steps;
}

export function coreMessageToRemoteControlViews(
  chatId: string,
  message: CoreMessage,
  routing?: { workspaceLocalId: string; worktreeLocalId: string },
  toolActivity?: readonly CloudCoreToolActivity[],
  agentTasks: AgentTaskFoldState = EMPTY_AGENT_TASK_FOLD,
): readonly CoreRemoteControlChatMessageView[] {
  if (message.taskId !== undefined) return [];
  const rootActivity = (toolActivity ?? []).filter(
    (entry) => taskIdOf(entry) === undefined,
  );
  const view = coreMessageToRemoteControlView(
    chatId,
    message,
    routing,
    rootActivity,
    agentTasks,
  );
  if (
    message.role === 'ASSISTANT' &&
    message.contentBlocks !== undefined &&
    message.contentBlocks.length > 0
  ) {
    const viewParts: readonly RemoteControlChatPart[] = Array.isArray(
      view.parts,
    )
      ? view.parts
      : [];
    const artifactParts = viewParts.filter(
      (part) => part.kind === 'attachment',
    );
    return contentBlockSteps(
      message,
      rootActivity,
      artifactParts,
      agentTasks,
    ).map((step, index) => {
      const projected: CoreRemoteControlChatMessageView = {
        ...view,
        localMessageId: `${message.id}:${index}`,
        content: step.text,
      };
      delete projected.parts;
      if (step.parts.length > 0) projected.parts = step.parts;
      return projected;
    });
  }
  if (message.role !== 'ASSISTANT' || (toolActivity?.length ?? 0) === 0) {
    return [view];
  }

  const activity: CoreRemoteControlChatMessageView = {
    ...view,
    localMessageId: `${message.id}:0`,
    content: '',
  };
  if (view.content.length === 0) return [activity];

  const final: CoreRemoteControlChatMessageView = {
    ...view,
    localMessageId: `${message.id}:1`,
  };
  delete final.parts;
  return [activity, final];
}

interface WorkspaceProjection {
  readonly worktrees: RemoteControlWorktreeEntity[];
  readonly chatSummaries: RemoteControlChatSummaryEntity[];
  readonly chatMessages: RemoteControlChatMessageView[];
}

function coworkItemGroups(
  groups: readonly SidebarItemGroup[],
): SidebarItemGroup[] {
  return groups.map((group) => ({
    ...group,
    memberIds: group.memberIds.map(cloudWorktreeLocalId),
  }));
}

interface ItemGroupRow {
  readonly localId: string;
  readonly chatIds: readonly string[];
  readonly rootChatId?: string;
}

function repositoryItemGroups(
  groups: readonly SidebarItemGroup[],
  rows: readonly ItemGroupRow[],
): SidebarItemGroup[] {
  const groupIdByChatId = new Map<string, string>();
  for (const group of groups) {
    for (const chatId of group.memberIds) {
      if (!groupIdByChatId.has(chatId)) groupIdByChatId.set(chatId, group.id);
    }
  }
  const rowByDecidingChatId = new Map<string, string>();
  for (const row of rows) {
    const decidingChatId =
      row.rootChatId !== undefined && groupIdByChatId.has(row.rootChatId)
        ? row.rootChatId
        : row.chatIds.find((chatId) => groupIdByChatId.has(chatId));
    if (decidingChatId !== undefined) {
      rowByDecidingChatId.set(decidingChatId, row.localId);
    }
  }
  const placed = new Set<string>();
  return groups.map((group) => ({
    ...group,
    memberIds: group.memberIds.flatMap((chatId) => {
      const rowId = rowByDecidingChatId.get(chatId);
      if (
        rowId === undefined ||
        groupIdByChatId.get(chatId) !== group.id ||
        placed.has(rowId)
      ) {
        return [];
      }
      placed.add(rowId);
      return [rowId];
    }),
  }));
}

type GroupableChat = Pick<
  ProjectableChat,
  'externalId' | 'taskChatExternalId' | 'worktreeId'
>;

function listedItemGroupRowsOf(workspace: {
  readonly worktrees?: readonly { readonly externalId: string }[];
  readonly chats: readonly GroupableChat[];
}): ItemGroupRow[] {
  const chatsByWorktreeId = new Map<string, GroupableChat[]>();
  for (const chat of workspace.chats) {
    const worktreeId = chat.worktreeId ?? null;
    if (worktreeId === null) continue;
    const onRow = chatsByWorktreeId.get(worktreeId);
    if (onRow === undefined) chatsByWorktreeId.set(worktreeId, [chat]);
    else onRow.push(chat);
  }
  return (workspace.worktrees ?? []).map((worktree) => {
    const chats = chatsByWorktreeId.get(worktree.externalId) ?? [];
    const root = chats.find((chat) => chat.taskChatExternalId === null);
    return {
      localId: cloudWorktreeLocalId(worktree.externalId),
      chatIds: chats.map((chat) => chat.externalId),
      ...(root === undefined ? {} : { rootChatId: root.externalId }),
    };
  });
}

function workspaceTypeOf(workspace: {
  readonly executionKind?: CloudWorkspaceSummary['executionKind'];
  readonly repository?: CloudWorkspaceSummary['repository'];
}): Pick<RemoteControlWorkspaceEntity, 'type' | 'repos'> {
  if (workspace.executionKind !== 'REPOSITORY') return { type: 'cowork' };
  const children = workspace.repository?.children ?? [];
  return children.length === 0
    ? { type: 'single-repo' }
    : {
        type: 'multi-repo',
        repos: children.map((child) => ({
          id: child.id,
          name: child.name,
          repoPath: `repos/${child.id}`,
        })),
      };
}

function projectWorkspaceEntity(
  workspace: {
    readonly defaultModelDefinitionId?: string | null;
    readonly chatsHome?: true;
    readonly itemGroups?: readonly SidebarItemGroup[];
    readonly itemGroupsRevision?: number;
    readonly itemGroupingAvailable?: boolean;
    readonly externalId: string;
    readonly name: string;
    readonly color?: string | null;
    readonly sharedFrom?: CloudWorkspaceSummary['sharedFrom'];
    readonly ownerOrganizationId?: string | null;
    readonly executionKind?: CloudWorkspaceSummary['executionKind'];
    readonly repository?: CloudWorkspaceSummary['repository'];
    readonly worktrees?: readonly { readonly externalId: string }[];
    readonly chats: readonly GroupableChat[];
  },
  order: number,
): RemoteControlWorkspaceEntity {
  return {
    ...(workspace.defaultModelDefinitionId == null
      ? {}
      : { defaultModelDefinitionId: workspace.defaultModelDefinitionId }),
    localId: cloudWorkspaceLocalId(workspace.externalId),
    itemSortMode: 'last-updated',
    itemGroupingAvailable:
      workspace.sharedFrom === undefined &&
      workspace.itemGroupingAvailable === true,
    ...(workspace.itemGroups === undefined
      ? {}
      : {
          itemGroups:
            workspace.executionKind === 'REPOSITORY'
              ? repositoryItemGroups(
                  workspace.itemGroups,
                  listedItemGroupRowsOf(workspace),
                )
              : coworkItemGroups(workspace.itemGroups),
        }),
    ...(workspace.itemGroupsRevision === undefined
      ? {}
      : { itemGroupsRevision: workspace.itemGroupsRevision }),
    name: workspace.name,
    ...workspaceTypeOf(workspace),
    ...(workspace.repository?.composition?.temporary === true
      ? { temporary: true, alwaysShow: false }
      : {}),
    layout: 'tree',
    backend: 'cloud',
    ...(workspace.sharedFrom !== undefined
      ? { sharedFrom: true as const }
      : {}),
    ...(workspace.chatsHome === true ? { chatsHome: true as const } : {}),
    ...(workspace.color ? { color: workspace.color } : {}),
    ...(typeof workspace.ownerOrganizationId === 'string' &&
    workspace.ownerOrganizationId.length > 0
      ? {
          owner: {
            type: 'cloud-organization' as const,
            organizationId: workspace.ownerOrganizationId,
          },
        }
      : {}),
    order,
  };
}

function runningModelIdOf(
  chat: Pick<ProjectableChat, 'modelDefinitionId' | 'executionHarness'>,
  messages: readonly CoreMessage[],
  catalog: ModelCatalog,
  modelHarnesses: Readonly<Record<string, AiGatewayHarness>>,
): string | undefined {
  const answered = answeredModelIdOf(messages);
  const persisted = chat.modelDefinitionId ?? undefined;
  if (answered === undefined) {
    return persisted ?? catalog.find((option) => option.isDefault)?.id;
  }
  const answeredHarness = chat.executionHarness ?? modelHarnesses[answered];
  const persistedHarness =
    persisted === undefined ? undefined : modelHarnesses[persisted];
  const persistedIsSelectable = catalog.some(
    (option) => option.id === persisted,
  );
  return persistedIsSelectable &&
    (answeredHarness === undefined ||
      persistedHarness === undefined ||
      persistedHarness === answeredHarness)
    ? persisted
    : answered;
}

function harnessOfChat(
  chat: Pick<ProjectableChat, 'executionHarness'>,
  messages: readonly CoreMessage[],
  modelHarnesses: Readonly<Record<string, AiGatewayHarness>>,
): AgentExecutionHarness | undefined {
  if (chat.executionHarness !== undefined) return chat.executionHarness;
  const answered = answeredModelIdOf(messages);
  if (answered === undefined) return undefined;
  return modelHarnesses[answered];
}

function answeredModelIdOf(
  messages: readonly CoreMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'ASSISTANT' && message.model?.id) {
      return message.model.id;
    }
  }
  return undefined;
}

function toolActivityKeys(entry: CloudCoreToolActivity): {
  sourceKey?: string;
  toolCallId?: string;
} {
  const value = entry.kind === 'call' ? entry.call : entry.result;
  return {
    ...(value.sourceKey !== undefined ? { sourceKey: value.sourceKey } : {}),
    ...(value.toolCallId !== undefined ? { toolCallId: value.toolCallId } : {}),
  };
}

export function toolActivityBySourceKey(
  activity: readonly CloudCoreToolActivity[],
  messages: readonly CoreMessage[],
): Map<string, CloudCoreToolActivity[]> {
  const sourceKeyByToolCallId = contentBlockSourceKeys(messages);
  for (const entry of activity) {
    if (taskIdOf(entry) !== undefined) continue;
    const { sourceKey, toolCallId } = toolActivityKeys(entry);
    if (sourceKey === undefined || toolCallId === undefined) continue;
    const seen = sourceKeyByToolCallId.get(toolCallId);
    if (seen === undefined) sourceKeyByToolCallId.set(toolCallId, sourceKey);
    else if (seen !== sourceKey) sourceKeyByToolCallId.set(toolCallId, null);
  }

  const grouped = new Map<string, CloudCoreToolActivity[]>();
  for (const entry of activity) {
    if (taskIdOf(entry) !== undefined) continue;
    const { sourceKey, toolCallId } = toolActivityKeys(entry);
    const resolved =
      sourceKey ??
      (toolCallId === undefined
        ? undefined
        : (sourceKeyByToolCallId.get(toolCallId) ?? undefined));
    if (resolved === undefined || resolved === null) continue;
    const bucket = grouped.get(resolved);
    if (bucket) bucket.push(entry);
    else grouped.set(resolved, [entry]);
  }
  return grouped;
}

function contentBlockSourceKeys(
  messages: readonly CoreMessage[],
): Map<string, string | null> {
  const sourceKeyByToolCallId = new Map<string, string | null>();
  for (const message of messages) {
    if (
      message.taskId !== undefined ||
      message.role !== 'ASSISTANT' ||
      message.sourceKey === undefined
    ) {
      continue;
    }
    for (const block of message.contentBlocks ?? []) {
      if (block.type !== 'tool_call') continue;
      const seen = sourceKeyByToolCallId.get(block.toolCallId);
      if (seen === undefined) {
        sourceKeyByToolCallId.set(block.toolCallId, message.sourceKey);
      } else if (seen !== message.sourceKey) {
        sourceKeyByToolCallId.set(block.toolCallId, null);
      }
    }
  }
  return sourceKeyByToolCallId;
}

function providerAvailabilityOf(
  modelCatalog: ModelCatalog,
): RemoteControlChatProviderAvailability {
  const availability: RemoteControlChatProviderAvailability = {};
  for (const option of modelCatalog) {
    if (!option.available) continue;
    if (option.provider === 'claude') availability.claude = true;
    else if (option.provider === 'codex') availability.codex = true;
    else if (option.provider === 'ollama') availability.ollama = true;
  }
  return availability;
}

export const CLOUD_SYNTHETIC_BRANCH = 'cloud';

function catalogContextWindowOf(
  modelCatalog: ModelCatalog,
): (modelId: string) => number | undefined {
  return (modelId) =>
    modelCatalog.find((option) => option.id === modelId)?.contextWindow;
}

export function resolveChatContextWindow(
  usage: CloudCoreUsage | undefined,
  model: CloudCoreModelRef | string | undefined,
  modelCatalog: ModelCatalog,
): number | undefined {
  return resolveSharedChatContextWindow(
    usage,
    model,
    catalogContextWindowOf(modelCatalog),
  );
}

function contextTokensOf(
  usage: CloudCoreUsage | undefined,
): number | undefined {
  return usage?.contextTokens;
}

function billableCostOf(message: CoreMessage): number | undefined {
  switch (message.cost.kind) {
    case 'billable': {
      const value = Number(message.cost.costUsd);
      return Number.isFinite(value) ? value : undefined;
    }
    case 'zero':
      return 0;
    default:
      return undefined;
  }
}

export function hydrateChatUsage(
  messages: readonly CoreMessage[],
  modelCatalog: ModelCatalog,
  compactions: readonly CloudChatCompaction[] = [],
): RemoteControlChatUsage | undefined {
  return foldChatUsage(
    messages
      .filter((message) => message.role === 'ASSISTANT')
      .map((message): ChatUsageAnswer => {
        const costUsd = billableCostOf(message);
        return {
          ...(message.usage === undefined ? {} : { usage: message.usage }),
          ...(message.model === undefined ? {} : { model: message.model }),
          ...(costUsd === undefined ? {} : { costUsd }),
          createdAtMs: message.createdAtMs,
        };
      }),
    {
      catalogContextWindow: catalogContextWindowOf(modelCatalog),
      compactions,
    },
  );
}

interface ChatProjectionSources {
  readonly taskErrorsByChat?: Readonly<
    Record<string, readonly CloudAgentTaskError[]>
  >;
  readonly toolActivityByChat?: Readonly<
    Record<string, readonly CloudCoreToolActivity[]>
  >;
  readonly modelHarnesses?: Readonly<Record<string, AiGatewayHarness>>;
  readonly executionHarnessesByChat?: Readonly<
    Record<string, AiGatewayHarness>
  >;
  readonly harnessWarningsByChat?: Readonly<
    Record<string, readonly CloudChatHarnessWarning[]>
  >;
  readonly compactionsByChat?: Readonly<
    Record<string, readonly CloudChatCompaction[]>
  >;
  readonly taskMessagesByChat?: Readonly<
    Record<string, readonly CoreMessage[]>
  >;
}

function withExecutionHarness(
  chat: ProjectableChat,
  sources: ChatProjectionSources,
): ProjectableChat {
  const executionHarness = sources.executionHarnessesByChat?.[chat.externalId];
  return executionHarness === undefined ? chat : { ...chat, executionHarness };
}

function transcriptActivityAtOf(
  chat: ProjectableChat,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
): number {
  return Math.max(
    chat.createdAtMs,
    ...(messagesByChat[chat.externalId] ?? []).map(
      (message) => message.createdAtMs,
    ),
  );
}

interface ChatPlacement {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly cloudWorktreeExternalId?: string;
  readonly order: number;
  readonly active: boolean;
  readonly headsTask: boolean;
  readonly transcriptActivityAtMs: number;
}

function chatSummaryOf(
  chat: ProjectableChat,
  placement: ChatPlacement,
  modelCatalog: ModelCatalog,
  messages: readonly CoreMessage[],
  modelHarnesses: Readonly<Record<string, AiGatewayHarness>>,
  compactions: readonly CloudChatCompaction[],
): RemoteControlChatSummaryEntity {
  const chatLocalId = cloudChatLocalId(chat.externalId);
  const capabilityBundles = capabilityEntityStateOf(chat);
  const usage =
    hydrateChatUsage(messages, modelCatalog, compactions) ?? chat.usage;
  const executionHarness = harnessOfChat(chat, messages, modelHarnesses);
  return {
    localId: chatLocalId,
    chatId: chatLocalId,
    scope: 'worktree',
    workspaceLocalId: placement.workspaceLocalId,
    worktreeLocalId: placement.worktreeLocalId,
    ...(placement.cloudWorktreeExternalId === undefined
      ? {}
      : { cloudWorktreeExternalId: placement.cloudWorktreeExternalId }),
    ...(placement.cloudWorktreeExternalId !== undefined &&
    chat.taskChatExternalId === null
      ? { cloudWorktreeRoot: true as const }
      : {}),
    title: titleOf(chat, placement.headsTask),
    ...(chat.title === null ? { cloudTitleIsPlaceholder: true as const } : {}),
    order: placement.order,
    createdAt: new Date(chat.createdAtMs).toISOString(),
    ...(chat.coreAgentSessionId === undefined
      ? {}
      : { coreAgentSessionId: chat.coreAgentSessionId }),
    active: placement.active,
    model: runningModelIdOf(chat, messages, modelCatalog, modelHarnesses),
    thinkingLevel: isThinkingLevel(chat.thinkingLevel)
      ? chat.thinkingLevel
      : undefined,
    ...(chat.modelSelectionMode === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(chat.fastMode === undefined ? {} : { fastMode: chat.fastMode }),
    ...(usage === undefined ? {} : { usage }),
    availableModels: [...modelCatalog],
    ...(executionHarness !== undefined ? { executionHarness } : {}),
    providerAvailability: providerAvailabilityOf(modelCatalog),
    ...(chat.capabilitySelections !== undefined
      ? { pluginSelectionsDetail: chat.capabilitySelections }
      : {}),
    ...(chat.inheritedCapabilitySelections !== undefined
      ? {
          inheritedPluginSelectionsDetail: chat.inheritedCapabilitySelections,
        }
      : {}),
    ...(chat.capabilityDefaultsRevision !== undefined
      ? { pluginDefaultsRevision: chat.capabilityDefaultsRevision }
      : {}),
    ...(capabilityBundles !== undefined ? { capabilityBundles } : {}),
  };
}

interface ReplayScope {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

function pushHarnessWarningViews(
  views: RemoteControlChatMessageView[],
  scope: ReplayScope,
  warnings: readonly CloudChatHarnessWarning[],
  fallbackTimeMs: number,
): void {
  let untimestampedOffset = 0;
  for (const warning of warnings) {
    const mapped = mapCoreFrame(
      createMapperState(
        () =>
          warning.occurredAtMs ?? fallbackTimeMs + (untimestampedOffset += 1),
      ),
      scope,
      {
        type: 'harness.warning',
        warningCode: warning.warningCode,
        ...(warning.warningMessage === undefined
          ? {}
          : { warningMessage: warning.warningMessage }),
        ...(warning.warnings === undefined
          ? {}
          : { warnings: warning.warnings }),
        ...(warning.filenames === undefined
          ? {}
          : { filenames: warning.filenames }),
      },
      warning.eventId,
    );
    for (const event of mapped.events) {
      views.push({
        scope: event.scope,
        localChatId: event.chatId,
        localMessageId: event.message.messageId,
        workspaceLocalId: event.workspaceLocalId,
        worktreeLocalId: event.worktreeLocalId,
        role: event.message.role,
        status: event.message.status,
        content: event.message.text,
        occurredAt: new Date(event.message.createdAtMs).toISOString(),
      });
    }
  }
}

function pushCompactionViews(
  views: RemoteControlChatMessageView[],
  scope: ReplayScope,
  compactions: readonly CloudChatCompaction[],
  fallbackTimeMs: number,
): void {
  let untimestampedOffset = 0;
  for (const compaction of compactions) {
    const mapped = mapCoreFrame(
      createMapperState(
        () =>
          compaction.occurredAtMs ??
          fallbackTimeMs + (untimestampedOffset += 1),
      ),
      scope,
      {
        type: 'harness.event',
        kind: 'compaction',
        ...(compaction.trigger === undefined
          ? {}
          : { trigger: compaction.trigger }),
        ...(compaction.summary === undefined
          ? {}
          : { summary: compaction.summary }),
        ...(compaction.tokensBefore === undefined
          ? {}
          : { tokensBefore: compaction.tokensBefore }),
        ...(compaction.tokensAfter === undefined
          ? {}
          : { tokensAfter: compaction.tokensAfter }),
      },
      compaction.eventId,
    );
    for (const event of mapped.events) {
      views.push({
        scope: event.scope,
        localChatId: event.chatId,
        localMessageId: event.message.messageId,
        workspaceLocalId: event.workspaceLocalId,
        worktreeLocalId: event.worktreeLocalId,
        role: event.message.role,
        status: event.message.status,
        content: event.message.text,
        ...(event.message.parts === undefined
          ? {}
          : { parts: event.message.parts }),
        occurredAt: new Date(event.message.createdAtMs).toISOString(),
      });
    }
  }
}

function projectChatOnWorktree(
  chat: ProjectableChat,
  placement: ChatPlacement,
  modelCatalog: ModelCatalog,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
  sources: ChatProjectionSources,
  into: Pick<WorkspaceProjection, 'chatSummaries' | 'chatMessages'>,
): void {
  const { workspaceLocalId, worktreeLocalId } = placement;
  const messages = messagesByChat[chat.externalId] ?? [];
  const compactions = sources.compactionsByChat?.[chat.externalId] ?? [];
  const harnessWarnings =
    sources.harnessWarningsByChat?.[chat.externalId] ?? [];
  const chatLocalId = cloudChatLocalId(chat.externalId);
  into.chatSummaries.push(
    chatSummaryOf(
      chat,
      placement,
      modelCatalog,
      messages,
      sources.modelHarnesses ?? {},
      compactions,
    ),
  );
  const toolActivity = sources.toolActivityByChat?.[chat.externalId] ?? [];
  const taskMessages = sources.taskMessagesByChat?.[chat.externalId] ?? [];
  const agentTasks = agentTaskFoldFromHistory({
    toolActivity,
    taskErrors: sources.taskErrorsByChat?.[chat.externalId],
    messages:
      taskMessages.length === 0 ? messages : [...messages, ...taskMessages],
  });
  const activityBySourceKey = toolActivityBySourceKey(toolActivity, messages);
  for (const message of messages) {
    into.chatMessages.push(
      ...coreMessageToRemoteControlViews(
        chatLocalId,
        message,
        { workspaceLocalId, worktreeLocalId },
        message.role === 'ASSISTANT' && message.sourceKey
          ? activityBySourceKey.get(message.sourceKey)
          : undefined,
        agentTasks,
      ),
    );
  }
  const scope: ReplayScope = {
    workspaceLocalId,
    worktreeLocalId,
    chatId: chatLocalId,
  };
  const fallbackTimeMs = Math.max(
    placement.transcriptActivityAtMs,
    ...harnessWarnings.flatMap((warning) =>
      warning.occurredAtMs === undefined ? [] : [warning.occurredAtMs],
    ),
  );
  pushHarnessWarningViews(
    into.chatMessages,
    scope,
    harnessWarnings,
    fallbackTimeMs,
  );
  pushCompactionViews(into.chatMessages, scope, compactions, fallbackTimeMs);
}

function orderWorktreesByRecency(
  worktrees: RemoteControlWorktreeEntity[],
): void {
  worktrees.sort(
    (left, right) =>
      Date.parse(right.lastActivityAt ?? '') -
      Date.parse(left.lastActivityAt ?? ''),
  );
  worktrees.forEach((worktree, index) => {
    worktree.order = index;
  });
}

function projectWorkspaceChats(
  workspaceLocalId: string,
  chats: readonly ProjectableChat[],
  modelCatalog: ModelCatalog,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
  sources: ChatProjectionSources = {},
): WorkspaceProjection {
  const projection: WorkspaceProjection = {
    worktrees: [],
    chatSummaries: [],
    chatMessages: [],
  };

  const chatIds = new Set(chats.map((chat) => chat.externalId));
  const taskChatIdFor = (chat: ProjectableChat): string =>
    chat.taskChatExternalId && chatIds.has(chat.taskChatExternalId)
      ? chat.taskChatExternalId
      : chat.externalId;
  const transcriptActivityAtByChatId = new Map<string, number>();
  const lastActivityAtByTaskChatId = new Map<string, number>();
  for (const chat of chats) {
    const transcriptActivityAtMs = transcriptActivityAtOf(chat, messagesByChat);
    transcriptActivityAtByChatId.set(chat.externalId, transcriptActivityAtMs);
    const taskChatId = taskChatIdFor(chat);
    const lastActivityAtMs = chat.lastActivityAtMs ?? transcriptActivityAtMs;
    lastActivityAtByTaskChatId.set(
      taskChatId,
      Math.max(
        lastActivityAtByTaskChatId.get(taskChatId) ?? 0,
        lastActivityAtMs,
      ),
    );
  }
  const tabOrder = new Map<string, number>();
  let worktreeCount = 0;

  chats.forEach((sourceChat) => {
    const chat = withExecutionHarness(sourceChat, sources);
    const taskChatId = taskChatIdFor(chat);
    const worktreeLocalId = cloudWorktreeLocalId(taskChatId);
    const ownsWorktree = taskChatId === chat.externalId;
    const transcriptActivityAtMs =
      transcriptActivityAtByChatId.get(chat.externalId) ?? chat.createdAtMs;
    const lastActivityAtMs =
      lastActivityAtByTaskChatId.get(taskChatId) ?? transcriptActivityAtMs;
    if (ownsWorktree) {
      projection.worktrees.push({
        localId: worktreeLocalId,
        workspaceLocalId,
        branch: CLOUD_SYNTHETIC_BRANCH,
        backend: 'cloud',
        label: titleOf(chat, true),
        order: worktreeCount,
        lastActivityAt: new Date(lastActivityAtMs).toISOString(),
      });
      worktreeCount += 1;
    }
    const order = tabOrder.get(worktreeLocalId) ?? 0;
    tabOrder.set(worktreeLocalId, order + 1);
    projectChatOnWorktree(
      chat,
      {
        workspaceLocalId,
        worktreeLocalId,
        order,
        active: ownsWorktree,
        headsTask: ownsWorktree,
        transcriptActivityAtMs,
      },
      modelCatalog,
      messagesByChat,
      sources,
      projection,
    );
  });

  orderWorktreesByRecency(projection.worktrees);
  return projection;
}

export interface ProjectableWorktree {
  readonly externalId: string;
  readonly revision: number;
  readonly label: string | null;
  readonly hidden: boolean;
  readonly createdAtMs: number;
  readonly lastActivityAtMs: number | null;
  readonly branch: string;
  readonly trackedBaseBranch?: string;
  readonly setupPhase: RemoteControlWorktreeSetupPhase;
  readonly healthIssue?: NonNullable<
    RemoteControlWorktreeEntity['healthIssue']
  >;
  readonly firstMessage?: NonNullable<
    RemoteControlWorktreeEntity['cloudFirstMessage']
  >;
}

function projectableWorktreeOf(
  row: CloudWorktreeSummaryDto,
): ProjectableWorktree {
  const repository: CloudWorktreeRepositoryDto | undefined =
    row.repositories[0];
  const healthIssue = cloudWorktreeHealthIssue(row);
  return {
    externalId: row.externalId,
    revision: row.revision,
    label: row.label,
    hidden: row.hidden,
    createdAtMs: row.createdAtMs,
    lastActivityAtMs: row.lastActivityAtMs,
    branch: repository?.branchName ?? '',
    ...(repository === undefined
      ? {}
      : { trackedBaseBranch: repository.baseBranch }),
    setupPhase: cloudWorktreeSetupPhase(row),
    ...(healthIssue === undefined ? {} : { healthIssue }),
    ...(row.firstMessage == null ? {} : { firstMessage: row.firstMessage }),
  };
}

function projectRepositoryWorktree(
  workspaceLocalId: string,
  worktree: ProjectableWorktree,
  order: number,
  lastActivityAtMs: number,
): RemoteControlWorktreeEntity {
  return {
    localId: cloudWorktreeLocalId(worktree.externalId),
    workspaceLocalId,
    branch: worktree.branch,
    ...(worktree.trackedBaseBranch === undefined
      ? {}
      : { trackedBaseBranch: worktree.trackedBaseBranch }),
    backend: 'cloud',
    ...(worktree.label === null ? {} : { label: worktree.label }),
    hidden: worktree.hidden,
    createdAt: new Date(worktree.createdAtMs).toISOString(),
    cloudWorktreeRevision: worktree.revision,
    order,
    setupPhase: worktree.setupPhase,
    ...(worktree.healthIssue === undefined
      ? {}
      : { healthIssue: worktree.healthIssue }),
    ...(worktree.firstMessage === undefined
      ? {}
      : { cloudFirstMessage: worktree.firstMessage }),
    lastActivityAt: new Date(lastActivityAtMs).toISOString(),
  };
}

const snapshotLog = clientLoggerFor('cloud-snapshot');

function worktreeSetupScripts(worktree: CloudWorktreeSummaryDto): {
  readonly scriptDescriptors: RemoteControlScriptDescriptorEntity[];
  readonly scriptRuns: RemoteControlScriptRunEntity[];
} {
  const scripts = cloudWorktreeSetupScripts(worktree).map((script) =>
    worktreeSetupScript(worktree, script),
  );
  return {
    scriptDescriptors: scripts.flatMap((script) => script.scriptDescriptors),
    scriptRuns: scripts.flatMap((script) => script.scriptRuns),
  };
}

function worktreeSetupScript(
  worktree: CloudWorktreeSummaryDto,
  { scriptKey, name, repository, setup }: CloudWorktreeSetupScript,
): {
  readonly scriptDescriptors: RemoteControlScriptDescriptorEntity[];
  readonly scriptRuns: RemoteControlScriptRunEntity[];
} {
  const worktreeLocalId = cloudWorktreeLocalId(worktree.externalId);
  const identity = {
    localId:
      repository === undefined
        ? `${worktreeLocalId}:setup`
        : `${worktreeLocalId}:${repository.externalId}:setup`,
    workspaceLocalId: cloudWorkspaceLocalId(worktree.workspaceId),
    worktreeLocalId,
    name,
    scriptKey,
    scriptName: 'setup',
    ...(repository === undefined
      ? { target: 'project' as const }
      : {
          target: 'workspace-repo' as const,
          repoId: repository.externalId,
          repoName: repository.fullName,
        }),
    lifecycle: 'setup' as const,
    ...(setup.command === undefined ? {} : { command: setup.command }),
  };
  if (setup.status === 'pending' || setup.status === 'blocked') {
    return {
      scriptDescriptors: [
        { ...identity, runDisabled: setup.status === 'blocked' },
      ],
      scriptRuns: [],
    };
  }
  return {
    scriptDescriptors: [{ ...identity, runDisabled: false }],
    scriptRuns: [
      {
        ...identity,
        status:
          setup.status === 'succeeded'
            ? 'success'
            : setup.status === 'running' || setup.status === 'stopping'
              ? setup.status
              : 'failed',
        ...(setup.output === null ? {} : { outputTail: setup.output }),
        ...(setup.exitCode === null ? {} : { exitCode: setup.exitCode }),
        ...(setup.startedAtMs == null
          ? {}
          : { startedAt: new Date(setup.startedAtMs).toISOString() }),
        ...(setup.finishedAtMs == null
          ? {}
          : { finishedAt: new Date(setup.finishedAtMs).toISOString() }),
        ...(setup.durationMs === undefined
          ? {}
          : { durationMs: setup.durationMs }),
        ...(setup.timedOut === undefined ? {} : { timedOut: setup.timedOut }),
        ...(setup.startError === undefined
          ? {}
          : { startError: setup.startError }),
        cancelable: setup.canCancel === true,
      },
    ],
  };
}

function workspaceSetupScripts(workspace: CloudWorkspaceSummary): {
  readonly scriptDescriptors: RemoteControlScriptDescriptorEntity[];
  readonly scriptRuns: RemoteControlScriptRunEntity[];
} {
  const result: {
    scriptDescriptors: RemoteControlScriptDescriptorEntity[];
    scriptRuns: RemoteControlScriptRunEntity[];
  } = { scriptDescriptors: [], scriptRuns: [] };
  for (const worktree of workspace.worktrees ?? []) {
    const setup = worktreeSetupScripts(worktree);
    result.scriptDescriptors.push(...setup.scriptDescriptors);
    result.scriptRuns.push(...setup.scriptRuns);
  }
  return result;
}

const reportedUnlistedWorktreeChats = new Set<string>();

function reportUnlistedWorktreeChat(
  chatExternalId: string,
  worktreeId: string | null,
): void {
  const key = `${chatExternalId}\u0000${worktreeId ?? ''}`;
  if (reportedUnlistedWorktreeChats.has(key)) return;
  reportedUnlistedWorktreeChats.add(key);
  snapshotLog.warn('Dropped a repository chat whose worktree is not listed', {
    chatId: chatExternalId,
    worktreeId,
  });
}

function projectRepositoryWorktrees(
  workspaceLocalId: string,
  worktrees: readonly ProjectableWorktree[],
  chats: readonly ProjectableChat[],
  modelCatalog: ModelCatalog,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
  sources: ChatProjectionSources = {},
): WorkspaceProjection {
  const listed = new Set(worktrees.map((worktree) => worktree.externalId));
  const placed: {
    readonly chat: ProjectableChat;
    readonly worktreeId: string;
  }[] = [];
  for (const chat of chats) {
    const worktreeId = chat.worktreeId ?? null;
    if (worktreeId !== null && listed.has(worktreeId)) {
      placed.push({ chat, worktreeId });
    } else {
      reportUnlistedWorktreeChat(chat.externalId, worktreeId);
    }
  }

  const lastActivityAtByWorktreeId = new Map(
    worktrees.map((worktree) => [
      worktree.externalId,
      worktree.lastActivityAtMs ?? worktree.createdAtMs,
    ]),
  );
  const transcriptActivityAtByChatId = new Map<string, number>();
  for (const { chat, worktreeId } of placed) {
    const transcriptActivityAtMs = transcriptActivityAtOf(chat, messagesByChat);
    transcriptActivityAtByChatId.set(chat.externalId, transcriptActivityAtMs);
    lastActivityAtByWorktreeId.set(
      worktreeId,
      Math.max(
        lastActivityAtByWorktreeId.get(worktreeId) ?? 0,
        chat.lastActivityAtMs ?? transcriptActivityAtMs,
      ),
    );
  }

  const projection: WorkspaceProjection = {
    worktrees: worktrees.map((worktree, index) =>
      projectRepositoryWorktree(
        workspaceLocalId,
        worktree,
        index,
        lastActivityAtByWorktreeId.get(worktree.externalId) ??
          worktree.createdAtMs,
      ),
    ),
    chatSummaries: [],
    chatMessages: [],
  };
  const tabOrder = new Map<string, number>();
  for (const { chat, worktreeId } of placed) {
    const order = tabOrder.get(worktreeId) ?? 0;
    tabOrder.set(worktreeId, order + 1);
    projectChatOnWorktree(
      withExecutionHarness(chat, sources),
      {
        workspaceLocalId,
        worktreeLocalId: cloudWorktreeLocalId(worktreeId),
        cloudWorktreeExternalId: worktreeId,
        order,
        active: order === 0,
        headsTask: false,
        transcriptActivityAtMs:
          transcriptActivityAtByChatId.get(chat.externalId) ?? chat.createdAtMs,
      },
      modelCatalog,
      messagesByChat,
      sources,
      projection,
    );
  }

  orderWorktreesByRecency(projection.worktrees);
  return projection;
}

function projectWorkspaceRows(
  workspace: CloudWorkspaceSummary,
  modelCatalog: ModelCatalog,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
  sources: ChatProjectionSources = {},
): WorkspaceProjection {
  const workspaceLocalId = cloudWorkspaceLocalId(workspace.externalId);
  return workspace.executionKind === 'REPOSITORY'
    ? projectRepositoryWorktrees(
        workspaceLocalId,
        (workspace.worktrees ?? []).map(projectableWorktreeOf),
        workspace.chats,
        modelCatalog,
        messagesByChat,
        sources,
      )
    : projectWorkspaceChats(
        workspaceLocalId,
        workspace.chats,
        modelCatalog,
        messagesByChat,
        sources,
      );
}

export function seedCloudPullRequestStatuses(
  workspaces: readonly CloudWorkspaceSummary[],
  live: {
    readonly prStatuses: Readonly<Record<string, RemoteControlPrStatusEntity>>;
    readonly gitStates: Readonly<Record<string, unknown>>;
  },
): Record<string, RemoteControlPrStatusEntity> {
  const statuses: Record<string, RemoteControlPrStatusEntity> = {
    ...live.prStatuses,
  };
  for (const workspace of workspaces) {
    for (const worktree of workspace.worktrees ?? []) {
      const localId = cloudWorktreeLocalId(worktree.externalId);
      if (localId in live.gitStates) continue;
      const repos: NonNullable<RemoteControlPrStatusEntity['repos']> = [];
      for (const { lastPullRequest: record } of worktree.repositories) {
        if (record?.repoId === undefined || record.repoName === undefined) {
          continue;
        }
        repos.push({
          repoId: record.repoId,
          repoName: record.repoName,
          prLookupAvailable: true,
          status: {
            number: record.number,
            url: record.url,
            state: record.state,
            baseRefName: record.baseBranch,
            ...(record.title === undefined ? {} : { title: record.title }),
            ...(record.checkStatus === undefined
              ? {}
              : { checkStatus: record.checkStatus }),
          },
        });
      }
      if (repos.length === 0) continue;
      const root = worktree.repositories[0]?.lastPullRequest;
      const flat =
        root?.repoId === undefined
          ? {}
          : {
              number: root.number,
              url: root.url,
              state: root.state,
              baseBranch: root.baseBranch,
              ...(root.title === undefined ? {} : { title: root.title }),
              ...(root.checkStatus === undefined
                ? {}
                : { checkStatus: root.checkStatus }),
            };
      statuses[localId] = {
        ...flat,
        repos,
        ...live.prStatuses[localId],
        localId,
        worktreeLocalId: localId,
      };
    }
  }
  return statuses;
}

export function buildCloudShellState(
  workspaces: readonly CloudWorkspaceSummary[],
  modelCatalog: ModelCatalog,
  messagesByChat: Readonly<Record<string, readonly CoreMessage[]>>,
  toolActivityByChat: Readonly<
    Record<string, readonly CloudCoreToolActivity[]>
  > = {},
  modelHarnesses: Readonly<Record<string, AiGatewayHarness>> = {},
  executionHarnessesByChat: Readonly<Record<string, AiGatewayHarness>> = {},
  harnessWarningsByChat: Readonly<
    Record<string, readonly CloudChatHarnessWarning[]>
  > = {},
  compactionsByChat: Readonly<
    Record<string, readonly CloudChatCompaction[]>
  > = {},
  taskMessagesByChat: Readonly<Record<string, readonly CoreMessage[]>> = {},
  taskErrorsByChat: Readonly<
    Record<string, readonly CloudAgentTaskError[]>
  > = {},
): RemoteControlSessionShellState {
  const state = emptyRemoteControlShellState('active');
  const sources: ChatProjectionSources = {
    toolActivityByChat,
    modelHarnesses,
    executionHarnessesByChat,
    harnessWarningsByChat,
    compactionsByChat,
    taskMessagesByChat,
    taskErrorsByChat,
  };

  const workspaceEntities: RemoteControlWorkspaceEntity[] = [];
  const worktrees: RemoteControlWorktreeEntity[] = [];
  const chatSummaries: RemoteControlChatSummaryEntity[] = [];
  const chatMessages: RemoteControlChatMessageView[] = [];
  const scriptDescriptors: RemoteControlScriptDescriptorEntity[] = [];
  const scriptRuns: RemoteControlScriptRunEntity[] = [];

  workspaces.forEach((workspace, workspaceIndex) => {
    workspaceEntities.push(projectWorkspaceEntity(workspace, workspaceIndex));
    const projection = projectWorkspaceRows(
      workspace,
      modelCatalog,
      messagesByChat,
      sources,
    );
    worktrees.push(...projection.worktrees);
    chatSummaries.push(...projection.chatSummaries);
    chatMessages.push(...projection.chatMessages);
    const setup = workspaceSetupScripts(workspace);
    scriptDescriptors.push(...setup.scriptDescriptors);
    scriptRuns.push(...setup.scriptRuns);
  });

  return {
    ...state,
    workspaces: workspaceEntities,
    worktrees,
    chatSummaries,
    chatMessages,
    scriptDescriptors,
    scriptRuns,
    viewMode: 'worktrees',
    availableModels: [...modelCatalog],
    providerAvailability: providerAvailabilityOf(modelCatalog),
  };
}

function workspaceRanks(
  workspaces: readonly RemoteControlWorkspaceEntity[],
): ReadonlyMap<string, number> {
  return new Map(
    workspaces.map((workspace, index) => [workspace.localId, index]),
  );
}

function replaceWorkspaceBlock<T extends { workspaceLocalId?: string }>(
  items: readonly T[],
  ranks: ReadonlyMap<string, number>,
  workspaceLocalId: string,
  block: readonly T[],
): T[] {
  const unknownRank = ranks.size;
  const rankOf = (localId: string | undefined): number =>
    (localId === undefined ? undefined : ranks.get(localId)) ?? unknownRank;
  const rank = rankOf(workspaceLocalId);
  return [
    ...items.filter((item) => rankOf(item.workspaceLocalId) < rank),
    ...block,
    ...items.filter((item) => rankOf(item.workspaceLocalId) > rank),
  ];
}

function carryHydratedUsage(
  previous: readonly RemoteControlChatSummaryEntity[],
  block: readonly RemoteControlChatSummaryEntity[],
): RemoteControlChatSummaryEntity[] {
  const usageByChatId = new Map(
    previous.flatMap((summary) =>
      summary.usage === undefined ? [] : [[summary.chatId, summary.usage]],
    ),
  );
  return block.map((summary) => {
    const usage = usageByChatId.get(summary.chatId);
    return usage === undefined || summary.usage !== undefined
      ? summary
      : { ...summary, usage };
  });
}

function projectedChatsOf(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): ProjectableChat[] {
  const lastActivityByWorktreeId = new Map<string, number>();
  for (const worktree of state.worktrees) {
    const parsed = Date.parse(worktree.lastActivityAt ?? '');
    if (!Number.isNaN(parsed)) {
      lastActivityByWorktreeId.set(worktree.localId, parsed);
    }
  }
  const rootByWorktreeId = new Map<string, string>();
  for (const summary of state.chatSummaries) {
    if (
      summary.workspaceLocalId === workspaceLocalId &&
      summary.cloudWorktreeRoot === true &&
      summary.cloudWorktreeExternalId !== undefined
    ) {
      rootByWorktreeId.set(
        summary.cloudWorktreeExternalId,
        cloudExternalIdOf(summary.chatId),
      );
    }
  }
  return state.chatSummaries
    .filter((summary) => summary.workspaceLocalId === workspaceLocalId)
    .map((summary) => {
      const externalId = cloudExternalIdOf(summary.chatId);
      const worktreeId = summary.cloudWorktreeExternalId;
      const rowExternalId =
        summary.worktreeLocalId === undefined
          ? externalId
          : cloudExternalIdOf(summary.worktreeLocalId);
      const createdAtMs = Date.parse(summary.createdAt ?? '');
      const activeDigest = summary.capabilityBundles?.activeDigest;
      const pendingDigest = summary.capabilityBundles?.pendingDigest;
      const capabilityBundles =
        activeDigest === undefined && pendingDigest === undefined
          ? undefined
          : {
              ...(activeDigest !== undefined
                ? { activeBundle: { digest: activeDigest } }
                : {}),
              ...(pendingDigest !== undefined
                ? { pendingBundle: { digest: pendingDigest } }
                : {}),
            };
      return {
        externalId,
        title: summary.cloudTitleIsPlaceholder ? null : summary.title,
        taskChatExternalId:
          worktreeId === undefined
            ? rowExternalId === externalId
              ? null
              : rowExternalId
            : summary.cloudWorktreeRoot === true
              ? null
              : (rootByWorktreeId.get(worktreeId) ?? worktreeId),
        ...(worktreeId === undefined ? {} : { worktreeId }),
        modelDefinitionId: summary.model ?? null,
        ...(summary.modelSelectionMode === 'auto'
          ? { modelSelectionMode: 'auto' as const }
          : {}),
        thinkingLevel: summary.thinkingLevel ?? null,
        ...(summary.usage === undefined ? {} : { usage: summary.usage }),
        ...(summary.fastMode === undefined
          ? {}
          : { fastMode: summary.fastMode }),
        createdAtMs: Number.isNaN(createdAtMs) ? 0 : createdAtMs,
        ...(summary.coreAgentSessionId === undefined
          ? {}
          : { coreAgentSessionId: summary.coreAgentSessionId }),
        ...(summary.executionHarness !== undefined
          ? { executionHarness: summary.executionHarness }
          : {}),
        ...((): { lastActivityAtMs?: number } => {
          const recovered = lastActivityByWorktreeId.get(
            cloudWorktreeLocalId(rowExternalId),
          );
          return recovered === undefined ? {} : { lastActivityAtMs: recovered };
        })(),
        ...(summary.pluginSelectionsDetail !== undefined
          ? { capabilitySelections: summary.pluginSelectionsDetail }
          : {}),
        ...(summary.inheritedPluginSelectionsDetail !== undefined
          ? {
              inheritedCapabilitySelections:
                summary.inheritedPluginSelectionsDetail,
            }
          : {}),
        ...(summary.pluginDefaultsRevision !== undefined
          ? { capabilityDefaultsRevision: summary.pluginDefaultsRevision }
          : {}),
        ...(capabilityBundles !== undefined ? { capabilityBundles } : {}),
        ...(summary.capabilityBundles?.warnings !== undefined
          ? { capabilityWarnings: summary.capabilityBundles.warnings }
          : {}),
        ...(summary.capabilityBundles?.unavailable !== undefined
          ? { capabilityUnavailable: summary.capabilityBundles.unavailable }
          : {}),
      };
    });
}

export function projectedWorktreesOf(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): ProjectableWorktree[] {
  return state.worktrees
    .filter((worktree) => worktree.workspaceLocalId === workspaceLocalId)
    .map((worktree): ProjectableWorktree => {
      const createdAtMs = Date.parse(worktree.createdAt ?? '');
      const lastActivityAtMs = Date.parse(worktree.lastActivityAt ?? '');
      return {
        externalId: cloudExternalIdOf(worktree.localId),
        revision: worktree.cloudWorktreeRevision ?? 0,
        label: worktree.label ?? null,
        hidden: worktree.hidden === true,
        createdAtMs: Number.isNaN(createdAtMs) ? 0 : createdAtMs,
        lastActivityAtMs: Number.isNaN(lastActivityAtMs)
          ? null
          : lastActivityAtMs,
        branch: worktree.branch,
        ...(worktree.trackedBaseBranch === undefined
          ? {}
          : { trackedBaseBranch: worktree.trackedBaseBranch }),
        setupPhase: worktree.setupPhase ?? 'idle',
        ...(worktree.healthIssue === undefined
          ? {}
          : { healthIssue: worktree.healthIssue }),
        ...(worktree.cloudFirstMessage === undefined
          ? {}
          : { firstMessage: worktree.cloudFirstMessage }),
      };
    })
    .sort((left, right) => left.createdAtMs - right.createdAtMs);
}

function insertChatByCreatedAt(
  chats: readonly ProjectableChat[],
  chat: ProjectableChat,
): ProjectableChat[] {
  const index = chats.findIndex(
    (existing) => existing.createdAtMs > chat.createdAtMs,
  );
  if (index < 0) return [...chats, chat];
  return [...chats.slice(0, index), chat, ...chats.slice(index)];
}

function upsertWorktreeByCreatedAt(
  worktrees: readonly ProjectableWorktree[],
  worktree: ProjectableWorktree,
): ProjectableWorktree[] {
  if (
    worktrees.some((existing) => existing.externalId === worktree.externalId)
  ) {
    return worktrees.map((existing) =>
      existing.externalId === worktree.externalId ? worktree : existing,
    );
  }
  const index = worktrees.findIndex(
    (existing) => existing.createdAtMs > worktree.createdAtMs,
  );
  if (index < 0) return [...worktrees, worktree];
  return [...worktrees.slice(0, index), worktree, ...worktrees.slice(index)];
}

function isRepositoryBlock(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): boolean {
  return state.workspaces.some(
    (workspace) =>
      workspace.localId === workspaceLocalId &&
      isCloudRepositoryWorkspaceType(workspace.type),
  );
}

export function isCloudRepositoryWorktree(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): boolean {
  const workspaceLocalId = workspaceLocalIdOfRow(state, worktreeLocalId);
  return (
    workspaceLocalId !== undefined && isRepositoryBlock(state, workspaceLocalId)
  );
}

export function isCloudMultiRepoWorktree(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): boolean {
  const workspaceLocalId = workspaceLocalIdOfRow(state, worktreeLocalId);
  return state.workspaces.some(
    (workspace) =>
      workspace.localId === workspaceLocalId && workspace.type === 'multi-repo',
  );
}

export function cloudPullRequestRefreshScope(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): { readonly workspaceId: string; readonly worktreeId: string } | null {
  const workspaceLocalId = workspaceLocalIdOfRow(state, worktreeLocalId);
  return workspaceLocalId === undefined
    ? null
    : {
        workspaceId: cloudExternalIdOf(workspaceLocalId),
        worktreeId: cloudExternalIdOf(worktreeLocalId),
      };
}

function workspaceLocalIdOfRow(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): string | undefined {
  return (
    state.worktrees.find((worktree) => worktree.localId === worktreeLocalId)
      ?.workspaceLocalId ??
    state.chatSummaries.find(
      (summary) => summary.worktreeLocalId === worktreeLocalId,
    )?.workspaceLocalId
  );
}

export function worktreeLocalIdOfChat(chat: {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly worktreeId?: string | null;
}): string {
  return cloudWorktreeLocalId(
    chat.worktreeId ?? chat.taskChatExternalId ?? chat.externalId,
  );
}

export function cloudWorktreeOwnerChatId(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): string | undefined {
  if (!isCloudRepositoryWorktree(state, worktreeLocalId)) {
    return cloudExternalIdOf(worktreeLocalId);
  }
  const owner = state.chatSummaries.find(
    (summary) =>
      summary.worktreeLocalId === worktreeLocalId &&
      summary.cloudWorktreeRoot === true,
  );
  return owner === undefined ? undefined : cloudExternalIdOf(owner.chatId);
}

function reprojectWorkspaceBlock(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  chats: readonly ProjectableChat[],
  worktrees: readonly ProjectableWorktree[] | undefined,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const ranks = workspaceRanks(state.workspaces);
  const projection = isRepositoryBlock(state, workspaceLocalId)
    ? projectRepositoryWorktrees(
        workspaceLocalId,
        worktrees ?? projectedWorktreesOf(state, workspaceLocalId),
        chats,
        modelCatalog,
        {},
      )
    : projectWorkspaceChats(workspaceLocalId, chats, modelCatalog, {});
  return {
    ...state,
    worktrees: replaceWorkspaceBlock(
      state.worktrees,
      ranks,
      workspaceLocalId,
      projection.worktrees,
    ),
    chatSummaries: replaceWorkspaceBlock(
      state.chatSummaries,
      ranks,
      workspaceLocalId,
      carryHydratedUsage(state.chatSummaries, projection.chatSummaries),
    ),
  };
}

function projectedItemGroupRowsOf(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): ItemGroupRow[] {
  const tabsByRow = new Map<string, RemoteControlChatSummaryEntity[]>();
  for (const summary of state.chatSummaries) {
    if (
      summary.workspaceLocalId !== workspaceLocalId ||
      summary.worktreeLocalId === undefined
    ) {
      continue;
    }
    const onRow = tabsByRow.get(summary.worktreeLocalId);
    if (onRow === undefined) tabsByRow.set(summary.worktreeLocalId, [summary]);
    else onRow.push(summary);
  }
  return state.worktrees
    .filter((worktree) => worktree.workspaceLocalId === workspaceLocalId)
    .map((worktree) => {
      const tabs = tabsByRow.get(worktree.localId) ?? [];
      const root = tabs.find((summary) => summary.cloudWorktreeRoot === true);
      return {
        localId: worktree.localId,
        chatIds: tabs
          .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
          .map((summary) => cloudExternalIdOf(summary.chatId)),
        ...(root === undefined
          ? {}
          : { rootChatId: cloudExternalIdOf(root.chatId) }),
      };
    });
}

export function projectWorkspaceItemGroups(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  groups: readonly SidebarItemGroup[],
): SidebarItemGroup[] {
  return isRepositoryBlock(state, workspaceLocalId)
    ? repositoryItemGroups(
        groups,
        projectedItemGroupRowsOf(state, workspaceLocalId),
      )
    : coworkItemGroups(groups);
}

export function patchShellStateWithWorkspace(
  state: RemoteControlSessionShellState,
  workspace: CloudWorkspaceSummary,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const workspaceLocalId = cloudWorkspaceLocalId(workspace.externalId);
  if (state.workspaces.some((entity) => entity.localId === workspaceLocalId)) {
    return state;
  }
  const projection = projectWorkspaceRows(workspace, modelCatalog, {});
  return {
    ...state,
    workspaces: [
      ...state.workspaces,
      projectWorkspaceEntity(workspace, state.workspaces.length),
    ],
    worktrees: [...state.worktrees, ...projection.worktrees],
    chatSummaries: [...state.chatSummaries, ...projection.chatSummaries],
    scriptDescriptors: [
      ...state.scriptDescriptors,
      ...workspaceSetupScripts(workspace).scriptDescriptors,
    ],
    scriptRuns: [
      ...state.scriptRuns,
      ...workspaceSetupScripts(workspace).scriptRuns,
    ],
    availableModels: [...modelCatalog],
    providerAvailability: providerAvailabilityOf(modelCatalog),
  };
}

export function patchShellStateWithChatActivity(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  activityAtMs: number,
): RemoteControlSessionShellState {
  if (!Number.isFinite(activityAtMs)) return state;
  const summary = state.chatSummaries.find(
    (candidate) => candidate.chatId === chatLocalId,
  );
  const workspaceLocalId = summary?.workspaceLocalId;
  const worktreeLocalId = summary?.worktreeLocalId;
  if (workspaceLocalId === undefined || worktreeLocalId === undefined) {
    return state;
  }
  const ranks = workspaceRanks(state.workspaces);
  if (!ranks.has(workspaceLocalId)) return state;

  const block = state.worktrees.filter(
    (worktree) => worktree.workspaceLocalId === workspaceLocalId,
  );
  const target = block.find((worktree) => worktree.localId === worktreeLocalId);
  if (target === undefined) return state;
  const currentActivityAtMs = Date.parse(target.lastActivityAt ?? '');
  if (
    !Number.isNaN(currentActivityAtMs) &&
    currentActivityAtMs >= activityAtMs
  ) {
    return state;
  }

  const previousOrder = new Map(
    block.map((worktree, index) => [worktree.localId, worktree.order ?? index]),
  );
  const activityOf = (worktree: RemoteControlWorktreeEntity): number => {
    const parsed = Date.parse(worktree.lastActivityAt ?? '');
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  const nextBlock = block
    .map((worktree) =>
      worktree.localId === worktreeLocalId
        ? {
            ...worktree,
            lastActivityAt: new Date(activityAtMs).toISOString(),
          }
        : worktree,
    )
    .sort(
      (left, right) =>
        activityOf(right) - activityOf(left) ||
        (previousOrder.get(left.localId) ?? 0) -
          (previousOrder.get(right.localId) ?? 0),
    )
    .map((worktree, index) =>
      worktree.order === index ? worktree : { ...worktree, order: index },
    );

  return {
    ...state,
    worktrees: replaceWorkspaceBlock(
      state.worktrees,
      ranks,
      workspaceLocalId,
      nextBlock,
    ),
  };
}

export function patchShellStateWithChatTitle(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  title: string | null,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const summary = state.chatSummaries.find(
    (candidate) => candidate.chatId === chatLocalId,
  );
  const workspaceLocalId = summary?.workspaceLocalId;
  if (workspaceLocalId === undefined) return state;
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;

  const externalId = cloudExternalIdOf(chatLocalId);
  return reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    projectedChatsOf(state, workspaceLocalId).map((chat) =>
      chat.externalId === externalId ? { ...chat, title } : chat,
    ),
    undefined,
    modelCatalog,
  );
}

export function patchShellStateWithArchivedWorktree(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const removed = state.chatSummaries.filter(
    (summary) => summary.worktreeLocalId === worktreeLocalId,
  );
  const workspaceLocalId =
    removed[0]?.workspaceLocalId ??
    state.worktrees.find((worktree) => worktree.localId === worktreeLocalId)
      ?.workspaceLocalId;
  if (workspaceLocalId === undefined) return state;
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;

  const removedChatIds = new Set(removed.map((summary) => summary.chatId));
  return {
    ...reprojectWorkspaceBlock(
      state,
      workspaceLocalId,
      projectedChatsOf(state, workspaceLocalId).filter(
        (chat) => !removedChatIds.has(cloudChatLocalId(chat.externalId)),
      ),
      projectedWorktreesOf(state, workspaceLocalId).filter(
        (worktree) =>
          cloudWorktreeLocalId(worktree.externalId) !== worktreeLocalId,
      ),
      modelCatalog,
    ),
    chatMessages: state.chatMessages.filter(
      (message) => !removedChatIds.has(message.localChatId),
    ),
    scriptDescriptors: state.scriptDescriptors.filter(
      (script) => script.worktreeLocalId !== worktreeLocalId,
    ),
    scriptRuns: state.scriptRuns.filter(
      (run) => run.worktreeLocalId !== worktreeLocalId,
    ),
  };
}

export function patchShellStateWithClosedChat(
  state: RemoteControlSessionShellState,
  chatId: string,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const removed = state.chatSummaries.find((chat) => chat.chatId === chatId);
  if (!removed) return state;
  const workspaceLocalId = removed.workspaceLocalId;
  if (workspaceLocalId === undefined) return state;
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;
  const externalId = cloudExternalIdOf(chatId);
  const survivors = projectedChatsOf(state, workspaceLocalId).filter(
    (chat) => chat.externalId !== externalId,
  );
  const successor = survivors
    .filter((chat) => chat.taskChatExternalId === externalId)
    .map((chat) => chat.externalId)
    .sort()[0];
  return {
    ...reprojectWorkspaceBlock(
      state,
      workspaceLocalId,
      survivors.map((chat) =>
        successor && chat.taskChatExternalId === externalId
          ? {
              ...chat,
              taskChatExternalId:
                chat.externalId === successor ? null : successor,
            }
          : chat,
      ),
      undefined,
      modelCatalog,
    ),
    chatMessages: state.chatMessages
      .filter((message) => message.localChatId !== chatId)
      .map((message) =>
        successor !== undefined &&
        removed.cloudWorktreeExternalId === undefined &&
        message.worktreeLocalId === removed.worktreeLocalId &&
        message.workspaceLocalId === workspaceLocalId
          ? { ...message, worktreeLocalId: cloudWorktreeLocalId(successor) }
          : message,
      ),
  };
}

export function patchShellStateWithArchivedWorkspace(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
): RemoteControlSessionShellState {
  if (
    !state.workspaces.some(
      (workspace) => workspace.localId === workspaceLocalId,
    )
  ) {
    return state;
  }
  const survivors = <T extends { workspaceLocalId?: string }>(
    items: readonly T[],
  ): T[] => items.filter((item) => item.workspaceLocalId !== workspaceLocalId);
  return {
    ...state,
    workspaces: state.workspaces
      .filter((workspace) => workspace.localId !== workspaceLocalId)
      .map((workspace, index) =>
        workspace.order === index ? workspace : { ...workspace, order: index },
      ),
    worktrees: survivors(state.worktrees),
    chatSummaries: survivors(state.chatSummaries),
    chatMessages: survivors(state.chatMessages),
    scriptDescriptors: survivors(state.scriptDescriptors),
    scriptRuns: survivors(state.scriptRuns),
  };
}

export function patchShellStateWithChatModel(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  modelDefinitionId: string | null,
  thinkingLevel: string | null,
): RemoteControlSessionShellState {
  let found = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatLocalId) return summary;
    found = true;
    const next = {
      ...summary,
      model: modelDefinitionId ?? undefined,
      thinkingLevel: isThinkingLevel(thinkingLevel) ? thinkingLevel : undefined,
    };
    delete next.modelSelectionMode;
    return next;
  });
  return found ? { ...state, chatSummaries } : state;
}

export function patchShellStateWithChatModelSelectionMode(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  mode: 'auto' | 'manual',
): RemoteControlSessionShellState {
  let found = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatLocalId) return summary;
    found = true;
    const next = { ...summary };
    if (mode === 'auto') next.modelSelectionMode = 'auto';
    else delete next.modelSelectionMode;
    return next;
  });
  return found ? { ...state, chatSummaries } : state;
}

export function patchShellStateWithChatFastMode(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  fastMode: boolean,
): RemoteControlSessionShellState {
  let found = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatLocalId) return summary;
    found = true;
    return { ...summary, fastMode };
  });
  return found ? { ...state, chatSummaries } : state;
}

export interface CloudChatCatalogSource {
  readonly modelDefinitionId: string | null;
  readonly executionHarness?: AgentExecutionHarness;
  readonly messages: readonly CoreMessage[];
}

function freshCatalogSourceOf(
  sources: ReadonlyMap<string, CloudChatCatalogSource>,
  summary: RemoteControlChatSummaryEntity,
): CloudChatCatalogSource | undefined {
  const source = sources.get(summary.chatId);
  return source !== undefined &&
    summary.usage !== undefined &&
    answeredModelIdOf(source.messages) === undefined
    ? undefined
    : source;
}

export function patchShellStateWithModelCatalog(
  state: RemoteControlSessionShellState,
  modelCatalog: ModelCatalog,
  modelHarnesses: Readonly<Record<string, AiGatewayHarness>> = {},
  sources: ReadonlyMap<string, CloudChatCatalogSource> = new Map(),
): RemoteControlSessionShellState {
  const providerAvailability = providerAvailabilityOf(modelCatalog);
  const defaultModelId = modelCatalog.find((option) => option.isDefault)?.id;
  return {
    ...state,
    chatSummaries: state.chatSummaries.map((summary) => {
      const next: RemoteControlChatSummaryEntity = {
        ...summary,
        availableModels: [...modelCatalog],
        providerAvailability,
      };
      const source = freshCatalogSourceOf(sources, summary);
      if (source !== undefined) {
        next.model = runningModelIdOf(
          source,
          source.messages,
          modelCatalog,
          modelHarnesses,
        );
        const harness = harnessOfChat(source, source.messages, modelHarnesses);
        if (harness === undefined) delete next.executionHarness;
        else next.executionHarness = harness;
      } else if (summary.model === undefined && summary.usage === undefined) {
        next.model = defaultModelId;
      }
      if (next.usage !== undefined && next.usage.contextWindow === undefined) {
        const contextWindow = resolveChatContextWindow(
          undefined,
          next.usage.model,
          modelCatalog,
        );
        if (contextWindow !== undefined) {
          next.usage = { ...next.usage, contextWindow };
        }
      }
      return next;
    }),
    availableModels: [...modelCatalog],
    providerAvailability,
  };
}

export function withdrawShellStateModelCatalog(
  state: RemoteControlSessionShellState,
  sources: ReadonlyMap<string, CloudChatCatalogSource> = new Map(),
): RemoteControlSessionShellState {
  return {
    ...state,
    chatSummaries: state.chatSummaries.map((summary) => {
      const source = freshCatalogSourceOf(sources, summary);
      const showsDefault =
        source !== undefined &&
        source.modelDefinitionId === null &&
        answeredModelIdOf(source.messages) === undefined;
      return {
        ...summary,
        ...(showsDefault ? { model: undefined } : {}),
        availableModels: [],
        providerAvailability: {},
      };
    }),
    availableModels: [],
    providerAvailability: {},
  };
}

export interface CloudChatCapabilityPatch {
  readonly selections?: RemoteControlChatTabPluginSelections;
  readonly inheritedSelections?: RemoteControlChatTabPluginSelections;
  readonly defaultsRevision?: string;
  readonly activeDigest?: string;
  readonly pendingDigest?: string;
  readonly warnings?: readonly string[];
  readonly unavailable?: readonly CapabilityUnavailable[];
}

export function patchShellStateWithChatCapabilities(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  patch: CloudChatCapabilityPatch,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const summary = state.chatSummaries.find(
    (candidate) => candidate.chatId === chatLocalId,
  );
  const workspaceLocalId = summary?.workspaceLocalId;
  if (workspaceLocalId === undefined) return state;
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;

  const capabilityBundles =
    patch.activeDigest === undefined && patch.pendingDigest === undefined
      ? undefined
      : {
          ...(patch.activeDigest !== undefined
            ? { activeBundle: { digest: patch.activeDigest } }
            : {}),
          ...(patch.pendingDigest !== undefined
            ? { pendingBundle: { digest: patch.pendingDigest } }
            : {}),
        };
  const externalId = cloudExternalIdOf(chatLocalId);
  return reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    projectedChatsOf(state, workspaceLocalId).map((chat) =>
      chat.externalId === externalId
        ? {
            ...chat,
            capabilitySelections: patch.selections,
            inheritedCapabilitySelections:
              patch.selections === undefined
                ? undefined
                : patch.inheritedSelections,
            capabilityDefaultsRevision: patch.defaultsRevision,
            capabilityBundles,
            capabilityWarnings: patch.warnings,
            capabilityUnavailable: patch.unavailable,
          }
        : chat,
    ),
    undefined,
    modelCatalog,
  );
}

function patchShellStateWithModel(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  modelDefinitionId: string,
  modelCatalog: ModelCatalog,
  harness?: AiGatewayHarness,
): RemoteControlSessionShellState {
  const summary = state.chatSummaries.find(
    (candidate) => candidate.chatId === chatLocalId,
  );
  const workspaceLocalId = summary?.workspaceLocalId;
  if (workspaceLocalId === undefined) return state;
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;
  if (
    summary?.model === modelDefinitionId &&
    (harness === undefined || summary.executionHarness === harness)
  ) {
    return state;
  }

  const externalId = cloudExternalIdOf(chatLocalId);
  return reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    projectedChatsOf(state, workspaceLocalId).map((chat) =>
      chat.externalId === externalId
        ? {
            ...chat,
            modelDefinitionId,
            ...(harness !== undefined ? { executionHarness: harness } : {}),
          }
        : chat,
    ),
    undefined,
    modelCatalog,
  );
}

export function patchShellStateWithSentModel(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  modelDefinitionId: string,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  return patchShellStateWithModel(
    state,
    chatLocalId,
    modelDefinitionId,
    modelCatalog,
  );
}

export function patchShellStateWithAnsweredModel(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  answeredModelDefinitionId: string,
  modelCatalog: ModelCatalog,
  displayedModelDefinitionId: string = answeredModelDefinitionId,
  answeredHarness?: AiGatewayHarness,
): RemoteControlSessionShellState {
  return patchShellStateWithModel(
    state,
    chatLocalId,
    displayedModelDefinitionId,
    modelCatalog,
    answeredHarness,
  );
}

export interface CloudChatUsageTurn {
  readonly usage?: CloudCoreUsage;
  readonly costUsd?: number;
  readonly model?: CloudCoreModelRef;
  readonly durationMs?: number;
}

export function patchShellStateWithChatUsage(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  turn: CloudChatUsageTurn,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  let found = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatLocalId) return summary;
    found = true;
    const previous = summary.usage ?? {};
    const modelId = turn.model?.id ?? previous.model;
    const contextWindow =
      resolveChatContextWindow(turn.usage, turn.model, modelCatalog) ??
      previous.contextWindow;
    const contextTokens = contextTokensOf(turn.usage) ?? previous.contextTokens;
    const totalCostUsd =
      turn.costUsd === undefined
        ? previous.totalCostUsd
        : (previous.totalCostUsd ?? 0) + turn.costUsd;
    const durationMs =
      turn.durationMs === undefined
        ? previous.durationMs
        : (previous.durationMs ?? 0) + turn.durationMs;
    const usage: RemoteControlChatUsage = {
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      inputTokens: (previous.inputTokens ?? 0) + (turn.usage?.inputTokens ?? 0),
      outputTokens:
        (previous.outputTokens ?? 0) + (turn.usage?.outputTokens ?? 0),
      cacheReadTokens:
        (previous.cacheReadTokens ?? 0) + (turn.usage?.cacheReadTokens ?? 0),
      cacheWriteTokens:
        (previous.cacheWriteTokens ?? 0) + (turn.usage?.cacheWriteTokens ?? 0),
      ...(totalCostUsd === undefined ? {} : { totalCostUsd }),
      numTurns: (previous.numTurns ?? 0) + 1,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(modelId === undefined ? {} : { model: modelId }),
    };
    return { ...summary, usage };
  });
  return found ? { ...state, chatSummaries } : state;
}

export function patchShellStateWithCompactedContext(
  state: RemoteControlSessionShellState,
  chatLocalId: string,
  contextTokens: number,
): RemoteControlSessionShellState {
  let found = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (summary.chatId !== chatLocalId) return summary;
    found = true;
    return { ...summary, usage: { ...summary.usage, contextTokens } };
  });
  return found ? { ...state, chatSummaries } : state;
}

export function patchShellStateWithChat(
  state: RemoteControlSessionShellState,
  workspaceExternalId: string,
  chat: CloudChatSummary,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
  if (!workspaceRanks(state.workspaces).has(workspaceLocalId)) return state;
  const chatLocalId = cloudChatLocalId(chat.externalId);
  if (state.chatSummaries.some((summary) => summary.chatId === chatLocalId)) {
    return state;
  }

  return reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    insertChatByCreatedAt(projectedChatsOf(state, workspaceLocalId), chat),
    undefined,
    modelCatalog,
  );
}

export function patchShellStateWithWorktree(
  state: RemoteControlSessionShellState,
  workspaceExternalId: string,
  worktree: CloudWorktreeSummaryDto,
  chat: CloudChatSummary | undefined,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const workspaceLocalId = cloudWorkspaceLocalId(workspaceExternalId);
  if (
    worktree.workspaceId !== workspaceExternalId ||
    !isRepositoryBlock(state, workspaceLocalId)
  ) {
    return state;
  }
  const worktreeLocalId = cloudWorktreeLocalId(worktree.externalId);
  const shown = state.worktrees.find(
    (row) =>
      row.workspaceLocalId === workspaceLocalId &&
      row.localId === worktreeLocalId,
  );
  const newer =
    shown?.cloudWorktreeRevision === undefined ||
    worktree.revision > shown.cloudWorktreeRevision;
  if (newer && worktree.lifecycle !== 'active') {
    return shown === undefined
      ? state
      : patchShellStateWithArchivedWorktree(
          state,
          worktreeLocalId,
          modelCatalog,
        );
  }
  const addedChat =
    chat !== undefined &&
    !state.chatSummaries.some(
      (summary) => summary.chatId === cloudChatLocalId(chat.externalId),
    )
      ? chat
      : undefined;
  if (!newer && addedChat === undefined) return state;

  const shownWorktrees = projectedWorktreesOf(state, workspaceLocalId);
  const shownChats = projectedChatsOf(state, workspaceLocalId);
  const projected = reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    addedChat === undefined
      ? shownChats
      : insertChatByCreatedAt(shownChats, addedChat),
    newer
      ? upsertWorktreeByCreatedAt(
          shownWorktrees,
          projectableWorktreeOf(worktree),
        )
      : shownWorktrees,
    modelCatalog,
  );
  if (!newer) return projected;
  const setup = worktreeSetupScripts(worktree);
  return {
    ...projected,
    scriptDescriptors: [
      ...projected.scriptDescriptors.filter(
        (script) => script.worktreeLocalId !== worktreeLocalId,
      ),
      ...setup.scriptDescriptors,
    ],
    scriptRuns: [
      ...projected.scriptRuns.filter(
        (run) => run.worktreeLocalId !== worktreeLocalId,
      ),
      ...setup.scriptRuns,
    ],
  };
}
