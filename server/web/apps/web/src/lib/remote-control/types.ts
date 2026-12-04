export { REMOTE_CONTROL_CAPABILITY_WORKTREE_BASE_BRANCH } from '@canopy/protocol/remote-control/shell';
export type {
  RemoteControlBranchEntry,
  RemoteControlWorktreeBranchesListPayload,
  RemoteControlWorktreeBranchesListResult,
  RemoteControlWorktreeCreatePayload,
} from '@canopy/protocol/remote-control/shell';
import type { OnboardingTipsUpdate } from '@canopy/protocol/onboarding-tips';
import {
  REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
  type RemoteControlWorktreeCreateRefusalReason,
} from '@canopy/protocol/remote-control/shell';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { SuggestionsUpdate } from '@canopy/protocol/suggestions';
import type { SelectionRefOwner } from '@canopy/protocol/plugins';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  ScriptActionsListRequest,
  ScriptActionsContext,
  ScriptActionsReviewRequest,
  ScriptActionsShortcutRequest,
  ScriptActionsPinRequest,
  ScriptActionsReceiptRequest,
} from '@canopy/protocol/script-actions';
import type {
  RemoteControlChangedFilesGroup,
  RemoteControlChangedFilesGroupPage,
  RemoteControlChangedFilesNotice,
} from '@canopy/protocol/remote-control/shell';
export type {
  RemoteControlChangedFilesGroup,
  RemoteControlChangedFilesGroupPage,
  RemoteControlChangedFilesPageResult,
} from '@canopy/protocol/remote-control/shell';
/**
 * Shared protocol types for the Canopy Portal feature.
 *
 * These types describe the wire contract between local Canopy (Electron app)
 * and Canopy Server (web app). They live in `canopy-server` because the server
 * persists portal command/event rows; matching renderer/main-safe copies are
 * mirrored in `canopy/src/shared/types/portal.ts` for the local IPC and HTTP
 * client layers.
 *
 * Communication is outbound-only from local Canopy: local Canopy POSTs events
 * to Canopy Server and long-polls for queued commands. Canopy Server never
 * connects directly to the user's machine.
 *
 * Drift between this file and `canopy/src/shared/types/portal.ts` will
 * silently break the contract. The contract test under
 * `__tests__/command-service.test.ts` pins the closed enums and constants;
 * keep both files in lockstep when adding new families.
 */
import type {
  RemoteControlAppAdvisorChatEventPayload as ProtocolRemoteControlAppAdvisorChatEventPayload,
  RemoteControlBackgroundProcessEntity,
  RemoteControlAppAdvisorProjectAgentAccess as ProtocolRemoteControlAppAdvisorProjectAgentAccess,
  RemoteControlAppAdvisorProjectAgentAccessOwner as ProtocolRemoteControlAppAdvisorProjectAgentAccessOwner,
  RemoteControlAppAdvisorProjectAgentAccessOwnerOption as ProtocolRemoteControlAppAdvisorProjectAgentAccessOwnerOption,
  RemoteControlAppAdvisorSettingsSavePayload as ProtocolRemoteControlAppAdvisorSettingsSavePayload,
  RemoteControlAppAdvisorSetModelPayload as ProtocolRemoteControlAppAdvisorSetModelPayload,
  RemoteControlChatEventPayload as ProtocolRemoteControlChatEventPayload,
  RemoteControlChatMessageAttachment,
  RemoteControlPrActionPayload as ProtocolRemoteControlPrActionPayload,
  RemoteControlFileLinkResolvePayload as ProtocolRemoteControlFileLinkResolvePayload,
  RemoteControlFileLinkResolution as ProtocolRemoteControlFileLinkResolution,
  RemoteControlFileRoot as ProtocolRemoteControlFileRoot,
  RemoteControlChatUsageLimit,
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineMetadata,
  RemoteControlPipelineChatFollowUpPreparePayload,
  RemoteControlPipelineContentReadPayload,
  RemoteControlPipelineRunVariant,
  RemoteControlRowBackend,
  RemoteControlCommandPayloadMap as ProtocolRemoteControlCommandPayloadMap,
  RemoteControlConnectionStatus,
  RemoteControlWorktreeSetupFailure,
} from '@canopy/protocol/remote-control/shell';
import type { SidebarItemGroupCreationOptions } from '@canopy/protocol/sidebar';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';

export type {
  ProtocolRemoteControlAppAdvisorChatEventPayload as RemoteControlAppAdvisorChatEventPayload,
  ProtocolRemoteControlAppAdvisorProjectAgentAccess as RemoteControlAppAdvisorProjectAgentAccess,
  ProtocolRemoteControlAppAdvisorProjectAgentAccessOwner as RemoteControlAppAdvisorProjectAgentAccessOwner,
  ProtocolRemoteControlAppAdvisorProjectAgentAccessOwnerOption as RemoteControlAppAdvisorProjectAgentAccessOwnerOption,
  ProtocolRemoteControlChatEventPayload as RemoteControlChatEventPayload,
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineChatFollowUpPreparePayload,
  RemoteControlPipelineContentReadPayload,
  RemoteControlPipelineMetadata,
  RemoteControlPipelineRunVariant,
  RemoteControlWorktreeSetupFailure,
};

export type RemoteControlAppAdvisorSetModelPayload =
  ProtocolRemoteControlAppAdvisorSetModelPayload;

/**
 * Closed enumeration of all supported portal command types. Adapters MUST
 * reject anything not in this set. New families MUST be added here first
 * before any adapter or service can use them.
 */
export type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
export {
  REMOTE_CONTROL_COMMAND_TYPES,
  REMOTE_CONTROL_COMMAND_TYPES_SET,
} from '@canopy/protocol/remote-control/shell';

/**
 * Closed set of event kinds that local Canopy may post to the server. Events
 * either correlate to a queued command (`commandId` set) or represent a
 * spontaneous local change (heartbeat, state delta, etc.).
 */
export type RemoteControlEventType =
  | 'portal.state.snapshot'
  | 'portal.state.delta'
  | 'portal.command.completed'
  | 'portal.command.failed'
  | 'portal.chat.event'
  | 'portal.app_advisor.event'
  | 'portal.terminal.output'
  | 'portal.script.event'
  | 'portal.hook.event'
  | 'portal.plan.event'
  | 'portal.pipeline.event'
  | 'portal.diff.snapshot'
  | 'portal.file.snapshot'
  | 'portal.claude_mods.surface';

/**
 * Frozen runtime list of every supported `RemoteControlEventType`. Mirrors
 * `REMOTE_CONTROL_COMMAND_TYPES` so cross-repo contract tests can compare the two
 * repos' enums element-by-element.
 */
export const REMOTE_CONTROL_EVENT_TYPES = [
  'portal.state.snapshot',
  'portal.state.delta',
  'portal.command.completed',
  'portal.command.failed',
  'portal.chat.event',
  'portal.app_advisor.event',
  'portal.terminal.output',
  'portal.script.event',
  'portal.hook.event',
  'portal.plan.event',
  'portal.pipeline.event',
  'portal.diff.snapshot',
  'portal.file.snapshot',
  'portal.claude_mods.surface',
] as const satisfies readonly RemoteControlEventType[];

// ---------------------------------------------------------------------------
// Cached entities
// ---------------------------------------------------------------------------

/**
 * Closed set of cached-entity types projected by the server's state
 * cache. Local Canopy emits these inside `portal.state.snapshot` and
 * `portal.state.delta` envelopes; the browser portal hydrates its UI from
 * the cached rows.
 */
export type RemoteControlEntityType =
  | 'workspace'
  | 'worktree'
  | 'worktree_summary'
  | 'standalone_chat'
  | 'chat_project'
  | 'chat_summary'
  | 'chat_todo'
  | 'activity_summary'
  | 'terminal_session'
  | 'script_descriptor'
  | 'script_run'
  | 'hook_descriptor'
  | 'hook_run'
  | 'mcp_server'
  | 'watcher'
  | 'background_process'
  | 'plan'
  | 'pipeline'
  | 'pipeline_run'
  | 'changed_files'
  | 'diff_snapshot'
  | 'pr_status'
  | 'file_root'
  | 'file_tree'
  | 'file_preview'
  | 'app_advisor_item_groups'
  | 'app_advisor_chat'
  | 'provider_usage';

/**
 * Frozen runtime list of every supported `RemoteControlEntityType`. Mirrors
 * `REMOTE_CONTROL_COMMAND_TYPES` so cross-repo contract tests can verify entity-type
 * parity element-by-element.
 */
export const REMOTE_CONTROL_ENTITY_TYPES = [
  'workspace',
  'worktree',
  'worktree_summary',
  'standalone_chat',
  'chat_project',
  'chat_summary',
  'chat_todo',
  'activity_summary',
  'terminal_session',
  'script_descriptor',
  'script_run',
  'hook_descriptor',
  'hook_run',
  'mcp_server',
  'watcher',
  'background_process',
  'plan',
  'pipeline',
  'pipeline_run',
  'changed_files',
  'diff_snapshot',
  'pr_status',
  'file_root',
  'file_tree',
  'file_preview',
  'app_advisor_item_groups',
  'app_advisor_chat',
  'provider_usage',
] as const satisfies readonly RemoteControlEntityType[];

export const REMOTE_CONTROL_ENTITY_TYPES_SET: ReadonlySet<string> = new Set(
  REMOTE_CONTROL_ENTITY_TYPES,
);

/**
 * Wire envelope for a single cached entity. `parentLocalId` lets the cache
 * model parent/child relationships (e.g. a `worktree` rolling up to a
 * `workspace`) without coupling renderers to the local id namespace. For
 * worktree-child singleton cache entities (`changed_files`, `pr_status`,
 * `worktree_summary`, and `diff_snapshot`), it is
 * `${workspaceLocalId}:${worktreeLocalId}` while local ids intentionally stay
 * worktree-scoped.
 */
export interface RemoteControlEntityEnvelope<TPayload = unknown> {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
  payload: TPayload;
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

/**
 * Routing hints embedded in a command envelope. Every field is optional; the
 * caller fills in only those that disambiguate the target on the local side.
 *
 * IDs are local Canopy ids (workspace/worktree/etc. local primary keys), not
 * server ids. The local handler is responsible for resolving the
 * (workspace, worktree, ...) tuple to a concrete in-memory subject. File
 * paths are resolved relative to `fileRootLocalId` so the local main process
 * can bound the lookup to allowed roots.
 */
export interface RemoteControlTarget {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  standaloneChatLocalId?: string;
  terminalLocalId?: string;
  scriptLocalId?: string;
  hookLocalId?: string;
  planLocalId?: string;
  pipelineLocalId?: string;
  fileRootLocalId?: string;
  /** Resolved relative to `fileRootLocalId`. */
  filePath?: string;
  /**
   * Local id of an explicitly-selected chat thread. Set by `chat`-scoped
   * state requests when neither the worktree- nor standalone-chat-scoped
   * targets uniquely identify the chat (e.g. multiple chats per worktree).
   */
  chatLocalId?: string;
  /**
   * Optional secondary path used by `files`-scoped state requests to carry
   * both the directory listing path (`filePath`) and the file preview path
   * (`previewPath`) on a single request.
   */
  previewPath?: string;
  /**
   * Optional path used by `diff`-scoped state requests to identify the
   * changed file whose patch should be returned alongside the changed-files
   * summary.
   */
  diffPath?: string;
}

/**
 * Canonical key list for `RemoteControlTarget`. The closed enum lives both as a
 * TypeScript interface (compile-time safety) and a runtime array
 * (cross-repo contract tests). No legacy aliases (`workspaceId`,
 * `worktreeId`, `standaloneChatId`, ...) are permitted — adapters and
 * panels must not need to map between target shapes.
 */
export const REMOTE_CONTROL_TARGET_KEYS = [
  'workspaceLocalId',
  'worktreeLocalId',
  'standaloneChatLocalId',
  'terminalLocalId',
  'scriptLocalId',
  'hookLocalId',
  'planLocalId',
  'pipelineLocalId',
  'fileRootLocalId',
  'filePath',
  'chatLocalId',
  'previewPath',
  'diffPath',
] as const satisfies readonly (keyof RemoteControlTarget)[];

export type RemoteControlTargetKey =
  (typeof REMOTE_CONTROL_TARGET_KEYS)[number];

/**
 * Canonical client-side selection target. Use the same `*LocalId` field
 * names that the rest of the Portal already emits (mirrors
 * `RemoteControlSidebarTarget` in the browser shell). The discriminated union keeps
 * empty / workspace / worktree / standalone-chat selection cases distinct so
 * the panels and state-request hooks cannot accidentally mix them.
 *
 * The flat-record {@link RemoteControlTarget} is the routing-hint envelope used on
 * the wire by `RemoteControlCommandEnvelope.target` and
 * `RemoteControlStateRequestPayload.target`. {@link RemoteControlSelectionTarget} is the
 * UI-side companion: panels translate the discriminated union into a flat
 * `RemoteControlTarget` when issuing commands or scoped state requests.
 */
export type RemoteControlSelectionTarget =
  | { kind: 'empty' }
  | { kind: 'workspace'; workspaceLocalId: string }
  | {
      kind: 'worktree';
      workspaceLocalId: string;
      worktreeLocalId: string;
    }
  | { kind: 'standalone-chat'; standaloneChatLocalId: string };

/**
 * Wire shape of a single event posted by local Canopy.
 *
 * - `eventId` is generated by local Canopy and used by the server to
 *   deduplicate event inserts via the unique event id for the session
 *   constraint, so retries are safe.
 * - `commandId` MUST be set when the event correlates to a previously queued
 *   command (e.g. `portal.command.completed`). It MUST be unset for
 *   spontaneous events (e.g. `portal.state.delta`).
 */
export interface RemoteControlEventEnvelope<TPayload = unknown> {
  type: RemoteControlEventType;
  commandId?: string;
  eventId: string;
  /** Server-assigned row cursor on browser reads; absent on local event posts. */
  cursor?: number;
  clientEventId?: string;
  occurredAt: string;
  payload: TPayload;
}

// ---------------------------------------------------------------------------
// Command payload contracts (wire-only mirrors of the local IPC requests)
//
// The wire shapes are intentionally lax (`Record<string, unknown>` style) so
// the server-side adapters can hand the payload through to the local
// handlers without re-validating every individual IPC request shape — local
// Canopy already owns those validators. The server MUST reject the closed
// `RemoteControlCommandType` enum and the body-size cap (see command-service.ts);
// per-payload field validation is delegated to local Canopy.
// ---------------------------------------------------------------------------

/**
 * Scope of a `portal.state.request`. `overview` returns the top-level shell
 * (workspaces, worktrees, running activity); the remaining scopes return a
 * single subtree keyed by the matching `RemoteControlTarget` field, except
 * `worktree_actions`: a batched, untargeted scope containing scripts and
 * pipelines entities for every worktree across all workspaces (CAN-1602).
 */
export type RemoteControlStateScope =
  | 'overview'
  | 'workspace'
  | 'worktree'
  | 'standalone_chat'
  | 'chat'
  | 'terminal'
  | 'scripts'
  | 'hooks'
  | 'plans'
  | 'pipelines'
  | 'worktree_actions'
  | 'worktree_chat_summaries'
  | 'diff'
  | 'pr'
  | 'files'
  | 'app_advisor';

export interface RemoteControlStateRequestPayload {
  /** Negotiated foreground_worktree_chat: resolve one selected/active chat. */
  selectedChatOnly?: boolean;
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  /** Request the next page of one changed-files group. */
  changedFilesPage?: {
    group: RemoteControlChangedFilesGroup;
    cursor: string;
    limit?: number;
  };
  /** When true, force a refresh even if a cached snapshot is still warm. */
  refresh?: boolean;
}

export interface RemoteControlStateSnapshotPayload {
  /** This overview replaces all worktree chat summaries, including removals. */
  chatSummariesComplete?: true;
  /** Foreground chat head authoritatively replaces this worktree's tab list. */
  selectedChatOnly?: boolean;
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  entities: RemoteControlEntityEnvelope[];
  /**
   * Top-level array carrying canonical chat messages bundled into the
   * snapshot. When present, server ingestion replaces the chat-table slice
   * for the snapshot's scope/target tuple in the same transaction as the
   * entity replacement (see Phase T14 of the transport plan). When omitted,
   * server ingestion leaves cached `RemoteControlChatMessage` rows untouched —
   * snapshots that do not carry chat data (e.g. `overview`) MUST omit this
   * field rather than send an empty array.
   */
  chatMessages?: RemoteControlChatMessage[];
  /**
   * True when `chatMessages` is only a bounded tail of the desktop transcript.
   * Cache ingestion must not prune older rows when this is set.
   */
  chatMessagesTruncated?: boolean;
  generatedAt: string;
}

/**
 * Reference to a single entity that should be evicted from the cache by a
 * `portal.state.delta` event. `entityType` + `parentLocalId` + `localId` form
 * the cache key. A removal without `parentLocalId` evicts matching rows under
 * any parent.
 */
export interface RemoteControlEntityRemoval {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
}

/**
 * Wire shape of a `portal.state.delta` event.
 *
 * Unlike `portal.state.snapshot` (which is an authoritative scoped
 * replacement), a delta is a partial mutation:
 *
 * - `entities` upserts the matching cache rows (by `entityType` +
 *   `parentLocalId` + `localId`), preserving rows not mentioned.
 * - `removed` deletes the referenced row by the same key, or matching rows
 *   under any parent when `parentLocalId` is absent.
 *
 * When both `entities` and `removed` are absent or empty, the projection
 * layer treats the event as a no-op (debug-log only): it does NOT bump
 * `generatedAt` on cached rows and does NOT throw. This shape is
 * intentionally distinct from `RemoteControlStateSnapshotPayload` — the previous
 * alias of delta-to-snapshot left deletion semantics undefined and is no
 * longer permitted.
 */
export interface RemoteControlStateDeltaPayload {
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  entities?: RemoteControlEntityEnvelope[];
  removed?: RemoteControlEntityRemoval[];
  /**
   * Explicit terminal signal for deferred setup failures. This remains
   * present even when a multi-repo rollback removes the reserved worktree.
   */
  worktreeSetupFailure?: RemoteControlWorktreeSetupFailure;
  generatedAt: string;
}

// Chat

/**
 * Wire-side mirror of canopy's `FileReference` (transport plan §1.7). The
 * server does not import canopy renderer types, so the relevant fields are
 * mirrored here verbatim. `repoName` is optional so single-repo workspaces
 * can omit it.
 */
export interface RemoteControlChatFileReference {
  displayPath: string;
  absolutePath: string;
  repoName?: string;
  /**
   * Opaque host-defined mention kind (mirrors `FileReference.kind`). The
   * desktop uses `'prompt'` to mark a prompt pill that must be expanded into
   * the outgoing text at send time.
   */
  kind?: string;
  /** Start offset of the pill in the accompanying serialized text. */
  textStart?: number;
}

/**
 * Wire-side mirror of canopy's `ChatTabPluginSelections` (transport plan
 * §1.7). Server adapters forward the structure verbatim to local Canopy;
 * per-field validation lives on the local side.
 */
export interface RemoteControlChatTabPluginSelections {
  collectionIds: string[];
  /**
   * @deprecated Forwarded for read-side migration only. New portal payloads
   * must emit `collectionIds`; receivers merge any `bundleIds` into
   * `collectionIds` via canopy's `normalizePluginSelections` helper.
   */
  bundleIds?: string[];
  /** `owner` names an organization's item (CAN-6235); absent is the person's own. */
  skillRefs: {
    sourceId: string;
    skillName: string;
    owner?: SelectionRefOwner;
  }[];
  pluginRefs: {
    marketplaceId: string;
    pluginName: string;
    owner?: SelectionRefOwner;
  }[];
  mcpServerRefs?: {
    serverId: string;
    configId: string;
    owner?: SelectionRefOwner;
  }[];
  mcpHttpAuthPreferences?: unknown[];
}

/**
 * Wire-side mirror of canopy's `ThinkingLevel` (transport plan §1.7).
 */
export type RemoteControlChatThinkingLevel = ThinkingLevel;

/**
 * Wire-side mirror of canopy's `ChatModel` alias (transport plan §1.7).
 * Currently a free-form string keyed by the runtime model registry.
 */
export type RemoteControlChatModel = string;

/**
 * Wire-side mirror of canopy's `AgentProviderType` (transport plan §1.7).
 */
export type RemoteControlChatAgentProviderType = 'claude' | 'codex' | 'ollama';

export interface RemoteControlAgentModelConfig {
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
}

/**
 * Canonical payload for `portal.chat.send` (transport plan §1.7).
 *
 * Replaces the previous loose `[extra: string]: unknown` shape so the wire
 * contract is explicit: the server may either send to an existing chat (set
 * `chatId`) or let local Canopy mint a new chat thread (omit `chatId`).
 * `userMessageId` is similarly optional — local Canopy generates one when
 * the server does not pre-allocate it. All routing / provider hints from
 * the local IPC `ChatSendMessageRequest` are surfaced explicitly so server
 * adapters are not coupled to a renderer-only type.
 *
 * Per-field validation lives on local Canopy; the server validator only
 * enforces the closed `RemoteControlCommandType` enum and the body-size cap.
 */
export interface RemoteControlChatSendPayload {
  projectId: string;
  worktreeId: string;
  /** Optional chat thread id. Omit to let local Canopy create a new chat. */
  chatId?: string;
  /** Optional user-message id. Omit to let local Canopy mint one. */
  userMessageId?: string;
  text: string;
  fileReferences?: RemoteControlChatFileReference[];
  attachmentPaths?: string[];
  planMode?: boolean;
  modelConfig?: RemoteControlAgentModelConfig;
  /** @deprecated Use modelConfig.thinkingLevel. */
  thinkingLevel?: RemoteControlChatThinkingLevel;
  model?: RemoteControlChatModel;
  sdkSessionId?: string;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  providerType?: RemoteControlChatAgentProviderType;
  /** @deprecated Use modelConfig.fastMode. */
  codexFastModeEnabled?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  selectedRepoId?: string;
}

export interface RemoteControlChatCancelPayload {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface RemoteControlChatQueueEntryPayload extends RemoteControlChatCancelPayload {
  entryId: string;
}

export interface RemoteControlChatInputDeliveryPayload extends RemoteControlChatCancelPayload {
  rowId: string;
  rowRevision: number;
  action: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryAction;
  text?: string;
  /** The editor's session, to a host on protocol 31 or later (CAN-8815). */
  editToken?: string;
}

export interface RemoteControlChatQueueEditPayload extends RemoteControlChatQueueEntryPayload {
  text: string;
}

export interface RemoteControlChatQueueSetEditLockPayload extends RemoteControlChatQueueEntryPayload {
  locked: boolean;
  /** Browser-minted acquisition owner; see `@canopy/protocol/remote-control/shell`. */
  acquisitionId?: string;
  /** Release only the lock owned by this acquisition. */
  releaseAcquisitionId?: string;
}

/**
 * Routing fields shared by every persistent composer setter command
 * (`portal.chat.set_*`, CAN-1217). Mutates a worktree chat tab's composer state
 * on the desktop WITHOUT sending a message.
 */
export interface RemoteControlChatSetterTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** Payload for `portal.chat.set_model`. */
export type RemoteControlChatSetModelPayload = RemoteControlChatSetterTarget &
  (
    | {
        selectionMode?: 'manual';
        model: string;
        executionHarness?: AgentExecutionHarness;
      }
    | { selectionMode: 'auto'; model?: never }
  );

/** Payload for `portal.chat.set_thinking_level`. */
export interface RemoteControlChatSetThinkingLevelPayload extends RemoteControlChatSetterTarget {
  thinkingLevel: RemoteControlChatThinkingLevel;
}

/** Payload for `portal.chat.set_plan_mode`. */
export interface RemoteControlChatSetPlanModePayload extends RemoteControlChatSetterTarget {
  planMode: boolean;
}

/** Payload for `portal.chat.set_fast_mode`. */
export interface RemoteControlChatSetFastModePayload extends RemoteControlChatSetterTarget {
  fastMode: boolean;
}

/**
 * Payload for `portal.chat.create_tab` (CAN-1233). Creates a new empty worktree
 * chat tab on the desktop with the browser-minted `chatId`, matching the
 * desktop `+` button (which appends an empty tab immediately).
 */
export interface RemoteControlChatCreateTabPayload extends RemoteControlChatSetterTarget {
  /** Chat that should display a recovery notice if creation is credit-refused. */
  creditRecoveryChatId?: string;
  /** Initial New Task model; older desktops ignore it. */
  model?: RemoteControlChatModel;
  /** Provider for `model`; ignored without a model. */
  providerType?: RemoteControlChatAgentProviderType;
  /** Initial New Task plugin selections. */
  pluginSelections?: RemoteControlChatTabPluginSelections;
}

/**
 * Payload for `portal.chat.close_tab`. Closes an existing worktree chat tab on
 * the desktop (archives one with messages, discards an empty one, replaces the
 * last tab with a fresh empty one). The desktop persist emits a `chat_summary`
 * removal delta so connected portal clients evict the closed tab.
 */
export type RemoteControlChatCloseTabPayload = RemoteControlChatSetterTarget;

/** Payload for `portal.chat.set_plugin_selections` (CAN-1219). */
export interface RemoteControlChatSetPluginSelectionsPayload extends RemoteControlChatSetterTarget {
  selections: RemoteControlChatTabPluginSelections;
}

/** Payload for `portal.chat.list_plugin_catalog` (CAN-1219). */
export interface RemoteControlChatListPluginCatalogPayload {
  projectId: string;
  worktreeId?: string;
  chatId?: string;
  providerType?: RemoteControlChatAgentProviderType;
}

/**
 * Canonical payload for `portal.standalone_chat.send`. Mirrors the
 * `sendStandaloneChatMessage` service signature in transport Phase T17.
 */
export interface RemoteControlStandaloneChatSendPayload extends SidebarItemGroupCreationOptions {
  /** Local id of the standalone chat project/container. */
  projectLocalId?: string;
  /** Service-layer alias for `projectLocalId`; retained for local callers. */
  projectId?: string;
  /** Local id of the standalone chat thread on the paired desktop. */
  chatId: string;
  /** Plain-text user prompt. */
  message: string;
  /** Optional model override; the local service falls back to the chat default. */
  model?: string;
  /**
   * Optional per-turn provider config (thinking level + fast mode). Additive in
   * CAN-1217 so the standalone composer's thinking/fast chips carry their
   * values on send.
   */
  modelConfig?: RemoteControlAgentModelConfig;
  /** How the user composed this turn; drives voice-specific presentation. */
  inputMode?: 'typed' | 'voice';
  /** @deprecated Use modelConfig.thinkingLevel. */
  thinkingLevel?: RemoteControlChatThinkingLevel;
}

/** Canonical payload for `portal.standalone_chat.cancel`. */
export interface RemoteControlStandaloneChatCancelPayload {
  /** Local id of the standalone chat project/container. */
  projectLocalId?: string;
  /** Service-layer alias for `projectLocalId`; retained for local callers. */
  projectId?: string;
  /** Local id of the standalone chat whose run should be cancelled. */
  chatId: string;
}

/** Payload for `portal.standalone_chat.set_model` (CAN-1219). */
export interface RemoteControlStandaloneChatSetModelPayload {
  /** Local id of the standalone chat project/container. */
  projectLocalId?: string;
  /** Service-layer alias for `projectLocalId`; retained for local callers. */
  projectId?: string;
  /** Local id of the standalone chat thread. */
  chatId: string;
  /** Registry model id to persist as the chat default. */
  model: RemoteControlChatModel;
  executionHarness?: AgentExecutionHarness;
}

// Terminal
export interface RemoteControlTerminalOpenPayload {
  relativeCwd?: string;
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  cols: number;
  rows: number;
}

export interface RemoteControlTerminalWritePayload {
  terminalId: string;
  data: string;
}

export interface RemoteControlTerminalResizePayload {
  terminalId: string;
  cols: number;
  rows: number;
}

export interface RemoteControlTerminalClosePayload {
  terminalId: string;
}

// Scripts
export interface RemoteControlScriptRunPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  scriptName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlScriptCancelPayload {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
}

export interface RemoteControlScriptSourceInfoPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  scriptName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlScriptLogRequestPayload {
  /** Composite script key (matches local `ScriptDescriptor.scriptKey`). */
  scriptKey: string;
  projectId?: string;
  worktreeId?: string;
  /** Optional cursor for incremental log fetches; opaque to the server. */
  afterLine?: number;
}

// Hooks
export interface RemoteControlHookRunPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  triggerName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlHookCancelPayload {
  projectId: string;
  worktreeId: string;
  hookKey: string;
}

export interface RemoteControlHookPausePayload {
  projectId: string;
  worktreeId: string;
  hookKey?: string;
  all?: boolean;
}

export interface RemoteControlHookSourceInfoPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  triggerName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

// Plans
export interface RemoteControlPlanListPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlPlanGetPayload extends RemoteControlPlanListPayload {
  planId: string;
}

export interface RemoteControlPlanCreatePayload extends RemoteControlPlanListPayload {
  source: string;
  content: string;
  title?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
}

export interface RemoteControlPlanUpdatePayload extends RemoteControlPlanGetPayload {
  content?: string;
  title?: string;
  source?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
}

export type RemoteControlPlanDeletePayload = RemoteControlPlanGetPayload;

/**
 * Canonical payload for `portal.plan.open`. Identifies a plan by its local id
 * within a worktree so the local service can surface its content (e.g.
 * trigger the editor to open the plan file or stream its detail back as a
 * `plan` entity in a `plans`-scoped delta).
 */
export type RemoteControlPlanOpenPayload = RemoteControlPlanGetPayload;

// Pipelines
export interface RemoteControlPipelineListPayload {
  /** When set, only return executions for this project's worktree. */
  projectId?: string;
  worktreeId?: string;
  /** Page size hint; the server may cap or ignore. */
  limit?: number;
}

export interface RemoteControlPipelineGetPayload {
  pipelineId: string;
  projectId: string;
  worktreeId?: string;
}

export interface RemoteControlPipelineRunPayload {
  pipelineId: string;
  cwd?: string;
  inputs?: Record<string, string>;
  modelConfig?: RemoteControlAgentModelConfig;
  /** @deprecated Use modelConfig.fastMode. */
  codexFastModeEnabled?: boolean;
  projectId?: string;
  worktreeId?: string;
  planId?: string;
  /** Local id of an already-fetched shared pipeline source, when applicable. */
  sharedPipeline?: { serverId: string; remoteId: string };
  eventName?: 'task_ready';
  eventData?: {
    task_ready: {
      task_text?: string;
    };
  };
}

export interface RemoteControlPipelineCancelPayload {
  executionId: string;
}

export interface RemoteControlPipelineExecutionGetPayload {
  executionId: string;
}

export interface RemoteControlPipelineExecutionListPayload {
  projectId?: string;
  worktreeId?: string;
  limit?: number;
}

export interface RemoteControlPipelinePauseResponse {
  checkpointId: string;
  jobId: string;
  stepId: string;
  answers?: Record<string, string | number | boolean>;
}

export interface RemoteControlPipelineResumePayload {
  executionId: string;
  pauseResponses?: RemoteControlPipelinePauseResponse[];
}

export interface RemoteControlPipelineRetryPayload {
  executionId: string;
}

export interface RemoteControlPipelineRerunPayload {
  executionId: string;
}

export interface RemoteControlPipelineLogRequestPayload {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt?: number;
  iteration?: number;
}

// Diffs
/**
 * @deprecated Use {@link RemoteControlDiffReadPayload} instead. The legacy
 * `portal.diff.request` shape is missing `worktreeId` in its historical
 * three-field form (`{ kind, projectId, filePath }`) and cannot be safely
 * aliased onto the canonical command. Validators MUST reject any legacy
 * payload missing `worktreeId` (transport plan Phase T2.2).
 */
export type RemoteControlDiffRequestPayload =
  | {
      kind: 'activity';
      projectId: string;
      worktreeId: string;
      filePath: string;
      source: 'uncommitted' | 'committed' | 'combined';
      repoId?: string;
    }
  | {
      kind: 'turn';
      projectId: string;
      worktreeId: string;
      filePath: string;
      startTree: string;
      endTree: string;
      repoId?: string;
    };

/**
 * Canonical payload for `portal.diff.read` (transport plan Phase T2.2).
 * Mirrors the `readDiff` service signature in transport Phase T17. When
 * `path` is omitted the local service returns the combined diff for the
 * worktree. The legacy `portal.diff.request` shape (`{ kind, projectId,
 * filePath }`) has no `worktreeId` and is intentionally not aliased onto
 * this type.
 */
export interface RemoteControlDiffReadPayload {
  workspaceId: string;
  worktreeId: string;
  /** Owning repo id when the path belongs to a multi-repo worktree. */
  repoId?: string;
  /** Relative path inside the worktree; omit for the combined diff. */
  path?: string;
  /**
   * Diff source to read. Omitted is accepted for older clients, but the Portal
   * UI sends this explicitly so committed-only files are read from the branch
   * range instead of the working tree.
   */
  source?: 'uncommitted' | 'committed' | 'combined';
}

// PR actions
/** Canonical shared payload for `portal.pr.action`. */
export type RemoteControlPrActionPayload = ProtocolRemoteControlPrActionPayload;

/**
 * Convenience alias for the `action` discriminator. Kept as a separate type
 * so call sites and validators can pin the closed action set without
 * re-deriving it from the payload union.
 */
export type RemoteControlPrAction =
  ProtocolRemoteControlPrActionPayload['action'];

/**
 * Canonical payload for `portal.pr.refresh` (transport plan Phase T2.4).
 * Asks the local PR service to refresh its cached PR state for the
 * targeted worktree.
 */
export interface RemoteControlPrRefreshPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
}

/** Starts a bounded, asynchronous full refresh of a worktree summary. */
export interface RemoteControlSummaryRefreshPayload {
  projectId: string;
  worktreeId: string;
}

/**
 * Canonical payload for `portal.pr.create` (transport plan Phase T2.4).
 * Mirrors the `createPullRequest` service signature in transport Phase T17.
 */
export interface RemoteControlPrCreatePayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  title: string;
  body: string;
  /** When true, the local service opens the PR in draft state. */
  draft?: boolean;
}

// Files
export type RemoteControlFileLinkResolvePayload =
  ProtocolRemoteControlFileLinkResolvePayload;
export type RemoteControlFileLinkResolution =
  ProtocolRemoteControlFileLinkResolution;

export interface RemoteControlFileRootsPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlFileDirectoryPayload {
  projectId: string;
  worktreeId: string;
  repoId: string;
  /** Empty string means the root of the repo/attachments/workspace. */
  relativeDir: string;
}

/**
 * Canonical payload shared by file-read, file-preview, and file-save
 * commands (transport plan Phase T1.1). Replaces the legacy
 * absolute-path-based payloads on the Portal wire so local Canopy can
 * perform safe containment checks: paths are resolved inside
 * `repoId`/`fileRootLocalId` and rejected when they escape.
 */
export interface RemoteControlFileReadPayload {
  projectId: string;
  worktreeId: string;
  /** Multi-repo workspaces target a specific repo via `repoId`. */
  repoId?: string;
  /**
   * Alternative root scoping when `repoId` is not appropriate (e.g.
   * attachments root, workspace root). Either `repoId` OR `fileRootLocalId`
   * MUST be set; setting both is permitted but `fileRootLocalId` wins.
   */
  fileRootLocalId?: string;
  /** Path relative to the resolved root; empty string means the root itself. */
  relativePath: string;
}

/**
 * Payload for `portal.file.preview`. Identical to
 * {@link RemoteControlFileReadPayload}; the difference is server-side handling
 * (the preview pipeline truncates more aggressively than full-read).
 */
export type RemoteControlFilePreviewPayload = RemoteControlFileReadPayload;

/**
 * Payload for `portal.file.save` (transport plan Phase T1.1). Adds the
 * write fields on top of the canonical relative-path read payload.
 */
export interface RemoteControlFileSavePayload extends RemoteControlFileReadPayload {
  /** UTF-8 file body to write. */
  content: string;
  /** Opaque save-conflict cookie from the last confirmed file preview. */
  expectedVersion?: string;
  /**
   * `fs.stat().mtimeMs` of the file at load time. Round-tripped from
   * `portal.file.snapshot.modifiedAtMs`; the local service rejects the save
   * when supplied and the on-disk mtime has drifted by more than 1 ms.
   */
  expectedModifiedAtMs?: number;
}

// ---------------------------------------------------------------------------
// App Advisor commands (CAN-2562) — mirror of `@canopy/protocol/remote-control/shell`.
// The family is a remote view of the paired desktop's App Advisor; payloads
// deliberately omit projectId/worktreeId and the server rejects envelope
// targets on these commands.
// ---------------------------------------------------------------------------

/**
 * Mirror of the protocol package's `RemoteControlAskUserQuestionAnswer` (raw on the
 * command path, display-safe on projections).
 */
export interface RemoteControlAskUserQuestionAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
}

/** Payload for `portal.app_advisor.send`. */
export interface RemoteControlAppAdvisorSendPayload {
  /** The Bot this send addresses; omitted for the Orchestrator. */
  botId?: BotId;
  workEntryId?: string;
  chatId?: string;
  userMessageId?: string;
  text: string;
  fileReferences?: RemoteControlChatFileReference[];
  attachmentPaths?: string[];
  model?: RemoteControlChatModel;
  modelConfig?: RemoteControlAgentModelConfig;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  providerType?: RemoteControlChatAgentProviderType;
  inputMode?: 'typed' | 'voice';
  /** A custom Bot's project chip, for this message only (BOTS-09). */
  contextProjectId?: string;
}

/** Chat-only routing target shared by the App Advisor tab commands. */
export interface RemoteControlAppAdvisorChatTarget {
  /** The Bot whose chat this targets; omitted for the Orchestrator. */
  botId?: BotId;
  chatId: string;
}

export type RemoteControlAppAdvisorCancelPayload =
  RemoteControlAppAdvisorChatTarget;
export interface RemoteControlAppAdvisorCreateTabPayload
  extends RemoteControlAppAdvisorChatTarget, SidebarItemGroupCreationOptions {
  workEntryId?: string;
}
export type RemoteControlAppAdvisorCloseTabPayload =
  RemoteControlAppAdvisorChatTarget;

/** Payload for `portal.app_advisor.answer_question` (encrypted at rest). */
export interface RemoteControlAppAdvisorAnswerQuestionPayload extends RemoteControlAppAdvisorChatTarget {
  requestId: string;
  answers: RemoteControlAskUserQuestionAnswer[];
}

/** Payload for `portal.app_advisor.dismiss_question`. */
export interface RemoteControlAppAdvisorDismissQuestionPayload extends RemoteControlAppAdvisorChatTarget {
  requestId: string;
}

export type RemoteControlAppAdvisorSettingsGetPayload = Record<string, never>;

/** `portal.onboarding_tips.get` takes no arguments (CAN-4904). */
export type RemoteControlOnboardingTipsGetPayload = Record<string, never>;

export type RemoteControlAppAdvisorSettingsSavePayload =
  ProtocolRemoteControlAppAdvisorSettingsSavePayload;

/**
 * Capability announced by desktops that ship the `portal.app_advisor.*`
 * adapter; browsers gate the App Advisor overlay trigger on it.
 */
export const REMOTE_CONTROL_CAPABILITY_APP_ADVISOR = 'app_advisor' as const;

/**
 * Discriminated lookup table mapping `RemoteControlCommandType` to its payload
 * alias. Adapters and tests can use `RemoteControlCommandPayloadMap[type]` to get
 * the matching payload shape.
 */
export interface RemoteControlCommandPayloadMap {
  'portal.worktree.branches.list': ProtocolRemoteControlCommandPayloadMap['portal.worktree.branches.list'];
  'portal.worktree.create': ProtocolRemoteControlCommandPayloadMap['portal.worktree.create'];
  'portal.collections.save': ProtocolRemoteControlCommandPayloadMap['portal.collections.save'];
  'portal.collections.apply_update': ProtocolRemoteControlCommandPayloadMap['portal.collections.apply_update'];
  'portal.watcher.delete': import('@canopy/protocol/remote-control/shell').RemoteControlWatcherDeletePayload;
  'portal.personal_organization.projects.list': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.list'];
  'portal.personal_organization.projects.convert': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.convert'];
  'portal.personal_organization.projects.status': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.status'];
  'portal.org_projects.shared_multi_repo': ProtocolRemoteControlCommandPayloadMap['portal.org_projects.shared_multi_repo'];
  'portal.org_projects.find_repository_owner': ProtocolRemoteControlCommandPayloadMap['portal.org_projects.find_repository_owner'];
  'portal.sidebar.item_groups.list': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.list'];
  'portal.sidebar.item_groups.create': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.create'];
  'portal.sidebar.item_groups.update': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.update'];
  'portal.sidebar.item_groups.ungroup': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.ungroup'];
  'portal.sidebar.item_groups.move_item': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.move_item'];
  'portal.sidebar.item_groups.move_group': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.move_group'];
  'portal.chat.mark_read': import('@canopy/protocol/remote-control/shell').RemoteControlChatMarkReadPayload;
  'portal.chat.set_unread': import('@canopy/protocol/remote-control/shell').RemoteControlChatSetUnreadPayload;
  'portal.state.request': RemoteControlStateRequestPayload;
  'portal.chat.send': RemoteControlChatSendPayload;
  'portal.chat.cancel': RemoteControlChatCancelPayload;
  'portal.chat.queue.cancel': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.edit': RemoteControlChatQueueEditPayload;
  'portal.chat.queue.force': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.steer': RemoteControlChatQueueEntryPayload;
  'portal.chat.input_delivery': RemoteControlChatInputDeliveryPayload;
  'portal.chat.queue.set_edit_lock': RemoteControlChatQueueSetEditLockPayload;
  'portal.chat.create_tab': RemoteControlChatCreateTabPayload;
  'portal.chat.close_tab': RemoteControlChatCloseTabPayload;
  'portal.standalone_chat.send': RemoteControlStandaloneChatSendPayload;
  'portal.standalone_chat.cancel': RemoteControlStandaloneChatCancelPayload;
  'portal.app_advisor.send': RemoteControlAppAdvisorSendPayload;
  'portal.app_advisor.cancel': RemoteControlAppAdvisorCancelPayload;
  'portal.app_advisor.set_model': RemoteControlAppAdvisorSetModelPayload;
  'portal.app_advisor.create_tab': RemoteControlAppAdvisorCreateTabPayload;
  'portal.app_advisor.close_tab': RemoteControlAppAdvisorCloseTabPayload;
  'portal.app_advisor.answer_question': RemoteControlAppAdvisorAnswerQuestionPayload;
  'portal.app_advisor.dismiss_question': RemoteControlAppAdvisorDismissQuestionPayload;
  'portal.app_advisor.settings.get': RemoteControlAppAdvisorSettingsGetPayload;
  'portal.app_advisor.settings.save': RemoteControlAppAdvisorSettingsSavePayload;
  'portal.suggestions.get': Record<string, never>;
  'portal.suggestions.update': SuggestionsUpdate;
  'portal.onboarding_tips.get': RemoteControlOnboardingTipsGetPayload;
  'portal.onboarding_tips.update': OnboardingTipsUpdate;
  'portal.claude_mods.get': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.get'];
  'portal.claude_mods.update': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.update'];
  'portal.claude_mods.surface_command': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.surface_command'];
  'portal.script_actions.list': ScriptActionsListRequest;
  'portal.script_actions.rescan': ScriptActionsContext;
  'portal.script_actions.review': ScriptActionsReviewRequest;
  'portal.script_actions.set_shortcut': ScriptActionsShortcutRequest;
  'portal.script_actions.set_pinned': ScriptActionsPinRequest;
  'portal.script_actions.enable_shell_alias_scan': ScriptActionsContext;
  'portal.script_actions.receipt': ScriptActionsReceiptRequest;
  'portal.terminal.open': RemoteControlTerminalOpenPayload;
  'portal.terminal.write': RemoteControlTerminalWritePayload;
  'portal.terminal.resize': RemoteControlTerminalResizePayload;
  'portal.terminal.close': RemoteControlTerminalClosePayload;
  'portal.script.run': RemoteControlScriptRunPayload;
  'portal.script.cancel': RemoteControlScriptCancelPayload;
  'portal.script.source_info': RemoteControlScriptSourceInfoPayload;
  'portal.script.log_request': RemoteControlScriptLogRequestPayload;
  'portal.hook.run': RemoteControlHookRunPayload;
  'portal.hook.cancel': RemoteControlHookCancelPayload;
  'portal.hook.pause': RemoteControlHookPausePayload;
  'portal.hook.resume': RemoteControlHookPausePayload;
  'portal.hook.source_info': RemoteControlHookSourceInfoPayload;
  'portal.plan.list': RemoteControlPlanListPayload;
  'portal.plan.get': RemoteControlPlanGetPayload;
  'portal.provider_usage.limits.get': ProtocolRemoteControlCommandPayloadMap['portal.provider_usage.limits.get'];
  'portal.plan.create': RemoteControlPlanCreatePayload;
  'portal.plan.update': RemoteControlPlanUpdatePayload;
  'portal.plan.delete': RemoteControlPlanDeletePayload;
  'portal.plan.open': RemoteControlPlanOpenPayload;
  'portal.pipeline.list': RemoteControlPipelineListPayload;
  'portal.pipeline.get': RemoteControlPipelineGetPayload;
  'portal.pipeline.run': RemoteControlPipelineRunPayload;
  'portal.pipeline.cancel': RemoteControlPipelineCancelPayload;
  'portal.pipeline.execution.get': RemoteControlPipelineExecutionGetPayload;
  'portal.pipeline.execution_list': RemoteControlPipelineExecutionListPayload;
  'portal.pipeline.resume': RemoteControlPipelineResumePayload;
  'portal.pipeline.retry': RemoteControlPipelineRetryPayload;
  'portal.pipeline.rerun': RemoteControlPipelineRerunPayload;
  'portal.pipeline.log_request': RemoteControlPipelineLogRequestPayload;
  'portal.pipeline.chat_follow_up.prepare': RemoteControlPipelineChatFollowUpPreparePayload;
  'portal.pipeline.content.read': RemoteControlPipelineContentReadPayload;
  'portal.diff.read': RemoteControlDiffReadPayload;
  'portal.pr.action': RemoteControlPrActionPayload;
  'portal.pr.refresh': RemoteControlPrRefreshPayload;
  'portal.summary.refresh': RemoteControlSummaryRefreshPayload;
  'portal.pr.create': RemoteControlPrCreatePayload;
  'portal.file.resolve_link': RemoteControlFileLinkResolvePayload;
  'portal.file.roots': RemoteControlFileRootsPayload;
  'portal.file.directory': RemoteControlFileDirectoryPayload;
  'portal.file.preview': RemoteControlFilePreviewPayload;
  'portal.file.read': RemoteControlFileReadPayload;
  'portal.file.save': RemoteControlFileSavePayload;
}

// ---------------------------------------------------------------------------
// Feature event payloads
// ---------------------------------------------------------------------------

/**
 * Legacy flat chat-message payload retained for two reasons:
 *
 * 1. Backward-compatible ingestion of in-flight `portal.chat.event` frames
 *    emitted by older local Canopy builds before the wrapped
 *    {@link RemoteControlChatEventPayload} contract.
 * 2. The DB-projected / browser-shell-state row shape — the cached
 *    `RemoteControlChatMessage` table on the server and the `RemoteControlChatMessageView`
 *    rows surfaced into the renderer panel state are flat and denormalize
 *    the routing fields per-message.
 *
 * Wire ingestion accepted the canonical wrapped
 * {@link RemoteControlChatEventPayload} too; both shapes normalized to one row shape.
 *
 * Normalization rules (kept in lockstep with
 * `repos/canopy/src/shared/types/portal.ts`):
 *
 * - If the inbound payload has `{ message }`, treat it as a wrapped
 *   {@link RemoteControlChatEventPayload}; otherwise treat it as this flat shape.
 * - `localChatId    = wrapped.chatId   ?? wrapped.message.chatId   ?? flat.localChatId`
 * - `localMessageId = wrapped.message.messageId ?? flat.localMessageId`
 * - `content        = wrapped.message.text       ?? flat.content`
 * - `occurredAt     = new Date(wrapped.message.updatedAtMs ?? wrapped.message.createdAtMs ?? flat.occurredAt)`
 * - `parts          = wrapped.message.parts ?? flat.parts`
 * - `role           = wrapped.message.role  ?? flat.role`
 * - `status         = wrapped.message.status ?? flat.status`
 * - `scope          = (wrapped|flat).scope === 'standalone' ? 'STANDALONE' : (wrapped|flat).scope === 'app_advisor' ? 'APP_ADVISOR' : 'WORKTREE'`
 * - `workspaceLocalId / worktreeLocalId` are forwarded unchanged.
 */
export interface RemoteControlChatMessagePayload {
  scope: 'worktree' | 'standalone' | 'app_advisor';
  localChatId: string;
  localMessageId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  status: 'pending' | 'streaming' | 'complete' | 'failed' | 'cancelled';
  content: string;
  parts?: unknown;
  occurredAt: string;
}

export interface RemoteControlChatMessageView {
  /** A user reply within the current turn, rather than a new turn boundary. */
  continuesTurn?: boolean;
  scope: 'worktree' | 'standalone' | 'app_advisor';
  localChatId: string;
  localMessageId: string;
  /** Authoritative transcript position when presentation order differs from time. */
  presentationOrder?: number;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: string;
  status: string;
  content: string;
  parts?: unknown;
  /**
   * Core's per-turn namespace for the message, when the runtime recorded one.
   * The stable turn identity the cloud client uses to prove a replayed
   * terminal frame IS this hydrated row rather than a distinct turn that
   * happens to repeat its text.
   */
  sourceKey?: string;
  occurredAt: string;
  /** Files the user attached to this message (user rows only). */
  attachments?: RemoteControlChatMessageAttachment[];
  /**
   * Trusted marker on a user message an external MCP agent sent on the
   * person's behalf (provenance.md). Absent on ordinary messages.
   */
  agentSent?: AgentSentInfo;
}

/**
 * Streamed PTY output frame published as a `portal.terminal.output`
 * envelope. The server appends `chunk` to the rolling terminal buffer keyed
 * by `terminalLocalId`.
 */
export interface RemoteControlTerminalOutputPayload {
  terminalLocalId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chunk: string;
  /** Monotonic byte sequence emitted by the local PTY. */
  seq?: number;
}

/**
 * Generic command-result payload published alongside `portal.command.completed`
 * or `portal.command.failed`. `response` carries the IPC return value when the
 * command produced one; `error` is the human-readable reason on failure.
 *
 * @deprecated Prefer the dedicated `RemoteControlCommandCompletedPayload` and
 * `RemoteControlCommandFailedPayload` shapes for new emitters. This generic shape is
 * retained for legacy emitters that have not yet been migrated; consumers
 * tolerate either shape because `RemoteControlEventEnvelope.type` already discriminates
 * completion vs. failure.
 */
export interface RemoteControlCommandResultPayload<TResponse = unknown> {
  /** Mirror of `RemoteControlEventEnvelope.commandId` for ergonomic consumers. */
  commandId?: string;
  status: 'completed' | 'failed';
  response?: TResponse;
  error?: string;
}

/**
 * Canonical payload for a `portal.command.completed` event. Unlike the legacy
 * `RemoteControlCommandResultPayload`, the discriminator is implicit in the envelope
 * `type` so the payload only carries the terminal data the browser needs to
 * advance its UI:
 *
 * - `commandId` — UUID of the originating command (mirror of
 *   `RemoteControlEventEnvelope.commandId`).
 * - `sequenceNumber` — numeric `sequence` cursor of the originating command,
 *   so the browser can drop completion events for commands it issued before
 *   the last reload.
 * - `result` — IPC return value of the command, when one was produced.
 * - `generatedAt` — ISO-8601 timestamp of when local Canopy finished handling
 *   the command. Drives "last activity" UI hints.
 */
export interface RemoteControlCommandCompletedPayload<TResult = unknown> {
  commandId: string;
  sequenceNumber: number;
  result?: TResult;
  generatedAt: string;
}

/**
 * Canonical payload for a `portal.command.failed` event. The `error` object is
 * structured so the browser can route on `code` (e.g. show a permission denied
 * banner vs. an unknown failure toast) without parsing free-form strings.
 *
 * `retryable` indicates whether the browser may resubmit the same command. It
 * is a hint, not a guarantee — the server's queue still applies its own retry
 * limits.
 */
export interface RemoteControlCommandFailedPayload {
  /** Typed script-action or collection-save refusal retained by the waited RPC path. */
  response?: { code: string; message: string };
  commandId: string;
  sequenceNumber: number;
  error: { code: string; message: string };
  retryable?: boolean;
  generatedAt: string;
}

/**
 * Discriminated payload for `portal.script.event` envelopes. Local Canopy
 * emits `kind: 'upsert'` with a full entity envelope when a script descriptor
 * or run row changes, and `kind: 'remove'` (entity reference only) when a row
 * is deleted server-side.
 */
export type RemoteControlScriptEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

/** Discriminated payload for `portal.hook.event` envelopes. */
export type RemoteControlHookEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

/** Discriminated payload for `portal.plan.event` envelopes. */
export type RemoteControlPlanEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

/** Discriminated payload for `portal.pipeline.event` envelopes. */
export type RemoteControlPipelineEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

/**
 * Sentinel `filePath` value used by `portal.diff.snapshot` payloads when the
 * snapshot represents the whole-worktree (combined) diff rather than a
 * single changed file. Both repos MUST import this constant rather than
 * hard-coding the literal so a future rename is reflected in both ends of
 * the wire (transport plan Phase T2.3).
 */
export const REMOTE_CONTROL_DIFF_COMBINED_FILE_PATH = '__combined__';

/**
 * File-snapshot payload published as a `portal.file.snapshot` envelope
 * (transport plan Phase T1.2).
 *
 * One snapshot type carries two flavors discriminated by which of `tree` or
 * `contents` is populated:
 *
 * - **Directory listing** — `tree` is set; `contents`/`modifiedAtMs`/
 *   `truncated`/`unsupported` are omitted.
 * - **File preview** — `contents` is set; `modifiedAtMs`, `truncated`, and
 *   `unsupported` describe the read.
 *
 * The cached preview row is keyed by the composite key
 * `${fileRootLocalId}:${filePath}` so two repos with the same relative
 * filename do not collide. Both `workspaceLocalId` and `worktreeLocalId`
 * accompany the row so the cache can scope-evict on worktree close.
 */
export interface RemoteControlFileSnapshotPayload {
  /**
   * Local id of the file root the snapshot was resolved under. Required so
   * the cache key `${fileRootLocalId}:${filePath}` does not collide across
   * repos sharing relative paths.
   */
  fileRootLocalId: string;
  /** Workspace this snapshot belongs to; surfaced for scope-evict on close. */
  workspaceLocalId: string;
  /** Worktree this snapshot belongs to; surfaced for scope-evict on close. */
  worktreeLocalId: string;
  /**
   * Path relative to the resolved file root. Use `''` (empty string) for the
   * root itself in directory snapshots.
   */
  filePath: string;
  /** UTF-8 file body for preview frames; omitted on directory frames. */
  contents?: string;
  /** True when `contents` was clipped to fit the preview budget. */
  truncated?: boolean;
  /**
   * Last-known mtime (epoch ms) of the file at the moment the preview was
   * generated. Drives save-conflict checks: a `portal.file.save` command
   * rejects when its `expectedModifiedAtMs` mismatches the on-disk mtime.
   */
  modifiedAtMs?: number;
  /**
   * True when the file is binary or otherwise not previewable. The browser
   * shell renders an "unsupported file" placeholder in that case rather than
   * the empty `contents` string.
   */
  unsupported?: boolean;
  /** Directory entries; populated only on directory frames. */
  tree?: Array<{ name: string; isDir: boolean }>;
}

/**
 * Diff snapshot payload published as a `portal.diff.snapshot` envelope
 * (transport plan Phase T2.3).
 *
 * `filePath` is non-empty: a single-file diff carries the relative path of
 * the changed file; a whole-worktree diff carries
 * {@link REMOTE_CONTROL_DIFF_COMBINED_FILE_PATH}. Both `workspaceLocalId` and
 * `worktreeLocalId` are required so cached rows can be scope-evicted on
 * worktree close. `files` always carries the diff's changed-file roster
 * (matching {@link RemoteControlChangedFile}); `patch` is the unified-diff text.
 */
export interface RemoteControlDiffSnapshotPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Owning repo id for a per-file diff in a multi-repo workspace. */
  repoId?: string;
  /** Relative path of the changed file, or {@link REMOTE_CONTROL_DIFF_COMBINED_FILE_PATH}. */
  filePath: string;
  /** Changed-file roster carried alongside the patch. */
  files: RemoteControlChangedFile[];
  /** Unified-diff patch text. */
  patch: string;
  /** Optional human-readable range label (e.g. `"abc123..def456"`). */
  rangeLabel?: string;
  /** The roster was cut to fit the Portal event budget; absent when complete. */
  truncated?: boolean;
}

/**
 * Wire payload for the cached `changed_files` entity (transport plan Phase
 * T2.1). The browser shell stores one row per worktree keyed by
 * `worktreeLocalId`; both repos serialize the same canonical shape.
 */
export interface RemoteControlChangedFilesPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  uncommitted: RemoteControlChangedFile[];
  committed: RemoteControlChangedFile[];
  notices?: RemoteControlChangedFilesNotice[];
  page?: {
    revision: string;
    uncommitted: RemoteControlChangedFilesGroupPage;
    committed: RemoteControlChangedFilesGroupPage;
  };
}

// ---------------------------------------------------------------------------
// Adapter failure codes (mirror of canopy/src/main/portal/adapters/types.ts)
// ---------------------------------------------------------------------------

/**
 * Stable error codes emitted by local Canopy Portal adapters via
 * `RemoteControlAdapterContext.fail`. The browser may route on `error.code` rather
 * than parsing free-form messages.
 *
 * Mirrored verbatim from `repos/canopy/src/main/portal/adapters/types.ts` so
 * the cross-repo parity test can pin both unions to the same set:
 *
 * - `invalid_payload` — known feature command with bad payload
 * - `invalid_target` — known feature command with bad target
 * - `not_found` — local resource missing
 * - `execution_failed` — runtime error; `retryable: true` only for transient
 *   transport-level issues
 * - `unsupported_command` — command type not implemented (the dispatcher
 *   emits this for unmapped types)
 *
 * Adapters MAY emit codes outside this set (the wire field is `string` for
 * forward compatibility), but any new code added here MUST also be reflected
 * in the canopy-side mirror so the browser stays aware of it.
 */
export type RemoteControlAdapterFailureCode =
  | 'invalid_payload'
  | 'invalid_target'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'not_found_or_firing'
  | 'forbidden'
  | 'execution_failed'
  | 'github_not_connected'
  | 'unsupported_command'
  | RemoteControlWorktreeCreateRefusalReason;

/**
 * Frozen runtime list of every supported `RemoteControlAdapterFailureCode`. Exposed
 * for the cross-repo parity test so the closed enum cannot drift between
 * repos.
 */
export const REMOTE_CONTROL_ADAPTER_FAILURE_CODES = [
  'invalid_payload',
  'invalid_target',
  'not_found',
  'conflict',
  'permission_denied',
  'not_found_or_firing',
  'forbidden',
  'execution_failed',
  'github_not_connected',
  'unsupported_command',
  ...REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
] as const satisfies readonly RemoteControlAdapterFailureCode[];

// ---------------------------------------------------------------------------
// Domain payload types (transport plan Phase T11)
//
// These shapes are the request/response payload contracts for the local
// service-method signatures referenced by transport Phase T17. The transport
// plan is the authoritative location for these types so that the local
// service layer (canopy main process) and the server-side adapters / panels
// (canopy-server) read the same single source of truth.
// ---------------------------------------------------------------------------

/**
 * Directory listing returned by `listDirectory` (transport Phase T17).
 * The `entries` array carries one row per immediate child of `path` (under
 * the worktree root identified by `worktreeLocalId`), already sorted by the
 * service before being returned.
 */
export interface RemoteControlDirectoryListing {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Path relative to the worktree root; empty string means the root. */
  path: string;
  entries: Array<{
    name: string;
    /** Path relative to the worktree root, including `name`. */
    path: string;
    type: 'file' | 'directory';
    /** File size in bytes (omitted for directories). */
    size?: number;
    /** ISO-8601 mtime; omitted when the underlying filesystem cannot report it. */
    modifiedAt?: string;
  }>;
}

/**
 * Preview of a single file returned by `readFile` (transport Phase T17).
 *
 * `version` is an opaque cookie the local service stamps on each preview
 * response. The browser passes the same cookie back via `expectedVersion` on
 * `saveFile`; the service rejects writes when the on-disk version has
 * advanced (a save-conflict check that does not depend on epoch-ms mtimes).
 */
export interface RemoteControlFilePreview {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Path relative to the worktree root. */
  path: string;
  /** UTF-8 contents of the file (or the readable head, when truncated). */
  content: string;
  /**
   * Optional language hint inferred by the local service. The browser uses
   * this to pick a syntax highlighter without re-parsing the path.
   */
  language?: string;
  /** File size in bytes. */
  size: number;
  /** Opaque save-conflict version cookie. */
  version: string;
  /** True when `content` was truncated to fit the preview budget. */
  truncated: boolean;
  /** ISO-8601 mtime, when the local filesystem can report it. */
  modifiedAt?: string;
}

/**
 * Single changed-file row carried on the wire (transport plan Phase T2.1)
 * and returned by `listChangedFiles` (transport plan Phase T17).
 *
 * `filePath` is the canonical field name across both repos; the legacy
 * `path` spelling is intentionally not accepted so consumers cannot drift
 * back to a divergent name.
 */
export interface RemoteControlChangedFile {
  /** Path relative to the worktree root. */
  filePath: string;
  /**
   * Git status code, normalised by the local service. Renderers map this to
   * a human label (e.g. `'M'` → "Modified").
   */
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | string;
  /** Optional rename source path. */
  renamedFrom?: string;
  /** True when the change is staged. */
  staged?: boolean;
  /** Owning repo id in multi-repo worktrees. */
  repoId?: string;
  /** Human-readable owning repo name in multi-repo worktrees. */
  repoName?: string;
}

/**
 * Result of `readDiff` (transport Phase T17). When `filePath` is omitted on
 * the request, the response carries the combined diff for the worktree.
 */
export interface RemoteControlDiffPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /**
   * Optional relative file path the diff was scoped to. Omit for the
   * combined diff.
   */
  filePath?: string;
  files: RemoteControlChangedFile[];
  /** Unified-diff patch text. */
  patch?: string;
}

/** Pull-request state surfaced by the PR service (transport Phase T17). */
export interface RemoteControlPullRequestState {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Numeric PR id assigned by the host (GitHub, GitLab, ...). */
  number?: number | null;
  /** Browser URL of the PR, when one exists. */
  url?: string | null;
  /** Free-form lifecycle state (e.g. `'open'`, `'merged'`, `'closed'`). */
  state?: string;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  body?: string;
  /** True when the PR is in draft status. */
  draft?: boolean;
}

/**
 * Lightweight summary of a script descriptor returned by `listScripts`
 * (transport Phase T17).
 *
 * Transport plan §1.2 makes `scriptKey` (the canonical executable key) the
 * authoritative identifier and keeps `scriptId` as a backward-compatibility
 * alias that MUST equal `scriptKey`. `scriptName` carries the raw config key
 * (e.g. `"launch"`) so adapters can re-execute the script without round-
 * tripping through the display label `name`. `target` and optional `repoId`
 * disambiguate workspace-root, workspace-repo, and project-scoped entries.
 */
export interface RemoteControlScriptSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** @deprecated Use {@link RemoteControlScriptSummary.scriptKey}. Must equal `scriptKey`. */
  scriptId: string;
  /** Canonical executable key (matches `ScriptDescriptor.scriptKey`). */
  scriptKey: string;
  /** Raw config key used by the script source (e.g. `"launch"`). */
  scriptName: string;
  /** Display label only. */
  name: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  description?: string;
  command?: string;
  source?: string;
}

/**
 * Canonical run-status union for script, hook, and pipeline runs (transport
 * plan Phase T4). The plan freezes the terminal vocabulary as
 * `running` / `success` / `failed` / `cancelled` / `timed_out`; `queued`
 * is the pre-execution holding state and `completed` is retained as a
 * compatibility alias for legacy emitters that have not yet migrated to
 * `success`.
 */
export type RemoteControlRunStatus =
  | 'queued'
  | 'running'
  | 'success'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

/**
 * Frozen runtime list of every supported {@link RemoteControlRunStatus}. Exposed
 * for cross-repo contract tests so the closed enum cannot drift.
 */
export const REMOTE_CONTROL_RUN_STATUSES = [
  'queued',
  'running',
  'success',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
] as const satisfies readonly RemoteControlRunStatus[];

/**
 * Lightweight script-run summary returned by `listScriptRuns` (transport
 * plan Phase T4.1). The wire row matches the cached `script_run` entity
 * payload.
 *
 * `localId` is the cached entity id (matches the executor's run id).
 * `outputTail` is the rolling tail of combined stdout/stderr appended on
 * each chunk. The deprecated `logTail` alias was dropped in the Frontend
 * Plan Phase 7 cleanup; emitters MUST populate `outputTail`.
 */
export interface RemoteControlScriptRun {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Local id of the run; matches the cached `script_run` entity localId. */
  localId: string;
  /** @deprecated Use {@link RemoteControlScriptRun.localId}. Retained for compat. */
  runId?: string;
  /** @deprecated Use {@link RemoteControlScriptRun.scriptKey}. Must equal `scriptKey`. */
  scriptId: string;
  /** Canonical executable key (matches `ScriptDescriptor.scriptKey`). */
  scriptKey: string;
  /** Raw config key used by the script source (e.g. `"launch"`). */
  scriptName: string;
  /** Display label only. */
  name: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: RemoteControlRunStatus | string;
  startedAt?: string;
  finishedAt?: string;
  /** Most recent stdout/stderr tail; appended on each chunk. */
  outputTail?: string;
}

/**
 * Lightweight summary of a hook descriptor (transport Phase T17).
 *
 * Transport plan §1.3 makes `hookKey` canonical and keeps `hookId` as a
 * compatibility alias that MUST equal `hookKey`. `triggerName` is the raw
 * trigger key from the hook source (e.g. `"pre_task"`). `target` /
 * `repoId` disambiguate workspace-root, workspace-repo, and project-scoped
 * hooks the same way as scripts.
 */
export interface RemoteControlHookSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** @deprecated Use {@link RemoteControlHookSummary.hookKey}. Must equal `hookKey`. */
  hookId: string;
  /** Canonical executable key (matches `HookDescriptor.hookKey`). */
  hookKey: string;
  /** Display label only. */
  name: string;
  /** Raw trigger key from the hook source (e.g. `"pre_task"`). */
  triggerName: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  description?: string;
  source?: string;
  /** Host-computed manual-run availability; absent means runnable. */
  runDisabled?: boolean;
  /** Host-computed explanation for `runDisabled`. */
  runDisabledReason?: string;
}

/**
 * Lightweight hook-run summary returned by `listHookRuns` (transport plan
 * Phase T4.2). `localId` matches the cached `hook_run` entity id;
 * `outputTail` is the rolling tail appended on each chunk.
 *
 * Transport plan §1.3: `hookKey` is canonical and `hookId` is retained as a
 * compatibility alias that MUST equal `hookKey`. `triggerName` carries the
 * raw trigger key from the hook source so re-runs are not derived from the
 * display label.
 */
export interface RemoteControlHookRun {
  workspaceLocalId: string;
  worktreeLocalId: string;
  /** Local id of the run; matches the cached `hook_run` entity localId. */
  localId: string;
  /** @deprecated Use {@link RemoteControlHookRun.localId}. Retained for compat. */
  runId?: string;
  /** @deprecated Use {@link RemoteControlHookRun.hookKey}. Must equal `hookKey`. */
  hookId: string;
  /** Canonical executable key (matches `HookDescriptor.hookKey`). */
  hookKey: string;
  /** Display label only. */
  name: string;
  /** Raw trigger key from the hook source (e.g. `"pre_task"`). */
  triggerName: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: RemoteControlRunStatus | string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
}

/** Plan summary returned by `listPlans` (transport Phase T17). */
export interface RemoteControlPlanSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  planId: string;
  title: string;
  status: string;
  source?: string;
  /**
   * Repo-relative path of the file an `imported` plan was copied from. Only
   * present for `source === 'imported'`; older desktops omit it.
   */
  sourceFilePath?: string;
  /** ISO-8601 timestamp; the local service may use mtime or last-edited time. */
  updatedAt?: string;
}

/**
 * Plan detail returned by `readPlan` (transport Phase T17).
 *
 * Transport plan §1.4: `content` is the canonical markdown body field and
 * `body` is retained for backward compatibility with pre-rollout payloads.
 * Emitters MUST populate `content`; consumers MAY fall back to `body` when
 * ingesting frames from older clients.
 */
export interface RemoteControlPlanDetail extends RemoteControlPlanSummary {
  /** Canonical markdown body of the plan file. */
  content: string;
  /** @deprecated Use {@link RemoteControlPlanDetail.content}. */
  body?: string;
  reviewStatus?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
}

/** Pipeline definition summary returned by `listPipelines` (transport Phase T17). */
export interface RemoteControlPipelineSummary extends RemoteControlPipelineMetadata {
  workspaceLocalId: string;
  worktreeLocalId: string;
  pipelineId: string;
  name: string;
  stepCount?: number;
}

/**
 * Single step within a {@link RemoteControlPipelineRunJob} (transport plan Phase
 * T4.3). The browser pipeline-log panel needs a `(executionId, jobId,
 * stepId)` triple to construct a {@link RemoteControlPipelineLogRequestPayload};
 * surfacing the job/step skeleton on the run row is what makes that triple
 * derivable in the renderer.
 */
export interface RemoteControlPipelineRunStep {
  /** Step id assigned by the executor. */
  stepId: string;
  /** Human-readable step name. */
  name: string;
  status: RemoteControlRunStatus | string;
  /** Retry counter for this step, when the executor surfaces one. */
  attempt?: number;
  /** Iteration counter for iterative steps. */
  iteration?: number;
  /**
   * Last N bytes of this step's combined stdout/stderr, mirrored on every
   * chunk emitted by the executor. Capped at ≤2 KB at the contract level so
   * a noisy emitter cannot bloat the wire — bigger logs MUST be fetched on
   * demand via `portal.pipeline.log_request`.
   */
  outputTail?: string;
}

/**
 * Single job within a pipeline run (transport plan Phase T4.3). Jobs carry
 * a status + a list of {@link RemoteControlPipelineRunStep} rows so the panel can
 * render a job-by-step status grid without issuing follow-up requests.
 */
export interface RemoteControlPipelineRunJob {
  /** Job id assigned by the executor. */
  jobId: string;
  /** Human-readable job name. */
  name: string;
  status: RemoteControlRunStatus | string;
  steps: RemoteControlPipelineRunStep[];
  variants?: RemoteControlPipelineRunVariant[];
  expansion?: 'pending' | 'expanded' | 'failure';
  expansionError?: string;
}

/**
 * Canonical pipeline-run shape (transport plan Phase T4.3) used both as
 * the cached `pipeline_run` entity payload and as the `listPipelineRuns`
 * service-method return row.
 *
 * `localId` matches the executor's execution id so the browser can
 * correlate streamed step output against the cached row. Both
 * `workspaceLocalId` and `worktreeLocalId` are required so the cache can
 * scope-evict on worktree close.
 */
export interface RemoteControlPipelineRun {
  /** Unique pipeline run id; matches the executor's execution id. */
  localId: string;
  /** @deprecated Use {@link RemoteControlPipelineRun.localId}. Retained for compat. */
  runId?: string;
  /** Descriptor id this run executes. */
  pipelineId: string;
  /**
   * Optional human-readable pipeline name carried for the panel header.
   * Not part of the canonical wire contract — derived from the descriptor.
   */
  pipelineName?: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  status: RemoteControlRunStatus | string;
  /** ISO 8601 start timestamp. */
  startedAt?: string;
  /** ISO 8601 timestamp set on terminal status. */
  finishedAt?: string;
  /** Parent execution when this run was launched by another pipeline run. */
  parentExecutionId?: string;
  /** Mirrors the desktop activity section's hidden-run grouping. */
  hidden?: boolean;
  /** Last N bytes/lines of combined step output, appended on each chunk. */
  outputTail?: string;
  /**
   * Optional jobs/steps skeleton (transport plan Phase T4.3). When present,
   * the renderer can build a {@link RemoteControlPipelineLogRequestPayload} from
   * `(localId, jobs[].jobId, jobs[].steps[].stepId)` without follow-up
   * requests. Per-step `outputTail` values are bounded individually by
   * {@link RemoteControlPipelineRunStep.outputTail} (≤2 KB).
   */
  jobs?: RemoteControlPipelineRunJob[];
}

/**
 * Standalone-chat summary returned by `listStandaloneChats` (transport Phase
 * T17). Mirrors the cached `standalone_chat` entity payload but flattened
 * for service-layer consumption.
 */
export interface RemoteControlStandaloneChatSummary {
  chatId: string;
  title: string;
  modelLabel?: string;
  /** Absent means manual for compatibility with older hosts. */
  modelSelectionMode?: 'auto';
  description?: string;
  /** ISO-8601 timestamp of the most recent message in the chat. */
  lastMessageAt?: string;
}

/** File-root summary returned by `listFileRoots` (transport Phase T17). */
export interface RemoteControlFileRoot {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId: string;
  label: string;
  /** Stable catalog classification. Absent on older hosts; do not infer it from labels. */
  rootKind?: ProtocolRemoteControlFileRoot['rootKind'];
  /** Absolute path on the user's machine; surfaced read-only for context. */
  absolutePath: string;
}

/**
 * Single rich content block carried inside a {@link RemoteControlChatMessage}'s
 * `parts` array. Tool calls, thinking blocks, and attachment frames are
 * surfaced here rather than concatenated into `text` so the renderer can
 * distinguish "model said X" from "model invoked tool Y" and so terminal
 * cancellation does not erase already-streamed prose (transport plan Phase
 * T3.2).
 *
 * The closed `kind` set is intentionally narrow; new block types MUST be
 * added here in lockstep with the projection layer.
 */
export interface RemoteControlChatPart {
  kind: 'tool_use' | 'tool_result' | 'thinking' | 'attachment' | 'image';
  /** Free-form per-part data; shape depends on `kind`. */
  data?: unknown;
}

/**
 * Canonical chat message shape used by both the wire (`portal.chat.event`
 * `message` field, snapshot `chatMessages` arrays) and the local
 * service-method return values listed in transport Phase T17.
 *
 * Projection rules (mirrored in the chat backend implementation):
 *
 * - User messages → `role: 'user'`, `status: 'complete'`.
 * - Assistant messages → `role: 'assistant'`.
 * - Streaming runtime deltas → `status: 'streaming'`.
 * - Terminal completion / success → `status: 'complete'`.
 * - Error / cancel → `status: 'failed'` or `status: 'cancelled'`.
 * - Text blocks join with blank lines into `text`.
 * - Tool / thinking blocks land in `parts` and MUST NOT erase `text`.
 *
 * `createdAtMs` is epoch-ms (not an ISO string) so the renderer can sort
 * messages without parsing timestamps; `updatedAtMs` is set on streaming
 * frames after each delta merge so consumers can derive "last activity".
 */
export interface RemoteControlChatMessage {
  messageId: string;
  chatId: string;
  role: 'user' | 'assistant' | 'system';
  status: 'streaming' | 'complete' | 'failed' | 'cancelled';
  text: string;
  /** Validated agent-sender display data of either kind; user rows only. */
  agentSent?: AgentSentInfo;
  /** Machine-readable failure classification supplied by the runtime. */
  errorCode?: string;
  /** Raw runtime failure detail retained separately from user-safe `text`. */
  errorMessage?: string;
  /** Tool / thinking blocks; must not erase `text` content. */
  parts?: RemoteControlChatPart[];
  createdAtMs: number;
  updatedAtMs?: number;
}

/**
 * Wire envelope for `portal.chat.event` (transport plan Phase T3.1). Each
 * envelope carries exactly one {@link RemoteControlChatMessage}; the wrapper
 * propagates the routing context (worktree vs. standalone scope, owning
 * workspace/worktree, chat thread) so the server cache can attach the row
 * to the right slice without re-deriving it from the message body.
 */
// ---------------------------------------------------------------------------
// Browser-side state projection
// ---------------------------------------------------------------------------

/**
 * Typed shell state returned by `GET /api/portal/sessions/[sessionId]/state`.
 *
 * The route projects raw cached-entity rows (and, where applicable,
 * `RemoteControlChatMessage` rows) into this shape so the browser can render the
 * portal shell without parsing untyped Prisma JSON. Empty arrays / records
 * are returned for sections that have not been hydrated yet.
 */
export interface RemoteControlScriptDescriptor {
  localId?: string;
  name: string;
  scriptKey: string;
  source?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  scriptName?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
}
/**
 * Browser-side projection of a cached `script_run` entity. Distinct from the
 * canonical {@link RemoteControlScriptRun} (transport Phase T11) which is the
 * service-method response carried by `listScriptRuns`. The projection
 * carries the rolling cached state that `applyRemoteControlEntity` writes into the
 * browser shell.
 */
export interface RemoteControlScriptRunProjection {
  localId?: string;
  name: string;
  scriptKey: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  scriptName?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
}
export interface RemoteControlHookDescriptor {
  localId?: string;
  name: string;
  hookKey: string;
  triggerName: string;
  source?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  /** Host-computed manual-run availability; absent means runnable. */
  runDisabled?: boolean;
  /** Host-computed explanation for `runDisabled`. */
  runDisabledReason?: string;
}
/**
 * Browser-side projection of a cached `hook_run` entity. See
 * {@link RemoteControlScriptRunProjection} for the rationale; the canonical
 * service-method response is {@link RemoteControlHookRun} (transport Phase T11).
 */
export interface RemoteControlHookRunProjection {
  localId?: string;
  name: string;
  hookKey: string;
  triggerName: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
}
export interface RemoteControlPlan {
  localId?: string;
  title: string;
  status: string;
  source?: string;
  /** See {@link RemoteControlPlanSummary.sourceFilePath}. */
  sourceFilePath?: string;
  content?: string;
  reviewStatus?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  steps?: Array<{ id: string; label: string; status: string }>;
}
export interface RemoteControlPipeline extends RemoteControlPipelineMetadata {
  localId?: string;
  pipelineId?: string;
  name: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}
/**
 * Browser-side projection of a cached `pipeline_run` entity. See
 * {@link RemoteControlScriptRunProjection} for the rationale; the canonical
 * service-method response is {@link RemoteControlPipelineRun} (transport Phase T11).
 */
export interface RemoteControlPipelineRunProjection {
  localId?: string;
  pipelineId?: string;
  pipelineLocalId?: string;
  pipelineName: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  outputTail?: string;
}
export interface RemoteControlChangedFiles {
  /** Relay-owned projection identity/version for stale diff cache matching. */
  revision?: string;
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  uncommitted: Array<{
    filePath: string;
    status: string;
    repoId?: string;
    repoName?: string;
  }>;
  committed: Array<{
    filePath: string;
    status: string;
    repoId?: string;
    repoName?: string;
  }>;
  notices?: RemoteControlChangedFilesNotice[];
  page?: {
    revision: string;
    uncommitted: RemoteControlChangedFilesGroupPage;
    committed: RemoteControlChangedFilesGroupPage;
  };
}
export interface RemoteControlDiffSnapshot {
  localId?: string;
  filePath: string;
  repoId?: string;
  patch: string;
  rangeLabel?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}
export interface RemoteControlPrStatus {
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  number?: number | null;
  url?: string;
  state?: string;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  checkStatus?: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
  checkDetails?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestCheckDetail[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  hasConflicts?: boolean;
  commentCount?: number;
  updatedAt?: string;
  /** Labels on the primary repo's PR. (CAN-1528 L2, lenient-read.) */
  labels?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestLabel[];
  /** Desktop-computed merge readiness. (CAN-1528 L2, lenient-read.) */
  mergeReady?: boolean;
  /** Per-repo PR statuses for multi-repo grouping. (CAN-1528 L2.) */
  repos?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestRepo[];
  /** Accumulated PR-creation feed. (CAN-1528 L2, lenient-read.) */
  creationProgress?: import('@canopy/protocol/remote-control/shell').RemoteControlPrCreationProgress;
}
/**
 * Browser-side projection of a cached `file_root` entity. See
 * {@link RemoteControlScriptRunProjection} for the rationale; the canonical
 * service-method response is {@link RemoteControlFileRoot} (transport Phase T11).
 */
export interface RemoteControlFileRootProjection {
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  label: string;
  rootKind?: RemoteControlFileRoot['rootKind'];
  absolutePath: string;
}
export interface RemoteControlFileTreeNode {
  name: string;
  isDir: boolean;
  /** This root folder is served from durable saved files while offline. */
  savedCopy?: true;
  /** The selected chat's own deliverables session folder. */
  currentSession?: true;
  /** Display-only context; never included in paths or keys. */
  secondaryLabel?: string;
}

/**
 * Browser-side projection of a cached `file_preview` entity. Distinct from
 * the canonical {@link RemoteControlFilePreview} (transport Phase T11) which is the
 * service-method response carried by `readFile` / `saveFile`. The projection
 * carries the rolling cached state that `applyRemoteControlEntity` writes into the
 * browser shell.
 */
export interface RemoteControlFilePreviewProjection {
  localId?: string;
  fileRootLocalId?: string;
  filePath: string;
  contents: string;
  truncated: boolean;
  modifiedAtMs?: number;
  unsupported?: boolean;
}

/**
 * Canonical wire payload for a cached `terminal_session` entity (transport
 * plan §1.5). Surfaces the structured terminal metadata the browser shell
 * uses to render the terminal panel, alongside the rolling `buffer` that
 * replaces ad-hoc lookups into the legacy `terminalBuffers` map. Emitters
 * MUST populate `localId` (the cached entity id) and `terminalLocalId`
 * (the PTY identifier the renderer uses for `portal.terminal.*` commands);
 * the two values are usually identical but the field is split so consumers
 * cannot conflate the two semantics.
 */
export interface RemoteControlTerminalSessionEntity {
  /** Local id of the cached `terminal_session` entity. */
  localId: string;
  /** PTY identifier used by `portal.terminal.*` command payloads. */
  terminalLocalId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  title?: string;
  cwd?: string;
  running?: boolean;
  exited?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  /** Rolling stdout/stderr buffer; mirrors {@link RemoteControlSessionShellState.terminalBuffers}. */
  buffer?: string;
}

/**
 * Canonical wire payload for a cached `chat_summary` entity (transport plan
 * §1.6). The `chat_summary` entity already exists in the closed
 * {@link RemoteControlEntityType} set; this type pins the canonical fields the
 * server's `applyRemoteControlEntity` projection consumes when ingesting summary
 * upserts over the existing `portal.state.delta` event channel. Per the
 * transport plan, no `portal.chat.summary.event` event type is added;
 * summary updates flow over `portal.state.delta` exclusively.
 */
export interface RemoteControlChatSummaryEntity {
  /** Desktop-owned unread flag; absent on older hosts. */
  hasUnread?: boolean;
  /** Cached entity localId; matches `chatId`. */
  localId: string;
  /** Local id of the chat thread this summary describes. */
  chatId: string;
  scope: 'worktree' | 'standalone' | 'app_advisor';
  queuedMessages?: import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[];
  inputDelivery?: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  /** Owning workspace local id (worktree-scoped chats only). */
  workspaceLocalId?: string;
  /** Owning worktree local id (worktree-scoped chats only). */
  worktreeLocalId?: string;
  title: string;
  description?: string;
  /**
   * True while the chat has an in-flight agent turn on the desktop (CAN-2525).
   * Mirrors `@canopy/protocol/remote-control/shell`. Omitted by desktops that predate the
   * field, so `undefined` means "unknown", not "idle".
   */
  turnActive?: boolean;
  /** Host-measured active-turn duration at summary projection time. */
  turnElapsedMs?: number;
  /** See the wire `RemoteControlChatSummaryEntity.settingApplication`. */
  settingApplication?: import('@canopy/protocol/remote-control/shell').RemoteControlChatSettingApplication;
  /** See the wire `RemoteControlChatSummaryEntity.turnSettings`. */
  turnSettings?: import('@canopy/protocol/remote-control/shell').RemoteControlChatTurnSettings;
  /**
   * Chat-level provider usage-limit banner state (CAN-2601). Mirrors the wire
   * `RemoteControlChatSummaryEntity.usageLimit`: present while the desktop shows its
   * composer usage-limit banner; omitted once dismissed or superseded there.
   */
  usageLimit?: RemoteControlChatUsageLimit;
  /**
   * Stable 0-based tab position — the authoritative tab-bar ordering key
   * (mirrors desktop order incl. manual reorders, never changes on chat
   * activity). Falls back to {@link createdAt} then `chatId`.
   */
  order?: number;
  /**
   * ISO-8601 timestamp of the chat's creation. Secondary ordering key (used
   * when {@link order} is absent). Distinct from {@link lastMessageAt} (recency).
   */
  createdAt?: string;
  /** ISO-8601 timestamp of the most recent message in the chat. */
  lastMessageAt?: string;
  /** Number of persisted transcript messages known to the desktop. */
  messageCount?: number;
  modelLabel?: string;
  /** Absent means manual for compatibility with older hosts. */
  modelSelectionMode?: 'auto';
  modelRoutingSupported?: true;
  providerType?: string;
  /** For multi-repo workspaces, the currently selected repo for this chat. */
  selectedRepoId?: string;
  /** True when this is the active chat for its scope (e.g. drives sidebar selection). */
  active?: boolean;
}

export interface RemoteControlTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/**
 * Per-chat TODO projection. The entity envelope uses `localId = chatId` and
 * the workspace-safe `${workspaceLocalId}:${worktreeLocalId}` parent.
 */
export interface RemoteControlChatTodoProjection {
  localId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatId: string;
  items: RemoteControlTodoItem[];
}

export interface RemoteControlSessionShellState {
  autoDeleteAttention?: import('@canopy/protocol/remote-control/shell/auto-delete-attention').AutoDeleteAttention[];
  workspaces: Array<{
    localId: string;
    name: string;
    rootPath?: string;
    /**
     * Mirrors `RemoteControlSessionShellState` in `@canopy/protocol/remote-control/shell` — the
     * canonical wire contract this shape duplicates. `'cowork'` workspaces have
     * no worktrees and must not be defaulted away.
     */
    type: 'single-repo' | 'multi-repo' | 'cowork';
    /** Backend owning this record; rows are authoritative where they exist. */
    backend?: RemoteControlRowBackend;
    /** Resolved deletion-retention window; absent when the desktop did not supply it. */
    archiveRetentionDays?: number;
    archivedContainerCount?: number;
    color?: string;
    temporary?: boolean;
    hidden?: boolean;
    alwaysShow?: boolean;
    order?: number;
  }>;
  worktrees: Array<{
    localId: string;
    workspaceLocalId: string;
    branch: string;
    label?: string;
    /** Backend this row's work executes on. */
    backend?: RemoteControlRowBackend;
    hidden?: boolean;
    order?: number;
    status?: string;
    busy?: boolean;
    createdAt?: string;
    scriptStatus?: 'running';
    hookStatus?: 'running';
  }>;
  chatProjects: Array<{ localId: string; name: string; createdAt?: string }>;
  standaloneChats: Array<{
    localId: string;
    projectLocalId: string;
    title: string;
    description?: string;
    modelLabel?: string;
    lastMessageAt?: string;
    hasActiveChat?: boolean;
    hasUnread?: boolean;
  }>;
  scriptDescriptors: RemoteControlScriptDescriptor[];
  scriptRuns: RemoteControlScriptRunProjection[];
  hookDescriptors: RemoteControlHookDescriptor[];
  hookRuns: RemoteControlHookRunProjection[];
  mcpServers: import('@canopy/protocol/remote-control/shell').RemoteControlMcpServerEntity[];
  plans: RemoteControlPlan[];
  pipelines: RemoteControlPipeline[];
  pipelineRuns: RemoteControlPipelineRunProjection[];
  chatMessages: RemoteControlChatMessageView[];
  chatSummaries: RemoteControlChatSummaryEntity[];
  todoLists?: RemoteControlChatTodoProjection[];
  /** Cached `background_process` rows (turn-state phase 41e). */
  backgroundProcesses?: RemoteControlBackgroundProcessEntity[];
  watchers?: import('@canopy/protocol/remote-control/shell').RemoteControlWatcherEntity[];
  /**
   * Canonical projection of cached `terminal_session` entity rows
   * (transport plan §1.5). Surfaces the structured terminal metadata
   * `applyRemoteControlEntity` builds when ingesting a `terminal_session` upsert.
   */
  terminalSessions: RemoteControlTerminalSessionEntity[];
  /**
   * Legacy compatibility map keyed by `terminalLocalId`. Retained alongside
   * {@link RemoteControlSessionShellState.terminalSessions} so older renderer code
   * paths and ingestion handlers continue to function during rollout.
   */
  terminalBuffers: Record<string, string>;
  changedFiles: Record<string, RemoteControlChangedFiles>;
  diffSnapshots: Record<string, RemoteControlDiffSnapshot>;
  prStatuses: Record<string, RemoteControlPrStatus>;
  fileRoots: RemoteControlFileRootProjection[];
  fileTree: Record<string, RemoteControlFileTreeNode[]>;
  filePreviews: Record<string, RemoteControlFilePreviewProjection>;
  refreshing: boolean;
  connectionStatus: RemoteControlConnectionStatus;
}

export type RemoteControlShellState = RemoteControlSessionShellState;
