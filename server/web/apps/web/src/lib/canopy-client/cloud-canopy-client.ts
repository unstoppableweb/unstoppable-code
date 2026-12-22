import type {
  MarketplaceSourcesClient,
  MarketplaceSourceAddContext,
} from '@canopy/app-core/client';
import { createHttpMarketplaceSourcesClient } from './marketplace-sources-http';
import { webFeedbackClient } from './web-feedback-client';
import {
  CloudFileRequestError,
  CHATLESS_WORKTREE_MESSAGE,
  chatlessSandboxError,
} from './cloud-file-errors';
export { CloudFileRequestError } from './cloud-file-errors';
import { agentTaskFoldFromHistory } from '@/lib/cloud/agent-task-fold';
import { requestCloudAgentTaskStop } from '@/lib/cloud-client/agent-tasks/cloud-agent-task-stop-requests';
import type {
  CloudTerminalRuntime,
  CloudTerminalControl,
  CloudTerminalSandboxState,
} from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
import {
  cloudWorktreeOwnerChatId,
  coreMessageToRemoteControlViews,
  isCloudRepositoryWorktree,
  projectWorkspaceItemGroups,
  toolActivityBySourceKey,
} from '@/lib/cloud-client/cloud-snapshot';
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';
import type { CloudChatBootstrap } from '@/lib/cloud/cloud-service';
import {
  FileSaveConflictError,
  providerKeysClientFromSettings,
  type ProviderKeysClient,
} from '@canopy/app-core';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';
import { cloudRepositoryActivitySectionIds } from '@/lib/canopy-client/cloud-activity-sections';
import { isCloudRepositoryWorkspaceType } from '@/lib/canopy-client/cloud-repository-workspace-type';
import {
  readCloudWorktreeDiff,
  readCloudWorktreeDiffOverWebCore,
  type CloudGitWebCoreTarget,
} from '@/lib/cloud-client/cloud-worktree-git';
import type { CloudPullRequestPort } from '@/lib/cloud-client/cloud-pull-request-requests';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  cloudWorkspaceFileContentUrl,
  reportCloudWorkspaceFileUnavailable,
  CloudWorkspaceFileRequestError,
} from '@/lib/cloud-client/cloud-workspace-files';
import { resolveCloudFileLink } from '@/lib/cloud-client/cloud-file-links';
import {
  cloudFileOpOverWebCore,
  listCloudFileRootsOverWebCore,
  listCloudFilesOverWebCore,
  readCloudFileOverWebCore,
  resolveCloudFileLinkOverWebCore,
  saveCloudFileOverWebCore,
  searchCloudFilesOverWebCore,
  type CloudFileOp,
} from './web-core-file-requests';
// ---------------------------------------------------------------------------
// Cloud POC CanopyClient: the reused portal chat UI's data seam, backed by
// the /api/cloud routes instead of the paired-desktop relay.
//
// Serves exactly what the shared `@canopy/app-state` chat store consumes:
// `session.snapshot` (pre-built cloud shell state), paged `chat.history`,
// tab settings no-ops, `connection.status` (always active), and
// `chat.message` events the web core thread's bindings emit through it. Most
// unsupported queries/commands reject; the
// managed-delegation lifetime contract is a typed `unsupported` result so
// consumers can distinguish an unavailable host from an unreadable desktop
// status.
//
// Dispatch uses the same exhaustive typed handler registries as the other
// adapters (no `as` casts).
// ---------------------------------------------------------------------------

import type {
  BackgroundTaskStopOutcome,
  CanopyCapabilities,
  CanopyClient,
  CommandMap,
  CommandName,
  DomainEventMap,
  DomainEventName,
  QueryMap,
  QueryName,
  ReviewApprovalsClient,
  SessionViewModel,
  SubscriptionFilter,
  TranscriptReadClient,
  TranscriptReadSource,
  Unsubscribe,
  WorktreeCreateResult,
} from '@canopy/app-core';
import type {
  RemoteControlChatEventPayload,
  RemoteControlChatHistoryChunk,
  RemoteControlChatMessage,
  RemoteControlFileIndex,
  RemoteControlFileMutationResult,
  RemoteControlTurnTimerAutoRoutedModel,
  RemoteControlWorktreeCreatePayload,
  RemoteControlWorktreeUpdatePayload,
} from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
  classifyCloudFileRootId,
  cloudSandboxRootRelativePath,
  cloudSandboxWorkspacePath,
  innermostCloudSandboxRoot,
  parseCloudWorkspaceFileRelativePath,
  cloudSandboxFileRootId,
  isCloudSandboxFileRootId,
  type CloudSessionCodedError,
  type CloudSessionFileContent,
  type CloudSessionFileListing,
  type CloudSessionFileIndex,
  type CloudSessionPathMutationResult,
  type CloudSessionFileWriteResult,
  type CloudSessionSupportedFileEntry,
} from '@canopy/protocol/cloud-session';
import { createBrowserBillingClient } from '@/lib/canopy-client/account-canopy-client';
import { alignShellToSessionViewModel } from '@/lib/canopy-client/shell-view-model';
import {
  WEB_CAPABILITIES,
  WEB_INLINE_CHECKOUT_CAPABILITIES,
} from '@/lib/canopy-client/web-capabilities';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { createWebReviewApprovalsClient } from '@/lib/canopy-client/web-review-approvals-client';
import {
  loadArtifactShareEmailPreference,
  loadInstallUpdateEmailPreference,
  saveArtifactShareEmailPreference,
  saveInstallUpdateEmailPreference,
} from '@/lib/canopy-client/account-notification-preferences';
import type {
  RemoteControlFileRootEntity,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  parseCloudAgentTaskDto,
  parseCloudAgentTaskErrors,
  parseCloudAgentTaskDtoList,
  parseCloudCodexCollabDto,
  type CloudCoreModelRef,
  type CloudCoreUsage,
} from '@/lib/cloud/core-wire';
import type { CloudStreamTarget } from '@/lib/cloud/core-event-mapper';
import {
  cloudDeliverableContentPath,
  fetchChatDeliverableFiles,
  parseDeliverableLocator,
  type CloudDeliverableFile,
  type DeliverableLocator,
} from '@/lib/cloud-client/cloud-deliverables';
import { languageForFilename } from '@/lib/cloud-client/file-language';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  createWebCoreTranscriptReadClient,
  type WebCoreTranscriptScope,
} from '@/lib/cloud-client/managed-delegations/web-core-transcript-reads';
import {
  mutateCloudItemGroups,
  publishCloudItemGroupChange,
} from '@/lib/cloud-client/cloud-item-groups';
import type { CloudItemGroupState } from '@/lib/cloud/cloud-item-group-contract';

import {
  ensureCloudTurnTiming,
  recordCloudTurnPhase,
  clearCloudTurnTiming,
} from '@/lib/cloud-client/cloud-turn-latency';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import {
  deleteCloudAttachment,
  uploadCloudAttachment,
} from '@/lib/cloud-client/cloud-attachments';
import { fetchCloudInvocablesList } from '@/lib/cloud-client/cloud-invocables';
import { createRemoteControlShellCommandHandlers } from './remote-control-shell-commands';
import {
  sendOrganizationInviteViaSession,
  upgradePersonalOrganizationViaSession,
  organizationInviteStatusViaSession,
} from '@/lib/canopy-client/organization-operations-lazy';

type CloudChatHistory = Pick<CloudChatBootstrap, 'messages'> &
  Partial<Pick<CloudChatBootstrap, 'toolActivity' | 'taskMessages'>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCloudChatHistoryMessage(message: unknown): boolean {
  return (
    isRecord(message) &&
    typeof message.id === 'string' &&
    (message.role === 'USER' ||
      message.role === 'ASSISTANT' ||
      message.role === 'SYSTEM' ||
      message.role === 'TOOL') &&
    typeof message.text === 'string' &&
    typeof message.createdAtMs === 'number' &&
    Number.isFinite(message.createdAtMs) &&
    Array.isArray(message.artifacts) &&
    isRecord(message.cost) &&
    typeof message.costBilledViaLlmProxy === 'boolean' &&
    (message.contentBlocks === undefined ||
      Array.isArray(message.contentBlocks))
  );
}

function isCloudChatHistory(value: unknown): value is CloudChatHistory {
  if (!isRecord(value) || !Array.isArray(value.messages)) return false;
  if (!value.messages.every(isCloudChatHistoryMessage)) return false;
  if (
    value.taskMessages !== undefined &&
    (!Array.isArray(value.taskMessages) ||
      !value.taskMessages.every(isCloudChatHistoryMessage))
  )
    return false;
  return (
    value.toolActivity === undefined ||
    (Array.isArray(value.toolActivity) &&
      value.toolActivity.every((activity: unknown) => {
        if (
          !isRecord(activity) ||
          (activity.sourceKey !== undefined &&
            typeof activity.sourceKey !== 'string')
        )
          return false;
        if (activity.kind === 'call')
          return (
            isRecord(activity.call) &&
            typeof activity.call.toolName === 'string' &&
            typeof activity.call.input === 'string' &&
            (activity.call.taskId === undefined ||
              typeof activity.call.taskId === 'string') &&
            (activity.call.agentTask === undefined ||
              parseCloudAgentTaskDto(activity.call.agentTask) !== undefined)
          );
        if (activity.kind === 'result')
          return (
            isRecord(activity.result) &&
            typeof activity.result.output === 'string' &&
            typeof activity.result.isError === 'boolean' &&
            (activity.result.taskId === undefined ||
              typeof activity.result.taskId === 'string')
          );
        return false;
      }))
  );
}

/**
 * Re-read the optional Codex metadata of a bootstrap that passed
 * `isCloudChatHistory`: invalid metadata is dropped from its event rather
 * than rejecting the history.
 */
function withValidatedCodexMetadata(
  history: CloudChatHistory,
): CloudChatHistory {
  if (history.toolActivity === undefined) return history;
  return {
    ...history,
    toolActivity: history.toolActivity.map((activity) => {
      if (activity.kind === 'call') {
        const {
          codexCollab: rawCollab,
          agentTasks: rawTasks,
          ...call
        } = activity.call;
        const codexCollab = parseCloudCodexCollabDto(rawCollab);
        const agentTasks = parseCloudAgentTaskDtoList(rawTasks);
        return {
          ...activity,
          call: {
            ...call,
            ...(codexCollab === undefined ? {} : { codexCollab }),
            ...(agentTasks === undefined ? {} : { agentTasks }),
          },
        };
      }
      const { codexCollab: rawCollab, ...result } = activity.result;
      const codexCollab = parseCloudCodexCollabDto(rawCollab);
      return {
        ...activity,
        result: {
          ...result,
          ...(codexCollab === undefined ? {} : { codexCollab }),
        },
      };
    }),
  };
}

export interface CloudCanopyClientOptions {
  /** Signed-in browser only: guests file no reports. */
  readonly feedbackReportsSupported?: boolean;
  readonly marketplaceSourcesSupported?: boolean;
  /** Trusted host account binding for staged Add cleanup. */
  readonly marketplaceSourceAddContext?: MarketplaceSourceAddContext;
  readonly billingFeePercent?: number;
  /**
   * The signed-in session user, for the review approval "Link GitHub" calls
   * to action (CAN-7162). Unset for guests: no readiness, no link.
   */
  readonly reviewApprovalsUserId?: string;
  readonly personalOrganizationUpgradeSupported?: boolean;
  /**
   * The person may save their own Anthropic and OpenAI keys for cloud chats
   * (the server-only provider-keys flag).
   */
  readonly providerApiKeysSupported?: boolean;
  readonly organizationInvitesSupported?: boolean;
  readonly onItemGroupsChanged?: (
    workspaceLocalId: string,
    state: CloudItemGroupState,
  ) => void;
  readonly terminal?: CloudTerminalRuntime;
  readonly onChatActivated?: (chatId: string) => void;
  /**
   * Load paged protocol-v2 history through its turn-aware host projector.
   *
   * A chunk loaded it. `'v1'` means a v1 chat, whose history isn't read on
   * the web (CAN-6924). `undefined` means "no binding yet, protocol unknown":
   * the REST history read, which serves v2 rows too. `null` means "this IS a
   * v2 chat but its binding is unready or was replaced mid-load", which must
   * not fall through (REG-2981): the REST read parses `before` as a number
   * and a v2 cursor is opaque.
   */
  readonly loadConversationHistory?: (
    chatId: string,
    before: string | null,
  ) => Promise<RemoteControlChatHistoryChunk | 'v1' | undefined | null>;
  /**
   * Cloud shell state (see `buildCloudShellState`). Read on every access, never
   * captured: `use-cloud-workspaces` passes a live view so a chat patched into
   * the projection on create (REG-2798) routes its events onto the right
   * worktree without the client being rebuilt.
   */
  readonly shellState: RemoteControlSessionShellState;
  /** Notify the host that a finished turn made a file-root cache stale. */
  readonly onFileSystemChange?: (fileRootLocalId: string) => void;
  /**
   * Archive a cloud workspace (the settings dialog's delete action, which
   * travels on the typed client rather than the shell's command bus).
   *
   * Supplied by `use-cloud-workspaces`, which owns the REST call and drops the
   * row (and every chat under it) from the projection before the DELETE is
   * answered; a failed DELETE refetches the rows back and rejects. Absent,
   * `workspace.delete` keeps rejecting — a client with no host behind it must
   * not claim it can.
   */
  /** Notify the host when a turn settles. */
  readonly onStreamSettled?: (
    chatId: string,
    status: 'complete' | 'failed',
  ) => void;
  /** Notify the browser queue host after any turn settles. */
  readonly onTurnTerminal?: (
    chatId: string,
    status: 'complete' | 'failed',
    turnId?: string,
  ) => void;
  readonly queueCancel?: (
    args: CommandMap['chat.queue.cancel']['args'],
  ) => Promise<void>;
  readonly queueEdit?: (
    args: CommandMap['chat.queue.edit']['args'],
  ) => Promise<void>;
  readonly queueMove?: (
    args: CommandMap['chat.queue.move']['args'],
  ) => Promise<void>;
  readonly queueSteer?: (
    args: CommandMap['chat.queue.steer']['args'],
  ) => Promise<void>;
  readonly inputDelivery?: (
    args: CommandMap['chat.inputDelivery']['args'],
  ) => Promise<void>;
  readonly queueForce?: (
    args: CommandMap['chat.queue.force']['args'],
  ) => Promise<void>;
  readonly queueSetEditLock?: (
    args: CommandMap['chat.queue.set_edit_lock']['args'],
  ) => Promise<void>;
  readonly trashEnabled?: boolean;
  readonly archiveWorkspace?: (
    workspaceLocalId: string,
    mode: 'archive' | 'delete',
  ) => Promise<void>;
  /**
   * Soft-archive one cloud task session. The host drops it and its tabs from
   * the projection optimistically (no refetch on success; a failed DELETE
   * refetches them back and rejects). The shared UI addresses the session
   * through the legacy worktree command shape, but no git worktree exists
   * behind it. A repository worktree (REG-3022 C7) goes through its own
   * lifecycle: its changes are saved first, and it rejects with product copy
   * when that pauses on a choice or is refused.
   */
  readonly archiveWorktree?: (
    worktreeLocalId: string,
    mode: 'archive' | 'delete',
  ) => Promise<void>;
  /**
   * Reorder two cloud workspaces (the sidebar's typed command path).
   *
   * Supplied by `use-cloud-workspaces`, which owns the REST call and the
   * refetch that reconciles the optimistic row order. Absent,
   * `workspace.reorder` keeps rejecting — a client with no host behind it
   * must not claim it can.
   */
  readonly reorderWorkspaces?: (
    activeLocalId: string,
    overLocalId: string,
  ) => Promise<void>;
  /**
   * Create a worktree (REG-3022): a Cowork task, or a `CloudWorktree` in a
   * repository project. Supplied by `use-cloud-workspaces`, which owns the
   * REST call and its refusals. Absent, `worktree.create` rejects and no
   * target reports `worktreeCreation`.
   */
  readonly createWorktree?: (
    args: RemoteControlWorktreeCreatePayload,
  ) => Promise<WorktreeCreateResult>;
  /**
   * Persist a worktree's metadata (label, visibility and, for a repository
   * worktree, its tracked base branch). Absent, `worktree.update` rejects and
   * no target reports `worktreeMetadata`.
   */
  readonly updateWorktree?: (
    args: RemoteControlWorktreeUpdatePayload,
  ) => Promise<void>;
  readonly retryWorktreeSetup?: (
    worktreeLocalId: string,
    repositoryId?: string,
  ) => Promise<void>;
  readonly cancelWorktreeSetup?: (
    worktreeLocalId: string,
    repositoryId?: string,
  ) => Promise<void>;
  /** The account's Cloud Git gate (`isCloudGitEnabled`), server-resolved. */
  readonly cloudGitEnabled?: boolean;
  /**
   * The deployment's readiness for new repository worktrees, as the server
   * projects it. With Cloud Git and `createWorktree`, it gates only NEW
   * repository worktrees; existing ones keep working without it.
   */
  readonly worktreeCreationAvailable?: boolean;
  /**
   * The Changed files section's reader (REG-3024) is enabled: its whole read
   * path is wired and the Cloud Git gate is open. Repository projects
   * advertise `changed-files` only then; existing behavior is unchanged
   * otherwise.
   */
  readonly cloudChangedFilesEnabled?: boolean;
  /** Re-read the host's Changed files after a browser mutation. Reads never wake. */
  readonly refreshWorktreeChanges?: (worktreeLocalId: string) => Promise<void>;
  /**
   * Pull requests of repository worktrees (REG-3025), present only while the
   * caller's Cloud Git gate is open. Absent, `pr.*` commands reject and no
   * repository project advertises the Pull requests section.
   */
  readonly pullRequests?: CloudPullRequestPort;
  /**
   * A repository worktree's diff reads on the web core (CAN-6093), null
   * while its connection does not advertise `worker.git.diff.get`
   * revision 2: then the routes.
   */
  readonly webCoreGit?: (
    chatExternalId: string,
    worktreeLocalId: string,
  ) => CloudGitWebCoreTarget | null;
  /**
   * The page's web core connection while the web core client is on:
   * task stops (CAN-6107) and a Cowork chat's Files (CAN-6093) go over it.
   * Null keeps the route.
   */
  readonly webCore?: () => WebCoreConnection | null;
  /**
   * The page's connection once it is online or ended, or null with
   * the web core client off. A repository worktree's roots wait for it,
   * so a reload doesn't take the one REST root while the handshake is out.
   */
  readonly awaitWebCore?: () => Promise<WebCoreConnection | null>;
  /**
   * The web core client is on for this viewer, so the page holds a web
   * core connection: a chat's delegates are read, stopped and opened over
   * it (CAN-6303). Known before the connection itself.
   */
  readonly webCoreEnabled?: boolean;
}

export interface CloudQueryOptions {
  /** Apply the short listing deadline only to optional background hydration. */
  readonly background?: boolean;
}

export interface CloudCanopyClient extends CanopyClient {
  ownsTerminal(terminalId: string): boolean;
  ownsTerminalScope(
    scope: NonNullable<CommandMap['terminal.kill']['args']['scope']>,
  ): boolean;
  readonly cloudTerminal: CloudTerminalControl | null;
  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
    options?: CloudQueryOptions,
  ): Promise<QueryMap[K]['result']>;
  /** Mark the chat's workspace's sandbox file roots stale, as a finished turn does. */
  refreshChatFiles(chatId: string): void;
  /** Mark a workspace's sandbox file roots stale; false once disposed. */
  refreshWorkspaceFiles(workspaceLocalId: string): boolean;
  /**
   * Forget a replaced Core session's open turn. `keepTurnTiming` keeps the
   * latency timing of the turn being sent: the send that found its chat on a
   * new session resets the old one, and the turn it times is the same turn.
   */
  resetStream(
    chatId: string,
    options?: { readonly keepTurnTiming?: boolean },
  ): void;
  /** Settle a turn the host reports as terminal. */
  /** `turnId`, Core's, reaches `onTurnTerminal`. */
  settleTerminalStream(
    chatId: string,
    status: 'complete' | 'failed',
    turnId?: string,
  ): void;
  /**
   * Dispatch a chat message to subscribers directly. Used by the send path to
   * confirm the optimistic user bubble (Core echoes user messages only in the
   * POST response).
   */
  emitChatMessage(payload: RemoteControlChatEventPayload): void;
  /**
   * Open a turn and remember its user message id so the terminal frame can
   * close the same timer. Emits the timer unless the host owns its projection.
   */
  startTurn(
    chatId: string,
    userMessageId: string,
    options?: CloudStartTurnOptions,
  ): void;
  /**
   * Record the model Auto picked for a turn, keyed by the turn's canonical
   * user message id. Its timer carries the model for the routing attribution
   * chip whether the turn opens before or after the receipt lands.
   */
  recordAutoRouting(
    chatId: string,
    canonicalUserMessageId: string,
    autoRouting: RemoteControlTurnTimerAutoRoutedModel,
  ): void;
  /** True while a send-opened turn is open. */
  isTurnActive(chatId: string): boolean;
  /** Drop every turn and cache (page unmount). */
  dispose(): void;
}

interface CloudFileRootBinding {
  readonly chatId?: string;
  readonly workspaceLocalId: string;
  /** Repository roots outlive their source chat, but never their worktree. */
  readonly repositoryWorktreeLocalId?: string;
}

type CloudTurnTerminalStatus = 'complete' | 'failed' | 'cancelled';

/** One finished turn's usage as the terminal frame and the open turn know it. */
export interface CloudTurnUsage {
  /** Core's per-turn namespace; identifies the persisted assistant row. */
  readonly sourceKey?: string;
  readonly usage?: CloudCoreUsage;
  readonly costUsd?: number;
  readonly model?: CloudCoreModelRef;
  /** Wall-clock time from the send-opened turn to its terminal frame. */
  readonly durationMs?: number;
}

type QueryHandlers = {
  [K in QueryName]: (
    args: QueryMap[K]['args'],
    options?: CloudQueryOptions,
  ) => Promise<QueryMap[K]['result']>;
};
type CommandHandlers = {
  [K in CommandName]: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};
type SubscribeHandlers = {
  [K in DomainEventName]: (
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ) => Unsubscribe;
};

/**
 * The Vercel sandbox default rendered until a root listing reports the
 * sandbox's real absolute path. The ONE place the literal lives.
 */
const CLOUD_SANDBOX_FALLBACK_ABSOLUTE_PATH = '/vercel/sandbox';

const CLOUD_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

function cloudImageMimeType(path: string): string | null {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  if (dot <= 0) return null;
  return CLOUD_IMAGE_MIME_TYPES[basename.slice(dot + 1).toLowerCase()] ?? null;
}

interface CloudFileVersion {
  readonly size: number;
  readonly mtimeMs: number;
}

function cloudFileVersion(size: number, mtimeMs: number): string {
  return `${size}:${Math.round(mtimeMs)}`;
}

function parseCloudFileVersion(version: string): CloudFileVersion | null {
  const match = /^(\d+):(\d+)$/.exec(version);
  if (!match) return null;
  const size = Number(match[1]);
  const mtimeMs = Number(match[2]);
  return Number.isSafeInteger(size) &&
    size >= 0 &&
    Number.isSafeInteger(mtimeMs) &&
    mtimeMs >= 0
    ? { size, mtimeMs }
    : null;
}

function reject(name: string): () => Promise<never> {
  return () => Promise.reject(new Error(`cloud: ${name} is not supported`));
}

/**
 * A chat-less repository worktree's terminal state: nothing to retry until a
 * chat exists. Stable, so `useSyncExternalStore` sees an unchanged snapshot.
 */
const NO_CHAT_SANDBOX: CloudTerminalSandboxState = {
  kind: 'unavailable',
  reason: 'no-chat',
};

/**
 * The sandbox root of a worktree no chat can address yet. The separator-less
 * form classifies as a sandbox root with a null chat, which every consumer
 * already reads as "no chat to fetch through": its listing answers the
 * saved-deliverables fallback and it offers no download.
 */
function chatlessSandboxFileRootId(worktreeLocalId: string): string {
  const rootId = `sandbox-${worktreeLocalId}`;
  const parsed = classifyCloudFileRootId(rootId);
  if (
    parsed?.kind !== 'sandbox' ||
    parsed.chatId !== null ||
    parsed.worktreeLocalId !== worktreeLocalId
  )
    throw new Error(`cloud: unknown worktree ${worktreeLocalId}`);
  return rootId;
}

const MAX_PENDING_AUTO_ROUTING = 32;

interface CloudStartTurnOptions {
  /** The model Auto picked for this turn, when the send response carried it. */
  readonly autoRouting?: RemoteControlTurnTimerAutoRoutedModel;
  /**
   * The turn's canonical user message id, when it differs from the local id
   * the timer is keyed by. Matches a {@link CloudCanopyClient.recordAutoRouting}.
   */
  readonly canonicalUserMessageId?: string;
  /** The canonical instant when Core promoted this turn to running. */
  readonly startedAtMs?: number;
  /** The host projects this turn's timer into its authoritative transcript. */
  readonly hostOwnsTimer?: boolean;
}

/** A turn opened by the send path, awaiting its terminal report. */
interface OpenTurn {
  readonly userMessageId: string;
  readonly startedAtMs: number;
  readonly canonicalUserMessageId?: string;
  readonly autoRouting?: RemoteControlTurnTimerAutoRoutedModel;
  readonly hostOwnsTimer?: boolean;
}

/**
 * The shared store's authoritative turn-lifecycle frame, which core's wire has
 * no equivalent of — it streams assistant content only. The composer raises the
 * working indicator optimistically on send (`turnActive`), and ONLY a terminal
 * `turn_timer` (or a failed assistant frame) lowers it again, so without this
 * the spinner and the Stop button survived the turn that started them, and
 * every later send was misread as a queued follow-up.
 *
 * The id must be `<userMessageId>:turn-timer`: the store binds the optimistic
 * raise to the turn's user message and ignores a timer keyed to another turn.
 * `createdAtMs` stays at the start so the row keeps its transcript position;
 * `messageRevision` reads the embedded `completedAt` to order the two frames.
 */
function turnTimerMessage(args: {
  readonly chatId: string;
  readonly turn: OpenTurn;
  readonly status: RemoteControlChatMessage['status'];
  readonly completedAtMs: number | null;
  readonly nowMs: number;
}): RemoteControlChatMessage {
  return {
    messageId: `${args.turn.userMessageId}:turn-timer`,
    chatId: args.chatId,
    role: 'system',
    status: args.status,
    text: '',
    parts: [
      {
        kind: 'turn_timer',
        data: {
          startedAt: args.turn.startedAtMs,
          pausedAt: null,
          resumedAt: null,
          accumulatedPausedDurationMs: 0,
          completedAt: args.completedAtMs,
          ...args.turn.autoRouting,
        },
      },
    ],
    createdAtMs: args.turn.startedAtMs,
    updatedAtMs: args.nowMs,
  };
}

/** What the cloud child actually implements in its typed handler registries. */
export const CLOUD_CAPABILITIES: CanopyCapabilities = {
  ...WEB_CAPABILITIES,
  // No cloud task has a summary yet, and Refresh asks a paired desktop that
  // a cloud task has none of (CAN-6568, CAN-6573).
  taskSummary: false,
  sidebarActivityMode: false,
  chatDrafts: false,
  chatVisuals: false,
  itemGrouping: true,
  terminalPty: true,
  terminalHistoryRefresh: false,
  chatInvocableCatalog: true,
  ...CLOUD_CHAT_CAPABILITIES,
  pipelines: 'read-only',
  fileSystemAccess: 'read-write',
  workspaceCreation: false,
  // Re-stated from WEB_CAPABILITIES: `workspace.reorder` has a cloud handler.
  workspaceReordering: true,
  // Cloud task ordering has no persisted counterpart.
  worktreeReordering: false,
  workspaceSettings: 'full',
  workspaceRemoval: 'archive',
  worktreeRemoval: 'archive',
  // Never granted instance-wide. `capabilitiesFor` grants them per projected
  // target: creation for a Cowork project with the create callback, or for a
  // repository project with Cloud Git, readiness and callback; metadata for
  // a repository project with the update callback.
  worktreeCreation: false,
  // Never, for a Cowork or a repository target: `worktree.create` refuses a
  // base worktree and `forkOpenTabs`, so "Branch from" is not offered.
  worktreeBranching: false,
  worktreeMetadata: false,
  // Cloud chats keep no local request history to suggest skills from (CAN-385).
  skillSuggestions: false,
  // Delegates are stopped over the web core connection (CAN-6303), so
  // `cloudCapabilitiesFor` grants Stop only while the page holds one. A
  // cloud delegate shares its parent's workspace (no worktree details) and
  // takes follow-ups only from its parent's agent (no composer yet).
  delegationStop: false,
  delegationMessaging: false,
  delegationWorktreeDetails: false,
  // Core task stops (CAN-5205). Each chat still offers Stop only while its
  // Core advertises it and the task is stoppable (the task store's controls).
  backgroundTaskStop: true,
  nativeSubagentInterrupt: true,
};

/**
 * A cloud chat's delegates while the page holds a web core connection
 * (CAN-6303): Stop and Stop all, and their child pages. The Core
 * delegation lifetime count has no read yet, so the Subagents panel shows
 * the lifetime notice's static explanation.
 */
const CLOUD_DELEGATION_CAPABILITIES = {
  delegationStop: true,
  delegationTranscriptReads: true,
  delegationLifetimeStatusGated: true,
} as const satisfies Partial<CanopyCapabilities>;

export function cloudCapabilitiesFor(
  trashEnabled: boolean,
  delegationControls = false,
): CanopyCapabilities {
  const base = delegationControls
    ? { ...CLOUD_CAPABILITIES, ...CLOUD_DELEGATION_CAPABILITIES }
    : CLOUD_CAPABILITIES;
  return trashEnabled
    ? {
        ...base,
        worktreeRetention: 'archive-or-delete',
        workspaceRetention: 'archive-or-delete',
      }
    : base;
}

interface SandboxIndexCacheEntry {
  readonly generation: number;
  snapshot?: CloudSessionFileIndex;
  expiresAt?: number;
  pending?: Promise<CloudSessionFileIndex>;
}

/**
 * The part of a workspace-path query a root's own search can match (CAN-6093
 * A4): the longest start of the query that ends the root's mount is dropped,
 * since the search walks root-relative paths. The answer is then filtered by
 * the whole query, so what it drops only widens the search.
 */
function rootSearchQuery(mountPath: string, needle: string): string {
  if (mountPath === '') return needle;
  const mount = `${mountPath.toLowerCase()}/`;
  // Inside the mount, every file the root holds matches.
  if (mount.includes(needle)) return '';
  for (
    let length = Math.min(needle.length, mount.length);
    length > 0;
    length -= 1
  )
    if (mount.endsWith(needle.slice(0, length))) return needle.slice(length);
  return needle;
}

/** A file op's paths as the workspace paths the Files route takes (CAN-6093 A2). */
function workspaceFileOp(rootId: string, op: CloudFileOp): CloudFileOp {
  const at = (path: string): string => cloudSandboxWorkspacePath(rootId, path);
  switch (op.op) {
    case 'rename':
      return { ...op, fromPath: at(op.fromPath), toPath: at(op.toPath) };
    default:
      return { ...op, path: at(op.path) };
  }
}

class CloudCanopyClientImpl implements CloudCanopyClient {
  readonly capabilities: CanopyCapabilities;
  readonly marketplaceSources: MarketplaceSourcesClient | undefined;
  /** A delegate's child pages over the web core (CAN-6303). */
  readonly transcripts: TranscriptReadClient | undefined;
  readonly feedback: CanopyClient['feedback'];
  readonly billing: import('@canopy/app-core').BillingClient | undefined;
  readonly reviewApprovals: ReviewApprovalsClient | undefined;
  /** The person's own provider keys (CAN-7502), when the account may save them. */
  readonly providerKeys: ProviderKeysClient | undefined;

  private readonly chatHandlers = new Set<
    (event: DomainEventMap['chat.message']) => void
  >();
  /**
   * Turns opened by the send path, keyed by local chat id.
   */
  private readonly openTurns = new Map<string, OpenTurn>();
  /** Each chat's last settled turn, so a late Auto receipt can still land. */
  private readonly settledTurns = new Map<
    string,
    {
      readonly turn: OpenTurn;
      readonly status: CloudTurnTerminalStatus;
      readonly completedAtMs: number;
    }
  >();
  /** Auto picks recorded before their turn opened, by canonical user message. */
  private readonly pendingAutoRouting = new Map<
    string,
    RemoteControlTurnTimerAutoRoutedModel
  >();
  /** Each generated root permanently retains its selected chat and workspace. */
  private readonly fileRootBindings = new Map<string, CloudFileRootBinding>();
  /**
   * Sandbox absolute paths observed from root directory listings, keyed by
   * WORKTREE id. The sandbox root id embeds its selected source chat id, so
   * changing that source inherits the path a sibling chat observed, since
   * every chat on a worktree shares one sandbox. The newest successfully
   * resolved request wins; `file.roots` falls back to the Vercel default until
   * one exists.
   */
  private readonly sandboxAbsolutePathByWorktree = new Map<string, string>();
  /** Monotonic root-listing request sequence, scoped to each worktree. */
  private readonly sandboxRootRequestSequenceByWorktree = new Map<
    string,
    number
  >();
  /** Newest successful root-listing generation applied to the path cache. */
  private readonly sandboxRootAppliedGenerationByWorktree = new Map<
    string,
    number
  >();

  private readonly sandboxIndexes = new Map<string, SandboxIndexCacheEntry>();
  private readonly selectedSandboxRoots = new Map<string, string>();
  /**
   * A repository worktree's roots over the web core (CAN-6093 A2), by
   * worktree, chat and worktree revision; null keeps the one REST root.
   */
  private readonly repositoryRootLists = new Map<
    string,
    Promise<
      readonly { fileRootId: string; name: string; mountPath: string }[] | null
    >
  >();
  private sandboxIndexGeneration = 0;
  private disposed = false;

  constructor(private readonly options: CloudCanopyClientOptions) {
    this.feedback =
      options.feedbackReportsSupported === true ? webFeedbackClient : undefined;
    this.marketplaceSources =
      options.marketplaceSourcesSupported === true
        ? createHttpMarketplaceSourcesClient({
            isCurrent: () =>
              !this.disposed &&
              options.marketplaceSourceAddContext?.isCurrent() !== false,
            canCleanup: () =>
              options.marketplaceSourceAddContext?.canCleanup() === true,
            webCore: () =>
              options.webCoreEnabled === true
                ? (options.webCore?.() ?? null)
                : null,
            // Leaving /chat closes its connection: an Add's step keeps it open.
            hold: (write) => {
              const connection =
                options.webCoreEnabled === true
                  ? (options.webCore?.() ?? null)
                  : null;
              return connection?.keepOpen
                ? connection.keepOpen(write)
                : write();
            },
          })
        : undefined;
    this.transcripts =
      options.webCoreEnabled === true
        ? createWebCoreTranscriptReadClient({
            connection: () => options.webCore?.() ?? null,
            scopeFor: (source) => this.webCoreTranscriptScope(source),
          })
        : undefined;
    this.billing =
      options.billingFeePercent === undefined
        ? undefined
        : createBrowserBillingClient(options.billingFeePercent);
    const capabilities = cloudCapabilitiesFor(
      options.trashEnabled === true,
      options.webCoreEnabled === true,
    );
    const base =
      this.billing === undefined
        ? capabilities
        : { ...capabilities, ...WEB_INLINE_CHECKOUT_CAPABILITIES };
    this.capabilities =
      options.personalOrganizationUpgradeSupported !== true &&
      options.organizationInvitesSupported !== true
        ? base
        : {
            ...base,
            ...(options.personalOrganizationUpgradeSupported === true
              ? { personalOrganizationUpgrade: true }
              : {}),
            ...(options.organizationInvitesSupported === true
              ? { organizationInvites: true }
              : {}),
          };
    if (this.feedback)
      this.capabilities = { ...this.capabilities, feedbackReports: true };
    this.providerKeys =
      options.providerApiKeysSupported === true
        ? providerKeysClientFromSettings(lazyWebSettingsClient)
        : undefined;
    if (this.providerKeys)
      this.capabilities = { ...this.capabilities, providerApiKeys: true };
    this.reviewApprovals =
      options.reviewApprovalsUserId === undefined ||
      options.reviewApprovalsUserId === ''
        ? undefined
        : createWebReviewApprovalsClient(options.reviewApprovalsUserId);
    if (this.reviewApprovals)
      this.capabilities = {
        ...this.capabilities,
        reviewApprovalReadiness: true,
      };
    if (this.marketplaceSources)
      this.capabilities = {
        ...this.capabilities,
        marketplaceSources: true,
        marketplaceSourceAdd: true,
      };
  }

  /**
   * A transcript source's chat on the web core, as the chat pages scope it:
   * its project, its task's root chat and its own id. Null for a chat shared
   * with this viewer, whose synthetic project the web core can't resolve.
   */
  private webCoreTranscriptScope(
    source: TranscriptReadSource,
  ): WebCoreTranscriptScope | null {
    const state = this.options.shellState;
    const workspace = state.workspaces.find(
      (row) => row.localId === source.scope.workspaceId,
    );
    if (workspace === undefined || workspace.sharedFrom === true) return null;
    const worktreeId = cloudWorktreeOwnerChatId(state, source.scope.worktreeId);
    if (worktreeId === undefined) return null;
    return {
      workspaceId: cloudExternalIdOf(source.scope.workspaceId),
      worktreeId,
      chatId: cloudExternalIdOf(source.scope.chatId),
    };
  }

  capabilitiesFor(localId: string): CanopyCapabilities {
    const workspaceId =
      this.options.shellState.worktrees.find((row) => row.localId === localId)
        ?.workspaceLocalId ?? localId;
    const workspace = this.options.shellState.workspaces.find(
      (row) => row.localId === workspaceId,
    );
    const capabilities =
      workspace?.itemGroupingAvailable === true
        ? this.capabilities
        : { ...this.capabilities, itemGrouping: false };
    // Read from the project's type, never from a row's branch (R34).
    if (isCloudRepositoryWorkspaceType(workspace?.type))
      return this.repositoryCapabilities(capabilities);
    // A Cowork project's creation is callback-backed and independent of the
    // Cloud Git gate, which gates only new repository worktrees. An id the
    // projection does not carry keeps the instance-wide `false`.
    return workspace?.type === 'cowork' &&
      this.options.createWorktree !== undefined
      ? { ...capabilities, worktreeCreation: true }
      : capabilities;
  }

  /**
   * A repository project's rows (REG-3022). Creation needs Cloud Git, the
   * deployment's readiness and the host callback; metadata needs only its
   * callback, so existing worktrees stay editable with Cloud Git off.
   * Removal needs the host's archive (C7: it saves the worktree's changes
   * first, then retains it), and Delete beside Archive needs retention.
   * None of them needs Cloud Git: archive, restore and delete of existing
   * worktrees work with it off.
   */
  private repositoryCapabilities(
    capabilities: CanopyCapabilities,
  ): CanopyCapabilities {
    const { worktreeRetention: _retention, ...withoutRetention } = capabilities;
    void _retention;
    const removable = this.options.archiveWorktree !== undefined;
    return {
      ...withoutRetention,
      ...(removable && this.options.trashEnabled === true
        ? { worktreeRetention: 'archive-or-delete' as const }
        : {}),
      // Its archive saves the worktree's changes first: the shared removal
      // confirmation says so (R78).
      ...(removable ? { worktreeRemovalCopy: 'saved-changes' as const } : {}),
      worktreeCreation:
        this.options.cloudGitEnabled === true &&
        this.options.worktreeCreationAvailable === true &&
        this.options.createWorktree !== undefined,
      worktreeMetadata: this.options.updateWorktree !== undefined,
      // Add repository (combine) rides Cloud Git; whether a row offers it
      // (the deployment switch, or a saved combine to resume) is the host's.
      worktreeRepositoryAttachment: this.options.cloudGitEnabled === true,
      worktreeIdPresentation: 'branch',
      activitySectionIds: cloudRepositoryActivitySectionIds({
        changedFiles: this.options.cloudChangedFilesEnabled === true,
        pullRequests: this.options.pullRequests !== undefined,
      }),
      // Core diffs one path at a time (REG-3024).
      wholeWorktreeDiff: false,
      worktreeRemoval: removable ? 'archive' : false,
    };
  }

  private groupsChanged = (
    workspaceLocalId: string,
    state: CloudItemGroupState,
  ): void => {
    this.options.onItemGroupsChanged?.(workspaceLocalId, state);
    publishCloudItemGroupChange(workspaceLocalId);
  };

  /**
   * A finished turn's Files refresh (CAN-6093): every bound sandbox root of
   * the chat's workspace, child roots included, is stale. REST's finish frame
   * and a turn the web core thread saw end both run it.
   */
  refreshChatFiles(chatId: string): void {
    const externalId = cloudExternalIdOf(chatId);
    const workspaceLocalId =
      this.options.shellState.chatSummaries.find(
        (summary) => summary.chatId === chatId,
      )?.workspaceLocalId ??
      [...this.fileRootBindings.values()].find(
        (binding) => binding.chatId === externalId,
      )?.workspaceLocalId;
    if (workspaceLocalId !== undefined)
      this.refreshWorkspaceFiles(workspaceLocalId);
  }

  refreshWorkspaceFiles(workspaceLocalId: string): boolean {
    // A coalesced mid-turn refresh can land after a sign-out disposed this.
    if (this.disposed) return false;
    for (const [rootId, binding] of this.fileRootBindings) {
      const classification = classifyCloudFileRootId(rootId);
      if (
        classification?.kind !== 'sandbox' ||
        binding.workspaceLocalId !== workspaceLocalId
      )
        continue;
      this.invalidateSandboxIndexes(classification.worktreeLocalId);
      this.options.onFileSystemChange?.(rootId);
    }
    return true;
  }

  private invalidateSandboxIndexes(worktreeId: string): void {
    for (const rootId of this.sandboxIndexes.keys()) {
      if (classifyCloudFileRootId(rootId)?.worktreeLocalId === worktreeId) {
        this.sandboxIndexes.delete(rootId);
      }
    }
  }

  private loadSandboxFileIndex(
    rootId: string,
    refresh: boolean,
  ): Promise<CloudSessionFileIndex> {
    if (this.disposed)
      return Promise.reject(new Error('cloud: client is disposed'));
    // Resolve membership before using a cached index: a chatless worktree
    // must refuse even when this root still holds an earlier listing.
    const chatId = this.pinnedChatId(rootId);
    if (refresh) this.sandboxIndexes.delete(rootId);
    const cached = this.sandboxIndexes.get(rootId);
    if (cached !== undefined) {
      // Touch the entry so insertion order is the least-recently-used order.
      this.sandboxIndexes.delete(rootId);
      this.sandboxIndexes.set(rootId, cached);
      if (cached.pending !== undefined) return cached.pending;
      if (
        cached.snapshot !== undefined &&
        (cached.expiresAt ?? 0) > Date.now()
      ) {
        return Promise.resolve(cached.snapshot);
      }
    }
    if (cached === undefined && this.sandboxIndexes.size >= 8) {
      const settled = [...this.sandboxIndexes].find(
        ([, candidate]): boolean => candidate.pending === undefined,
      );
      if (settled !== undefined) {
        this.sandboxIndexes.delete(settled[0]);
      } else {
        // Bound concurrent root scans too. Evicting a pending generation and
        // retrying it on completion would make nine simultaneous roots churn.
        const oldestPending = this.sandboxIndexes.values().next()
          .value?.pending;
        if (oldestPending !== undefined) {
          return oldestPending.then(
            (): Promise<CloudSessionFileIndex> =>
              this.loadSandboxFileIndex(rootId, false),
            (): Promise<CloudSessionFileIndex> =>
              this.loadSandboxFileIndex(rootId, false),
          );
        }
      }
    }
    const entry: SandboxIndexCacheEntry = {
      generation: ++this.sandboxIndexGeneration,
    };
    this.sandboxIndexes.set(rootId, entry);
    entry.pending = cloudFileFetch<CloudSessionFileIndex>(
      `/cloud/chats/${encodeURIComponent(chatId)}/files/index?wake=false&limit=25000`,
    ).then(
      (snapshot): CloudSessionFileIndex | Promise<CloudSessionFileIndex> => {
        if (this.sandboxIndexes.get(rootId)?.generation !== entry.generation) {
          return this.loadSandboxFileIndex(rootId, false);
        }
        entry.snapshot = snapshot;
        entry.expiresAt = Date.now() + 30_000;
        entry.pending = undefined;
        return snapshot;
      },
      (error: unknown): Promise<CloudSessionFileIndex> => {
        if (this.sandboxIndexes.get(rootId)?.generation !== entry.generation) {
          return this.loadSandboxFileIndex(rootId, false);
        }
        this.sandboxIndexes.delete(rootId);
        return Promise.reject(error);
      },
    );
    return entry.pending;
  }

  private sandboxMutationTarget(
    rootId: string,
    ...paths: string[]
  ): { rootId: string; chatId: string } {
    if (!isCloudSandboxFileRootId(rootId))
      throw new Error('cloud: only workspace files can be changed');
    for (const path of paths) {
      if (path.length === 0) throw new Error('cloud: path is required');
      // Only the workspace's own deliverables folder is the chat's (A2).
      const workspacePath = cloudSandboxWorkspacePath(rootId, path);
      if (
        parseDeliverableLocator(workspacePath) !== null ||
        workspacePath === 'deliverables' ||
        workspacePath.startsWith('deliverables/')
      ) {
        throw new Error('cloud: saved deliverables are read-only');
      }
    }
    return { rootId, chatId: this.pinnedChatId(rootId) };
  }

  private refreshWorktreeGit(worktreeLocalId: string, chatId?: string): void {
    if (!isCloudRepositoryWorktree(this.options.shellState, worktreeLocalId))
      return;
    void this.options
      .refreshWorktreeChanges?.(worktreeLocalId)
      .catch((): undefined => undefined);
    if (chatId !== undefined) {
      void this.options.pullRequests
        ?.refresh(chatId, worktreeLocalId)
        .catch((): undefined => undefined);
    }
  }

  /**
   * The web core for a chat's Files (CAN-6093): a Cowork chat's one
   * `workspace` root, or a repository root `file.roots` listed over it (A2),
   * which names its web core root. Null keeps the routes. Read after
   * `pinnedChatId` bound the root.
   */
  private fileWebCore(rootId: string): WebCoreConnection | null {
    const webCore = this.options.webCore?.() ?? null;
    const binding = this.fileRootBindings.get(rootId);
    if (webCore === null || binding === undefined) return null;
    if (binding.repositoryWorktreeLocalId !== undefined)
      return classifyCloudFileRootId(rootId)?.fileRoot === undefined
        ? null
        : webCore;
    return this.options.shellState.workspaces.some(
      (workspace) =>
        workspace.localId === binding.workspaceLocalId &&
        workspace.type === 'cowork',
    )
      ? webCore
      : null;
  }

  /**
   * A repository worktree's roots over the web core, one per checkout in the
   * desktop catalog's order (CAN-6093 A2, desktop parity), or null to keep
   * its one REST root: no connection, or the listing failed.
   */
  private repositoryFileRoots(
    worktreeId: string,
    chatId: string,
  ): Promise<
    readonly { fileRootId: string; name: string; mountPath: string }[] | null
  > {
    const { awaitWebCore } = this.options;
    const now = this.options.webCore?.() ?? null;
    if (
      (awaitWebCore === undefined && now === null) ||
      !isCloudRepositoryWorktree(this.options.shellState, worktreeId)
    )
      return Promise.resolve(null);
    const revision = this.options.shellState.worktrees.find(
      (row) => row.localId === worktreeId,
    )?.cloudWorktreeRevision;
    const key = `${worktreeId}|${chatId}|${String(revision)}`;
    const known = this.repositoryRootLists.get(key);
    if (known !== undefined) return known;
    const pending = (async () => {
      const webCore = awaitWebCore === undefined ? now : await awaitWebCore();
      // Ended without coming online: the one REST root, as before.
      if (webCore === null || webCore.getSnapshot().state !== 'online')
        return null;
      return listCloudFileRootsOverWebCore(webCore, chatId);
    })().catch(() => null);
    this.repositoryRootLists.set(key, pending);
    void pending.then((roots) => {
      if (roots === null) this.repositoryRootLists.delete(key);
    });
    return pending;
  }

  private async sandboxFileOp(
    rootId: string,
    chatId: string,
    kind: RemoteControlFileMutationResult['kind'],
    body: CloudFileOp,
  ): Promise<RemoteControlFileMutationResult> {
    const webCore = this.fileWebCore(rootId);
    const result =
      webCore === null
        ? await cloudFileFetch<CloudSessionPathMutationResult>(
            `/cloud/chats/${encodeURIComponent(chatId)}/files/ops?wake=true`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
              },
              body: JSON.stringify(workspaceFileOp(rootId, body)),
            },
          )
        : await cloudFileOpOverWebCore(
            webCore,
            chatId,
            body,
            classifyCloudFileRootId(rootId)?.fileRoot?.fileRootId,
          );
    const worktreeId = classifyCloudFileRootId(rootId)?.worktreeLocalId;
    if (worktreeId !== undefined) {
      this.invalidateSandboxIndexes(worktreeId);
      this.refreshWorktreeGit(worktreeId, chatId);
    }
    // A route answers workspace paths; the web core answers the root's own.
    const rooted = (path: string): string =>
      webCore === null
        ? (cloudSandboxRootRelativePath(rootId, path) ?? path)
        : path;
    return {
      fileRootLocalId: rootId,
      path: rooted(result.path),
      kind,
      ...(result.fromPath === undefined
        ? {}
        : { fromPath: rooted(result.fromPath) }),
      ...(result.mtimeMs === undefined
        ? {}
        : { modifiedAt: new Date(result.mtimeMs).toISOString() }),
    };
  }

  private nextSandboxRootRequestGeneration(worktreeId: string): number {
    const generation =
      (this.sandboxRootRequestSequenceByWorktree.get(worktreeId) ?? 0) + 1;
    this.sandboxRootRequestSequenceByWorktree.set(worktreeId, generation);
    return generation;
  }

  private rememberSandboxAbsolutePath(
    worktreeId: string,
    requestGeneration: number,
    absolutePath: string,
  ): void {
    const appliedGeneration =
      this.sandboxRootAppliedGenerationByWorktree.get(worktreeId) ?? 0;
    if (requestGeneration < appliedGeneration) return;
    this.sandboxAbsolutePathByWorktree.set(worktreeId, absolutePath);
    this.sandboxRootAppliedGenerationByWorktree.set(
      worktreeId,
      requestGeneration,
    );
  }

  /** The port and the chat a pull request command for this row goes through. */
  private pullRequestTarget(
    command: string,
    worktreeLocalId: string,
  ): { port: CloudPullRequestPort; chatId: string } {
    const port = this.options.pullRequests;
    if (port === undefined)
      throw new Error(`cloud: ${command} is not supported`);
    if (!isCloudRepositoryWorktree(this.options.shellState, worktreeLocalId))
      throw new Error('cloud: pull requests need a repository worktree');
    const chatId = this.preferredChatIdFor(worktreeLocalId);
    if (chatId === undefined) throw new Error(CHATLESS_WORKTREE_MESSAGE);
    return { port, chatId };
  }

  /** Undefined for a repository worktree with no chat (REG-3022). */
  private preferredChatIdFor(worktreeId: string): string | undefined {
    // A newly added tab has no harness sandbox yet. Prefer a chat whose
    // runtime has answered, keeping the existing root (and its downloads)
    // stable when empty tabs are added. Completed messages cover older Core
    // transcripts without a harness binding; executionHarness also covers
    // live answers that have not been reloaded into the transcript yet.
    const state = this.options.shellState;
    const answeredChatIds = new Set(
      state.chatMessages
        .filter(
          (message) =>
            message.role === 'assistant' && message.status === 'complete',
        )
        .map((message) => cloudExternalIdOf(message.localChatId)),
    );
    for (const summary of state.chatSummaries) {
      if (summary.executionHarness !== undefined)
        answeredChatIds.add(cloudExternalIdOf(summary.chatId));
    }
    const chatIds = this.worktreeChatIds(worktreeId);
    return chatIds.find((id) => answeredChatIds.has(id)) ?? chatIds[0];
  }

  private requireTerminal(): CloudTerminalRuntime {
    const terminal = this.options.terminal;
    if (!terminal) throw new Error('Cloud terminal runtime is unavailable');
    return terminal;
  }

  private terminalChatIdFor(
    worktreeId: string,
    terminalId?: string,
  ): string | undefined {
    const recorded = terminalId
      ? this.requireTerminal().terminalChatId(terminalId)
      : undefined;
    return recorded && this.worktreeChatIds(worktreeId).includes(recorded)
      ? recorded
      : this.preferredChatIdFor(worktreeId);
  }

  private readonly terminalControl: CloudTerminalControl = {
    wake: (worktreeId, terminalId) => {
      const chatId = this.terminalChatIdFor(worktreeId, terminalId);
      return chatId === undefined
        ? Promise.reject(new Error(CHATLESS_WORKTREE_MESSAGE))
        : this.requireTerminal().wake(chatId);
    },
    sandboxState: (worktreeId, terminalId) => {
      const chatId = this.terminalChatIdFor(worktreeId, terminalId);
      return chatId === undefined
        ? NO_CHAT_SANDBOX
        : this.requireTerminal().sandboxState(chatId);
    },
    // Chat membership and hydrated terminal ownership can change after mount.
    // Account-wide notifications let each panel re-read its current owner.
    subscribeSandboxState: (_worktreeId, listener) =>
      this.requireTerminal().subscribeSandboxState(undefined, listener),
  };

  ownsTerminal(terminalId: string): boolean {
    return this.options.terminal?.terminalWorktreeId(terminalId) !== undefined;
  }

  ownsTerminalScope(
    scope: NonNullable<CommandMap['terminal.kill']['args']['scope']>,
  ): boolean {
    return (
      scope.projectId.startsWith('cloud:') &&
      scope.worktreeId.startsWith('cloud:') &&
      this.options.shellState.worktrees.some(
        (worktree) =>
          worktree.localId === scope.worktreeId &&
          worktree.workspaceLocalId === scope.projectId,
      )
    );
  }

  get cloudTerminal(): CloudTerminalControl | null {
    return this.options.terminal ? this.terminalControl : null;
  }

  /**
   * Cloud chats take their shell commands on the cloud command bus
   * (`useCloudWorkspaces`), so this client refuses the operations.
   */
  private readonly shell = createRemoteControlShellCommandHandlers((request) =>
    Promise.reject(new Error(`cloud: ${request.type} is not supported`)),
  );

  private readonly queryHandlers: QueryHandlers = {
    ...this.shell.queries,
    // Cloud projects offer worktree bases only, so New Task's branch bases
    // answer the typed unsupported result instead of reading (CAN-7437).
    'worktree.baseBranches': () =>
      Promise.resolve({ supported: false, branches: [], defaultBranch: null }),
    // With the flag off, a retiring connection could still be in the ref.
    'catalog.invocables.list': ({ params }) =>
      fetchCloudInvocablesList(
        params,
        this.options.webCoreEnabled === true
          ? (this.options.webCore?.() ?? null)
          : null,
      ),
    'delegation.lifetimeStatus': () => Promise.resolve({ kind: 'unsupported' }),
    'scriptActions.list': reject('scriptActions.list'),
    'scriptActions.receipt': reject('scriptActions.receipt'),
    'repoRules.scan': reject('repoRules.scan'),
    'repoRules.status': reject('repoRules.status'),
    'repoRules.check': reject('repoRules.check'),
    'repoRules.preview': reject('repoRules.preview'),
    'editorSetup.presence': reject('editorSetup.presence'),
    'organization.inviteStatus': (args) =>
      organizationInviteStatusViaSession(args.organizationId, args.email),
    'terminal.list': (args) =>
      this.options.terminal
        ? this.options.terminal.list(args)
        : reject('terminal.list')(),
    'terminal.worktreeState.get': (args) =>
      this.options.terminal
        ? this.options.terminal.getWorktreeState(args)
        : reject('terminal.worktreeState.get')(),
    // Organization projects (CAN-2944): the web hosts wire these with the
    // admin tab (CAN-2946); the capability stays unset until then.
    'orgProjects.catalog': reject('orgProjects.catalog'),
    // CAN-7433: computer-only reads; a cloud chat has no clones, quotas or
    // organization repository lookup of its own.
    'orgProjects.findRepositoryOwner': reject(
      'orgProjects.findRepositoryOwner',
    ),
    'cloneJobs.list': reject('cloneJobs.list'),
    // CAN-7442: installed items and plugin installs are a computer's; a cloud
    // chat has none of its own.
    'installedItems.listStatus': reject('installedItems.listStatus'),
    'providerUsage.get': () =>
      Promise.reject(
        new Error('Provider quotas are unavailable for cloud chats.'),
      ),
    'workspaceContext.get': reject('workspaceContext.get'),
    // CAN-3706: cloud has no local Personal projects to bring.
    'personalOrganization.projects': reject('personalOrganization.projects'),
    'personalOrganization.operationStatus': reject(
      'personalOrganization.operationStatus',
    ),
    'referencePreview.linearScope': reject('referencePreview.linearScope'),
    'referencePreview.linearIssue': reject('referencePreview.linearIssue'),
    'referencePreview.linearTeams': reject('referencePreview.linearTeams'),
    'referencePreview.githubScope': reject('referencePreview.githubScope'),
    'referencePreview.githubOrigin': reject('referencePreview.githubOrigin'),
    'referencePreview.github': reject('referencePreview.github'),
    'session.snapshot': (): Promise<SessionViewModel> =>
      Promise.resolve(alignShellToSessionViewModel(this.options.shellState)),
    'chat.history': async (
      args: QueryMap['chat.history']['args'],
    ): Promise<RemoteControlChatHistoryChunk> => {
      const conversationHistory = await this.options.loadConversationHistory?.(
        args.chatId,
        args.before,
      );
      if (conversationHistory === null || conversationHistory === 'v1') {
        // `null`: a v2 chat whose binding is unready or stale. Load nothing
        // and keep the caller's cursor so the next attempt resumes from the
        // same place; falling through would throw on the opaque cursor.
        // `'v1'`: a v1 chat reads no history on the web (CAN-6924), so no
        // cursor either.
        const pending = this.targetFor(args.chatId);
        return {
          chatId: args.chatId,
          scope: 'worktree',
          workspaceLocalId: pending.workspaceLocalId,
          worktreeLocalId: pending.worktreeLocalId,
          segment: 'historical',
          messages: [],
          nextCursor: conversationHistory === 'v1' ? null : args.before,
        };
      }
      if (conversationHistory !== undefined) return conversationHistory;
      const loaded = args.before === null ? 50 : Number(args.before);
      if (!Number.isSafeInteger(loaded) || loaded < 0)
        throw new Error('Invalid history cursor');
      const limit = loaded + 50;
      const response = await fetchBackendUrl(
        `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(args.chatId))}/messages?limit=${limit}`,
      );
      if (!response.ok) throw new Error('Could not load older messages');
      const rawBootstrap: unknown = await response.json();
      const taskErrors = parseCloudAgentTaskErrors(
        isRecord(rawBootstrap) ? rawBootstrap.taskErrors : undefined,
      );
      if (!isCloudChatHistory(rawBootstrap))
        throw new Error('Invalid cloud chat history');
      const bootstrap = withValidatedCodexMetadata(rawBootstrap);
      const target = this.targetFor(args.chatId);
      const agentTasks = agentTaskFoldFromHistory({
        toolActivity: bootstrap.toolActivity ?? [],
        messages: [...bootstrap.messages, ...(bootstrap.taskMessages ?? [])],
        taskErrors,
      });
      const activityBySourceKey = toolActivityBySourceKey(
        bootstrap.toolActivity ?? [],
        bootstrap.messages,
      );
      const messages = bootstrap.messages
        .flatMap((message) =>
          coreMessageToRemoteControlViews(
            args.chatId,
            message,
            target,
            message.role === 'ASSISTANT' && message.sourceKey
              ? activityBySourceKey.get(message.sourceKey)
              : undefined,
            agentTasks,
          ),
        )
        .map(viewToRemoteControlChatMessage)
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
      return {
        chatId: args.chatId,
        scope: 'worktree',
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
        segment: 'historical',
        messages,
        nextCursor: bootstrap.messages.length < limit ? null : String(limit),
      };
    },
    'chat.getTabSettings': () => Promise.resolve(null),
    'file.read': async (args: QueryMap['file.read']['args']) => {
      const worktreeLocalId = args.worktreeId;
      const rootId = args.fileRootLocalId ?? '';
      const classification = classifyCloudFileRootId(rootId);
      if (classification?.kind === 'sandbox') {
        const workspacePath = cloudSandboxWorkspacePath(
          rootId,
          args.relativePath,
        );
        const locator = parseDeliverableLocator(workspacePath);
        if (locator !== null) return this.readDeliverable(args, locator);
        if (workspacePath.startsWith('deliverables/.by-id/')) {
          throw new Error('cloud: invalid deliverable locator');
        }
        const chatId = this.pinnedChatId(rootId);
        const imageMimeType = cloudImageMimeType(args.relativePath);
        const encoding = imageMimeType === null ? 'utf8' : 'base64';
        const webCore = this.fileWebCore(rootId);
        let content: CloudSessionFileContent;
        try {
          content =
            webCore === null
              ? await cloudFileFetch<CloudSessionFileContent>(
                  `/cloud/chats/${encodeURIComponent(chatId)}/files/content?path=${encodeURIComponent(cloudSandboxWorkspacePath(rootId, args.relativePath))}&encoding=${encoding}&limit=1048576`,
                )
              : await readCloudFileOverWebCore(
                  webCore,
                  chatId,
                  args.relativePath,
                  classification.fileRoot?.fileRootId,
                );
        } catch (error) {
          if (
            imageMimeType === null &&
            error instanceof CloudFileRequestError &&
            error.status === 415 &&
            error.code === 'BINARY_FILE_REQUIRES_BASE64'
          ) {
            throw new Error('Binary files cannot be read.');
          }
          throw error;
        }
        if (imageMimeType === null && content.binary) {
          throw new Error('Binary files cannot be read.');
        }
        if (
          imageMimeType !== null &&
          (content.encoding !== 'base64' || content.truncated)
        ) {
          throw new Error('cloud: image preview is unavailable');
        }
        return {
          workspaceLocalId: args.projectId,
          worktreeLocalId,
          fileRootLocalId: rootId,
          path:
            webCore === null
              ? (cloudSandboxRootRelativePath(rootId, content.path) ??
                content.path)
              : content.path,
          content:
            imageMimeType === null
              ? content.content
              : `data:${imageMimeType};base64,${content.content}`,
          language: languageForFilename(content.path),
          size: content.size,
          version: cloudFileVersion(content.size, content.mtimeMs),
          truncated: content.truncated,
          modifiedAt: new Date(content.mtimeMs).toISOString(),
        };
      }
      if (classification?.kind === 'workspace-files') {
        const locator = parseCloudWorkspaceFileRelativePath(args.relativePath);
        if (
          locator === null ||
          classification.workspaceLocalId !== args.projectId ||
          classification.worktreeLocalId !== args.worktreeId
        )
          throw new Error('Invalid workspace file locator');
        const response = await safeFetch(
          cloudWorkspaceFileContentUrl(
            args.projectId,
            locator.fileId,
            locator.versionId,
          ),
          { method: 'GET', credentials: 'include' },
        );
        if (
          !response.ok &&
          (response.status === 404 || response.status === 410)
        )
          reportCloudWorkspaceFileUnavailable(args.projectId, locator.fileId);
        if (!response.ok)
          throw new CloudWorkspaceFileRequestError(
            response.status,
            response.status === 404 || response.status === 410
              ? 'Saved copy is no longer available.'
              : 'Workspace file request failed.',
          );
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        if (reader !== undefined) {
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              size += next.value.byteLength;
              if (size > 1048576) {
                await reader.cancel();
                throw new Error('File is too large to preview.');
              }
              chunks.push(next.value);
            }
          } finally {
            reader.releaseLock();
          }
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (bytes.includes(0)) throw new Error('Binary files cannot be read.');
        return {
          workspaceLocalId: args.projectId,
          worktreeLocalId: args.worktreeId,
          fileRootLocalId: rootId,
          path: args.relativePath,
          content: new TextDecoder().decode(bytes),
          language: languageForFilename(locator.filename),
          size,
          version: locator.versionId,
          truncated: false,
        };
      }
      if (classification?.kind === 'attachments') {
        // Attachment bytes are served only by the document-preview resolver;
        // this text bridge cannot read them. Reuse the binary sentinel so any
        // fallthrough (missing mediaType, non-PDF attachment) renders the
        // graceful "Unsupported file type" card instead of a raw root-id error.
        throw new Error('Binary files cannot be read.');
      }
      throw new Error(`cloud: unknown file root ${rootId}`);
    },
    'file.resolveLink': async (args) => {
      const chatId =
        args.chatId === undefined
          ? this.worktreeChatIds(args.worktreeId)[0]
          : cloudExternalIdOf(args.chatId);
      // A chat-less repository worktree has no sandbox to resolve against.
      if (chatId === undefined) return null;
      const fileRootLocalId = cloudSandboxFileRootId(args.worktreeId, chatId);
      this.bindSandboxRoot(
        fileRootLocalId,
        args.worktreeId,
        args.projectId,
        chatId,
      );
      const roots = await this.repositoryFileRoots(args.worktreeId, chatId);
      // Over the web core (A3), a Cowork chat's link or a listed repository
      // worktree's lands on the root that holds it, with no route.
      const webCore =
        roots === null
          ? this.fileWebCore(fileRootLocalId)
          : (this.options.webCore?.() ?? null);
      if (webCore !== null) {
        if (args.href.length === 0 || args.href.length > 4096) return null;
        const resolved = await resolveCloudFileLinkOverWebCore(
          webCore,
          chatId,
          args.href,
        );
        if (resolved === null) return null;
        if (roots === null)
          return { fileRootLocalId, relativePath: resolved.relativePath };
        const root = roots.find(
          ({ fileRootId }) => fileRootId === resolved.fileRootId,
        );
        if (root === undefined) return null;
        const rootId = cloudSandboxFileRootId(args.worktreeId, chatId, root);
        this.bindSandboxRoot(rootId, args.worktreeId, args.projectId, chatId);
        return { fileRootLocalId: rootId, relativePath: resolved.relativePath };
      }
      const relativePath = await resolveCloudFileLink({
        chatId,
        href: args.href,
      });
      if (relativePath === null) return null;
      // The route answers a workspace path: a repository worktree's roots
      // over the web core (A2) take it under the root that holds it.
      if (roots === null) return { fileRootLocalId, relativePath };
      const rootIds = roots.map((root) =>
        cloudSandboxFileRootId(args.worktreeId, chatId, root),
      );
      const holder = innermostCloudSandboxRoot(rootIds, relativePath);
      const rooted =
        holder === undefined
          ? null
          : cloudSandboxRootRelativePath(holder, relativePath);
      if (holder === undefined || rooted === null) return null;
      this.bindSandboxRoot(holder, args.worktreeId, args.projectId, chatId);
      return { fileRootLocalId: holder, relativePath: rooted };
    },
    'diff.read': async (args) => {
      // Repository worktrees only, and only once the reader is enabled
      // (REG-3024); Cowork tasks have no checkout to diff.
      if (
        this.options.cloudChangedFilesEnabled !== true ||
        !isCloudRepositoryWorktree(this.options.shellState, args.worktreeId)
      )
        throw new Error('cloud: diff.read is not supported');
      const chatId = this.preferredChatIdFor(args.worktreeId);
      if (chatId === undefined) throw new Error(CHATLESS_WORKTREE_MESSAGE);
      const core = this.options.webCoreGit?.(chatId, args.worktreeId) ?? null;
      return core === null
        ? readCloudWorktreeDiff(args, chatId)
        : readCloudWorktreeDiffOverWebCore(args, core);
    },
    'file.roots': async (args) => {
      const fileChatId = this.preferredChatIdFor(args.worktreeId);
      // A chat-less repository worktree (REG-3022) lists one root bound to no
      // chat, which only the saved-deliverables fallback can answer.
      const sandboxRootId =
        fileChatId === undefined
          ? chatlessSandboxFileRootId(args.worktreeId)
          : cloudSandboxFileRootId(args.worktreeId, fileChatId);
      if (this.selectedSandboxRoots.get(args.worktreeId) !== sandboxRootId) {
        this.invalidateSandboxIndexes(args.worktreeId);
        this.selectedSandboxRoots.set(args.worktreeId, sandboxRootId);
      }
      this.bindSandboxRoot(
        sandboxRootId,
        args.worktreeId,
        args.projectId,
        fileChatId,
      );
      const absolutePath =
        this.sandboxAbsolutePathByWorktree.get(args.worktreeId) ??
        CLOUD_SANDBOX_FALLBACK_ABSOLUTE_PATH;
      // With the web core, one root per checkout, as on the desktop (A2).
      const roots =
        fileChatId === undefined
          ? null
          : await this.repositoryFileRoots(args.worktreeId, fileChatId);
      // The chat may have closed (or changed) while the roots were listed:
      // list again for the current chat rather than bind roots to a gone one.
      if (
        fileChatId !== undefined &&
        this.preferredChatIdFor(args.worktreeId) !== fileChatId
      )
        return this.queryHandlers['file.roots'](args);
      if (fileChatId === undefined || roots === null) {
        return [
          {
            workspaceLocalId: args.projectId,
            worktreeLocalId: args.worktreeId,
            fileRootLocalId: sandboxRootId,
            label: 'Workspace',
            absolutePath,
          },
        ];
      }
      const listed = roots.map((root) => ({
        workspaceLocalId: args.projectId,
        worktreeLocalId: args.worktreeId,
        fileRootLocalId: cloudSandboxFileRootId(
          args.worktreeId,
          fileChatId,
          root,
        ),
        label: root.name,
        absolutePath:
          root.mountPath === ''
            ? absolutePath
            : `${absolutePath}/${root.mountPath}`,
      }));
      for (const root of listed)
        this.bindSandboxRoot(
          root.fileRootLocalId,
          args.worktreeId,
          args.projectId,
          fileChatId,
        );
      return listed;
    },
    'file.index': async (args): Promise<RemoteControlFileIndex> => {
      if (!isCloudSandboxFileRootId(args.fileRootLocalId))
        throw new Error(`cloud: unknown file root ${args.fileRootLocalId}`);
      const rootId = args.fileRootLocalId;
      const parsed = classifyCloudFileRootId(rootId);
      // A mention's query, or quick-open's empty one, searches the root over
      // the web core (A4).
      // Only a live connection searches: a connecting, dropped or refused one,
      // or a read that fails on it, reads the route's index, so a failure is
      // never cached as the root's index.
      const fileCore = this.fileWebCore(rootId);
      const searchCore =
        fileCore?.getSnapshot().state === 'online' ? fileCore : null;
      if (searchCore !== null && parsed !== null && parsed.chatId !== null) {
        const needle = (args.q ?? '').toLowerCase();
        const limit = Math.max(1, Math.min(args.limit ?? 25_000, 25_000));
        const query = rootSearchQuery(parsed.fileRoot?.mountPath ?? '', needle);
        // A query names workspace paths, as the mention search shows them: a
        // query the mount widened is filtered by the whole one, page by page.
        try {
          const found = await searchCloudFilesOverWebCore(
            searchCore,
            parsed.chatId,
            query,
            limit,
            parsed.fileRoot?.fileRootId,
            query === needle
              ? undefined
              : (path) =>
                  cloudSandboxWorkspacePath(rootId, path)
                    .toLowerCase()
                    .includes(needle),
            needle === '' ? 'file-explorer' : 'mentions',
          );
          return {
            fileRootLocalId: rootId,
            paths: found.paths,
            truncated: found.truncated,
          };
        } catch (error) {
          // The web core's answer about the files (missing, asleep, out of
          // credit) stands; a dropped, cancelled or failed read does not.
          if (
            error instanceof CloudFileRequestError &&
            error.status < 500 &&
            error.status !== 499
          )
            throw error;
        }
      }
      // One index per sandbox, kept on the workspace's root: a repository
      // root keeps its own files, re-rooted, and not a deeper root's.
      const fileRoot = parsed?.fileRoot;
      const snapshot = await this.loadSandboxFileIndex(
        fileRoot === undefined || parsed === null || parsed.chatId === null
          ? rootId
          : cloudSandboxFileRootId(parsed.worktreeLocalId, parsed.chatId),
        args.refresh === true,
      );
      // Deeper roots come from this root's own (revision-keyed) listing,
      // never from shared state an older answer could overwrite.
      const siblings =
        fileRoot === undefined || parsed === null || parsed.chatId === null
          ? null
          : await this.repositoryFileRoots(
              parsed.worktreeLocalId,
              parsed.chatId,
            );
      const deeper = (siblings ?? []).flatMap(({ mountPath }) =>
        fileRoot !== undefined &&
        mountPath !== fileRoot.mountPath &&
        cloudSandboxRootRelativePath(rootId, mountPath) !== null
          ? [mountPath]
          : [],
      );
      const paths =
        fileRoot === undefined
          ? snapshot.paths
          : snapshot.paths.flatMap((path) => {
              const relative = cloudSandboxRootRelativePath(rootId, path);
              return relative === null ||
                deeper.some(
                  (mountPath) =>
                    path === mountPath || path.startsWith(`${mountPath}/`),
                )
                ? []
                : [relative];
            });
      const needle = (args.q ?? '').toLowerCase();
      // A query names workspace paths, as the mention search shows them.
      const matched = paths.filter((path): boolean =>
        cloudSandboxWorkspacePath(rootId, path).toLowerCase().includes(needle),
      );
      const limit = Math.max(0, Math.min(args.limit ?? 25_000, 25_000));
      return {
        fileRootLocalId: rootId,
        paths: matched.slice(0, limit),
        truncated: snapshot.truncated || matched.length > limit,
      };
    },
    'file.directory': async (args, options) => {
      const classification = classifyCloudFileRootId(args.repoId);
      if (classification?.kind === 'sandbox') {
        // A shared chat's sandbox is its owner's: the files route refuses the viewer.
        if (
          options?.background === true &&
          this.isSharedProject(args.projectId)
        )
          throw new CloudFileRequestError(404);
        const chatId = this.pinnedChatId(args.repoId);
        const rootRequestGeneration =
          args.relativeDir === ''
            ? this.nextSandboxRootRequestGeneration(args.worktreeId)
            : undefined;
        const params = new URLSearchParams({
          // Core forwards the path verbatim and the runner rejects '' as
          // outside the workspace; '.' is its normalized root selector.
          path: cloudSandboxWorkspacePath(args.repoId, args.relativeDir) || '.',
          depth: '0',
          limit: '2000',
          wake: String(args.wake === true),
        });
        // A background listing only learns the sandbox's absolute path, which
        // the web core never carries, so the workspace's keeps the route (a
        // Cowork root or a repository worktree's ''-mounted one, A7). A child
        // root's path is derived from it.
        const webCore =
          options?.background === true &&
          (classification.fileRoot?.mountPath ?? '') === ''
            ? null
            : this.fileWebCore(args.repoId);
        const listing =
          webCore === null
            ? await cloudFileFetch<CloudSessionFileListing>(
                `/cloud/chats/${encodeURIComponent(chatId)}/files?${params.toString()}`,
                args.wake === true
                  ? {
                      headers: {
                        [CLOUD_SESSION_WAKE_HEADER]:
                          CLOUD_SESSION_WAKE_HEADER_VALUE,
                      },
                    }
                  : undefined,
                // Foreground File Explorer loads also use wake=false. Only an
                // explicit background request may use the short hydration deadline.
                options?.background === true && args.wake !== true
                  ? { timeoutMs: CLOUD_FILE_DIRECTORY_TIMEOUT_MS }
                  : undefined,
              )
            : await listCloudFilesOverWebCore(
                webCore,
                chatId,
                args.relativeDir,
                args.wake === true,
                classification.fileRoot?.fileRootId,
              );
        // A route lists workspace paths; a repository root's are its own.
        const rooted = (path: string): string =>
          webCore === null
            ? (cloudSandboxRootRelativePath(args.repoId, path) ?? path)
            : path;
        // The request's own `relativeDir` is the authoritative root check;
        // core echoes the runner-normalized '.' for root listings, which
        // portal consumers read back under the ''-root convention.
        const absolutePath =
          args.relativeDir === '' &&
          (classification.fileRoot?.mountPath ?? '') === '' &&
          listing.absolutePath !== undefined &&
          listing.absolutePath.length > 0
            ? listing.absolutePath
            : undefined;
        if (absolutePath !== undefined && rootRequestGeneration !== undefined) {
          this.rememberSandboxAbsolutePath(
            args.worktreeId,
            rootRequestGeneration,
            absolutePath,
          );
        }
        return {
          workspaceLocalId: args.projectId,
          worktreeLocalId: args.worktreeId,
          fileRootLocalId: args.repoId,
          path: listing.path === '.' ? '' : rooted(listing.path),
          ...(absolutePath !== undefined ? { absolutePath } : {}),
          entries: listing.entries
            .filter(
              (entry): entry is CloudSessionSupportedFileEntry =>
                entry.type === 'file' || entry.type === 'directory',
            )
            .map((entry) => ({
              name: entry.name,
              path: rooted(entry.path),
              type: entry.type === 'directory' ? 'directory' : 'file',
              ...(entry.size === null ? {} : { size: entry.size }),
              modifiedAt: new Date(entry.mtimeMs).toISOString(),
            })),
          truncated: listing.truncated,
        };
      }
      throw new Error(`cloud: unknown file root ${args.repoId}`);
    },
    'plan.get': reject('plan.get'),
    // Failed-turn retry is a paired computer's (CAN-7435); cloud chats leave
    // `chatFailureRetry` unset.
    'chat.checkFailedTurnRetry': reject('chat.checkFailedTurnRetry'),
    'workspace.claudeMd.get': reject('workspace.claudeMd.get'),
    'workspace.scripts.get': async (args) => {
      const shell = this.options.shellState;
      const workspace = shell.workspaces.find(
        (row) => row.localId === args.workspaceId,
      );
      if (workspace === undefined) {
        if (args.worktreeId !== undefined) return null;
        throw new Error('cloud: workspace.scripts.get is not supported');
      }
      if (
        args.worktreeId === undefined ||
        !isCloudRepositoryWorkspaceType(workspace.type)
      )
        return null;
      const descriptor = shell.scriptDescriptors.find(
        (script) =>
          script.workspaceLocalId === args.workspaceId &&
          script.worktreeLocalId === args.worktreeId &&
          script.scriptKey === 'project:setup',
      );
      return descriptor?.command === undefined
        ? null
        : { setup: descriptor.command };
    },
    'appAdvisor.settings.get': reject('appAdvisor.settings.get'),
    'appAdvisor.chats': reject('appAdvisor.chats'),
    'worktree.activity': reject('worktree.activity'),
    // Cloud chats report `chatVisuals` off; visuals are a computer's.
    'chat.readVisual': reject('chat.readVisual'),
    // Cloud chats keep no tip dismissals; `onboardingTips` stays unset.
    'onboardingTips.get': reject('onboardingTips.get'),
    'claudeMods.get': reject('claudeMods.get'),
    // Cloud chats keep no suggestion preferences; `suggestions` stays unset.
    'suggestions.get': reject('suggestions.get'),
    // See the command-side note: gated off by capability, never dispatched.
    'turnFeedback.list': reject('turnFeedback.list'),
    // Account-level, so it uses the session route rather than the cloud
    // workspace transport (CAN-2334).
    'account.installUpdateEmails.get': () => loadInstallUpdateEmailPreference(),
    'account.artifactShareEmails.get': () => loadArtifactShareEmailPreference(),
  };

  private readonly commandHandlers: CommandHandlers = {
    ...this.shell.commands,
    'delegation.extendLifetimeLimit': () =>
      Promise.resolve({
        ok: false,
        reason: 'unsupported',
      }),
    'providerUsage.refresh': () =>
      Promise.reject(
        new Error('Provider quotas are unavailable for cloud chats.'),
      ),
    'models.refresh': reject('models.refresh'),
    'cloneJobs.cancel': reject('cloneJobs.cancel'),
    'cloneJobs.dismiss': reject('cloneJobs.dismiss'),
    'installedItems.setStatus': reject('installedItems.setStatus'),
    'installedItems.uninstall': reject('installedItems.uninstall'),
    'plugins.install': reject('plugins.install'),
    'plugins.installBuiltIn': reject('plugins.installBuiltIn'),
    'repoRules.apply': reject('repoRules.apply'),
    'scriptActions.rescan': reject('scriptActions.rescan'),
    'scriptActions.review': reject('scriptActions.review'),
    'scriptActions.setShortcut': reject('scriptActions.setShortcut'),
    'scriptActions.setPinned': reject('scriptActions.setPinned'),
    'scriptActions.enableShellAliasScan': reject(
      'scriptActions.enableShellAliasScan',
    ),
    'sidebar.itemGroups.create': async (args) => {
      const groupId = `grp-${crypto.randomUUID()}`;
      const scope = args.scope;
      const state = await mutateCloudItemGroups(
        scope,
        {
          type: 'create',
          groupId,
          itemId: this.groupMemberId(args.itemId),
          name: args.name,
          color: args.color,
          labelHidden: args.labelHidden,
        },
        () => !this.disposed,
        this.groupsChanged,
      );
      // Members are chats; resolve them onto the rows the sidebar shows.
      const groups =
        scope.appAdvisor === true
          ? []
          : projectWorkspaceItemGroups(
              this.options.shellState,
              scope.workspaceLocalId,
              state.groups,
            );
      const group = groups.find((value) => value.id === groupId);
      if (!group) throw new Error('The sidebar group could not be created.');
      return group;
    },
    'sidebar.itemGroups.update': async (args) => {
      await mutateCloudItemGroups(
        args.scope,
        {
          type: 'update',
          groupId: args.groupId,
          name: args.name,
          color: args.color,
          collapsed: args.collapsed,
          labelHidden: args.labelHidden,
          keepWhenEmpty: args.keepWhenEmpty,
        },
        () => !this.disposed,
        this.groupsChanged,
      );
    },
    'sidebar.itemGroups.ungroup': async (args) => {
      await mutateCloudItemGroups(
        args.scope,
        { type: 'ungroup', groupId: args.groupId },
        () => !this.disposed,
        this.groupsChanged,
      );
    },
    'sidebar.itemGroups.moveItem': async (args) => {
      if (args.before !== undefined || args.after !== undefined)
        throw new Error('Cloud tasks use recent activity ordering.');
      await mutateCloudItemGroups(
        args.scope,
        {
          type: 'moveItem',
          groupId: args.groupId,
          itemId: this.groupMemberId(args.itemId),
        },
        () => !this.disposed,
        this.groupsChanged,
      );
    },
    'sidebar.itemGroups.moveGroup': () =>
      Promise.reject(
        new Error('Sidebar item grouping is unavailable on this host.'),
      ),

    'terminal.spawn': (args) => {
      const runtime = this.options.terminal;
      if (!runtime) return reject('terminal.spawn')();
      const chatId = this.preferredChatIdFor(args.worktreeId);
      return chatId === undefined
        ? Promise.reject(new Error(CHATLESS_WORKTREE_MESSAGE))
        : runtime.spawn({ ...args, chatId });
    },
    'terminal.attach': (args) =>
      this.options.terminal
        ? this.options.terminal.attach(args)
        : reject('terminal.attach')(),
    'terminal.write': (args) =>
      this.options.terminal
        ? this.options.terminal.write(args)
        : reject('terminal.write')(),
    'terminal.resize': (args) =>
      this.options.terminal
        ? this.options.terminal.resize(args)
        : reject('terminal.resize')(),
    'terminal.kill': (args) =>
      this.options.terminal &&
      (!args.scope || this.ownsTerminalScope(args.scope))
        ? this.options.terminal.kill(args)
        : reject('terminal.kill')(),
    'terminal.restore': (args) => {
      const runtime = this.options.terminal;
      if (!runtime) return reject('terminal.restore')();
      const worktreeId = runtime.terminalWorktreeId(args.terminalId);
      if (!worktreeId)
        return Promise.reject(
          new Error('Terminal session is no longer available'),
        );
      const fallbackChatId = this.preferredChatIdFor(worktreeId);
      if (fallbackChatId === undefined)
        return Promise.reject(new Error(CHATLESS_WORKTREE_MESSAGE));
      return runtime.restore({
        ...args,
        fallbackChatId,
        worktreeChatIds: this.worktreeChatIds(worktreeId),
      });
    },
    'terminal.worktreeState.save': (args) =>
      this.options.terminal
        ? this.options.terminal.saveWorktreeState(args)
        : reject('terminal.worktreeState.save')(),
    'orgProjects.setPreference': reject('orgProjects.setPreference'),
    'orgProjects.setupStart': reject('orgProjects.setupStart'),
    'orgProjects.setupCancel': reject('orgProjects.setupCancel'),
    'workspaceContext.set': reject('workspaceContext.set'),
    'personalOrganization.upgrade': (args) =>
      upgradePersonalOrganizationViaSession(args),
    'organization.invite': (args) =>
      sendOrganizationInviteViaSession(args.organizationId, args.invite),
    'personalOrganization.convertProjects': reject(
      'personalOrganization.convertProjects',
    ),
    'session.end': () => Promise.resolve(undefined),
    'chat.persistTabSettings': () => Promise.resolve(undefined),
    'chat.queue.cancel': (args) =>
      this.options.queueCancel?.(args) ?? reject('chat.queue.cancel')(),
    'chat.queue.edit': (args) =>
      this.options.queueEdit?.(args) ?? reject('chat.queue.edit')(),
    'chat.queue.force': (args) =>
      this.options.queueForce?.(args) ?? reject('chat.queue.force')(),
    'chat.queue.move': (args) =>
      this.options.queueMove?.(args) ?? reject('chat.queue.move')(),
    'chat.queue.steer': (args) =>
      this.options.queueSteer?.(args) ?? reject('chat.queue.steer')(),
    'chat.inputDelivery': (args) =>
      this.options.inputDelivery?.(args) ?? reject('chat.inputDelivery')(),
    // A paired computer's plan review and failed-turn retry (CAN-7435);
    // cloud chats leave `planProposalReview` and `chatFailureRetry` unset.
    'chat.resolvePlanExit': reject('chat.resolvePlanExit'),
    'chat.retryFailedTurn': reject('chat.retryFailedTurn'),
    'chat.queue.set_edit_lock': (args) =>
      this.options.queueSetEditLock?.(args) ??
      reject('chat.queue.set_edit_lock')(),
    'file.create': async (args): Promise<RemoteControlFileMutationResult> => {
      const { rootId, chatId } = this.sandboxMutationTarget(
        args.fileRootLocalId,
        args.relativePath,
      );
      return this.sandboxFileOp(rootId, chatId, 'create', {
        op: 'create',
        path: args.relativePath,
      });
    },
    'file.mkdir': async (args): Promise<RemoteControlFileMutationResult> => {
      const { rootId, chatId } = this.sandboxMutationTarget(
        args.fileRootLocalId,
        args.relativePath,
      );
      return this.sandboxFileOp(rootId, chatId, 'mkdir', {
        op: 'mkdir',
        path: args.relativePath,
        recursive: true,
      });
    },
    'file.rename': async (args): Promise<RemoteControlFileMutationResult> => {
      const { rootId, chatId } = this.sandboxMutationTarget(
        args.fileRootLocalId,
        args.relativePath,
        args.toRelativePath,
      );
      return this.sandboxFileOp(rootId, chatId, 'rename', {
        op: 'rename',
        fromPath: args.relativePath,
        toPath: args.toRelativePath,
      });
    },
    'file.delete': async (args): Promise<RemoteControlFileMutationResult> => {
      const { rootId, chatId } = this.sandboxMutationTarget(
        args.fileRootLocalId,
        args.relativePath,
      );
      return this.sandboxFileOp(rootId, chatId, 'delete', {
        op: 'delete',
        path: args.relativePath,
        recursive: args.recursive === true,
      });
    },
    'file.save': async (args) => {
      const rootId = args.fileRootLocalId ?? '';
      if (!isCloudSandboxFileRootId(rootId)) {
        throw new Error('cloud: only workspace files can be saved');
      }
      const chatId = this.pinnedChatId(rootId);
      const workspacePath = cloudSandboxWorkspacePath(
        rootId,
        args.relativePath,
      );
      if (parseDeliverableLocator(workspacePath) !== null) {
        throw new Error('cloud: saved deliverables are read-only');
      }
      if (workspacePath.startsWith('deliverables/.by-id/')) {
        throw new Error('cloud: invalid deliverable locator');
      }
      const expectedVersion =
        args.expectedVersion === undefined
          ? undefined
          : parseCloudFileVersion(args.expectedVersion);
      if (expectedVersion === null) {
        throw new Error('cloud: invalid file version');
      }
      const body = {
        path: cloudSandboxWorkspacePath(rootId, args.relativePath),
        content: utf8ToBase64(args.content),
        encoding: 'base64' as const,
        ...(expectedVersion === undefined
          ? {}
          : { expectedSize: expectedVersion.size }),
        ...(expectedVersion === undefined &&
        args.expectedModifiedAtMs === undefined
          ? {}
          : {
              expectedMtimeMs:
                expectedVersion?.mtimeMs ?? args.expectedModifiedAtMs,
            }),
      };
      const webCore = this.fileWebCore(rootId);
      let result: CloudSessionFileWriteResult;
      try {
        result =
          webCore === null
            ? await cloudFileFetch<CloudSessionFileWriteResult>(
                `/cloud/chats/${encodeURIComponent(chatId)}/files/content`,
                {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(body),
                },
              )
            : await saveCloudFileOverWebCore(
                webCore,
                chatId,
                args.relativePath,
                args.content,
                args.expectedVersion,
                classifyCloudFileRootId(rootId)?.fileRoot?.fileRootId,
              );
      } catch (error) {
        // Only a conditional write's 409 / FILE_CONFLICT is a stale-version
        // refusal; the same code on a create-only write is a collision, and
        // other 409 codes (sandbox lifecycle) are unrelated failures. A web
        // core save is always conditional.
        if (
          (webCore !== null || 'expectedMtimeMs' in body) &&
          error instanceof CloudFileRequestError &&
          error.status === 409 &&
          error.code === 'FILE_CONFLICT'
        ) {
          throw new FileSaveConflictError(error.message);
        }
        throw error;
      }
      this.invalidateSandboxIndexes(args.worktreeId);
      this.refreshWorktreeGit(args.worktreeId, chatId);
      // A route answers the workspace path; the preview is the root's.
      const path =
        webCore === null
          ? (cloudSandboxRootRelativePath(rootId, result.path) ?? result.path)
          : result.path;
      return {
        workspaceLocalId: args.projectId,
        worktreeLocalId: args.worktreeId,
        fileRootLocalId: rootId,
        path,
        content: args.content,
        language: languageForFilename(path),
        size: result.size,
        version: cloudFileVersion(result.size, result.mtimeMs),
        truncated: false,
        modifiedAt: new Date(result.mtimeMs).toISOString(),
      };
    },
    'activity.setSectionOrder': reject('activity.setSectionOrder'),
    'activity.stopBackgroundTask': (
      args: CommandMap['activity.stopBackgroundTask']['args'],
    ): Promise<BackgroundTaskStopOutcome> =>
      requestCloudAgentTaskStop(
        args.chatId,
        args.taskId,
        this.options.webCore?.(),
      ),
    // Cloud deletion keeps no desktop lifecycle journal (CAN-5335).
    'lifecycleJournal.inspect': reject('lifecycleJournal.inspect'),
    'lifecycleJournal.quarantine': reject('lifecycleJournal.quarantine'),
    // Cloud worktrees have no desktop discard (CAN-5336).
    'worktree.recovery.list': reject('worktree.recovery.list'),
    'worktree.recovery.resolve': reject('worktree.recovery.resolve'),
    'worktree.recovery.finish': reject('worktree.recovery.finish'),
    'worktree.recovery.setAside': reject('worktree.recovery.setAside'),
    'worktree.discard.describe': reject('worktree.discard.describe'),
    'worktree.discard': reject('worktree.discard'),
    // Cloud deletion has no desktop deletion discard (CAN-5337).
    'workspace.delete.discard.describe': reject(
      'workspace.delete.discard.describe',
    ),
    'workspace.create': reject('workspace.create'),
    'workspace.update': reject('workspace.update'),
    // Deletion retention is a desktop project setting (CAN-7438).
    'workspace.setArchiveRetention': reject('workspace.setArchiveRetention'),
    // Archive, not delete: cloud workspaces are soft-archived server-side (the
    // Core sandbox's sessions and transcripts are paid-for history). Still
    // rejects when no host delegate was supplied — see `archiveWorkspace`.
    'workspace.delete': async (
      args: CommandMap['workspace.delete']['args'],
    ): Promise<void> => {
      const archive = this.options.archiveWorkspace;
      if (!archive) {
        throw new Error('cloud: workspace.delete is not supported');
      }
      if (args.mode === 'delete' && !this.options.trashEnabled)
        throw new Error('cloud: delete is not supported');
      await archive(args.workspaceId, args.mode ?? 'archive');
    },
    'workspace.reorder': async (
      args: CommandMap['workspace.reorder']['args'],
    ): Promise<void> => {
      const reorder = this.options.reorderWorkspaces;
      if (!reorder) {
        throw new Error('cloud: workspace.reorder is not supported');
      }
      await reorder(args.activeWorkspaceId, args.overWorkspaceId);
    },
    'worktree.create': async (
      args: CommandMap['worktree.create']['args'],
    ): Promise<WorktreeCreateResult> => {
      const create = this.options.createWorktree;
      if (!create) throw new Error('cloud: worktree.create is not supported');
      if (args.baseBranch !== undefined)
        throw new Error('cloud: branch bases are not supported');
      if (args.baseWorktreeId !== undefined || args.forkOpenTabs === true)
        throw new Error(
          'cloud: branching from an existing worktree is not supported',
        );
      return create(args);
    },
    'worktree.update': async (
      args: CommandMap['worktree.update']['args'],
    ): Promise<void> => {
      const update = this.options.updateWorktree;
      if (!update) throw new Error('cloud: worktree.update is not supported');
      // Only a repository worktree tracks a base branch; anywhere else the
      // edit would be dropped, so it is refused instead.
      if (
        args.trackedBaseBranch !== undefined &&
        !isCloudRepositoryWorktree(this.options.shellState, args.worktreeId)
      )
        throw new Error('cloud: base branch editing is not supported here');
      await update(args);
    },
    'worktree.archive': async (
      args: CommandMap['worktree.archive']['args'],
    ): Promise<void> => {
      const archive = this.options.archiveWorktree;
      // The archive delegate retires a Cowork task, or archives a repository
      // worktree through its own lifecycle (REG-3022 C7).
      if (!archive) {
        throw new Error('cloud: worktree.archive is not supported');
      }
      if (args.mode === 'delete' && !this.options.trashEnabled)
        throw new Error('cloud: delete is not supported');
      await archive(args.worktreeId, args.mode ?? 'archive');
    },
    'worktree.reorder': reject('worktree.reorder'),
    'workspace.claudeMd.save': reject('workspace.claudeMd.save'),
    'workspace.scripts.save': reject('workspace.scripts.save'),
    'appAdvisor.settings.save': reject('appAdvisor.settings.save'),
    'chat.attachments.upload': (args) =>
      uploadCloudAttachment({
        chatId: args.chatId,
        file: new File([new Uint8Array(args.bytes)], args.fileName, {
          type: args.mediaType,
        }),
        ...(args.signal === undefined ? {} : { signal: args.signal }),
        webCore: this.options.webCore?.() ?? null,
      }),
    'chat.attachments.delete': (args) =>
      deleteCloudAttachment({
        chatId: args.chatId,
        attachmentId: args.attachmentId,
        webCore: this.options.webCore?.() ?? null,
      }),
    // Cloud secret requests go through `core.chat.secretRequest.submit`.
    'chat.secretRequest.settle': reject('chat.secretRequest.settle'),
    'onboardingTips.update': reject('onboardingTips.update'),
    'claudeMods.update': reject('claudeMods.update'),
    'claudeMods.surfaceCommand': reject('claudeMods.surfaceCommand'),
    'suggestions.update': reject('suggestions.update'),
    'script.run': async (args) => {
      const shell = this.options.shellState;
      const descriptor = shell.scriptDescriptors.find(
        (script) =>
          script.workspaceLocalId === (args.projectId ?? args.workspaceId) &&
          script.worktreeLocalId === args.worktreeId &&
          script.scriptName === 'setup' &&
          script.target === args.target &&
          script.repoId === args.repoId,
      );
      if (
        !['project', 'workspace-repo'].includes(args.target) ||
        args.scriptName !== 'setup' ||
        args.worktreeId === undefined ||
        !isCloudRepositoryWorktree(shell, args.worktreeId) ||
        descriptor === undefined ||
        descriptor.runDisabled === true
      )
        throw new Error('cloud: only frozen worktree setup can run');
      if (this.options.retryWorktreeSetup === undefined)
        throw new Error('cloud: script.run is not supported');
      await this.options.retryWorktreeSetup(args.worktreeId, descriptor.repoId);
    },
    'script.cancel': async (args) => {
      const shell = this.options.shellState;
      const run = shell.scriptRuns.find(
        (item) =>
          item.workspaceLocalId === args.projectId &&
          item.worktreeLocalId === args.worktreeId &&
          item.scriptKey === args.scriptKey,
      );
      const descriptor = shell.scriptDescriptors.find(
        (item) =>
          item.workspaceLocalId === args.projectId &&
          item.worktreeLocalId === args.worktreeId &&
          item.scriptKey === args.scriptKey &&
          item.scriptName === 'setup',
      );
      if (
        descriptor === undefined ||
        !isCloudRepositoryWorktree(shell, args.worktreeId) ||
        run?.status !== 'running' ||
        run.cancelable !== true
      )
        throw new Error('cloud: setup cannot be stopped');
      if (this.options.cancelWorktreeSetup === undefined)
        throw new Error('cloud: script.cancel is not supported');
      await this.options.cancelWorktreeSetup(
        args.worktreeId,
        descriptor.repoId,
      );
    },
    'hook.run': reject('hook.run'),
    'hook.cancel': reject('hook.cancel'),
    'pipeline.run': reject('pipeline.run'),
    'pipeline.cancel': reject('pipeline.cancel'),
    // The shared action row (REG-3025): the port maps each action to its
    // route and refuses the ones cloud does not implement.
    'pr.action': async (args) => {
      const target = this.pullRequestTarget('pr.action', args.worktreeLocalId);
      try {
        await target.port.action(target.chatId, args.worktreeLocalId, args);
      } finally {
        // A failed or cancelled chain can still have committed an earlier step.
        this.refreshWorktreeGit(args.worktreeLocalId);
      }
    },
    // Pull requests of a repository worktree (REG-3025): the server routes
    // are per chat, so a chat-less worktree has none to address. Cloud
    // writes the title and body itself (the shared content policy), so the
    // payload's own `title` / `body` are not sent.
    'pr.create': async (args) => {
      const target = this.pullRequestTarget('pr.create', args.worktreeLocalId);
      const base = this.options.shellState.worktrees.find(
        (row) => row.localId === args.worktreeLocalId,
      )?.trackedBaseBranch;
      if (base === undefined || base === '')
        throw new Error('cloud: the worktree has no base branch');
      await target.port.create(target.chatId, args.worktreeLocalId, {
        expectedBaseBranch: base,
      });
    },
    'pr.refresh': async (args) => {
      const target = this.pullRequestTarget('pr.refresh', args.worktreeLocalId);
      await target.port.refresh(target.chatId, args.worktreeLocalId);
    },
    'plan.update': reject('plan.update'),
    // Cloud chats have no GitHub CLI; the star prompt opens the URL instead.
    'sourceRepository.star': reject('sourceRepository.star'),
    // Turn feedback (CAN-1521) has no cloud storage: ratings live only behind
    // `/api/v1/feedback/turns`, and this client has no transport wired to it.
    // (Those endpoints do accept a Better Auth session principal since
    // CAN-1957, so the old "a browser session holds no API key" reason no
    // longer applies — the work simply has not been done.) Same posture as the
    // web relay — WEB_CAPABILITIES omits `turnFeedback`, which is
    // default-deny, so the shared UI renders no control and never dispatches.
    'turnFeedback.rate': reject('turnFeedback.rate'),
    'turnFeedback.detail': reject('turnFeedback.detail'),
    'turnFeedback.clear': reject('turnFeedback.clear'),
    'account.installUpdateEmails.set': (args) =>
      saveInstallUpdateEmailPreference({ enabled: args.enabled }),
    'account.artifactShareEmails.set': (args) =>
      saveArtifactShareEmailPreference({ enabled: args.enabled }),
  };

  private readonly subscribeHandlers: SubscribeHandlers = {
    'delegation.lifetimeChanged': () => (): void => {},
    // Cloud chats load no Claude Mods, so they have no Mod surface.
    'claudeMods.surface': () => (): void => {},
    'appAdvisor.changed': () => (): void => {},
    'worktree.activityChanged': () => (): void => {},
    'chat.transientRetry': () => (): void => {},
    'chat.gatewayTurnFailed': () => (): void => {},
    // A cloud chat has no Add project clones (CAN-7433).
    'cloneJobs.changed': () => (): void => {},
    // Nor installed items of its own (CAN-7442).
    'installedItems.changed': () => (): void => {},
    'terminal.output': (handler, filter) =>
      this.options.terminal?.subscribe('terminal.output', handler, filter) ??
      (() => {}),
    'terminal.exit': (handler, filter) =>
      this.options.terminal?.subscribe('terminal.exit', handler, filter) ??
      (() => {}),
    'terminal.running-changed': (handler, filter) =>
      this.options.terminal?.subscribe(
        'terminal.running-changed',
        handler,
        filter,
      ) ?? (() => {}),
    'workspace-context.changed': () => (): void => {},
    'org-projects.changed': () => (): void => {},
    'org-projects.setup-progress': () => (): void => {},
    'scriptActions.changed': () => (): void => {},
    'connection.status': (handler) => {
      // Emit asynchronously so subscribers finish wiring before the first
      // event lands (mirrors the portal multiplexer's microtask emit).
      queueMicrotask(() => {
        handler({ status: 'active', occurredAt: new Date().toISOString() });
      });
      return (): void => {};
    },
    // Inert — the cloud snapshot only changes when the page itself refetches
    // chats and rebuilds the client.
    'session.snapshot-stale': () => (): void => {},
    'onboardingTips.changed': () => (): void => {},
    'chat.message': (handler) => {
      this.chatHandlers.add(handler);
      return (): void => {
        this.chatHandlers.delete(handler);
      };
    },
  };

  activateChat(chatId: string): void {
    this.options.onChatActivated?.(chatId);
  }

  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
    options?: CloudQueryOptions,
  ): Promise<QueryMap[K]['result']> {
    return this.queryHandlers[name](args, options);
  }

  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']> {
    return this.commandHandlers[name](args);
  }

  subscribe<K extends DomainEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe {
    return this.subscribeHandlers[name](handler, filter);
  }

  /**
   * Core chat ids of every chat rendered on a worktree (owner + tabs). The
   * snapshot holds `cloud:`-namespaced ids; anything addressing Core needs
   * the external ids back.
   */
  private worktreeChatIds(worktreeLocalId: string): readonly string[] {
    const ids = this.options.shellState.chatSummaries
      .filter((summary) => summary.worktreeLocalId === worktreeLocalId)
      .map((summary) => cloudExternalIdOf(summary.chatId))
      // Newest-first within the worktree; file.roots prefers answered chats.
      .reverse();
    if (ids.length > 0) return ids;
    // A Cowork row is its task chat, so its own id addresses it before the
    // summary lands, and so does a row the projection does not carry. A
    // repository row (REG-3022) is a `CloudWorktree`, whose id names no chat:
    // with every tab closed it has none. Told apart by the project's type,
    // never by the row's branch (R34).
    return isCloudRepositoryWorktree(this.options.shellState, worktreeLocalId)
      ? []
      : [cloudExternalIdOf(worktreeLocalId)];
  }

  /**
   * The chat a sidebar group lists for a row: the server keys membership by
   * chat, a repository worktree's root chat (R33), not by worktree.
   */
  private groupMemberId(itemId: string): string {
    const chatId = cloudWorktreeOwnerChatId(this.options.shellState, itemId);
    if (chatId === undefined) throw new Error(CHATLESS_WORKTREE_MESSAGE);
    return chatId;
  }

  /**
   * A `deliverables/.by-id/…` locator names a durable deliverable, not a
   * sandbox path: the fallback listing hands it out while the sandbox is not
   * awake (REG-2924). Served from the deliverables API so it reads without a
   * wake, and refused for chats outside the worktree so a crafted locator
   * cannot read another task's files.
   */
  private async readDeliverable(
    args: QueryMap['file.read']['args'],
    locator: DeliverableLocator,
  ): Promise<QueryMap['file.read']['result']> {
    if (!this.worktreeChatIds(args.worktreeId).includes(locator.chatId)) {
      throw new Error('cloud: deliverable locator is outside this worktree');
    }
    const webCore = this.options.webCore?.() ?? null;
    const file = (
      await fetchChatDeliverableFiles(locator.chatId, { webCore })
    ).find(
      (entry) =>
        entry.deliverableId === locator.deliverableId &&
        entry.filename === locator.filename,
    );
    if (file === undefined) throw new Error('cloud: deliverable not found');
    return {
      workspaceLocalId: args.projectId,
      worktreeLocalId: args.worktreeId,
      fileRootLocalId: args.fileRootLocalId ?? '',
      path: args.relativePath,
      content: await readDeliverablePreview(file, webCore),
      language: languageForFilename(file.filename),
      size: file.sizeBytes,
      version: `deliverable:${file.deliverableId}`,
      truncated: false,
    };
  }

  private bindSandboxRoot(
    rootId: string,
    worktreeId: string,
    workspaceLocalId: string,
    chatId: string | undefined,
  ): void {
    const state = this.options.shellState;
    const repository = isCloudRepositoryWorktree(state, worktreeId);
    if (
      repository &&
      !state.worktrees.some(
        (row) =>
          row.localId === worktreeId &&
          row.workspaceLocalId === workspaceLocalId,
      )
    )
      throw new Error('cloud: file root project mismatch');
    this.fileRootBindings.set(rootId, {
      ...(chatId === undefined ? {} : { chatId }),
      workspaceLocalId,
      ...(repository ? { repositoryWorktreeLocalId: worktreeId } : {}),
    });
  }

  private isSharedProject(workspaceLocalId: string): boolean {
    return this.options.shellState.workspaces.some(
      (workspace) =>
        workspace.localId === workspaceLocalId && workspace.sharedFrom === true,
    );
  }

  private pinnedChatId(rootId: string): string {
    const binding = this.fileRootBindings.get(rootId);
    if (binding === undefined) {
      // A chat-less root: not-ready, so the explorer serves saved copies.
      const parsed = classifyCloudFileRootId(rootId);
      if (parsed?.kind === 'sandbox' && parsed.chatId === null)
        throw chatlessSandboxError();
      throw new Error('cloud: file roots must be listed before file access');
    }
    const worktreeId = binding.repositoryWorktreeLocalId;
    if (worktreeId !== undefined) {
      const state = this.options.shellState;
      if (
        !isCloudRepositoryWorktree(state, worktreeId) ||
        !state.worktrees.some(
          (row) =>
            row.localId === worktreeId &&
            row.workspaceLocalId === binding.workspaceLocalId,
        )
      )
        throw new Error('cloud: file root worktree is no longer available');
      const liveChatIds = state.chatSummaries
        .filter(
          (summary) =>
            summary.worktreeLocalId === worktreeId &&
            summary.workspaceLocalId === binding.workspaceLocalId,
        )
        .map((summary) => cloudExternalIdOf(summary.chatId));
      const chatId =
        binding.chatId !== undefined && liveChatIds.includes(binding.chatId)
          ? binding.chatId
          : this.preferredChatIdFor(worktreeId);
      if (chatId !== binding.chatId) {
        this.invalidateSandboxIndexes(worktreeId);
        this.fileRootBindings.set(rootId, { ...binding, chatId });
      }
      if (chatId === undefined || !liveChatIds.includes(chatId))
        throw chatlessSandboxError();
      return chatId;
    }
    if (binding.chatId === undefined) throw chatlessSandboxError();
    return binding.chatId;
  }

  resetStream(
    chatId: string,
    options?: { readonly keepTurnTiming?: boolean },
  ): void {
    this.invalidateSandboxIndexes(this.targetFor(chatId).worktreeLocalId);
    this.openTurns.delete(chatId);
    if (options?.keepTurnTiming !== true) clearCloudTurnTiming(chatId);
  }

  settleTerminalStream(
    chatId: string,
    status: 'complete' | 'failed',
    turnId?: string,
  ): void {
    this.invalidateSandboxIndexes(this.targetFor(chatId).worktreeLocalId);
    this.refreshChatFiles(chatId);
    recordCloudTurnPhase(chatId, 'terminal');
    this.settleTurn(chatId, status);
    this.options.onStreamSettled?.(chatId, status);
    if (turnId === undefined) {
      this.options.onTurnTerminal?.(chatId, status);
    } else {
      this.options.onTurnTerminal?.(chatId, status, turnId);
    }
  }

  /**
   * Where a chat's frames belong on the shell. Tab chats live on another
   * chat's worktree, so route with the summary's real workspace/worktree ids
   * or the store slices them onto a surface nothing renders.
   */
  private targetFor(chatId: string): CloudStreamTarget {
    const summary = this.options.shellState.chatSummaries.find(
      (candidate) => candidate.chatId === chatId,
    );
    return {
      workspaceLocalId: summary?.workspaceLocalId ?? chatId,
      worktreeLocalId: summary?.worktreeLocalId ?? chatId,
      chatId,
    };
  }

  startTurn(
    chatId: string,
    userMessageId: string,
    options: CloudStartTurnOptions = {},
  ): void {
    ensureCloudTurnTiming(chatId, 'send');
    const routingKey = options.canonicalUserMessageId ?? userMessageId;
    const autoRouting =
      options.autoRouting ?? this.pendingAutoRouting.get(routingKey);
    this.pendingAutoRouting.delete(routingKey);
    const openTurn = this.openTurns.get(chatId);
    const turn: OpenTurn =
      openTurn?.userMessageId === userMessageId
        ? {
            ...openTurn,
            ...(options.canonicalUserMessageId === undefined
              ? {}
              : { canonicalUserMessageId: options.canonicalUserMessageId }),
            ...(autoRouting === undefined ? {} : { autoRouting }),
            ...(options.hostOwnsTimer === undefined
              ? {}
              : { hostOwnsTimer: options.hostOwnsTimer }),
          }
        : {
            userMessageId,
            startedAtMs: options.startedAtMs ?? Date.now(),
            ...(options.canonicalUserMessageId === undefined
              ? {}
              : { canonicalUserMessageId: options.canonicalUserMessageId }),
            ...(autoRouting === undefined ? {} : { autoRouting }),
            ...(options.hostOwnsTimer === undefined
              ? {}
              : { hostOwnsTimer: options.hostOwnsTimer }),
          };
    this.openTurns.set(chatId, turn);
    if (turn.hostOwnsTimer !== true) {
      this.emitTurnTimer(chatId, turn, 'streaming', null);
    }
  }

  recordAutoRouting(
    chatId: string,
    canonicalUserMessageId: string,
    autoRouting: RemoteControlTurnTimerAutoRoutedModel,
  ): void {
    const turn = this.openTurns.get(chatId);
    if (
      turn !== undefined &&
      (turn.canonicalUserMessageId ?? turn.userMessageId) ===
        canonicalUserMessageId
    ) {
      const routed: OpenTurn = { ...turn, autoRouting };
      this.openTurns.set(chatId, routed);
      if (routed.hostOwnsTimer !== true) {
        this.emitTurnTimer(chatId, routed, 'streaming', null);
      }
      return;
    }
    // A very fast turn can settle before its receipt lands. Re-emit that
    // completed timer with the pick instead of stashing it for a turn that
    // will never open.
    const settled = this.settledTurns.get(chatId);
    if (
      settled !== undefined &&
      (settled.turn.canonicalUserMessageId ?? settled.turn.userMessageId) ===
        canonicalUserMessageId
    ) {
      const routed: OpenTurn = { ...settled.turn, autoRouting };
      this.settledTurns.set(chatId, { ...settled, turn: routed });
      if (routed.hostOwnsTimer !== true) {
        this.emitTurnTimer(
          chatId,
          routed,
          settled.status,
          settled.completedAtMs,
        );
      }
      return;
    }
    // A receipt for a turn that already settled is never consumed; keep the
    // map bounded to the few turns that can be in flight at once.
    if (this.pendingAutoRouting.size >= MAX_PENDING_AUTO_ROUTING) {
      const oldest = this.pendingAutoRouting.keys().next();
      if (oldest.done !== true) this.pendingAutoRouting.delete(oldest.value);
    }
    this.pendingAutoRouting.set(canonicalUserMessageId, autoRouting);
  }

  isTurnActive(chatId: string): boolean {
    return this.openTurns.has(chatId);
  }

  /** Close the chat's open turn timer, if the send path opened one. */
  private settleTurn(chatId: string, status: CloudTurnTerminalStatus): void {
    const turn = this.openTurns.get(chatId);
    if (!turn) return;
    this.openTurns.delete(chatId);
    const completedAtMs = Date.now();
    this.settledTurns.set(chatId, { turn, status, completedAtMs });
    if (turn.hostOwnsTimer !== true) {
      this.emitTurnTimer(chatId, turn, status, completedAtMs);
    }
  }

  private emitTurnTimer(
    chatId: string,
    turn: OpenTurn,
    status: RemoteControlChatMessage['status'],
    completedAtMs: number | null,
  ): void {
    const target = this.targetFor(chatId);
    this.emitChatMessage({
      scope: 'worktree',
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
      chatId,
      message: turnTimerMessage({
        chatId,
        turn,
        status,
        completedAtMs,
        nowMs: Date.now(),
      }),
    });
  }

  emitChatMessage(payload: RemoteControlChatEventPayload): void {
    const occurredAt = new Date().toISOString();
    for (const handler of this.chatHandlers) {
      handler({ ...payload, occurredAt });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sandboxIndexes.clear();
    this.selectedSandboxRoots.clear();
    this.repositoryRootLists.clear();
    // Open turns are NOT settled here: a synthetic "completed" for a turn
    // still running would tell the user it finished.
    this.openTurns.clear();
    this.pendingAutoRouting.clear();
    this.settledTurns.clear();
    this.chatHandlers.clear();
  }
}

const DELIVERABLE_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

async function readDeliverablePreview(
  file: CloudDeliverableFile,
  webCore: WebCoreConnection | null,
): Promise<string> {
  if (
    file.sizeBytes > DELIVERABLE_TEXT_PREVIEW_MAX_BYTES ||
    !isTextLikeMediaType(file.mediaType)
  ) {
    return 'Binary deliverable. Use Download to save this file.';
  }
  const response = await fetchBackendUrl(
    await cloudDeliverableContentPath(file.chatId, file.deliverableId, webCore),
    { cache: 'no-store' },
  );
  if (!response.ok) throw new Error('cloud: deliverable preview unavailable');
  return response.text();
}

function isTextLikeMediaType(mediaType: string): boolean {
  return (
    mediaType.startsWith('text/') ||
    mediaType === 'application/json' ||
    mediaType === 'application/xml' ||
    mediaType === 'application/yaml' ||
    mediaType === 'application/javascript' ||
    mediaType === 'image/svg+xml'
  );
}

const CLOUD_FILE_DIRECTORY_TIMEOUT_MS = 12_000;

interface CloudFileFetchOptions {
  readonly timeoutMs?: number;
}

function isCodedError(value: unknown): value is CloudSessionCodedError {
  if (typeof value !== 'object' || value === null || !('error' in value)) {
    return false;
  }
  const error = value.error;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

async function cloudFileFetch<T>(
  path: string,
  init?: RequestInit,
  options?: CloudFileFetchOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs;
  const controller = timeoutMs === undefined ? null : new AbortController();
  const callerSignal = init?.signal;
  const forwardAbort = (): void => controller?.abort(callerSignal?.reason);
  if (controller !== null && callerSignal?.aborted === true) forwardAbort();
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  let timeoutError: CloudFileRequestError | null = null;
  const timeout =
    controller === null || timeoutMs === undefined
      ? null
      : setTimeout(() => {
          timeoutError = new CloudFileRequestError(
            504,
            'CLOUD_FILE_REQUEST_TIMEOUT',
            undefined,
            `cloud file request timed out after ${timeoutMs}ms`,
          );
          controller.abort(timeoutError);
        }, timeoutMs);
  try {
    const response = await fetchBackendUrl(
      path,
      controller === null ? init : { ...init, signal: controller.signal },
    );
    if (response.ok) {
      const body: T = await response.json();
      return body;
    }
    const body: unknown = await response.json();
    if (isCodedError(body)) {
      throw new CloudFileRequestError(
        response.status,
        body.error.code,
        body.error.details,
        body.error.message,
      );
    }
    throw new CloudFileRequestError(response.status);
  } catch (error) {
    if (timeoutError !== null) throw timeoutError;
    throw error;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
    callerSignal?.removeEventListener('abort', forwardAbort);
  }
}

/** Encode arbitrarily large Unicode text without spreading a megabyte array. */
function utf8ToBase64(content: string): string {
  const bytes = new TextEncoder().encode(content);
  const pieces: string[] = [];
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    let piece = '';
    for (let index = offset; index < end; index += 1) {
      piece += String.fromCharCode(bytes[index] ?? 0);
    }
    pieces.push(piece);
  }
  return btoa(pieces.join(''));
}

export function createCloudCanopyClient(
  options: CloudCanopyClientOptions,
): CloudCanopyClient {
  return new CloudCanopyClientImpl(options);
}

/**
 * The repository worktrees whose published roots are the one REST root a
 * chat's listing falls back to (CAN-6093): listed before the connection came
 * online, so the host lists them again once it is. A chat-less root has no
 * web core roots to find.
 */
export function cloudFileRootsToRelist(
  roots: readonly RemoteControlFileRootEntity[],
  shellState: RemoteControlSessionShellState,
): { workspaceLocalId: string; worktreeLocalId: string }[] {
  return roots.flatMap(({ localId, workspaceLocalId, worktreeLocalId }) => {
    const parsed = classifyCloudFileRootId(localId);
    return workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      parsed?.kind === 'sandbox' &&
      parsed.chatId !== null &&
      parsed.fileRoot === undefined &&
      isCloudRepositoryWorktree(shellState, worktreeLocalId)
      ? [{ workspaceLocalId, worktreeLocalId }]
      : [];
  });
}

/**
 * List roots through the real client query so its root-to-chat pin is created,
 * then adapt the neutral projections into the shell entity shape.
 */
export async function listCloudFileRootsForShell(
  client: CloudCanopyClient,
  args: { readonly projectId: string; readonly worktreeId: string },
): Promise<RemoteControlFileRootEntity[]> {
  const roots = await client.query('file.roots', args);
  return roots.map((root) => ({ ...root, localId: root.fileRootLocalId }));
}
