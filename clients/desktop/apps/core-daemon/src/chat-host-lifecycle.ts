import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  type CoreChatVisualStageResult,
} from '@canopy/protocol/canopy-core';
import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import {
  markerRevisionOf,
  raiseMarker,
} from '@canopy/core-runtime/node/chat/state/services/chat-markers';
import { projectChatFork } from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  CHAT_SET_MODEL_REJECTION_REASONS,
  ChatSetModelRejectedError,
  assertChatSetModelGuards,
  hasChatPersistentEffort,
  isTerminalBackedChatInterfaceMode,
  reduceChatSetModelTab,
  type ChatSetModelNoticeInput,
  type ModelHarness,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { ChatStateRevisionConflictError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { withChatArchiveEffects } from '@canopy/core-runtime/node/chat/archive-effects';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isValidId, validateId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { normalizeAgentModelConfig } from '@canopy/protocol/agent-model-config';
import { isApprovalMode } from '@canopy/protocol/approval-policy';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatArchiveParamsSchema,
  CoreChatDeleteParamsSchema,
  daemonChatReplacement,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  canonicalizeAgentModelConfig,
  codexSpeedFastMode,
} from '@canopy/protocol/codex-speed';
import { stableStringify } from '@canopy/protocol/plans';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import {
  isChatThinkingLevel,
  isThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  archiveActionIds,
  archiveRevokesSecrets,
  closedChatTargets,
  commitRestoreArchive,
  createDaemonChatArchiveEffects,
  DAEMON_CHAT_ARCHIVE_REASONS,
  prepareChatClose,
  type ArchiveCommitContext,
  type DaemonChatArchivePorts,
} from './chat-host-archive';
import {
  CoworkAddressUnavailableError,
  projectChatAddress,
  readCoworkWorkspaceId,
  unservedForkFields,
} from './chat-host-fork';
import {
  DAEMON_CHAT_PATCH_GUARD_REASONS,
  invalidPatchReason,
  mainOwnedPatchReason,
  patchMutation,
  rejectPlanDeliveryMutations,
  unservedPatchFields,
} from './chat-host-lifecycle-updates';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonToArchivedChatSummary } from './chat-host-ports';
import {
  type DaemonChatCommandFingerprints,
  wrapChatModuleWithSharedCommandFingerprints,
} from './chat-host-queue';
import { getProviderForModel } from './chat-repository-port';
import {
  resolveConfinedChatFile,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  daemonChatExecutionUncomposed,
  type DaemonChatLiveSessions,
} from './chat-host-sessions';
import type { DaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import { normalizeChatTabPluginSelections } from '@canopy/core-runtime/node/preferences/domain';
import {
  CORE_CHAT_DAEMON_SEED_FIELDS,
  CoreChatSourceBannerSeedSchema,
  isCoreChatDaemonSeedTranscript,
} from '@canopy/protocol/canopy-core';

/**
 * The chat lifecycle writes (CAN-9199 S20) on the daemon chat host:
 * `core.chat.create` and `core.chat.update`, over the host's
 * `ChatStateV2Repository`, for the actions whose whole effect is a chat
 * state commit.
 *
 * - Ownership: every call first asks the compiled rows whether the daemon
 *   writes the chat storage namespaces. While the rows keep Electron main the
 *   writer, every call refuses `capability_unavailable` with
 *   `details.reason: 'ownership'` before any I/O.
 * - Actions: only the served actions run. The rest refuse
 *   `capability_unavailable` with `details.reason: 'action_unserved'`.
 *   CAN-9199 S28 serves the settings patch's pure fields, the approval mode
 *   commit and the terminal plan delivery refusal
 *   (`chat-host-lifecycle-updates.ts`). Credits routing (the account's
 *   billing) and the cloud create fields refuse `details.reason: 'unserved'`
 *   and name the fields, as the desktop core refuses the web core's fields.
 * - CAN-9199 B2-B: `chat.create_file_tab` (an empty tab, or a `fileRef`
 *   confined to its root in the scope's file-root catalog,
 *   `chat-host-file-roots.ts`), a create's plain seed (a title and an empty
 *   transcript; a secret-bearing seed refuses, CAN-9055) and its plugin
 *   selections, and `chat.set_model` and the live side of settings and
 *   approval changes through `DaemonChatLiveSessions` (CAN-9909 8-C C/D).
 *   Without that port a model change or a plugin selection change refuses
 *   `execution_uncomposed` before any write.
 * - Scopes: workflow assistant scopes refuse `permission_denied`; a create
 *   in a Bot, plan-explore or code-review project refuses, as those surfaces
 *   admit chats through Electron main. Every scope then passes the chat
 *   reads' confinement (CAN-9199 S11b) before the repository runs.
 * - Outcomes follow the desktop core: one command id has one outcome (the
 *   repository's receipt), a stale expected revision answers `conflict`, a
 *   missing chat answers `not_found`. A repository failure answers
 *   `rejected` with a fixed reason, never a host message.
 *
 * `core.chat.fork` (CAN-9199 S21) commits an ordinary fork in the source's
 * scope, as the desktop's `forkTabCommit`, in one transaction under the
 * scope's lock: source and fork share a scope, so no second lock is taken.
 * Fields whose effects live in Electron main refuse `details.reason:
 * 'unserved'` (`chat-host-fork.ts`), and Bot, plan-explore and code-review
 * projects refuse `surface_unserved`, as their Primary chat protection and
 * handoff run in Electron main.
 *
 * `core.chat.archive` and `core.chat.delete` (CAN-9199 S23) commit as the
 * desktop core's close, bulk close and restore for a non-workflow scope,
 * under the same ownership, key, scope and outcome rules, then run
 * core-runtime's `withChatArchiveEffects` over the daemon's bookkeeping
 * ports (`chat-host-archive.ts`). Bot, plan-explore, code-review and
 * shared-container viewer projects refuse `surface_unserved`. An empty
 * resolved replacement shares the close's revision. Transcript/file seeds
 * and web revisions refuse `unserved`. Main supplies the close hooks.
 */

/** The lifecycle instructions this module registers, sorted. */
export const DAEMON_CHAT_LIFECYCLE_OPERATIONS = [
  'core.chat.create',
  'core.chat.fork',
  'core.chat.update',
  'core.chat.visual.stage',
] as const;

export const DAEMON_CHAT_LIFECYCLE_MODULE = 'core.daemon.chat-lifecycle';

/**
 * The grant the launching desktop's proven peer gets where the module is
 * composed. Never a window, the owner, the CLI or another peer.
 */
export const DAEMON_CHAT_LIFECYCLE_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.chat.write'];

/**
 * The `core.chat.update` actions this module commits. CAN-9199 S28 adds
 * `chat.patch_tab_settings` (served fields only), `chat.set_approval_mode`
 * and `chat.reject_plan_implementation_delivery`
 * (`chat-host-lifecycle-updates.ts`).
 */
export const DAEMON_CHAT_UPDATE_SERVED_ACTIONS = [
  'chat.activate_tab',
  'chat.dismiss_attention',
  'chat.mark_all_archives_read',
  'chat.mark_archive_read',
  'chat.mark_read',
  'chat.mark_unread',
  'chat.patch_tab_settings',
  'chat.reject_plan_implementation_delivery',
  'chat.reorder_tabs',
  'chat.set_approval_mode',
  'chat.set_model',
] as const;

/**
 * What each unserved lifecycle action needs that lives in Electron main.
 * CAN-9199 B2-B serves the last two, `chat.set_model` (over the live session
 * port) and `chat.create_file_tab` (over the file-root catalog).
 */
export const DAEMON_CHAT_UNSERVED_ACTION_REQUIRES: Readonly<
  Record<string, string>
> = {};

/** The settings fields a live session applies (CAN-9199 B2-B). */
const LIVE_SETTINGS_FIELDS: ReadonlySet<string> = new Set([
  'codexFastModeEnabled',
  'deferredToolsAllowed',
  'interfaceMode',
  'modelConfig',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'thinkingLevel',
]);

/** Approval modes by authority, least first. */
function approvalRank(mode: string): number {
  return ['ask', 'auto', 'full-access'].indexOf(mode);
}

/** The `core.chat.create` actions this module commits. */
export const DAEMON_CHAT_CREATE_SERVED_ACTIONS = [
  'chat.create_file_tab',
  'chat.create_tab',
] as const;

/**
 * The plugin-defaults layering stamp a new chat on an inheriting surface
 * carries (`INHERITED_PLUGIN_DEFAULTS_VERSION` in desktop-shared, which the
 * daemon may not import). The S20 golden pins the two equal.
 */
export const DAEMON_CHAT_INHERITED_PLUGIN_DEFAULTS_VERSION = 1;

/** The chat storage the lifecycle writes. */
const CHAT_WRITE_NAMESPACES = [
  'chat_storage_v2',
  'chat_storage_manifests',
] as const;

/**
 * The reasons this module answers. A replayed receipt's reason crosses the
 * wire only when it is one of these; a stored reason from another host
 * (a raw exception message, perhaps with a host path) is replaced by its
 * outcome's fixed reason.
 */
const REASON_CHAT_CHANGED = 'The chat changed since this command read it.';
const REASON_NOT_SAVED = 'The chat change was not saved.';
const REASON_KEY_REUSED =
  'This idempotency key was used with other parameters.';
const REASON_SCOPE_HAS_CHAT = 'The scope already has a chat';
const REASON_TOMBSTONED = 'The tab id is tombstoned';
const REASON_FORK_TOMBSTONED = 'The fork target id is tombstoned';
const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  ...DAEMON_CHAT_ARCHIVE_REASONS,
  ...DAEMON_CHAT_PATCH_GUARD_REASONS,
  ...Object.values(CHAT_SET_MODEL_REJECTION_REASONS),
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_KEY_REUSED,
  REASON_SCOPE_HAS_CHAT,
  REASON_TOMBSTONED,
  REASON_FORK_TOMBSTONED,
]);

/** A stored receipt's reason as this module may answer it. */
function portableReason(
  outcome: string,
  reason: string | undefined,
): string | undefined {
  if (reason !== undefined && PORTABLE_REASONS.has(reason)) return reason;
  if (outcome === 'conflict') return REASON_CHAT_CHANGED;
  if (outcome === 'rejected') return REASON_NOT_SAVED;
  return undefined;
}

/** Command keys bound to their params, oldest evicted (the desktop's bound). */
const MAX_BOUND_COMMAND_KEYS = 4_096;

/** Bound on a title or model string, as the desktop's command validation. */
const MAX_TEXT_LENGTH = 512 * 1024;

type CreateParams = CanopyInstructionParams<'core.chat.create'>;
type UpdateParams = CanopyInstructionParams<'core.chat.update'>;
type LifecycleResult = CanopyInstructionResult<'core.chat.update'>;
type CreateResult = CanopyInstructionResult<'core.chat.create'>;
type CreateTabAction = Extract<
  CreateParams['action'],
  { type: 'chat.create_tab' }
>;
type CreateFileTabAction = Extract<
  CreateParams['action'],
  { type: 'chat.create_file_tab' }
>;
type SetModelAction = Extract<
  UpdateParams['action'],
  { type: 'chat.set_model' }
>;
type UpdateAction = UpdateParams['action'];
type ForkParams = CanopyInstructionParams<'core.chat.fork'>;
type ForkResult = CanopyInstructionResult<'core.chat.fork'>;
type ArchiveParams = CanopyInstructionParams<'core.chat.archive'>;
type DeleteParams = CanopyInstructionParams<'core.chat.delete'>;
type ArchiveOrDeleteResult = CanopyInstructionResult<'core.chat.archive'>;
/** The snapshot `withChatArchiveEffects` reads through its port. */
type ArchiveStateSnapshot = Awaited<
  ReturnType<
    NonNullable<
      ReturnType<Parameters<typeof withChatArchiveEffects>[1]>
    >['getState']
  >
>;
type LifecycleParams =
  | CreateParams
  | UpdateParams
  | ArchiveParams
  | DeleteParams
  | ForkParams;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type TransactOptions = Parameters<ChatStateV2Repository['transactWith']>[2];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonChatLifecycleModuleOptions {
  /** The composed chat repository once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** The compiled ownership rows the chat host was composed with. */
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  /** The archive host ports (CAN-9199 S23); none composes secret revocation. */
  readonly archive?: DaemonChatArchivePorts;
  /** Logs an archive bookkeeping failure; never throws. */
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * The chat host's command-key store shared with the queue module (CAN-9199
   * S29a), so a command id reused across lifecycle and queue instructions
   * conflicts instead of replaying another operation's receipt.
   */
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  /** Live provider sessions (CAN-9909 8-C C/D); none in this build. */
  readonly liveSessions?: DaemonChatLiveSessions;
  /** Owner-channel model-change pre/post hooks (CAN-9908). */
  readonly modelChangeHooks?: DaemonChatModelChangeHooks;
  /** The scopes' file-root catalog, for file references (CAN-9199 B2-B). */
  readonly fileRoots?: DaemonChatFileRoots;
  /**
   * Wraps the module before it is served: the chat host passes the S27a
   * scope admission (`wrapChatModuleWithScopeAdmission`) here, so the
   * composed module still traces to this factory. It wraps outside the
   * shared command keys, so a fenced scope's answer binds no command key.
   */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

function unavailable(
  reason: string,
  message: string,
  details: Record<string, string | string[]> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

/** The web core's create fields and revision; the daemon, like desktop, serves none. */
function unservedCreateFields(params: CreateParams): string[] {
  const { action } = params;
  return [
    ...(params.revision === undefined ? [] : ['revision']),
    ...(action.type === 'chat.create_tab'
      ? [
          ...(
            [
              'aiCreditsRouting',
              'sidebarItemGroupId',
              'modelSelectionMode',
              'cloudWorktreeId',
            ] as const
          )
            .filter((field) => action[field] !== undefined)
            .map((field) => `action.${field}`),
          ...(action.modelConfig?.thinkingLevel === null
            ? ['action.modelConfig.thinkingLevel']
            : []),
          ...unservedSeedFields(action),
        ]
      : []),
  ];
}

/** Whether a seed field names a secret (CAN-9055: secrets stay with Electron main). */
const SECRET_FIELD = /secret/i;

/**
 * A create's seed fields the daemon does not serve. A plain seed carries only
 * `CORE_CHAT_DAEMON_SEED_FIELDS` with an empty transcript, or with a PR
 * status bar chat's one source banner message (CAN-9912 L6,
 * `isCoreChatDaemonSeedTranscript`): any other seeded transcript or provider
 * session is admitted only by Electron main.
 */
function unservedSeedFields(action: CreateTabAction): string[] {
  const seed = action.seedTab;
  if (seed === undefined) return [];
  if (typeof seed !== 'object' || seed === null || Array.isArray(seed))
    return ['action.seedTab'];
  const secrets = Object.keys(seed).filter((key) => SECRET_FIELD.test(key));
  if (secrets.length > 0)
    throw unavailable(
      'secret_seed',
      'The daemon does not create chats that carry secrets.',
      { unsupported: secrets.map((key) => `action.seedTab.${key}`) },
    );
  return Object.entries(seed)
    .filter(
      ([key, value]) =>
        !(CORE_CHAT_DAEMON_SEED_FIELDS as readonly string[]).includes(key) ||
        (key === 'messages' && !isCoreChatDaemonSeedTranscript(value)) ||
        (key === 'title' && typeof value !== 'string') ||
        (key === 'id' && value !== action.tabId),
    )
    .map(([key]) => `action.seedTab.${key}`);
}

/** An unserved action's refusal details: the action and what it needs. */
function unservedActionDetails(action: string): Record<string, string> {
  const requires = DAEMON_CHAT_UNSERVED_ACTION_REQUIRES[action];
  return { action, ...(requires !== undefined && { requires }) };
}

function readId(value: string, label: string): string {
  try {
    validateId(value, label);
  } catch {
    throw invalid(`Invalid ${label}.`);
  }
  return value;
}

function readBounded(value: string | undefined, label: string): void {
  if (value !== undefined && value.length > MAX_TEXT_LENGTH)
    throw invalid(`${label} must be a bounded string.`);
}

/**
 * Whether the daemon archives, restores or closes chats here: not where a
 * new chat is refused, nor the reserved viewer scope.
 */
function surfaceAdmitsDaemonArchive(projectId: string): boolean {
  return (
    surfaceAdmitsDaemonCreate(projectId) &&
    !isSharedContainerViewerScope(projectId)
  );
}

/** Workflow assistant scopes are managed only where their owner check runs. */
export function assertScopeServed(scope: ScopeKey): void {
  const project = scope.projectId.toLowerCase();
  const worktree = scope.worktreeId.toLowerCase();
  if (
    project === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not managed here.',
      retry: { kind: 'never' },
    });
}

/**
 * Whether a new chat here inherits the global plugin defaults: not a Bot,
 * plan-explore, code-review or pipeline editor chat. Those surfaces admit
 * new chats through Electron main, so the daemon creates none there.
 */
function surfaceAdmitsDaemonCreate(projectId: string): boolean {
  const folded = projectId.toLowerCase();
  return (
    !isBotProjectId(projectId) &&
    !isBotProjectId(folded) &&
    folded !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    folded !== CODE_REVIEW_CHAT_PROJECT_ID &&
    folded !== PIPELINE_EDITOR_PROJECT_ID &&
    // Reserved: no workspace may use the retired viewer's ID.
    !isSharedContainerViewerScope(projectId)
  );
}

/** The reserved former shared-container viewer project, in any letter case. */
function isSharedContainerViewerScope(projectId: string): boolean {
  return projectId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID;
}

/** A chat someone can type in: not a file tab and not read-only. */
function isEditableTab(tab: PersistedTab | undefined): boolean {
  return tab !== undefined && tab.kind !== 'file' && tab.readOnly !== true;
}

function tabProvider(
  tab: PersistedTab | undefined,
): PersistedTab['providerType'] | undefined {
  if (!tab || tab.kind === 'file') return undefined;
  return (
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined)
  );
}

/**
 * The desktop's rule: only commands that discard, replace or reorder state
 * check a stale revision; metadata patches commute with newer commits.
 */
function expectedRevisionOf(
  params: LifecycleParams,
): { expectedRevision: number } | Record<string, never> {
  const action = params.action;
  // The desktop's `requiresExpectedRevision`: closes, archives and restores
  // discard or replace state, as a reorder does.
  if (
    action.type !== 'chat.reorder_tabs' &&
    action.type !== 'chat.archive_tab' &&
    action.type !== 'chat.restore_archive' &&
    action.type !== 'chat.close_tab' &&
    action.type !== 'chat.close_tabs'
  )
    return {};
  const expected = params.expectedTabRevision ?? params.expectedRevision;
  return expected === undefined ? {} : { expectedRevision: expected };
}

/**
 * Refuses an acknowledgement that didn't see the chat as it is now
 * (CAN-7866): its marker revision and its committed transcript revision.
 */
function assertAcknowledgementSawMarker(
  tab: PersistedTab,
  seen: { readonly marker?: number; readonly transcript?: number },
): void {
  const marker = markerRevisionOf(tab);
  if (seen.marker !== undefined && seen.marker !== marker)
    throw new ChatStateRevisionConflictError(seen.marker, marker);
  const transcript = tab.transcript?.transcriptRevision ?? 0;
  if (seen.transcript !== undefined && seen.transcript !== transcript)
    throw new ChatStateRevisionConflictError(seen.transcript, transcript);
}

/**
 * The longest id a new chat may have, in UTF-8 bytes, as Electron main's
 * `NEW_ID_MAX_LENGTH` (CAN-9256): a chat's id names its transcript files.
 */
export const DAEMON_CHAT_NEW_ID_MAX_BYTES = 128;

/** Refuses a new chat id over the cap, as main's `assertNewChatIdsWithinCap`. */
function assertNewChatIdWithinCap(field: string, value: string): void {
  const length = Buffer.byteLength(value, 'utf8');
  if (length > DAEMON_CHAT_NEW_ID_MAX_BYTES)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `A new chat's ID can be at most ${String(DAEMON_CHAT_NEW_ID_MAX_BYTES)} bytes.`,
      details: {
        reason: 'id-too-long',
        field,
        max: DAEMON_CHAT_NEW_ID_MAX_BYTES,
        length,
      },
      retry: { kind: 'never' },
    });
}

/** A model change's effort level; one this host does not know is refused, never coerced. */
function readSetModelThinkingLevel(
  value: string,
): NonNullable<PersistedTab['thinkingLevel']> {
  if (!isChatThinkingLevel(value))
    throw invalid('action.settings.thinkingLevel is unsupported.');
  return value;
}

function validateCreate(action: CreateTabAction, replacement = false): void {
  assertNewChatIdWithinCap('tabId', action.tabId);
  readId(action.tabId, 'action.tabId');
  if (action.selectedRepoId !== undefined)
    readId(action.selectedRepoId, 'action.selectedRepoId');
  readBounded(action.title, 'action.title');
  readBounded(action.model, 'action.model');
  readBounded(action.defaultStampModel, 'action.defaultStampModel');
  const config = action.modelConfig;
  if (config) {
    const validThinking = replacement ? isChatThinkingLevel : isThinkingLevel;
    if (
      config.thinkingLevel !== undefined &&
      config.thinkingLevel !== null &&
      !validThinking(config.thinkingLevel)
    )
      throw invalid('action.modelConfig.thinkingLevel is unsupported.');
    if (
      config.speed !== undefined &&
      typeof config.fastMode === 'boolean' &&
      config.fastMode !== codexSpeedFastMode(config.speed)
    )
      throw invalid(
        'action.modelConfig.fastMode contradicts action.modelConfig.speed.',
      );
  }
  if (action.approvalMode !== undefined && !isApprovalMode(action.approvalMode))
    throw invalid('action.approvalMode is unsupported.');
}

/** The new tab a served create commits, as the desktop core builds it. */
function createdTab(
  action: CreateTabAction,
  createdAt: string,
  replacement = false,
): PersistedTab {
  const normalized = replacement
    ? normalizeAgentModelConfig(action.modelConfig, 'chat')
    : normalizeAgentModelConfig(action.modelConfig);
  const modelConfig = normalized
    ? canonicalizeAgentModelConfig(normalized)
    : undefined;
  const seedTitle = (action.seedTab as { title?: unknown } | undefined)?.title;
  // A served seed's transcript is empty or one source banner (CAN-9912 L6).
  const seed: unknown = action.seedTab;
  const banner = CoreChatSourceBannerSeedSchema.safeParse(
    typeof seed === 'object' && seed !== null && 'messages' in seed
      ? seed.messages
      : undefined,
  );
  const tab: PersistedTab = {
    id: action.tabId,
    title:
      action.title?.trim() ||
      (typeof seedTitle === 'string' && seedTitle.trim()) ||
      'New chat',
    createdAt,
    messages: banner.success ? [...banner.data] : [],
    ...(action.providerType && { providerType: action.providerType }),
    ...(action.model && { model: action.model }),
    ...(action.defaultStampModel && {
      defaultStampModel: action.defaultStampModel,
    }),
    ...(modelConfig && { modelConfig }),
    ...(action.planMode && { planMode: true }),
    ...(action.proposalMode &&
      action.proposalMode !== 'optional' && {
        proposalMode: action.proposalMode,
      }),
    ...(typeof action.deferredToolsAllowed === 'boolean' && {
      deferredToolsAllowed: action.deferredToolsAllowed,
    }),
    ...(action.interfaceMode && { interfaceMode: action.interfaceMode }),
    ...(action.selectedRepoId && { selectedRepoId: action.selectedRepoId }),
    ...(action.approvalMode &&
      isApprovalMode(action.approvalMode) && {
        approvalMode: action.approvalMode,
      }),
    ...(action.pluginSelections !== undefined && {
      pluginSelections: replacement
        ? desktopSharedPluginSelectionsNormalizer(action.pluginSelections)
        : normalizeChatTabPluginSelections(action.pluginSelections),
    }),
    inheritedPluginDefaultsVersion:
      DAEMON_CHAT_INHERITED_PLUGIN_DEFAULTS_VERSION,
    ...(typeof action.subscriptionBillingOverride === 'boolean' && {
      subscriptionBillingOverride: action.subscriptionBillingOverride,
    }),
  };
  return tab;
}

/** The ids an update action names, checked before any I/O. */
function validateUpdate(action: UpdateAction): void {
  switch (action.type) {
    case 'chat.activate_tab':
      readId(action.tabId, 'action.tabId');
      return;
    case 'chat.reorder_tabs':
      action.tabIds.forEach((tabId, index) =>
        readId(tabId, `action.tabIds[${String(index)}]`),
      );
      return;
    case 'chat.mark_read':
    case 'chat.mark_unread':
    case 'chat.dismiss_attention':
      readId(action.chatId, 'action.chatId');
      return;
    case 'chat.mark_archive_read':
      readId(action.archiveEntryId, 'action.archiveEntryId');
      return;
    case 'chat.patch_tab_settings': {
      readId(action.tabId, 'action.tabId');
      if (action.patch.selectedRepoId)
        readId(action.patch.selectedRepoId, 'action.patch.selectedRepoId');
      const reason = invalidPatchReason(action);
      if (reason !== undefined) throw invalid(reason);
      return;
    }
    case 'chat.set_approval_mode':
      readId(action.tabId, 'action.tabId');
      if (!isApprovalMode(action.approvalMode))
        throw invalid('action.approvalMode is unsupported.');
      return;
    case 'chat.set_model':
      readId(action.tabId, 'action.tabId');
      readBounded(action.model ?? undefined, 'action.model');
      if (action.autoRoutedMessageId !== undefined)
        readId(action.autoRoutedMessageId, 'action.autoRoutedMessageId');
      if (action.publishGuardId !== undefined)
        readId(action.publishGuardId, 'action.publishGuardId');
      if (action.settings)
        readSetModelThinkingLevel(action.settings.thinkingLevel);
      return;
    case 'chat.reject_plan_implementation_delivery':
      readId(action.chatId, 'action.chatId');
      readId(action.userMessageId, 'action.userMessageId');
      return;
    default:
      return;
  }
}

/**
 * The daemon chat host's lifecycle write module (CAN-9199 S20). Composed by
 * `composeDaemonChatHost` beside the reads; its handlers refuse until the
 * host's start composes the repository.
 */
export function createDaemonChatLifecycleModule(
  options: DaemonChatLifecycleModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  /**
   * Each chat command key (scope and command id) bound to the operation and
   * params it first ran with, whichever caller sent it, as the desktop's
   * `ChatCommandKeyFingerprints` (CAN-4110 D8). Held claims count, so a
   * failed attempt never unbinds one that succeeded or still runs.
   */
  const bindings = new Map<
    string,
    {
      fingerprint: string;
      holders: number;
      /** The attempt still running under this key, which a retry joins. */
      inFlight?: Promise<LifecycleResult>;
      /**
       * The settled outcome, no-ops included: an empty commit stores no
       * receipt, so a retry answers this rather than run on later state.
       */
      settled?: LifecycleResult;
    }
  >();

  const requireDaemonWriter = (): void => {
    for (const namespace of CHAT_WRITE_NAMESPACES) {
      if (!evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed)
        throw unavailable(
          'ownership',
          'The daemon does not write chat storage under the current ownership rows.',
          { namespace },
        );
    }
  };

  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    return repository;
  };

  /** Scope id checks and S11b confinement, before any repository I/O. */
  const confine = async (scope: ScopeKey): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const result = (
    params: LifecycleParams,
    revision: number,
    outcome: LifecycleResult['outcome'],
    details: Partial<
      Pick<LifecycleResult, 'reason' | 'entityId' | 'refusal' | 'archivedAt'>
    > = {},
  ): LifecycleResult => ({
    commandId: params.commandId,
    revision,
    outcome,
    ...details,
  });

  /**
   * A repository failure as the desktop core answers it: a stale revision is
   * `conflict`, a Primary chat refusal is `rejected` with its refusal. A
   * scope or storage error is typed; anything else is `rejected` with a fixed
   * reason, so no host path or message reaches the wire.
   */
  const failure = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    error: unknown,
  ): Promise<LifecycleResult> => {
    // The scope revision, as the desktop answers: an acknowledgement's
    // conflict carries a marker or transcript counter, not the revision.
    const revision = await repository.getRevision(scope).catch(() => 0);
    if (error instanceof ChatStateRevisionConflictError)
      return result(params, revision, 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (error instanceof PrimaryChatProtectedError)
      return result(params, revision, 'rejected', {
        reason: error.message,
        refusal: error.refusal,
      });
    try {
      translateChatReadError(error, 'list');
    } catch (typed) {
      if (
        typed instanceof CanopyOperationError &&
        typed.payload.kind !== 'internal'
      )
        throw typed;
    }
    return result(params, revision, 'rejected', {
      reason: REASON_NOT_SAVED,
    });
  };

  /**
   * One command id has one outcome: the repository's receipt answers a
   * replay, and a stale expected revision answers `conflict`, before the
   * action runs. The receipt carries the request's binding (operation and
   * canonical params), so after a restart a reused key under another
   * operation, other params, or another module's receipt conflicts instead
   * of replaying work this request never did.
   */
  const run = async (
    params: LifecycleParams,
    fingerprint: string,
    commit: (
      repository: ChatStateV2Repository,
      scope: ScopeKey,
      options: TransactOptions,
    ) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> => {
    const scope = {
      projectId: params.projectId,
      worktreeId: params.worktreeId,
    };
    await confine(scope);
    const repository = requireRepository();
    try {
      const receipt = await repository.getReceipt(scope, params.commandId);
      // A create a desktop host prepared carries a fingerprint this host
      // cannot check, so its key conflicts here rather than replaying. A
      // queue receipt (CAN-9199 S29a) belongs to another module, and a
      // lifecycle receipt replays only under the request that wrote it. A
      // message send's receipt (CAN-9199 S31a: it names the sent message, or
      // is a portal send) belongs to the messaging module.
      if (
        receipt?.createRequestFingerprint !== undefined ||
        receipt?.queueRequestFingerprint !== undefined ||
        receipt?.messageId !== undefined ||
        receipt?.portalSend !== undefined ||
        (receipt?.lifecycleRequestFingerprint !== undefined &&
          receipt.lifecycleRequestFingerprint !== fingerprint)
      )
        return result(params, await repository.getRevision(scope), 'conflict', {
          reason: REASON_KEY_REUSED,
        });
      if (receipt && receipt.retryAttempt === undefined) {
        const reason = portableReason(receipt.outcome, receipt.reason);
        return result(
          params,
          receipt.revision,
          receipt.outcome === 'applied' ? 'already_applied' : receipt.outcome,
          {
            ...(reason !== undefined && { reason }),
            ...(receipt.entityId !== undefined && {
              entityId: receipt.entityId,
            }),
            // An archive's replay keeps its fence (CAN-5848): the archive
            // bookkeeping skips a chat whose archive is newer.
            ...(receipt.archivedAt !== undefined && {
              archivedAt: receipt.archivedAt,
            }),
          },
        );
      }
      const revision = await repository.getRevision(scope);
      const expected = expectedRevisionOf(params);
      if (
        expected.expectedRevision !== undefined &&
        expected.expectedRevision !== revision
      )
        return result(params, revision, 'conflict', {
          reason: REASON_CHAT_CHANGED,
        });
      return await commit(repository, scope, {
        source: 'renderer-command',
        mutationId: params.commandId,
        commandResult: {
          commandId: params.commandId,
          outcome: 'applied',
          lifecycleRequestFingerprint: fingerprint,
        },
        ...expected,
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      return failure(repository, scope, params, error);
    }
  };

  /** The transaction's receipt names the chat the command changed. */
  const forEntity = (
    params: LifecycleParams,
    transact: TransactOptions,
    entityId: string,
  ): TransactOptions => ({
    ...transact,
    commandResult: {
      ...transact.commandResult,
      commandId: params.commandId,
      outcome: 'applied',
      entityId,
    },
  });

  /** Commits fixed mutations, as the desktop's `commit`. */
  const commitMutations = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    transact: TransactOptions,
    mutations: ChatMutation[],
  ): Promise<LifecycleResult> => {
    const committed = await repository.transact(scope, mutations, transact);
    return result(
      params,
      committed.revision,
      committed.applied ? 'applied' : 'already_applied',
    );
  };

  /** Replaces one live tab with its patch, as the desktop's `patchWholeTab`. */
  const patchTab = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: LifecycleParams,
    transact: TransactOptions,
    tabId: string,
    patch: (tab: PersistedTab) => PersistedTab,
  ): Promise<LifecycleResult> => {
    const committed = await repository.transactWith(
      scope,
      (current) => {
        const tab = current.tabsFile.tabs.find(({ id }) => id === tabId);
        return tab ? [{ type: 'tab.created', tab: patch(tab) }] : [];
      },
      { ...forEntity(params, transact, tabId), chatIds: [tabId] },
    );
    // Read and attention clears are desired-state patches: an absent chat
    // already satisfies them.
    if (!committed.state.tabsFile.tabs.some(({ id }) => id === tabId))
      return result(params, committed.revision, 'already_applied');
    return result(params, committed.revision, 'applied', { entityId: tabId });
  };

  const live = options.liveSessions;

  /** A live session call before a commit; its failure is typed and host-free. */
  const liveSync = async (call: () => Promise<void>): Promise<void> => {
    try {
      await call();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The live chat session did not take the change.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    }
  };

  const toModelHarness = (
    value: string | undefined,
  ): ModelHarness | undefined => {
    switch (value) {
      case 'claude':
      case 'codex':
      case 'cursor':
      case 'copilot':
      case 'opencode':
      case 'antigravity':
        return value;
      default:
        return undefined;
    }
  };

  const parseModelChangeNotice = (
    raw: unknown,
  ): ChatSetModelNoticeInput | null => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      return null;
    if (!('id' in raw) || !('timestamp' in raw) || !('text' in raw))
      return null;
    const { id, timestamp, text } = raw;
    if (
      typeof id !== 'string' ||
      !isValidId(id) ||
      typeof timestamp !== 'number' ||
      !Number.isFinite(timestamp) ||
      typeof text !== 'string' ||
      !text.trim()
    )
      return null;
    return { id, timestamp, text };
  };

  const hasContinuationSession = (tab: PersistedTab): boolean =>
    Boolean(tab.sdkSessionId) &&
    !(
      isTerminalBackedChatInterfaceMode(tab.interfaceMode) &&
      (tab.executionHarness ?? tabProvider(tab)) === 'claude'
    );

  /**
   * `chat.set_model`: when owner model-change hooks are composed (production
   * `core-daemon`), checks main's pairing/publication guards and live turn
   * state via `owner.chat.modelChange.prepare`, commits atomically through
   * the shared `reduceChatSetModelTab` reducer, and triggers main's live
   * session/hook-queue effects via `owner.chat.modelChange.apply` exactly
   * once on an `applied` commit. When hooks are absent (direct unit tests
   * composing `liveSessions`), preserves the direct `live.syncModel` path.
   */
  const setModel = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: UpdateParams,
    transact: TransactOptions,
    action: SetModelAction,
  ): Promise<LifecycleResult> => {
    let parsedNotice: ChatSetModelNoticeInput | undefined;
    if (action.notice !== undefined) {
      const checked = parseModelChangeNotice(action.notice);
      if (!checked) {
        return result(params, await repository.getRevision(scope), 'rejected', {
          reason: CHAT_SET_MODEL_REJECTION_REASONS.invalidNotice,
        });
      }
      parsedNotice = checked;
    }
    const settingsThinkingLevel = action.settings
      ? readSetModelThinkingLevel(action.settings.thinkingLevel)
      : undefined;
    const state = await repository.getState(scope, {
      chatIds: [action.tabId],
    });
    const tab = state.tabsFile.tabs.find(({ id }) => id === action.tabId);
    if (!tab || tab.kind === 'file')
      return result(params, await repository.getRevision(scope), 'not_found');

    const modelChangeHooks = options.modelChangeHooks;
    // Without a desktop owner serving the hooks (a headless daemon), a plain
    // same-provider pick keeps the live-session path below. Anything only
    // the hooks and the shared reducer honour fails closed in `prepare`.
    const needsHooks =
      action.settings !== undefined ||
      action.executionHarness !== undefined ||
      action.notice !== undefined ||
      action.autoRoutedMessageId !== undefined ||
      action.preserveModelSelectionMode !== undefined ||
      action.expectedProviderType !== undefined ||
      action.requireProviderSwitchConfirmation !== undefined ||
      action.legacyCodexEffort !== undefined ||
      action.publishGuardId !== undefined;
    if (
      modelChangeHooks &&
      (needsHooks || modelChangeHooks.available() || !live?.syncModel)
    ) {
      const currentProvider = tabProvider(tab);
      const prepared = await modelChangeHooks.prepare({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: tab.id,
        model: action.model,
        providerType: action.providerType,
        ...(action.executionHarness !== undefined
          ? { executionHarness: action.executionHarness }
          : {}),
        ...(tab.model !== undefined ? { currentModel: tab.model } : {}),
        ...(currentProvider !== undefined ? { currentProvider } : {}),
        ...(tab.executionHarness !== undefined
          ? { currentHarness: tab.executionHarness }
          : {}),
        ...(tab.executionHarnessExplicitlyChosen === true
          ? { currentHarnessExplicitlyChosen: true }
          : {}),
        ...(action.legacyCodexEffort !== undefined
          ? { legacyCodexEffort: action.legacyCodexEffort }
          : {}),
        ...(action.publishGuardId !== undefined
          ? { publishGuardId: action.publishGuardId }
          : {}),
      });
      if (!prepared.allowed) {
        return result(params, await repository.getRevision(scope), 'rejected', {
          reason:
            prepared.reason && PORTABLE_REASONS.has(prepared.reason)
              ? prepared.reason
              : REASON_NOT_SAVED,
        });
      }
      let outcome: LifecycleResult['outcome'] = 'applied';
      let committed: Awaited<ReturnType<ChatStateV2Repository['transactWith']>>;
      try {
        committed = await repository.transactWith(
          scope,
          (current) => {
            outcome = 'applied';
            const currentTab = current.tabsFile.tabs.find(
              ({ id }) => id === tab.id,
            );
            if (!currentTab || currentTab.kind === 'file') {
              outcome = 'not_found';
              return [];
            }
            const currentRuntime = current.runtimeByChatId[currentTab.id];
            const guards = {
              ...(action.expectedProviderType !== undefined
                ? { expectedProviderType: action.expectedProviderType }
                : {}),
              ...(action.requireProviderSwitchConfirmation !== undefined
                ? {
                    requireProviderSwitchConfirmation:
                      action.requireProviderSwitchConfirmation,
                  }
                : {}),
              ...(action.legacyCodexEffort !== undefined
                ? { legacyCodexEffort: action.legacyCodexEffort }
                : {}),
            };
            const runtime = {
              hasActiveTurn:
                prepared.hasActiveTurn ||
                currentRuntime?.activeTurn !== undefined,
              hasQueuedMessages:
                (currentRuntime?.queuedMessageIds.length ?? 0) > 0,
              ...(currentRuntime?.status !== undefined
                ? { status: currentRuntime.status }
                : {}),
            };
            if (action.model === null) {
              // A pick that clears the model skips the reducer, but never
              // its remote guards.
              assertChatSetModelGuards({
                tab: currentTab,
                command: { providerType: action.providerType },
                guards,
                runtime,
                policy: { getProviderForModel, hasContinuationSession },
              });
              const next: PersistedTab = {
                ...currentTab,
                providerType: action.providerType,
                modelExplicitlyChosen: true,
              };
              delete next.model;
              delete next.modelSelectionMode;
              return [{ type: 'tab.created', tab: next }];
            }
            const actionHarness = toModelHarness(action.executionHarness);
            const normalizedSettings = action.settings
              ? {
                  thinkingLevel: settingsThinkingLevel,
                  modelConfig: {
                    ...(normalizeAgentModelConfig(
                      action.settings.modelConfig,
                      'chat',
                    ) ?? {}),
                  },
                  codexFastModeEnabled: action.settings.codexFastModeEnabled,
                  interfaceMode: action.settings.interfaceMode,
                }
              : undefined;
            const next = reduceChatSetModelTab({
              tab: currentTab,
              command: {
                model: action.model,
                providerType: action.providerType,
                ...(actionHarness !== undefined
                  ? { executionHarness: actionHarness }
                  : {}),
                ...(normalizedSettings !== undefined
                  ? { settings: normalizedSettings }
                  : {}),
                ...(parsedNotice !== undefined ? { notice: parsedNotice } : {}),
                ...(action.preserveModelSelectionMode !== undefined
                  ? {
                      preserveModelSelectionMode:
                        action.preserveModelSelectionMode,
                    }
                  : {}),
                ...(action.autoRoutedMessageId !== undefined
                  ? { autoRoutedMessageId: action.autoRoutedMessageId }
                  : {}),
              },
              guards,
              runtime,
              policy: {
                getProviderForModel,
                hasContinuationSession,
                currentHarness: toModelHarness(prepared.currentHarness),
                targetHarness: toModelHarness(prepared.targetHarness),
                resolveSavedTargetHarness: () =>
                  toModelHarness(prepared.savedTargetHarness),
                supportsHarnessChoice: prepared.supportsHarnessChoice,
                isNativeOpenCodeCurrent: prepared.isNativeOpenCodeCurrent,
                isNativeOpenCodeNext: prepared.isNativeOpenCodeNext,
                // Choosing persistent effort needs main's Codex account and
                // route proof, which core-daemon cannot give: refuse it, as
                // main does when chat messaging routes to core-daemon. A
                // pick that only keeps the tab's saved persistent effort
                // names no new effort, so it goes through.
                verifyPersistent: () => {
                  if (hasChatPersistentEffort(action.settings))
                    throw new ChatSetModelRejectedError(
                      CHAT_SET_MODEL_REJECTION_REASONS.persistentUnconfirmed,
                    );
                },
              },
            });
            return [{ type: 'tab.created', tab: next }];
          },
          { ...forEntity(params, transact, tab.id), chatIds: [tab.id] },
        );
      } catch (error) {
        if (error instanceof ChatSetModelRejectedError) {
          return result(
            params,
            await repository.getRevision(scope),
            'rejected',
            { reason: error.message },
          );
        }
        throw error;
      }
      if (!committed.applied && outcome === 'applied')
        outcome = 'already_applied';
      if (outcome === 'applied') {
        await modelChangeHooks.apply({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: tab.id,
          model: action.model,
          providerType: action.providerType,
          ...(action.publishGuardId !== undefined
            ? { publishGuardId: action.publishGuardId }
            : {}),
        });
      }
      return result(params, committed.revision, outcome, {
        entityId: tab.id,
      });
    }

    const sync = live?.syncModel;
    if (!sync)
      throw daemonChatExecutionUncomposed(
        'Changing a chat model requires live chat sessions, which are not composed on this daemon.',
      );
    if (
      tabProvider(tab) !== action.providerType ||
      tab.executionHarness !== undefined
    )
      throw unavailable(
        'provider_sessions',
        'The daemon does not move a chat to another provider or harness yet.',
        { action: action.type },
      );
    const target = { ...scope, chatId: action.tabId };
    await liveSync(() =>
      sync({ target, model: action.model, providerType: action.providerType }),
    );
    let outcome: LifecycleResult['outcome'] = 'applied';
    const committed = await repository.transactWith(
      scope,
      (current) => {
        outcome = 'applied';
        const now = current.tabsFile.tabs.find(({ id }) => id === tab.id);
        if (!now) {
          outcome = 'not_found';
          return [];
        }
        const next: PersistedTab = {
          ...now,
          providerType: action.providerType,
          modelExplicitlyChosen: true,
        };
        if (action.model === null) delete next.model;
        else next.model = action.model;
        delete next.modelSelectionMode;
        return [{ type: 'tab.created', tab: next }];
      },
      { ...forEntity(params, transact, tab.id), chatIds: [tab.id] },
    );
    if (!committed.applied && outcome === 'applied')
      outcome = 'already_applied';
    return result(params, committed.revision, outcome, { entityId: tab.id });
  };

  const update = (
    params: UpdateParams,
    fingerprint: string,
  ): Promise<LifecycleResult> => {
    const action = params.action;
    return run(params, fingerprint, async (repository, scope, transact) => {
      switch (action.type) {
        case 'chat.activate_tab': {
          let outcome: LifecycleResult['outcome'] = 'applied';
          const committed = await repository.transactWith(
            scope,
            (current) => {
              const target = current.tabsFile.tabs.find(
                ({ id }) => id === action.tabId,
              );
              if (!target) {
                outcome = 'not_found';
                return [];
              }
              const active = current.tabsFile.tabs.find(
                ({ id }) => id === current.tabsFile.activeTabId,
              );
              const lastActiveEditableChatId = isEditableTab(target)
                ? target.id
                : isEditableTab(active)
                  ? active?.id
                  : current.tabsFile.lastActiveEditableChatId;
              const lastActiveChatProvider =
                tabProvider(target) ??
                tabProvider(active) ??
                current.tabsFile.lastActiveChatProvider;
              return [
                {
                  type: 'tab.active_changed',
                  activeTabId: action.tabId,
                  ...(lastActiveEditableChatId && {
                    lastActiveEditableChatId,
                  }),
                  ...(lastActiveChatProvider && { lastActiveChatProvider }),
                },
              ];
            },
            forEntity(params, transact, action.tabId),
          );
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
          });
        }
        case 'chat.reorder_tabs':
          return commitMutations(repository, scope, params, transact, [
            { type: 'tab.order_changed', tabIds: action.tabIds },
          ]);
        case 'chat.mark_read':
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            (tab) => {
              assertAcknowledgementSawMarker(tab, {
                marker: action.attentionVersion,
                transcript: action.transcriptRevision,
              });
              return { ...tab, unread: false, unreadMarkedManually: undefined };
            },
          );
        case 'chat.mark_unread': {
          // An automatic mark replaces an earlier manual one; every mark
          // raises the chat's marker, also on a chat already unread.
          const manual = action.manual === true;
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            (tab) =>
              raiseMarker({
                ...tab,
                unread: true,
                unreadMarkedManually: manual ? true : undefined,
                attentionDismissedAt: undefined,
              }),
          );
        }
        case 'chat.dismiss_attention':
          return patchTab(
            repository,
            scope,
            params,
            transact,
            action.chatId,
            (tab) => {
              assertAcknowledgementSawMarker(tab, {
                marker: action.attentionVersion,
                transcript: action.transcriptRevision,
              });
              return { ...tab, attentionDismissedAt: now() };
            },
          );
        case 'chat.mark_archive_read':
          return commitMutations(repository, scope, params, transact, [
            {
              type: 'archive.read_state_changed',
              archiveEntryId: action.archiveEntryId,
              chatId: action.archiveEntryId,
              unread: action.unread,
            },
          ]);
        case 'chat.mark_all_archives_read': {
          const state = await repository.getState(scope);
          const mutations: ChatMutation[] = state.archivesFile.archived
            .filter((entry) => entry.unread)
            .map((entry) => ({
              type: 'archive.read_state_changed',
              archiveEntryId: entry.tab.id,
              chatId: entry.tab.id,
              unread: false,
            }));
          if (mutations.length === 0)
            return result(
              params,
              state.tabsFile.revision ?? 0,
              'already_applied',
            );
          return commitMutations(
            repository,
            scope,
            params,
            transact,
            mutations,
          );
        }
        // CAN-9199 S28: the desktop's `patchTabSettings` for the served
        // fields; its main-owned metadata guards answer `rejected` first.
        case 'chat.patch_tab_settings': {
          const guarded = mainOwnedPatchReason(action);
          if (guarded !== undefined)
            return result(
              params,
              await repository.getRevision(scope),
              'rejected',
              { reason: guarded },
            );
          let outcome: LifecycleResult['outcome'] = 'applied';
          const committed = await repository.transactWith(
            scope,
            (current) => {
              outcome = 'applied';
              const tab = current.tabsFile.tabs.find(
                ({ id }) => id === action.tabId,
              );
              if (!tab) {
                outcome = 'not_found';
                return [];
              }
              return [patchMutation(tab, action)];
            },
            forEntity(params, transact, action.tabId),
          );
          if (!committed.applied && outcome === 'applied')
            outcome = 'already_applied';
          const fields = Object.keys(action.patch).filter((key) =>
            LIVE_SETTINGS_FIELDS.has(key),
          );
          // The commit stands; a live session that missed it takes the
          // stored settings at its next turn.
          if (live?.syncSettings && outcome === 'applied' && fields.length > 0)
            await live
              .syncSettings({
                target: { ...scope, chatId: action.tabId },
                fields,
              })
              .catch((error: unknown) =>
                options.onError?.(error, 'chat-lifecycle:live-settings'),
              );
          return result(params, committed.revision, outcome, {
            entityId: action.tabId,
          });
        }
        case 'chat.set_model':
          return setModel(repository, scope, params, transact, action);
        // The desktop's `setApprovalMode`. With live sessions composed, a
        // downgrade restricts the live session before the commit and an
        // escalation reaches it only after the commit (fail closed). A turn
        // accepted while the downgrade was committing had no live session to
        // restrict, so a downgrade syncs again after its commit; that sync
        // stops a turn it cannot restrict.
        case 'chat.set_approval_mode': {
          const target = { ...scope, chatId: action.tabId };
          const sync = live?.setLiveApprovalMode;
          const before = await repository.getState(scope, {
            chatIds: [action.tabId],
          });
          const previous = before.tabsFile.tabs.find(
            ({ id }) => id === action.tabId,
          )?.approvalMode;
          const downgrade =
            approvalRank(action.approvalMode) <
            approvalRank(previous ?? 'full-access');
          let finishLowering: (() => void) | undefined;
          try {
            if (sync && downgrade) {
              const changeSettled = new Promise<void>((resolve) => {
                finishLowering = resolve;
              });
              await liveSync(() =>
                sync({
                  target,
                  approvalMode: action.approvalMode,
                  lowering: true,
                  changeSettled,
                }),
              );
            }
            let outcome: LifecycleResult['outcome'] = 'applied';
            let lowered = downgrade;
            const committed = await repository.transactWith(
              scope,
              (current) => {
                outcome = 'applied';
                const tab = current.tabsFile.tabs.find(
                  ({ id }) => id === action.tabId,
                );
                if (!tab) {
                  outcome = 'not_found';
                  return [];
                }
                // Another change may have landed since `previous` was read.
                lowered =
                  downgrade ||
                  approvalRank(action.approvalMode) <
                    approvalRank(tab.approvalMode ?? 'full-access');
                return [
                  {
                    type: 'tab.metadata_patched',
                    tabId: action.tabId,
                    patch: { approvalMode: action.approvalMode },
                  },
                ];
              },
              forEntity(params, transact, action.tabId),
            );
            if (!committed.applied && outcome === 'applied')
              outcome = 'already_applied';
            if (sync && outcome === 'applied')
              await sync({
                target,
                approvalMode: action.approvalMode,
                ...(lowered && { committed: true as const }),
              }).catch((error: unknown) =>
                options.onError?.(error, 'chat-lifecycle:live-approval-mode'),
              );
            return result(params, committed.revision, outcome, {
              entityId: action.tabId,
            });
          } finally {
            finishLowering?.();
          }
        }
        // The desktop's `recordTerminalPlanImplementation(..., 'failed',
        // { pendingOnly: true })`: a terminal-sourced commit keyed by the
        // attempt, answered with the scope revision after it.
        case 'chat.reject_plan_implementation_delivery': {
          let matched = false;
          const at = now();
          await repository.transactWith(
            scope,
            (current) => {
              const settled = rejectPlanDeliveryMutations(current, action, at);
              matched = settled.matched;
              return settled.mutations;
            },
            {
              source: 'terminal',
              mutationId: `plan-terminal:${action.userMessageId}:failed`,
              chatIds: [action.chatId],
            },
          );
          return result(
            params,
            await repository.getRevision(scope),
            matched ? 'applied' : 'already_applied',
          );
        }
        default:
          throw unavailable(
            'action_unserved',
            'The daemon does not serve this chat action.',
            { action: (action as { type: string }).type },
          );
      }
    });
  };

  const create = (
    params: CreateParams,
    action: CreateTabAction,
    fingerprint: string,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      // The desktop's create drops a seed's file path; a seed's reference is
      // still confined, so an escaping one never commits.
      if (action.seedFileRef)
        await resolveConfinedChatFile(
          options.dataRoot,
          options.fileRoots,
          scope,
          action.seedFileRef,
        );
      const tab = createdTab(action, new Date(now()).toISOString());
      let existingChatId: string | undefined;
      const committed = await repository.transactWith(
        scope,
        (current, _revision, context) => {
          existingChatId = undefined;
          if (current.tabsFile.tabs.some(({ id }) => id === tab.id)) return [];
          if (context.hasRemovedTab(tab.id)) return [];
          if (action.starter) {
            existingChatId = current.tabsFile.tabs.find(
              (candidate) => (candidate.kind ?? 'chat') === 'chat',
            )?.id;
            if (existingChatId !== undefined) return [];
          }
          return [
            { type: 'tab.created', tab },
            { type: 'tab.active_changed', activeTabId: tab.id },
          ];
        },
        forEntity(params, transact, tab.id),
      );
      const exists = committed.state.tabsFile.tabs.some(
        ({ id }) => id === tab.id,
      );
      if (!exists && existingChatId !== undefined)
        // The starter is unnecessary: the scope already has a chat.
        return result(params, committed.revision, 'already_applied', {
          entityId: existingChatId,
          reason: REASON_SCOPE_HAS_CHAT,
        });
      if (!exists)
        return result(params, committed.revision, 'not_found', {
          reason: REASON_TOMBSTONED,
        });
      return result(
        params,
        committed.revision,
        committed.applied ? 'applied' : 'already_applied',
        { entityId: tab.id },
      );
    });

  /**
   * `chat.create_file_tab`, as the desktop's `createPersistedFileTab`: an
   * empty tab, or the host path of a `fileRef` confined to its root
   * (`chat-host-file-roots.ts`), resolved after the scope's confinement.
   */
  const createFileTab = (
    params: CreateParams,
    action: CreateFileTabAction,
    fingerprint: string,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const filePath = action.fileRef
        ? await resolveConfinedChatFile(
            options.dataRoot,
            options.fileRoots,
            scope,
            action.fileRef,
          )
        : '';
      const name = action.fileRef?.relativePath.split('/').pop();
      const tab: PersistedTab = {
        id: action.tabId,
        title: action.title?.trim() || name || filePath,
        createdAt: new Date(now()).toISOString(),
        kind: 'file',
        filePath,
        fileViewMode: action.viewMode ?? 'raw',
        ...(action.pinned && { pinned: true }),
        messages: [],
      };
      const committed = await repository.transactWith(
        scope,
        (current, _revision, context) =>
          current.tabsFile.tabs.some(({ id }) => id === tab.id) ||
          context.hasRemovedTab(tab.id)
            ? []
            : [
                { type: 'tab.created', tab },
                ...(action.activate === false
                  ? []
                  : [
                      {
                        type: 'tab.active_changed',
                        activeTabId: tab.id,
                      } as const,
                    ]),
              ],
        forEntity(params, transact, tab.id),
      );
      if (!committed.state.tabsFile.tabs.some(({ id }) => id === tab.id))
        return result(params, committed.revision, 'not_found', {
          reason: REASON_TOMBSTONED,
        });
      return result(
        params,
        committed.revision,
        committed.applied ? 'applied' : 'already_applied',
        { entityId: tab.id },
      );
    });

  /**
   * `core.chat.fork`: the fork is built inside the transaction from the
   * source as it reads it, so a concurrent source change can't make a stale
   * fork. The target's tombstone, then its existence, then the source and
   * anchor decide the outcome, in the desktop's order.
   */
  const fork = (
    params: ForkParams,
    fingerprint: string,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const { sourceTabId, targetTabId, atMessageId, activate } = params.action;
      let workspaceId: string;
      try {
        workspaceId = await readCoworkWorkspaceId(
          options.dataRoot,
          scope.projectId,
        );
      } catch (error) {
        if (error instanceof CoworkAddressUnavailableError)
          throw unavailable(
            'address_unavailable',
            "The daemon cannot resolve this chat's address.",
          );
        throw error;
      }
      const forkedAt = now();
      let tombstoned = false;
      let missing = false;
      const committed = await repository.transactWith(
        scope,
        (current, _revision, context) => {
          tombstoned = context.hasRemovedTab(targetTabId);
          missing = false;
          if (tombstoned) return [];
          if (current.tabsFile.tabs.some(({ id }) => id === targetTabId))
            return [];
          const source = current.tabsFile.tabs.find(
            ({ id }) => id === sourceTabId,
          );
          const tab =
            source &&
            projectChatFork({
              scope,
              source,
              targetTabId,
              ...(atMessageId !== undefined && { atMessageId }),
              now: forkedAt,
              createId: randomUUID,
              address: (chatId) =>
                projectChatAddress(workspaceId, scope.worktreeId, chatId),
              providerForModel: getProviderForModel,
            });
          if (!source || !tab) {
            missing = true;
            return [];
          }
          return [
            { type: 'tab.created', tab, transcriptSourceChatId: source.id },
            // CAN-10546: a background fork keeps the scope's active tab.
            ...(activate === false
              ? []
              : [{ type: 'tab.active_changed' as const, activeTabId: tab.id }]),
          ];
        },
        {
          ...forEntity(params, transact, targetTabId),
          chatIds: [sourceTabId],
          fullTranscript: true,
        },
      );
      if (tombstoned)
        return result(params, committed.revision, 'not_found', {
          entityId: targetTabId,
          reason: REASON_FORK_TOMBSTONED,
        });
      if (missing) return result(params, committed.revision, 'not_found');
      const exists = committed.state.tabsFile.tabs.some(
        ({ id }) => id === targetTabId,
      );
      return result(
        params,
        committed.revision,
        !exists
          ? 'not_found'
          : committed.applied
            ? 'applied'
            : 'already_applied',
        { entityId: targetTabId },
      );
    });

  /**
   * Runs a command under its key's binding: other params under a bound key
   * refuse `conflict`. A retry while the first attempt runs joins it, as the
   * desktop's `commandsInFlight`, and answers its `applied` as
   * `already_applied`. A throw or a `conflict` outcome releases the claim.
   */
  const once = async (
    operation: string,
    params: LifecycleParams,
    start: (fingerprint: string) => Promise<LifecycleResult>,
  ): Promise<LifecycleResult> => {
    const key = JSON.stringify([
      params.projectId,
      params.worktreeId,
      params.commandId,
    ]);
    const { _meta: _ignored, ...canonical } = params;
    void _ignored;
    const fingerprint = createHash('sha256')
      .update(stableStringify([operation, canonical]) ?? 'null')
      .digest('hex');
    let binding = bindings.get(key);
    if (binding && binding.fingerprint !== fingerprint)
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    const replay = (outcome: LifecycleResult): LifecycleResult =>
      outcome.outcome === 'applied'
        ? { ...outcome, outcome: 'already_applied' }
        : outcome;
    if (binding?.settled) return replay(binding.settled);
    if (binding?.inFlight) return replay(await binding.inFlight);
    bindings.delete(key);
    binding ??= { fingerprint, holders: 0 };
    binding.holders += 1;
    bindings.set(key, binding);
    for (const oldest of bindings.keys()) {
      if (bindings.size <= MAX_BOUND_COMMAND_KEYS) break;
      bindings.delete(oldest);
    }
    const held = binding;
    const release = (): void => {
      held.holders -= 1;
      if (held.holders === 0 && bindings.get(key) === held)
        bindings.delete(key);
    };
    const attempt = start(fingerprint);
    held.inFlight = attempt;
    try {
      const outcome = await attempt;
      if (outcome.outcome === 'conflict') release();
      else held.settled = outcome;
      return outcome;
    } catch (error) {
      release();
      throw error;
    } finally {
      if (held.inFlight === attempt) delete held.inFlight;
    }
  };

  /** Checks shared by both instructions, in order, before any I/O. */
  const admit = (params: LifecycleParams): void => {
    requireDaemonWriter();
    if (params._meta.idempotencyKey !== params.commandId)
      throw invalid('Chat command ID and idempotency key must match.');
    if (params.origin === 'portal')
      throw unavailable(
        'origin_unserved',
        "The daemon does not serve another computer's chat commands.",
      );
  };

  /**
   * `core.chat.archive` and `core.chat.delete` (CAN-9199 S23): the desktop
   * core's close, bulk close and restore commits under this module's key,
   * scope and outcome rules.
   */
  const archivePorts = options.archive ?? {};
  // CAN-9908: a deferred revocation skips a chat that is open again.
  archivePorts.bindChatOpen?.(async ({ projectId, worktreeId, chatId }) => {
    const repository = options.getRepository();
    if (!repository) throw new Error('The chat store is not open.');
    const state = await repository.getState({ projectId, worktreeId });
    return state.tabsFile.tabs.some((tab) => tab.id === chatId);
  });
  const closeBlockReason =
    archivePorts.chatCloseBlockReason ?? ((): null => null);
  const archiveCommit = (
    params: ArchiveParams | DeleteParams,
    fingerprint: string,
    replacement: Exclude<ReturnType<typeof daemonChatReplacement>, false>,
  ): Promise<LifecycleResult> =>
    run(params, fingerprint, async (repository, scope, transact) => {
      const action = params.action;
      const ctx: ArchiveCommitContext = {
        repository,
        scope,
        commandId: params.commandId,
        transact,
        now,
        closeBlockReason,
        replacementTab: (tabId, createdAt) => ({
          ...createdTab(
            replacement ?? { type: 'chat.create_tab', tabId },
            createdAt,
            true,
          ),
          ...(replacement?.aiCreditsRouting && {
            aiCreditsRouting: replacement.aiCreditsRouting,
          }),
        }),
      };
      const committed =
        action.type === 'chat.restore_archive'
          ? await commitRestoreArchive(ctx, action)
          : await prepareChatClose(ctx, action, archivePorts.prepareClose);
      const { revision, outcome, ...details } = committed;
      return result(params, revision, outcome, details);
    });

  /** Checks before any I/O, then the command under its key's binding. */
  const archiveOrDelete = (
    operation: 'core.chat.archive' | 'core.chat.delete',
    params: ArchiveParams | DeleteParams,
  ): Promise<LifecycleResult> => {
    admit(params);
    const { action } = params;
    const replacement =
      action.type === 'chat.close_tab' || action.type === 'chat.close_tabs'
        ? daemonChatReplacement(action)
        : undefined;
    if (
      replacement === false ||
      ('revision' in params && params.revision !== undefined)
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Daemon chats do not serve these fields.',
        details: {
          unsupported: [
            ...('revision' in params && params.revision !== undefined
              ? ['revision']
              : []),
            ...(replacement === false ? ['action.replacementTab'] : []),
          ],
          reason: 'unserved',
        },
        retry: {
          kind: 'after_refresh',
          resource: 'core.runtime.manifest.get',
        },
      });
    if (!surfaceAdmitsDaemonArchive(params.projectId))
      throw unavailable(
        'surface_unserved',
        'The daemon does not archive or close chats on this surface.',
      );
    for (const [id, label] of archiveActionIds(params.action))
      readId(id, label);
    if (replacement) validateCreate(replacement, true);
    const closes = closedChatTargets(action);
    if ('replacementTabId' in action && action.replacementTabId !== undefined) {
      assertNewChatIdWithinCap('replacementTabId', action.replacementTabId);
      if (closes.some(({ chatId }) => chatId === action.replacementTabId))
        throw invalid('A replacement must name a new chat.');
    }
    // Never commit a close whose secret revocation can't run.
    if (
      archiveRevokesSecrets(params.action) &&
      !archivePorts.revokeClosedChatSecrets
    )
      throw unavailable(
        'secret_revocation_unavailable',
        "The daemon can't delete an archived chat's secrets yet.",
        { action: params.action.type },
      );
    // CAN-9908: never commit a close whose close hooks can't run.
    if (closes.length > 0 && archivePorts.closeHooksAvailable?.() === false)
      throw unavailable(
        'close_hooks_unavailable',
        "The daemon can't close this chat while the desktop app that holds its sessions and secrets isn't connected.",
        { action: params.action.type },
      );
    return once(operation, params, (fingerprint) =>
      archiveCommit(params, fingerprint, replacement),
    ).then(async (committed) => {
      // As desktop's closeTab: a fresh close tears down the closed chats'
      // host sessions before the archive bookkeeping revokes their secrets.
      if (committed.outcome !== 'applied') return committed;
      const teardown = archivePorts.teardownClosedChat;
      const destroy = options.liveSessions?.destroySession;
      for (const { chatId, teardown: how } of closes) {
        const target = {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId,
        };
        // The daemon's own live session (an idle one; a bound run refused
        // the close), then what Electron main keeps for the chat.
        if (destroy && !how.keepSession)
          await destroy(target).catch((error: unknown) => {
            options.onError?.(
              error,
              '[core.chat.delete] Live session teardown failed',
            );
          });
        if (teardown) await teardown(target, how);
      }
      return committed;
    });
  };

  const archiveEffects = createDaemonChatArchiveEffects(
    archivePorts,
    (message, error) => options.onError?.(error, message),
  );
  const archiveCommands = withChatArchiveEffects(
    {
      instructions: {
        'core.chat.archive': (params: unknown) =>
          archiveOrDelete(
            'core.chat.archive',
            CoreChatArchiveParamsSchema.parse(params),
          ),
        'core.chat.delete': (params: unknown) =>
          archiveOrDelete(
            'core.chat.delete',
            CoreChatDeleteParamsSchema.parse(params),
          ),
      },
    },
    () => {
      const repository = options.getRepository();
      if (!repository) return null;
      return {
        getState: async (scope: ScopeKey): Promise<ArchiveStateSnapshot> => {
          // The bookkeeping read passes the same confinement as the commit:
          // a settled replay can reach here after the scope was evicted.
          await confine(scope);
          const state = await repository.getState(scope);
          const at = now();
          // The bookkeeping reads only the open tabs and the archive
          // entries; the snapshot carries no queue projection.
          return {
            schemaVersion: 1,
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
            revision: state.tabsFile.revision ?? 0,
            tabsFile: state.tabsFile,
            archives: state.archivesFile.archived.map((entry) =>
              daemonToArchivedChatSummary(entry, at),
            ),
            runtimeByChatId: state.runtimeByChatId,
            queue: [],
          };
        },
      };
    },
    archiveEffects.effects,
    archiveEffects.host,
  );

  const visuals = new KeyedOutcomes<CoreChatVisualStageResult>({
    forget: (error): boolean =>
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.retry.kind === 'same_idempotency_key'),

    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
  });
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_LIFECYCLE_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.visual.stage':
          CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS[
            'core.chat.visual.stage'
          ],
        'core.chat.archive': CORE_INSTRUCTION_DEFINITIONS['core.chat.archive'],
        'core.chat.create': CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
        'core.chat.delete': CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'],
        'core.chat.fork': CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
        'core.chat.update': CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.visual.stage': async (params, context) => {
          requireDaemonWriter();
          const {
            workspaceId: projectId,
            worktreeId,
            chatId,
          } = params.recipient;
          const scope = { projectId, worktreeId };
          if (!isValidId(chatId)) throw invalid('Invalid chat identifier.');
          assertScopeServed(scope);
          if (
            !surfaceAdmitsDaemonCreate(projectId) ||
            projectId.toLowerCase() === STANDALONE_CHAT_PROJECT_ID
          )
            throw unavailable(
              'surface_unserved',
              'The daemon does not stage visuals on this surface.',
            );
          if (context.metadata.idempotencyKey !== params._meta.idempotencyKey)
            throw invalid('Visual staging needs a matching idempotency key.');
          await confine(scope);
          const repository = requireRepository();
          return visuals.run(context, params, async () => {
            try {
              const { visualId, byteLength, sha256 } =
                await repository.stageVisual(scope, { chatId }, params.visual);
              return { visualId, byteLength, sha256 };
            } catch (error) {
              translateChatReadError(error, 'core.chat.visual.stage');
            }
          });
        },
        'core.chat.archive': (params): Promise<ArchiveOrDeleteResult> =>
          archiveCommands.instructions['core.chat.archive'](params),
        'core.chat.delete': (params): Promise<ArchiveOrDeleteResult> =>
          archiveCommands.instructions['core.chat.delete'](params),
        'core.chat.create': async (params): Promise<CreateResult> => {
          admit(params);
          const unserved = unservedCreateFields(params);
          if (unserved.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unserved, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          const action = params.action;
          if (!surfaceAdmitsDaemonCreate(params.projectId))
            throw unavailable(
              'surface_unserved',
              'The daemon does not create chats on this surface.',
            );
          if (action.type === 'chat.create_file_tab') {
            assertNewChatIdWithinCap('tabId', action.tabId);
            readId(action.tabId, 'action.tabId');
            readBounded(action.title, 'action.title');
            return once('core.chat.create', params, (fingerprint) =>
              createFileTab(params, action, fingerprint),
            );
          }
          validateCreate(action);
          return once('core.chat.create', params, (fingerprint) =>
            create(params, action, fingerprint),
          );
        },
        'core.chat.fork': async (params): Promise<ForkResult> => {
          admit(params);
          const unserved = unservedForkFields(params);
          if (unserved.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unserved, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (!surfaceAdmitsDaemonCreate(params.projectId))
            throw unavailable(
              'surface_unserved',
              'The daemon does not fork chats on this surface.',
            );
          readId(params.action.sourceTabId, 'action.sourceTabId');
          readId(params.action.targetTabId, 'action.targetTabId');
          readBounded(params.action.atMessageId, 'action.atMessageId');
          return once('core.chat.fork', params, (fingerprint) =>
            fork(params, fingerprint),
          );
        },
        'core.chat.update': async (params): Promise<LifecycleResult> => {
          admit(params);
          if (params.revision !== undefined)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve this revision.',
              details: { unsupported: ['revision'], reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (
            !(DAEMON_CHAT_UPDATE_SERVED_ACTIONS as readonly string[]).includes(
              params.action.type,
            )
          )
            throw unavailable(
              'action_unserved',
              'The daemon does not serve this chat action.',
              unservedActionDetails(params.action.type),
            );
          if (isSharedContainerViewerScope(params.projectId))
            throw unavailable(
              'surface_unserved',
              'The daemon does not change chats in this scope.',
              { action: params.action.type },
            );
          // CAN-9908: with the owner model-change hooks composed, the
          // shared reducer serves every `chat.set_model` field; without
          // them only a plain model pick is served.
          const unservedModel =
            params.action.type === 'chat.set_model' &&
            options.modelChangeHooks === undefined
              ? (
                  [
                    'executionHarness',
                    'settings',
                    'preserveModelSelectionMode',
                    'autoRoutedMessageId',
                    'notice',
                    'expectedProviderType',
                    'requireProviderSwitchConfirmation',
                    'legacyCodexEffort',
                    'publishGuardId',
                  ] as const
                )
                  .filter(
                    (field) =>
                      (params.action as SetModelAction)[field] !== undefined,
                  )
                  .map((field) => `action.${field}`)
              : [];
          if (unservedModel.length > 0)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Daemon chats do not serve these fields.',
              details: { unsupported: unservedModel, reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            });
          if (params.action.type === 'chat.patch_tab_settings') {
            const unserved = unservedPatchFields(params.action);
            if (unserved.length > 0)
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'Daemon chats do not serve these fields.',
                details: { unsupported: unserved, reason: 'unserved' },
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.runtime.manifest.get',
                },
              });
            // A plugin change reaches the live session's tools (Codex thread,
            // deferred tools), which only the live session port applies.
            if (
              params.action.patch.pluginSelections !== undefined &&
              !live?.syncSettings
            )
              throw daemonChatExecutionUncomposed(
                'Changing chat plugins requires live chat sessions, which are not composed on this daemon.',
              );
          }
          validateUpdate(params.action);
          return once('core.chat.update', params, (fingerprint) =>
            update(params, fingerprint),
          );
        },
      },
      streams: {},
    },
  });
  const keyed = options.commandFingerprints
    ? wrapChatModuleWithSharedCommandFingerprints(
        module,
        options.commandFingerprints,
      )
    : module;
  return options.admit ? options.admit(keyed) : keyed;
}
