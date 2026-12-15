// ---------------------------------------------------------------------------
// Cloud shell-state projection: real `CloudWorkspace` rows + core transcripts →
// the workspace shell the shared portal UI renders.
//
// One cloud workspace = one sidebar workspace, and every chat = one chat
// summary. Where the worktree rows come from depends on how the project
// executes:
//
// - Cowork: each task chat (a chat with no `taskChatExternalId`) = one
//   worktree, with tab chats grouped under their task chat's worktree.
// - Repository (REG-3022): each `CloudWorktree` row = one worktree, with its
//   real branch, base and setup state. Chats attach to it by `worktreeId`; a
//   worktree with no chats left is still a row.
//
// Every id this module emits lives in the `cloud:` namespace so the composite
// client can route a query/command back to the cloud child by inspecting the
// target id alone (`isCloudLocalId`). `cloudExternalIdOf` is the inverse used
// by anything that has to address Core (`/api/cloud/...` paths).
//
// Messages hydrate into the snapshot's `chatMessages` views; `chat.history`
// scrollback uses the same tool-event correlation for older pages.
// ---------------------------------------------------------------------------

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

/** Sidebar workspace id for a cloud workspace: `cloud:ws:<externalId>`. */
export function cloudWorkspaceLocalId(workspaceExternalId: string): string {
  return `${CLOUD_ID_PREFIX}${WORKSPACE_SEGMENT}${workspaceExternalId}`;
}

/**
 * Worktree id of a sidebar row: `cloud:task:<externalId>`. The external id is
 * the task chat's for a Cowork row and the `CloudWorktree`'s for a repository
 * row (REG-3022); the two id spaces never meet in one project.
 */
export function cloudWorktreeLocalId(externalId: string): string {
  return `${CLOUD_ID_PREFIX}${WORKTREE_SEGMENT}${externalId}`;
}

/** Chat id for a cloud chat: `cloud:<chatExternalId>`. */
export function cloudChatLocalId(chatExternalId: string): string {
  return `${CLOUD_ID_PREFIX}${chatExternalId}`;
}

/**
 * A stored turn sender as this host displays it (REG-3118). Core stores a
 * cloud chat sender's project by external id, and must keep it so: it
 * fingerprints the sender for idempotent retries. Every receiving context on
 * the web names a cloud project by its `cloud:ws:` local id, so the display
 * projection maps the sender's project into that id and the shared sender
 * title compares the two directly. Task and chat ids stay Core's: nothing
 * compares them, and the Portal opener does not open a cloud chat sender.
 */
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

/**
 * Normalize a chat id that may arrive UN-namespaced into a cloud chat local id.
 * Idempotent: an id the projection emitted passes through untouched.
 *
 * The shared chat view mints a bare `crypto.randomUUID()` for an optimistic
 * chat tab and sends it straight back as `payload.chatId` — it cannot mint
 * `cloud:<uuid>`, because those ids must satisfy the desktop's `[a-z0-9-]`
 * rule. Every id this module emits is `cloud:`-prefixed, so a bare id used
 * verbatim addresses a chat no summary carries: the tab's optimistic echo lands
 * in a bucket no tab renders. Everything crossing this boundary from the shell
 * goes through here.
 */
export function toCloudChatLocalId(chatId: string): string {
  return chatId.startsWith(CLOUD_ID_PREFIX) ? chatId : cloudChatLocalId(chatId);
}

/**
 * Inverse of the three builders: the Core external id addressed by a cloud
 * local id. Non-cloud ids pass through unchanged so callers that mix
 * namespaces stay total.
 */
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

/**
 * The chat fields the projection actually reads. `CloudChatSummary` satisfies
 * it, and so does a chat recovered from an ALREADY-projected shell state, which
 * is how the patch helpers below re-project a workspace they have no service
 * data for.
 */
interface ProjectableChat {
  readonly externalId: string;
  readonly title: string | null;
  /**
   * Places a Cowork chat: null heads a task, set rides on that task's row. A
   * repository chat is placed by {@link worktreeId} instead; for one, null
   * only marks its worktree's root chat (the server's rule).
   */
  readonly taskChatExternalId: string | null;
  /**
   * The `CloudWorktree` a repository project's chat runs in (REG-3022).
   * Absent or null for a Cowork chat, whose projection never reads it.
   */
  readonly worktreeId?: string | null;
  readonly modelDefinitionId: string | null;
  /** Absent means manual, for both an older server and a never-Auto chat. */
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel: string | null;
  readonly fastMode?: boolean;
  readonly createdAtMs: number;
  readonly coreAgentSessionId?: string;
  readonly usage?: RemoteControlChatUsage;
  /**
   * Harness the chat's runtime is running, once a turn has answered on it.
   * Only ever recovered from an existing projection (see
   * {@link projectedChatsOf}) — service data has no such field, and a fresh
   * build derives it from the transcript instead. It exists so a patch, which
   * re-projects with no messages in hand, cannot lose it.
   */
  readonly executionHarness?: AgentExecutionHarness;
  /**
   * Recency of the chat's owned worktree row, for the same reason
   * {@link executionHarness} exists: a full build derives it from the
   * transcript, but a PATCH re-projects with no messages in hand and would
   * otherwise collapse every row back to its creation time — silently
   * reordering the sidebar on a rename. Only ever recovered from an existing
   * projection (see {@link projectedChatsOf}); service data has no such field.
   */
  readonly lastActivityAtMs?: number;
  /** Capability bundle refs (REG-2782); structural subset of the service shape. */
  readonly capabilityBundles?: {
    readonly activeBundle?: { readonly digest: string };
    readonly pendingBundle?: { readonly digest: string };
  };
  /** Selections snapshot recovered from the bundle provenance. */
  readonly capabilitySelections?: RemoteControlChatTabPluginSelections;
  /** The part of `capabilitySelections` inherited from the workspace defaults. */
  readonly inheritedCapabilitySelections?: RemoteControlChatTabPluginSelections;
  /** The stamp of the defaults `capabilitySelections` used (CAN-9977). */
  readonly capabilityDefaultsRevision?: string;
  /** Producer warnings for the (pending, else active) bundle. */
  readonly capabilityWarnings?: readonly string[];
  /** The same bundle's records of capabilities it could not carry (REG-3042). */
  readonly capabilityUnavailable?: readonly CapabilityUnavailable[];
}

/**
 * Flatten a chat's capability refs into the summary-entity field shape.
 * Undefined when the chat has no bundle at all, so selection-less chats keep
 * their exact pre-existing entity shape.
 */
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

/**
 * Display fallback for a chat the service has not titled yet. A chat stays
 * untitled until its first turn names it (`nameChatFromPrompt`) or the user
 * renames it, so this placeholder is what a brand-new row shows for one turn —
 * hence the row-shape split: a task chat heads a worktree, a tab does not.
 */
/** What the web sidebar calls a task with no title. */
const UNTITLED_TASK_TITLE = 'New task';

function titleOf(chat: ProjectableChat, ownsWorktree: boolean): string {
  return chat.title ?? (ownsWorktree ? UNTITLED_TASK_TITLE : 'New chat');
}

/**
 * A retained task's title, or the web sidebar's label for an untitled one:
 * the Archived page names a task as the sidebar does (CAN-6792).
 */
export function retainedTaskTitle(title: string): string {
  return title.trim() || UNTITLED_TASK_TITLE;
}

export interface CoreRemoteControlChatMessageView extends Omit<
  RemoteControlChatMessageView,
  'parts'
> {
  parts?: RemoteControlChatPart[];
}

/** Project one core transcript message into the portal snapshot view shape. */
export function coreMessageToRemoteControlView(
  chatId: string,
  message: CoreMessage,
  routing?: { workspaceLocalId: string; worktreeLocalId: string },
  toolActivity?: readonly CloudCoreToolActivity[],
  agentTasks: AgentTaskFoldState = EMPTY_AGENT_TASK_FOLD,
): CoreRemoteControlChatMessageView {
  // THE reload contract (CAN-2344). Live and hydrated parts agree because both
  // run `composeParts` over the same three inputs: core's persisted reasoning
  // summary, the message's artifacts, and the turn's tool events folded by the
  // shared `foldToolActivityHistory`.
  //
  // Cross-KIND interleaving is not reproduced, and cannot be: core keeps
  // artifacts on the message row and tools in the event log, two ordered feeds
  // with no common order. Within a kind the order is core's own.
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
  // A watcher's or another agent's turn carries its provenance as desktop's
  // does, in a `prompt_source` part the shared bubble reads.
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
      // Each text block is its own part (a GPT reply's separate messages);
      // they read as paragraphs, as Core's flattened content joins them.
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
    // A Codex follow-up folded into its card was never a step of its own:
    // live, it neither ends the text before it nor starts a new message.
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
  // A hydrated turn may collapse every content-block step except its final
  // message. Deliverables belong there so their download chip survives reload.
  steps.at(-1)?.parts.push(...deliverableParts);
  return steps;
}

/**
 * Project one durable core row into the desktop-shaped assistant sub-messages
 * consumed by the shared turn grouper. New rows use core's ordered content
 * blocks; legacy rows retain the permanent tool-activity-then-text fallback.
 */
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

/** One workspace's contribution to the three entity arrays. */
interface WorkspaceProjection {
  readonly worktrees: RemoteControlWorktreeEntity[];
  readonly chatSummaries: RemoteControlChatSummaryEntity[];
  readonly chatMessages: RemoteControlChatMessageView[];
}

/** A Cowork project's groups: each member is a task chat, so a row id. */
function coworkItemGroups(
  groups: readonly SidebarItemGroup[],
): SidebarItemGroup[] {
  return groups.map((group) => ({
    ...group,
    memberIds: group.memberIds.map(cloudWorktreeLocalId),
  }));
}

/** A repository row as its sidebar group is resolved from. */
interface ItemGroupRow {
  /** The row's worktree local id. */
  readonly localId: string;
  /** External ids of the chats on the row, in tab order. */
  readonly chatIds: readonly string[];
  /** The row's root chat, when it is known. */
  readonly rootChatId?: string;
}

/**
 * A repository project's groups (REG-3022, ruling R33). The server keys
 * membership by chat id, a worktree's root chat, while the rows are keyed by
 * worktree. Each row takes the group of its root chat, else of its first chat
 * (in tab order) that is a member of one. A chat-less row is ungrouped, and a
 * member chat on no listed row places nothing. Members keep the server's order.
 * As the sidebar does, a chat listed by two groups belongs to the first.
 */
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

/** The chat fields a repository row's group is resolved from. */
type GroupableChat = Pick<
  ProjectableChat,
  'externalId' | 'taskChatExternalId' | 'worktreeId'
>;

/**
 * A listed repository project's rows for group resolution, placed exactly as
 * the projector places them. A listing knows each row's root chat: the one
 * with no task link.
 */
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

/**
 * What a project is: Cowork, one repository, or a multi-repo root with its
 * canopy.json children (REG-3023) in desktop's shape, checked out at
 * `repos/<id>`.
 */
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

/**
 * The single projection rule for a workspace row, shared by the full builder
 * and the incremental patches — a patched sidebar row must be indistinguishable
 * from a rebuilt one.
 */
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
  // Three independent axes (REG-2819). `type` is WHAT THIS IS: a Cowork
  // workspace is repoless, so it classifies as `cowork` and wears the cowork
  // kind badge — it is not a code workspace and must stop claiming to be one.
  // A repository project (REG-3022) is one, with real branches on its rows,
  // so it is the existing `single-repo`, or `multi-repo` with its canopy.json
  // children (REG-3023). What the cloud adapter can actually do with it is
  // gated by capabilities, never by this badge.
  // `layout` is HOW IT PLACES: every cloud project projects worktree rows, so
  // it renders a worktree tree, unlike desktop cowork's flat chat list.
  // `backend` is WHERE THE WORK RUNS, and is only ever the sidebar pip.
  //
  // Emitting `type: 'cowork'` without `layout: 'tree'` is what previously
  // routed the row to the standalone-chats projection, which reads
  // `chatProjects` — hardcoded empty by the web adapter — and made every cloud
  // chat disappear. The two fields must move together.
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
    // A temporary combined project (Add repository) is Desktop's Temporary:
    // the neutral badge, and listed only while it holds a visible worktree.
    ...(workspace.repository?.composition?.temporary === true
      ? { temporary: true, alwaysShow: false }
      : {}),
    layout: 'tree',
    backend: 'cloud',
    ...(workspace.sharedFrom !== undefined
      ? { sharedFrom: true as const }
      : {}),
    // CAN-3898: the server's Chats placement hint. Omitted, not `false`, so a
    // replacing unflagged summary drops stale eligibility.
    ...(workspace.chatsHome === true ? { chatsHome: true as const } : {}),
    ...(workspace.color ? { color: workspace.color } : {}),
    // Context scoping (CAN-3458): an org-owned cloud workspace lists under its
    // organization; no owner reads as Personal.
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

/**
 * The model a chat is actually running, most trustworthy source first.
 *
 * The chat row's `modelDefinitionId` is also the persisted choice for the NEXT
 * turn. It wins when it belongs to the same harness as the last answer: that is
 * a supported in-harness model switch, not stale state. A cross-harness value
 * cannot run in the existing process, so the answered model remains
 * authoritative in that case.
 *
 * Core stamps every assistant message with the model that produced it, so the
 * last answer establishes the running harness. The remembered id covers both a
 * compatible next-turn choice and a chat whose turn has not landed yet; the
 * catalog default covers a chat that has never sent.
 */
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

/**
 * Harness the chat's runtime is running, or undefined when it cannot be known.
 *
 * Taken from Core's explicit binding for the model that answered, since that
 * model is what the runtime ran. Undefined means "do not constrain the picker":
 * either no turn has answered yet, or an older Core omitted the binding.
 * Picker recommendations are display metadata and cannot establish this lock.
 */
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

/**
 * Model named by the most recent answered turn, if any.
 *
 * This is also what decides the pin, deliberately. A lock is only meaningful
 * when we know which model to lock TO: deriving the two separately let the
 * projection claim a chat was pinned while naming no model, which grays out
 * every row and leaves nothing selected. One condition cannot disagree with
 * itself.
 *
 * The cost is honest and bounded. A chat that has sent but not yet been
 * answered stays switchable, and so does one whose transcript failed to load,
 * because in both cases the client genuinely does not know what the runtime
 * bound. Core refusing the retarget is the enforcement that covers those, not
 * a guess made here.
 */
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

/**
 * The single projection rule for one workspace's chats (worktree grouping, tab
 * order, active tab, transcripts), shared by the builder and the patches.
 * `chats` must already be in the service's oldest-first order.
 */
/** The two fields grouping reads off a tool event, whichever kind it is. */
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

/**
 * Bucket a chat's durable tool events by the turn that produced them.
 *
 * `sourceKey` is the primary evidence tying a persisted tool event to a
 * bubble: core writes the turn's assistant message and its tool rows with the
 * same value, and writes no TOOL message rows at all.
 *
 * Not every row has one. Core's lifecycle reaper writes the aborted
 * `tool.result` for an expired session with a `toolCallId`, a `status`, and an
 * `error` but NO `sourceKey`, so keying on `sourceKey` alone silently dropped
 * exactly the rows that carry a tool failure — the reloaded turn showed the
 * call still spinning while the live view had shown it failing. Such a row is
 * therefore adopted into the turn of the call it names, which is evidence just
 * as authoritative and the same correlation the live fold uses.
 *
 * Only a UNIQUE match counts: a `toolCallId` seen under two turns names
 * neither, and a row that still resolves to nothing is left out rather than
 * guessed onto the nearest message.
 */
export function toolActivityBySourceKey(
  activity: readonly CloudCoreToolActivity[],
  messages: readonly CoreMessage[],
): Map<string, CloudCoreToolActivity[]> {
  // `null` marks a toolCallId core recorded under more than one turn.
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

/**
 * Provider availability derived from the catalog actually being offered.
 *
 * The single derivation for both producers — chat summaries and the shell-level
 * fallback — so the two cannot disagree for, say, a codex-only catalog.
 *
 * A hardcoded `{ claude: true }` advertised a provider with no rows behind it
 * whenever `/api/cloud/models` came back empty, which is precisely the case the
 * shell-level fallback exists for. An omitted key means "unknown, treat
 * optimistically", which is the honest answer for an empty catalog.
 *
 * INFORMATIONAL, not a gate. The pickers disable an option only on an explicit
 * `=== false` (`RemoteControlModelPicker`, `ModelPickerMenu`), and this function only
 * ever writes `true` — so `{}` and a fully derived map select identically. It
 * is deliberately not extended to emit `false` for absent providers:
 * `RemoteControlChatProviderAvailability` means native provider AUTH state, where an
 * omitted key is "unknown". "No rows in this catalog" is a different claim, and
 * writing it as `false` would disable a provider the user is perfectly signed
 * in to. The value of deriving it is that the two producers agree; the value of
 * omitting is that neither one lies.
 */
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

/**
 * Placeholder `branch` on a Cowork worktree row. Cowork-only: a repository
 * project's row (REG-3022) carries its worktree's real branch instead.
 *
 * A Cowork chat has no repository and no branch — this exists only because
 * the worktree wire shape requires the field, and it is the backend's name
 * rather than a ref. Anything deciding whether a row has real git state to
 * SHOW must treat it as absent; a real branch arriving here (a repository
 * worktree) is the signal that it does.
 */
export const CLOUD_SYNTHETIC_BRANCH = 'cloud';

/** A model's context window as `modelCatalog` lists it. */
function catalogContextWindowOf(
  modelCatalog: ModelCatalog,
): (modelId: string) => number | undefined {
  return (modelId) =>
    modelCatalog.find((option) => option.id === modelId)?.contextWindow;
}

/**
 * Resolve the context window the meter sizes itself to (REG-2943): the
 * turn's own usage report, then the model snapshot core stamped on the
 * answer, then the catalog entry for that model. Shared with the desktop's
 * cloud composer (`@canopy/protocol/cloud-session`, CAN-6755).
 */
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

/**
 * The context size a usage report carries. Core computes `contextTokens`
 * itself and omits it when the harness reports no context size (Codex reports
 * per-turn totals only), so nothing stands in for it: an absent value keeps
 * the context row hidden rather than showing a per-turn figure as occupancy.
 */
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

/**
 * The chat's running usage as the transcript knows it, folded from its
 * assistant rows by the fold the desktop's cloud composer shares
 * (`foldChatUsage`, CAN-6755): counters summed over every assistant row, the
 * newest row's context size, cost only when at least one answer was priced,
 * and a compaction that landed after the newest answer as the current
 * context size. `undefined` when no assistant row reported usage at all.
 */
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

/**
 * Per-chat inputs only a full build has: a patch re-projects without them.
 * Every map is keyed by chat EXTERNAL id, and an absent map reads as empty.
 */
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
  /** Agent task messages per chat (REG-3095); they fold into agent cards. */
  readonly taskMessagesByChat?: Readonly<
    Record<string, readonly CoreMessage[]>
  >;
}

/** The chat with the harness Core bound it to, when the build knows one. */
function withExecutionHarness(
  chat: ProjectableChat,
  sources: ChatProjectionSources,
): ProjectableChat {
  const executionHarness = sources.executionHarnessesByChat?.[chat.externalId];
  return executionHarness === undefined ? chat : { ...chat, executionHarness };
}

/** The chat's newest transcript activity: its creation or a later message. */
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

/** Where one chat lands on its workspace's rows. */
interface ChatPlacement {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  /**
   * The repository worktree the chat runs in (REG-3022). Absent for a Cowork
   * chat, so its summary keeps its exact shape.
   */
  readonly cloudWorktreeExternalId?: string;
  /** Stable 0-based tab position on the worktree. */
  readonly order: number;
  /** Exactly one active chat per worktree (seeds the selected tab). */
  readonly active: boolean;
  /** Untitled, a chat heading its task reads `New task`; any other, `New chat`. */
  readonly headsTask: boolean;
  /** {@link transcriptActivityAtOf}, which places untimestamped replays. */
  readonly transcriptActivityAtMs: number;
}

/**
 * The summary of a chat on a worktree row. Optional fields are spread in, so
 * a chat without them keeps its exact pre-existing entity shape.
 */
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
  /*
   * A cloud chat runs on an agent harness, whose transcript lives inside
   * the Claude Code / Codex process rather than in the message rows. That
   * process can answer on any model it supports — core resumes it across a
   * model change — but it cannot hand the conversation to the OTHER
   * harness, which is a different process holding a different transcript.
   * So the chat reports the harness it is running and the picker offers
   * every model on it, exactly as it does for a desktop chat.
   */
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
    // The server's root rule: a repository chat with no task link.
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
    // Same derivation the shell-level fallback uses. Two producers with two
    // answers would silently disagree for a codex-only catalog, and the
    // chat-scoped copy is the one consumers prefer — so a hardcode here would
    // shadow the derived value the moment any chat exists.
    providerAvailability: providerAvailabilityOf(modelCatalog),
    // Capability bundle state (REG-2782): seeds the composer picker and its
    // pending-swap notice. Spread-in so selection-less chats keep their
    // exact pre-existing entity shape.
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

/** The ids a replayed harness frame is mapped under. */
interface ReplayScope {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

/**
 * Durable harness warnings, replayed as inline system messages through the
 * mapper case the live stream uses. An untimestamped one lands after
 * `fallbackTimeMs`, in arrival order.
 */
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

/**
 * Compactions replay through the same mapper case the live stream uses,
 * stamped with core's own `occurredAt` so the banner keeps its place in
 * the transcript across a reload.
 */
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

/**
 * The single projection rule for a chat on a worktree row, shared by the
 * Cowork and repository projectors: its summary, then its transcript, durable
 * harness warnings and compactions as views, in that order.
 */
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

/**
 * Newest first. A title-only chat row carries no id, branch, or timestamp to
 * read, so recency has to live in the ORDER for the list to stay usable —
 * `chats` arrives in creation order, which buries the chat just worked in.
 * `order` is reassigned rather than sorted-on-render so every consumer of the
 * projection (sidebar, tabs, reveal) agrees on one sequence. The sort is
 * stable, so rows of equal recency keep their input order.
 */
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

/** A Cowork workspace's rows: one worktree per task chat. */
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

  // A chat with `taskChatExternalId` renders as an extra TAB on that task
  // chat's worktree. Fall back to owning its own worktree when the task
  // chat is missing (archived, or living in another workspace).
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
    // A task row represents every tab bound to its task chat. Aggregate their
    // activity before projection so work in a child tab moves the whole task,
    // while a patch with no messages recovers the prior aggregate timestamp.
    const lastActivityAtMs =
      lastActivityAtByTaskChatId.get(taskChatId) ?? transcriptActivityAtMs;
    if (ownsWorktree) {
      projection.worktrees.push({
        localId: worktreeLocalId,
        workspaceLocalId,
        branch: CLOUD_SYNTHETIC_BRANCH,
        backend: 'cloud',
        label: titleOf(chat, true),
        // Worktree order is per workspace, matching the sidebar grouping.
        order: worktreeCount,
        // Repoless chat rows carry no id, branch, PR, or diff, so recency is
        // the only thing left to order them by — newest first, resolved once
        // the whole workspace has been projected (see the sort below).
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

/**
 * The worktree fields the repository projection reads (REG-3022). A listed
 * `CloudWorktreeSummaryDto` maps onto it through {@link projectableWorktreeOf},
 * and so does a row recovered from an ALREADY-projected shell state
 * ({@link projectedWorktreesOf}), which is how a patch re-projects a
 * repository block it has no service data for. It holds what the row SHOWS
 * (setup phase, health), so recovering it needs nothing the row dropped.
 */
export interface ProjectableWorktree {
  readonly externalId: string;
  /**
   * The DTO `revision` (D15), which orders row patches. Never
   * `lifecycleRevision`: that one fences server-side lifecycle jobs.
   */
  readonly revision: number;
  readonly label: string | null;
  readonly hidden: boolean;
  readonly createdAtMs: number;
  /** The row's own recency, if any. Chat activity is folded in on top. */
  readonly lastActivityAtMs: number | null;
  /** The checked-out branch; empty when the row names no repository. */
  readonly branch: string;
  readonly trackedBaseBranch?: string;
  readonly setupPhase: RemoteControlWorktreeSetupPhase;
  readonly healthIssue?: NonNullable<
    RemoteControlWorktreeEntity['healthIssue']
  >;
  /** New Task's first message the server holds (REG-3094). */
  readonly firstMessage?: NonNullable<
    RemoteControlWorktreeEntity['cloudFirstMessage']
  >;
}

/**
 * A listed worktree as the projection reads it. Its first repository is the
 * root (the only one of a single-repo worktree), whose branch is the row's:
 * every repository of a multi-repo worktree shares one branch name.
 */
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

/** One repository worktree row; `order` is settled by recency afterwards. */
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
    // The row's own name, never a chat title. Without one, the shared
    // sidebar falls back to the branch.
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

/** Project the frozen setup through the same Scripts surface as Desktop. */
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

/** Chats already reported as dropped, so a re-projection logs nothing new. */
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

/**
 * A repository project's rows (REG-3022): one per listed `CloudWorktree`,
 * whether or not a chat is open on it, each chat attached to the worktree its
 * `worktreeId` names. A chat naming a worktree the listing does not carry, or
 * none, is dropped and logged once. It is never re-homed onto another row or
 * given a row of its own.
 */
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

  // A row's recency is its own (its creation when it reports none), raised
  // by the newest activity of any chat on it. A patch with no messages
  // recovers each chat's prior aggregate, exactly as for a Cowork task.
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
        // The row is the task, so no chat heads it. The first chat on the
        // worktree (chats arrive oldest first) is its selected tab.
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

/**
 * A workspace's rows through the projector its execution kind selects. A
 * repository project whose summary did not load its worktrees (the key is
 * absent) projects no rows until a listing brings them: rows are never
 * derived from its chats.
 */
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

/**
 * The PR cards a page load shows before the first refresh answers (REG-3026):
 * each repository worktree's recorded pull requests, a `repos[]` row per
 * recorded repository and the root's as the flat fields, as a refresh merges
 * them. A worktree a refresh answered keeps the live view; an error-only live
 * entry keeps the seeded card under its error.
 */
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
      // Rows are named by the record (the browser cannot derive manifest
      // ids), so a repository without a record, or with one from before
      // REG-3026, waits for the first refresh to list it.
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

/**
 * Build the full (web-local) shell state for the cloud surface. Pass the
 * result through `alignShellToSessionViewModel` when serving
 * `session.snapshot`.
 *
 * `messagesByChat` is keyed by chat EXTERNAL id (what `/api/cloud/...`
 * returns), not by the `cloud:`-namespaced local id.
 */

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
    // Shell-level catalog fallback. Chat summaries carry their own copy, but a
    // user with no workspaces (or a workspace whose first chat does not exist
    // yet) has no summary to read one from, and the composer would render with
    // no model chip on the exact first run. The catalog comes from
    // `/api/cloud/models`, which bootstrap fetches independently of workspaces,
    // so it is available even when `workspaces` is empty. The app rail passes
    // an empty catalog: none of its readers shows a model (CAN-6924).
    availableModels: [...modelCatalog],
    providerAvailability: providerAvailabilityOf(modelCatalog),
  };
}

// ---------------------------------------------------------------------------
// Incremental patches (REG-2798). A create used to refetch the whole bootstrap
// and rebuild the projection AND the client; these helpers splice the created
// entity into an existing projection instead, so no live SSE stream and no
// per-client chat store is torn down on the way.
//
// The contract is equivalence, pinned by `cloud-snapshot.test.ts`:
// `patch(build(N)) ≡ build(N+1)` modulo object identity. Everything a patch
// produces therefore goes through the same projector the builder picks for
// the project's kind (`reprojectWorkspaceBlock`); the patch only decides WHERE
// the rows land.
//
// `modelCatalog` is passed in rather than recovered from the state: a first
// chat in a brand-new workspace has no sibling summary to copy `availableModels`
// from, and an empty picker is exactly the kind of drift these helpers exist to
// prevent.
// ---------------------------------------------------------------------------

/** Sidebar position of each workspace — the grouping key of the entity arrays. */
function workspaceRanks(
  workspaces: readonly RemoteControlWorkspaceEntity[],
): ReadonlyMap<string, number> {
  return new Map(
    workspaces.map((workspace, index) => [workspace.localId, index]),
  );
}

/**
 * Replace one workspace's contiguous block of rows, keeping the workspace
 * grouping the builder emits. Rows of unknown workspaces sort last, which is
 * where a builder that had never heard of them would have put them too.
 */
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

/**
 * Carry usage across a transcript-less re-projection. Entity patches rebuild
 * their workspace block with no messages (transcripts are only fetched at
 * bootstrap), while usage is hydrated FROM messages and then folded forward
 * from the live stream (REG-2943). Without this, the first entity patch after
 * a costed turn — typically the terminal frame reconciling the answered
 * model — would blank the composer's usage indicator.
 */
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

/**
 * Recover a workspace's chats from its already-projected rows. Lossless for
 * everything the projection reads: an untitled chat was titled on the way in
 * (and re-titles to the same string), and a Cowork chat sitting on its own
 * worktree either had no task parent or had a missing one — both project
 * identically. A repository chat (REG-3022) recovers the worktree it runs in
 * from `cloudWorktreeExternalId`, and its task link from the row's root
 * ({@link RemoteControlChatSummaryEntity.cloudWorktreeRoot}): none for the root, the
 * root for every other tab, as the server links them. A tab on a row with no
 * root links to its row, so it still never reads as one.
 */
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
      // The row the chat sits on: its task chat's for Cowork, its
      // `CloudWorktree`'s for a repository chat.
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

/**
 * Recover a repository project's worktrees (REG-3022) from its
 * already-projected rows, in the listing's `createdAt asc` order. Lossless
 * for everything the projection reads, including recency: a row's
 * `lastActivityAt` already folds in its chats', and folding them in again
 * changes nothing. Meaningful for a repository block only; a Cowork block's
 * rows are derived from its chats instead.
 */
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

/** Oldest-first insert, matching the service's `createdAt asc` chat ordering. */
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

/**
 * Replace a worktree row in place, or insert a new one oldest first: the
 * listing's `createdAt asc` order.
 */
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

/**
 * Whether a projected workspace is a repository project (REG-3022). Read from
 * the workspace's projected type, never from a row's branch: a real branch may
 * be named like Cowork's synthetic one.
 */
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

/**
 * Whether a projected row is a repository worktree (REG-3022), by its
 * project's type, never by its branch. A row the projection does not carry is
 * not one.
 */
export function isCloudRepositoryWorktree(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): boolean {
  const workspaceLocalId = workspaceLocalIdOfRow(state, worktreeLocalId);
  return (
    workspaceLocalId !== undefined && isRepositoryBlock(state, workspaceLocalId)
  );
}

/**
 * Whether a projected row is a worktree of a multi-repo project (REG-3023),
 * by its project's type: its git and pull request requests name a repository.
 */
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

/**
 * The project and worktree a projected repository worktree's pull request
 * refresh names on the web core (CAN-6093); null for a row it does not carry.
 */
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

/** The project of a projected row, by the row or by a chat on it. */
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

/**
 * The row a cloud chat sits on: its `CloudWorktree`'s for a repository chat
 * (REG-3022), else its task chat's, which is its own when it heads a task.
 * Placement is read off the chat alone, so a Cowork tab whose task is not
 * listed is not moved onto its own row as the full projection would.
 */
export function worktreeLocalIdOfChat(chat: {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly worktreeId?: string | null;
}): string {
  return cloudWorktreeLocalId(
    chat.worktreeId ?? chat.taskChatExternalId ?? chat.externalId,
  );
}

/**
 * The chat that speaks for a row, as a Core external id: what a group
 * membership or a chat route addresses on the row's behalf.
 *
 * A Cowork row is its task chat, and so is a row the projection does not
 * carry, as before. A repository row (REG-3022) is a `CloudWorktree`: its
 * owner is its root chat, the one the server lists with no task link and
 * promotes on a root-tab close (lowest surviving id), so never inferred from
 * tab order. A repository row with no root, chat-less or not, has no owner.
 */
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

/**
 * Re-project one workspace's block from recovered or patched inputs. Every
 * patch that re-projects goes through here, so it uses the projector the
 * project's kind selects, as the builder does.
 *
 * A repository block (REG-3022) is projected from its worktree rows:
 * `worktrees` when the patch changes them, else the rows already on screen.
 * That way a patch can neither turn its rows back into one per chat nor drop
 * a chat-less one. A Cowork block is projected from its chats, as before, and
 * ignores `worktrees`.
 *
 * Patches carry no transcripts, so `chatMessages` is left to the caller, and
 * hydrated usage carries over.
 */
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

/**
 * A repository project's rows for group resolution, read from its projection,
 * which records each row's root chat as a listing does
 * ({@link listedItemGroupRowsOf}).
 */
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

/**
 * A workspace's sidebar groups for a group state that arrives on its own (a
 * confirmed group mutation), resolved against the rows its projection shows.
 * A Cowork project's members are task chats, so each one maps onto its own
 * row. A repository project's members resolve onto worktree rows (ruling R33).
 */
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

/**
 * Splice a newly created cloud workspace into a projection.
 *
 * Appended because a just-created workspace has a NULL sort order, which the
 * service lists after every explicitly ordered workspace (and after older NULLs).
 * Already-projected workspaces are returned untouched, so replaying a patch
 * (a retry, a StrictMode double-invoke) cannot duplicate a row.
 */
export function patchShellStateWithWorkspace(
  state: RemoteControlSessionShellState,
  workspace: CloudWorkspaceSummary,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const workspaceLocalId = cloudWorkspaceLocalId(workspace.externalId);
  if (state.workspaces.some((entity) => entity.localId === workspaceLocalId)) {
    return state;
  }
  // A created workspace has no transcripts: Core only has messages for chats
  // that already existed at bootstrap, which the state already carries.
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
    // Backfilled, not just carried through, so the `patch(build(N)) ===
    // build(N+1)` equivalence holds even when `state` predates the shell-level
    // catalog (e.g. an `emptyRemoteControlShellState` patched during hydration).
    availableModels: [...modelCatalog],
    providerAvailability: providerAvailabilityOf(modelCatalog),
  };
}

/**
 * Move the task that owns a successfully-sent chat to its recency position.
 *
 * Tab chats share their task's `worktreeLocalId`, so resolving through the
 * summary updates the one sidebar row that represents the whole task. Only the
 * affected workspace block is reordered; workspace grouping remains intact.
 */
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

/**
 * Re-title a chat in place after a rename.
 *
 * Re-projects the chat's whole workspace block through the same rules the
 * builder uses, so the new title reaches BOTH rows the chat contributes — its
 * worktree label (when it owns one) and its tab's summary title — instead of
 * only whichever one the caller happened to think of. A repository chat
 * (REG-3022) owns no row: its worktree keeps its own label, and only the tab
 * is re-titled.
 *
 * A chat the projection has never seen is returned untouched; the next refetch
 * carries it.
 */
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

/**
 * Drop an archived task chat — and every tab riding on its worktree — from a
 * projection.
 *
 * Re-projects the workspace block through the builder's rules, so the
 * surviving worktrees are renumbered exactly as the next bootstrap (which
 * filters `archivedAt: null` server-side, tabs included) would number them.
 * The removed chats' `chatMessages` leave with them: a message no summary owns
 * would otherwise linger for the life of the state. `chatTranscripts` needs no
 * pruning — the cloud builder never populates it (it is the server-side portal
 * projection's field; the cloud leg's stays `{}`), so there is no window keyed
 * on the removed chats to drop.
 *
 * A repository row (REG-3022) is a `CloudWorktree`, not a chat, so it leaves
 * with its chats, and it leaves even when every tab on it was already closed.
 *
 * A worktree the projection has never seen is returned untouched.
 */
export function patchShellStateWithArchivedWorktree(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
  modelCatalog: ModelCatalog,
): RemoteControlSessionShellState {
  const removed = state.chatSummaries.filter(
    (summary) => summary.worktreeLocalId === worktreeLocalId,
  );
  // A chat-less repository row names its project only on itself.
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

/**
 * Remove one tab while keeping any surviving siblings in one task.
 *
 * A repository chat (REG-3022) sits on its worktree's row, which outlives
 * every tab: no transcript moves to another row, and the row stays even when
 * its last tab closes (D2). Its root still passes to a sibling exactly as a
 * Cowork task's does, since the row's group membership and new tabs follow it.
 */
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
  // Match the service's stable UUID ordering when the task's first tab closes.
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
        // A repository row is its worktree, so its transcripts stay on it.
        successor !== undefined &&
        removed.cloudWorktreeExternalId === undefined &&
        message.worktreeLocalId === removed.worktreeLocalId &&
        message.workspaceLocalId === workspaceLocalId
          ? { ...message, worktreeLocalId: cloudWorktreeLocalId(successor) }
          : message,
      ),
  };
}

/**
 * Drop an archived workspace and every row it owned from a projection.
 *
 * Nothing is re-projected: a workspace block is self-contained (worktree and
 * tab order are per workspace), so the surviving blocks are carried through
 * untouched and only the workspace entities are renumbered — the builder
 * assigns their `order` by list position, so the next bootstrap shifts every
 * later workspace up by one exactly like this.
 *
 * A workspace the projection has never seen is returned untouched.
 */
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

/** Patch only model settings returned by the chat PATCH endpoint. */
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
    // A concrete model PATCH writes `MANUAL` atomically with the model
    // server-side, so the projection must leave Auto here too — otherwise the
    // chip keeps reading `Auto` for a selection the user made by hand.
    delete next.modelSelectionMode;
    return next;
  });
  return found ? { ...state, chatSummaries } : state;
}

/**
 * Patch a chat's model SELECTION MODE without touching its concrete model.
 *
 * Kept separate from {@link patchShellStateWithChatModel} on purpose: entering
 * Auto must preserve the last concrete model as the deterministic fallback and
 * as the trigger's label source, so the two fields are never written together.
 */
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

/** Patch the sticky native Cloud fast-mode setting for one chat. */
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

/**
 * What the model catalog decides about one chat is derived from: the model its
 * row names, the harness Core bound it to, and the transcript last read for
 * it. Keyed by chat local id and supplied only for chats nothing has changed
 * since those were read; a chat with a pick or a turn of this session carries
 * the result of that already and is left alone.
 */
export interface CloudChatCatalogSource {
  readonly modelDefinitionId: string | null;
  readonly executionHarness?: AgentExecutionHarness;
  readonly messages: readonly CoreMessage[];
}

/**
 * A chat's source, unless the chat has answered since it was read. Usage is
 * what an answer leaves on a summary, so a summary with usage whose source
 * transcript holds no answer was answered live, by a turn that transcript does
 * not carry yet. Its model and harness came from that turn and are newer than
 * the source.
 */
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

/**
 * Swap the model catalog under a projection whose rows did not change.
 *
 * The catalog is scoped to the owner of the selected target, so moving the
 * selection to another owner replaces it without a bootstrap: no workspace,
 * chat, or transcript changed. Every summary carries its own copy (the one
 * consumers prefer), so the shell-level fallback and each chat move together.
 *
 * A chat with a source gets the model and harness the builder would give it
 * on this catalog: the default when its row names none, its pending pick when
 * this catalog lists it, the model that answered otherwise. That also repairs
 * a chat projected while a different catalog, or none, was in hand. A chat
 * without a source keeps what it shows, except that one carrying no model and
 * no usage takes the default. A resolved context window is kept; a missing one
 * is filled from this catalog.
 */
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

/**
 * Withdraw the model catalog from a projection: the selected target moved to
 * another owner, and the catalog on screen is not that owner's to offer.
 *
 * Every copy is emptied. A chat whose row names no model and that has not
 * answered loses the default it showed, which was the previous owner's, so a
 * send cannot latch onto it. A chosen or answered model is the chat's own
 * history and stays, as does its harness.
 */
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

/** Replacement capability state for one chat (REG-2782). Replaces, not merges. */
export interface CloudChatCapabilityPatch {
  readonly selections?: RemoteControlChatTabPluginSelections;
  /**
   * The part of `selections` inherited from the workspace defaults. Replaced
   * with `selections` like every other field, so its absence clears it: the
   * earlier value describes defaults the chat may have moved off since.
   */
  readonly inheritedSelections?: RemoteControlChatTabPluginSelections;
  /**
   * Replaced like every other field, with or without `selections`: an empty
   * selection still names its defaults (CAN-9977).
   */
  readonly defaultsRevision?: string;
  readonly activeDigest?: string;
  readonly pendingDigest?: string;
  readonly warnings?: readonly string[];
  readonly unavailable?: readonly CapabilityUnavailable[];
}

/**
 * Re-project one chat's capability state after a hot-swap response
 * (REG-2782). Same whole-workspace re-projection as the title patch, and the
 * patch REPLACES the chat's capability fields wholesale — the endpoint answers
 * with the full resulting state, so a cleared pending digest (revert) or
 * emptied warnings list lands as an absence, never as stale leftovers.
 */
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

/**
 * Show the model accepted for a send without binding the chat to its harness.
 * A successful POST only starts a turn. The harness becomes authoritative
 * when a terminal assistant frame confirms that the turn answered.
 */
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

/**
 * Record the harness implied by the model that answered. The displayed model
 * may remain a pending same-harness choice for the next turn.
 */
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

/** One finished turn's usage as the live stream reports it (REG-2943). */
export interface CloudChatUsageTurn {
  readonly usage?: CloudCoreUsage;
  readonly costUsd?: number;
  readonly model?: CloudCoreModelRef;
  readonly durationMs?: number;
}

/**
 * Fold one finished turn into the chat's running usage: counters accumulate,
 * the context size and model follow the turn, and the window is re-resolved
 * through the same source order the bootstrap uses. Cost stays absent until
 * a turn is actually priced, and duration until a turn was timed.
 */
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

/**
 * The harness compacted the chat's context: the meter drops to the reported
 * size at once instead of waiting for the next answer's usage.
 */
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

/**
 * Splice a newly created cloud chat into a projection: a task chat becomes a
 * worktree, a tab chat becomes another tab on its task chat's worktree, both at
 * the position the workspace's `createdAt asc` chat list puts them. A
 * repository chat (REG-3022) becomes another tab on the worktree its
 * `worktreeId` names, which may have had none; one naming a worktree the
 * projection does not list is dropped, as the builder drops it.
 *
 * A chat for a workspace this projection has never seen is dropped rather than
 * filed under an invented row — the next genuine refetch carries it.
 */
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

  // The whole workspace block is re-projected: a new task shifts nothing, but a
  // new TAB renumbers its worktree's tab order, and a chat inserted mid-list
  // shifts every later worktree's position.
  return reprojectWorkspaceBlock(
    state,
    workspaceLocalId,
    insertChatByCreatedAt(projectedChatsOf(state, workspaceLocalId), chat),
    undefined,
    modelCatalog,
  );
}

/**
 * Splice one repository worktree row (REG-3022) into a projection exactly as
 * the next listing would project it. The response may be a create (with its
 * first chat once that exists) or a later change to the row: setup, branch,
 * label or recovery.
 *
 * Rows are ordered by the DTO `revision`, which the server advances on every
 * change a row shows (D15). If the row on screen is at an equal or higher
 * revision, the row is left alone, so a label response landing after a newer
 * branch or setup response cannot roll the row back. `lifecycleRevision`
 * fences server-side lifecycle jobs and orders nothing here.
 *
 * A first chat the projection lacks is added whichever row wins. A newer row
 * that is no longer active leaves, as the non-archived listing has it. A
 * Cowork or unknown project, or a row naming another project, is returned
 * untouched.
 */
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
