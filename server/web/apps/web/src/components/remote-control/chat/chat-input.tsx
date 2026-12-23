'use client';

import { resolveModelSelectionMetadata } from '@canopy/protocol/models';

import {
  ComposerNoticeRank,
  ComposerNoticeStack,
  ModelSelectionNotice,
} from '@canopy/ui-shared/components';

import { useSuggestionsClaimApi } from '@canopy/ui-app/suggestions';
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeFailure,
  ComposerVoiceModeSurface,
  useComposerVoiceMode,
} from '@canopy/ui-app/voice';
import { composerHasSendableContent } from '@canopy/ui-app/code/composer/composer-send-content';

import {
  AttachmentDropOverlay,
  ComposerFooterStatusOverlay,
  Surface,
  ComposerTipArbiterProvider,
  UnresolvedCapabilitySelection,
} from '@canopy/ui-shared/components';

import { ChatThreadVisibleContext } from '@canopy/app-state';
import {
  GitHubStarPrompt,
  PlanModeHint,
  readChatSelection,
  useClaudeModComposerAnswerer,
  type ClaudeModComposerAnswerer,
  type ClaudeModSurfaceChat,
  useGitHubStarPrompt,
  useGitHubStarPromptStore,
  usePlanModeSuggestion,
  usePlanModeHintStore,
  useComposerHintActivity,
} from '@canopy/ui-app';
import { githubStarRepositoryFor } from '@/lib/marketing-surface';

import {
  PlanApprovalPrompt,
  PLAN_APPROVAL_BOX_CLASS,
  PLAN_APPROVAL_EDITOR_CONTAINER_CLASS,
} from '@canopy/ui-shared/components/chat/PlanApprovalPrompt';
import { ComposerIconButton } from '@canopy/ui-shared/components/chat/ComposerIconButton';
import { isTypingOutside } from '@canopy/ui-shared/components/chat/ComposerPrompt';
import { useRefocusAfterPromptClose } from '@canopy/ui-shared/components/chat/useRefocusAfterPromptClose';
import {
  QuestionPrompt,
  QuestionSkipButton,
} from '@canopy/ui-shared/components/chat/QuestionPrompt';
import {
  questionPromptPlaceholder,
  useQuestionPrompt,
} from '@canopy/ui-shared/components/chat/useQuestionPrompt';
import {
  setQuestionPromptClosed,
  useQuestionPromptClosed,
} from '@canopy/ui-shared/components/chat/question-prompt-progress';
import type {
  SecretRequestPromptItem,
  SecretRequestPromptSubmission,
} from '@canopy/ui-shared/components/chat/SecretRequestPrompt';
import { ChatInputSecretPrompt } from './chat-input-secret-prompt';
import type {
  ChatPlanReviewApproval,
  RemoteControlChatPlanReview,
} from '@canopy/protocol/remote-control/shell';

import {
  createOpenCodeUsageResponse,
  PendingTurnSettingsHint,
  pendingTurnSettings,
  UsageIndicator,
} from '@canopy/ui-shared/components';

import {
  INSERT_CHAT_TEXT_EVENT,
  insertChatTextIsFor,
  isInsertChatTextDetail,
  PlanApprovalOutcomeError,
} from '@canopy/app-core';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import dynamic from 'next/dynamic';
import { countComposerCloudAttachments } from '@/lib/cloud-client/attachment-reference';
import { isRetryableCloudAttachmentError } from '@/lib/cloud-client/cloud-attachments';
import {
  useCloudComposerAiCreditsBalance,
  useCloudComposerWallet,
} from '@/components/chat/use-cloud-composer-ai-credits-balance';
import { workspaceFileReferencesForMessage } from '@/lib/cloud/workspace-file-reference';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  invalidatePendingAttachmentUpload,
  type PendingCloudAttachment,
} from '@/lib/remote-control/attachment-draft-recovery';
import {
  applyComposerRecovery,
  composerRecoveryTranscriptHead,
  decideComposerRecovery,
  type ComposerRecoveryStore,
  type ComposerRecoveryTranscriptMessage,
} from '@canopy/ui-app/composer-recovery';

export interface WebComposerRecoveryValue {
  text: string;
  fileReferences: SerializedFileReference[];
}

export interface WebComposerRecoveryInputs {
  attachments: PendingCloudAttachment[];
  clearedRevision: number;
}

export interface WebComposerRecoveryHost {
  store: ComposerRecoveryStore<
    WebComposerRecoveryValue,
    WebComposerRecoveryInputs
  >;
  targetKey: string;
  draftRevision: number;
  canRecord: boolean;
  transcript: readonly ComposerRecoveryTranscriptMessage[] | null;
  refusedUserMessageIds: readonly string[];
  succeededUserMessageIds?: readonly string[];
  /** The composer took back the draft of `userMessageId`. */
  onRestored?: (userMessageId: string) => void;
}
import { AttachmentSendDiscardedError } from '@/lib/remote-control/attachment-send-identity';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
  RemoteControlChatCloudAttachmentRef,
  RemoteControlChatProviderAvailability,
  RemoteControlChatSettingApplication,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatTurnSettings,
  RemoteControlChatUsage,
  RemoteControlConnectionStatus,
  RemoteControlPluginCatalog,
  SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
  isCloudAttachmentFilename,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import type { ModelCatalog, ModelPickerAutoOption } from '@canopy/ui-shared';
import {
  type AgentExecutionHarness,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { CodexSpeed } from '@canopy/protocol/automations';
import {
  type ThinkingLevel,
  type ThinkingSetting,
} from '@canopy/protocol/thinking';
import { PluginsIcon } from '@canopy/ui-shared/icons';
import { FileIcon, PlanModeIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  defaultChatPlaceholder,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared/lib';
import {
  ChatComposerShell,
  ComposerStatusRow,
  ComposerAccessUsage,
  ModelPickerTriggerControl,
  Tooltip,
  ONE_LINE_COMPOSER_CLASS_NAMES,
  TOUCH_ONE_LINE_EDITOR_CONTAINER_CLASS,
  expandedComposerEditorContainerClassName,
  CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
  useOneLineComposer,
  useAnimatedComposerBox,
  useComposerChipsCompact,
  useStatusRowCompact,
  ChatComposerToolbar,
  ComposerSendButton,
  ComposerDrawer,
  buildPlanModeChip,
  type ChatComposerToolbarChipConfig,
  buildQuestionReadyChip,
  ErrorBanner,
  ModelProviderIcon,
  ThinkingLevelPanelPicker,
  ThinkingLevelProviderHint,
  useIsPhone,
  type UsageIndicatorUsage,
} from '@canopy/ui-shared';
import type {
  FileMentionOption,
  SerializedFileReference,
  SlashCommandOption,
  SlashCommandPreparation,
} from '@canopy/ui-rich/types';
import {
  type AddMarketplaceSeam,
  ComposerEditorMenu,
  type ComposerMenuCommandOutcome,
  type ComposerMenuItem,
  type ComposerMenuPick,
  countRemoteControlPluginSelections,
  type DirectoryPickerOption,
  getSlashCommandInsertText,
  isPluginCatalogLoading,
  ModelGatewayNotice,
  PendingAttachmentRow,
  pluginCatalogFailureAfterLoad,
  pluginCatalogLoadsAfterSettle,
  pluginCatalogLoadsAfterStart,
  type PluginCatalogLoadScope,
  type PluginCatalogScopeLoads,
  RemoteControlDirectoryPicker,
  RemoteControlModelPicker,
  RemoteControlPluginsPicker,
  type RemoteControlPluginsPickerProps,
  resolveComposerThinking,
  resolveModelOptionProviderType,
  resolveRemoteControlExecutionHarness,
  resolveUsageIndicatorIsCodex,
  toUsageIndicatorUsage,
  usePinnedPlanCopy,
} from '@canopy/ui-app';
import { useAccountMcpSeam } from './AccountMcpConnection';
import { isCapabilityInvocableEnableRef } from '@/lib/capabilities/invocable-inventory-contract';
import { useBrowserModelRoutingAvailability } from './use-model-routing-availability';
import { resolveCapabilityHarness } from '@/lib/capabilities/capability-harness-resolver';
import type { RemoteControlSlateEditorHandle } from './remote-control-slate-editor';
import {
  createComposerMenuChannel,
  type ComposerEditorMenuSession,
} from '@canopy/ui-rich/editor';
import { RemoteControlComposerEditor } from './remote-control-composer-editor';
import {
  RemoteControlScriptTypeahead,
  type RemoteControlScriptActionsTarget,
  type RemoteControlScriptTypeaheadHandle,
} from './remote-control-script-typeahead';
import { usePendingSlashCommand } from './use-pending-slash-command';
import {
  directFileMentions,
  directInvocables,
  directPluginCatalog,
  directResolveInvocable,
  directSlashCommands,
  uploadComposerAttachment,
  useDirectComposerClient,
  type DirectInventoryChat,
} from './direct-composer-client';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  cloudCapabilityCatalogWorkspaceId,
  fetchCloudCapabilityCatalog,
  useCloudCapabilityCatalog,
} from '@/lib/cloud-client/cloud-capability-catalog';
import {
  invocableRowsToCommands,
  workspaceInvocableInventory,
} from '@/lib/cloud-client/cloud-invocables';
import type { CatalogInvocablesListParams } from '@canopy/protocol/canopy-core';
import type { CanopyClient, CatalogInvocablesList } from '@canopy/app-core';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  isRemoteControlInvocableCommandData,
  isRemoteControlInvocableWorkspace,
} from '@/lib/canopy-client/composer-editor';
import { useBrandOptional } from '@/components/brand-provider';
import {
  ATTACHMENT_SIGN_IN_COPY,
  useGuestGate,
  type GuestDraftSnapshot,
} from '@/components/guest-gate';
import { useComposerModelLibrary } from '@/components/remote-control/chat/use-composer-model-library';
import { FirstScreenShellStateContext } from '@/components/remote-control/new-task-first-screen-controls';
import {
  composerThinkingLevels,
  resolveComposerModelView,
  resolveComposerPlaceholder,
  type ComposerControlsData,
  type ComposerModelView,
} from './composer-controls-view';
import { FirstScreenRegion } from '@/components/first-screen/first-screen';

/** A cloud chat's attachment owner. */
interface CloudAttachmentTarget {
  readonly workspaceLocalId: string;
  readonly chatId: string;
}

/**
 * The add-marketplace dialog talks to this app's own marketplace endpoints, so
 * the shared plugins picker takes it as a prop rather than importing it. It
 * stays code-split: it is a large component reachable only through an explicit
 * button click, and the picker sits on the always-mounted composer.
 */
const CloudMarketplaceAddDialog = dynamic(
  () =>
    import('@/components/remote-control/chat/CloudMarketplaceAddDialog').then(
      (module) => module.CloudMarketplaceAddDialog,
    ),
  { ssr: false },
);

/**
 * The composer's pure decision logic now lives in `@canopy/ui-app` so the
 * desktop composer and the shared `ChatComposer` answer the same questions the
 * same way (web chat parity, slice 3). Re-exported here because this module is
 * their historical home: every existing import site and spec keeps working.
 */
export {
  defaultChatPlaceholder,
  getSlashCommandInsertText,
  resolveComposerThinking,
  resolveModelOptionProviderType,
  resolveRemoteControlExecutionHarness,
  resolveUsageIndicatorIsCodex,
  toUsageIndicatorUsage,
};

import type { PluginsPickerSaveBase } from '@canopy/ui-app';
export { buildComposerOverflowMenuItems } from '@canopy/ui-app';

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};
Object.freeze(EMPTY_SELECTIONS.collectionIds);
Object.freeze(EMPTY_SELECTIONS.skillRefs);
Object.freeze(EMPTY_SELECTIONS.pluginRefs);
Object.freeze(EMPTY_SELECTIONS);

const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 2;
const COMMAND_ENABLE_UNAVAILABLE_REASON =
  'Choose plugins from a code task to use this command';

/**
 * True when focus is on a control the user is actively working with — another
 * text-entry surface or an expanded picker/menu/dialog — in which case a
 * late-mounting composer must not steal it (CAN-1988). A plainly-focused
 * button (e.g. the New Task trigger that opened this surface) does not count
 * as an intentional focus target.
 */
function focusIsIntentionallyElsewhere(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) {
    return false;
  }
  if (
    active.isContentEditable ||
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  ) {
    return true;
  }
  if (active.getAttribute('aria-expanded') === 'true') {
    return true;
  }
  return (
    active.closest('[role="listbox"], [role="menu"], [role="dialog"]') !== null
  );
}

/**
 * Mirrors the desktop renderer's `dataTransferHasFiles`
 * (`apps/desktop-app/src/renderer/src/lib/terminal-file-drop.ts`), which
 * `apps/web` may not import. `types` is the only reliable signal during
 * `dragenter`/`dragover`: browsers withhold `dataTransfer.files` until drop.
 */
function dataTransferHasFiles(
  dataTransfer: DataTransfer | null | undefined,
): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

function mergeUniqueSelections<T>(
  defaults: T[],
  current: T[],
  keyOf: (value: T) => string,
): T[] {
  const seen = new Set(defaults.map(keyOf));
  return [
    ...defaults,
    ...current.filter((value) => {
      const key = keyOf(value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
}

function mergePluginSelectionSnapshots(
  defaults: RemoteControlChatTabPluginSelections,
  current: RemoteControlChatTabPluginSelections,
): RemoteControlChatTabPluginSelections {
  const defaultMcpServerRefs = defaults.mcpServerRefs ?? [];
  const currentMcpServerRefs = current.mcpServerRefs ?? [];
  return {
    ...defaults,
    ...current,
    collectionIds: mergeUniqueSelections(
      defaults.collectionIds,
      current.collectionIds,
      (id) => id,
    ),
    skillRefs: mergeUniqueSelections(
      defaults.skillRefs,
      current.skillRefs,
      (ref) => `${ref.sourceId}\u0000${ref.skillName}`,
    ),
    pluginRefs: mergeUniqueSelections(
      defaults.pluginRefs,
      current.pluginRefs,
      (ref) => `${ref.marketplaceId}\u0000${ref.pluginName}`,
    ),
    ...(defaults.mcpServerRefs !== undefined ||
    current.mcpServerRefs !== undefined
      ? {
          mcpServerRefs: mergeUniqueSelections(
            defaultMcpServerRefs,
            currentMcpServerRefs,
            (ref) => `${ref.serverId}\u0000${ref.configId}`,
          ),
        }
      : {}),
  };
}

/**
 * A question the agent waits on, asked in the composer as on desktop
 * (CAN-5652). The host delivers the answer and reports how its send went.
 */
export interface ChatInputQuestion {
  readonly requestId: string;
  /** The transcript tool call that asked it, when known. */
  readonly toolUseId?: string;
  readonly questions: readonly RemoteControlAskUserQuestion[];
  readonly busy: 'answer' | 'dismiss' | null;
  readonly errorKind: 'submit' | 'dismiss' | null;
  /** A send got no decision, so only its retry may send again. */
  readonly locked: boolean;
  /** Why this viewer cannot answer, when they cannot. */
  readonly readOnlyHint?: string;
  readonly onAnswer: (answers: RemoteControlAskUserQuestionAnswer[]) => void;
  readonly onSkip: () => void;
  readonly onRetry: () => void;
  /**
   * Set when the agent asks for secrets (RequestSecrets): the composer shows
   * the shared secret form instead of the question, and the values go only
   * to `onSubmit`, never to a draft or the question's answers.
   */
  readonly secretRequest?: ChatInputSecretRequest;
}

/** A secret request the composer asks with the shared secret form. */
export interface ChatInputSecretRequest {
  readonly agentName: string;
  readonly reason: string;
  readonly items: readonly SecretRequestPromptItem[];
  readonly busy: 'submit' | 'decline' | null;
  readonly errorKind: 'submit' | 'decline' | null;
  readonly errorMessage?: string;
  /** The request can't take any answer now: the form locks. */
  readonly settled?: 'ended' | 'answered';
  /**
   * The footer and storage the computer reported. A paired desktop's chat
   * passes its own; a cloud chat leaves them unset.
   */
  readonly accessMode?: 'ask' | 'full' | 'cloud';
  readonly storage?: 'encrypted' | 'session';
  /** The paired computer's name, for the offline notice. */
  readonly computerName?: string;
  /** The paired computer is offline; values are never queued for it. */
  readonly computerOffline?: boolean;
  readonly onSubmit: (submission: SecretRequestPromptSubmission) => void;
  readonly onDecline: () => void;
}

const NO_QUESTIONS: readonly RemoteControlAskUserQuestion[] = [];
/** The composer menu's actions while the toolbar that offers them is hidden. */
const NO_PLUS_ITEMS: ComposerMenuItem[] = [];

/** Composer mechanics a `beforeComposer` render prop may use. */
export interface ChatInputComposerTools {
  readonly focusComposer: () => void;
}

interface ChatInputProps {
  recovery?: WebComposerRecoveryHost;
  /**
   * Rendered directly on the composer box's top edge, inside the composer's
   * own top inset, as desktop's `beforeComposer` is: the worktree chat tip
   * (CAN-4904) attaches here. A host that draws its own top `ComposerDrawer`
   * passes a function and places the composer's tip (the plan hint,
   * CAN-4008) first in it; otherwise the composer draws the tip in a drawer
   * of its own. `focusComposer` returns focus to the editor, keeping its
   * selection, for a tip whose dismissal removes the focused control.
   */
  beforeComposer?:
    | ReactNode
    | ((composerTip: ReactNode, tools: ChatInputComposerTools) => ReactNode);
  /**
   * Rendered on the composer box's bottom edge, where desktop hangs a Claude
   * Mod's status lines.
   */
  afterComposer?: ReactNode;
  planReview?: RemoteControlChatPlanReview | null;
  onApprovePlan?: (approval: ChatPlanReviewApproval) => Promise<void>;
  /** The question the agent waits on; it takes over the composer. */
  question?: ChatInputQuestion | null;
  /** Active chat id; required by the cloud invocables endpoint. */
  chatId?: string;
  /**
   * The chat voice mode talks in, for a host that passes no `chatId` (a
   * Cowork chat on a directly controlled computer, whose Work Entry is
   * `worktreeLocalId`). Defaults to `chatId`.
   */
  voiceModeChatId?: string;
  /**
   * The chat whose insert-text requests this composer takes, when the host
   * keys its drafts by something other than `chatId` (the standalone Portal
   * chat passes no `chatId`). Defaults to `chatId` (CAN-6801).
   */
  insertChatId?: string;
  composerText: string;
  /**
   * Seed the freshly mounted editor with a preserved draft. Hosts that remount
   * the composer on a target switch (the New Task view keys it per workspace)
   * pass the live draft here so switching destinations does not drop typed
   * text. Read once at editor mount; later changes are ignored.
   */
  initialText?: string;
  /** Acknowledges the actual editor snapshot after mount or controlled restoration. */
  onDraftReady?: (
    draft: { text: string; fileReferences: SerializedFileReference[] },
    focus: () => void,
  ) => void;
  /**
   * Serialized file references belonging to {@link initialText}, so a
   * preserved draft keeps its mention pills across the remount. Also supplies
   * pill metadata when a failed send restores an emptied editor.
   */
  initialFileReferences?: SerializedFileReference[];
  setComposerText: (value: string) => void;
  /** Atomic snapshot callback for hosts whose draft outlives this editor. */
  onDraftChange?: (draft: {
    readonly text: string;
    readonly fileReferences: readonly SerializedFileReference[];
  }) => void;
  /**
   * Mirror of the editor's serialized file references on every change, for
   * hosts that track a preservable draft (paired with
   * {@link initialFileReferences}).
   */
  onFileReferencesChange?: (fileReferences: SerializedFileReference[]) => void;
  /**
   * Whether the composer holds attachments, which live only in this page:
   * a host about to leave it (a blocked MCP sign-in popup) keeps the tab
   * instead (REG-3030).
   */
  onPendingAttachmentsChange?: (pending: boolean) => void;
  commandsDisabled: boolean;
  /** Hide the trailing send/stop control for a permanently read-only view. */
  hideSubmitControl?: boolean;
  /**
   * Blocks message submission (Send button, Enter) while keeping the composer
   * fully editable. The New Task view passes its control-hydration state here
   * so typing starts immediately while models/plugins/pipelines load, and the
   * draft stays editable when hydration fails and a retry is offered
   * (CAN-1988). Unlike {@link commandsDisabled}, this does not disable the
   * editor, typeaheads, or pickers.
   */
  sendBlocked?: boolean;
  /**
   * Mounts the shared `!` script typeahead and terminal-mode send. Hosts pass
   * {@link remoteControlScriptActionsTarget}, which stays null until the target has
   * both a terminal and the script-action API; omitted, `!` is ordinary text.
   */
  scriptActionsTarget?: RemoteControlScriptActionsTarget | null;
  /**
   * The paired desktop's chat this composer drafts for, so the chat's Claude
   * Mods can read it once the person uses it here; null or omitted
   * for chats whose Mod surface is not relayed.
   */
  modChat?: ClaudeModSurfaceChat | null;
  /**
   * Focus the editor as soon as its code-split chunk mounts, so the user can
   * type without an extra click/tap (CAN-1988). Skipped when focus is already
   * on another text input or inside an intentionally opened
   * picker/menu/dialog, so late editor mounts never steal an interaction.
   */
  autoFocus?: boolean;
  turnInFlight: boolean;
  /**
   * What a send does while the turn runs, from the chat's running-turn send
   * decision (CAN-7353). Queue when the host does not say.
   */
  runningTurnSendMode?: SendWhileRunning;
  /**
   * How the chat's live session applies a model or thinking-level change,
   * from the paired desktop's chat summary; absent for sessions that apply
   * changes live and for older desktops.
   */
  settingApplication?: RemoteControlChatSettingApplication;
  /** The running turn's settings, from the same summary; absent when idle. */
  turnSettings?: RemoteControlChatTurnSettings;
  /**
   * Idle-state placeholder, when the host knows better than the capability
   * derivation does.
   *
   * {@link defaultChatPlaceholder} names the affordances the composer can
   * actually reach, which is right for a live chat and wrong for the
   * pre-session composer: it has no slash catalog, so it derived the bare
   * "Send a message" and read as a lesser box than the one it hands off to.
   * The state placeholders (reconnecting, plan mode) still win over this.
   */
  placeholderOverride?: string;
  visibleStatus: RemoteControlConnectionStatus;
  onSend: (input?: {
    text: string;
    fileReferences: SerializedFileReference[];
    cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
    cloudAttachmentFiles?: File[];
    onSubmissionIdentity?: (userMessageId: string) => void;
  }) => void | Promise<void>;
  /** Enable cloud attachment inputs for a canonical or deferred cloud chat. */
  attachmentsEnabled?: boolean;
  /** External (non-`cloud:`-prefixed) chat id used by attachment routes. */
  cloudAttachmentChatId?: string;
  /** Keep selected files local until the host provisions and sends a new chat. */
  deferAttachmentUploads?: boolean;
  onStop?: () => void | Promise<void>;
  /**
   * The shell's session id. A cloud chat's typeahead menus and capability
   * catalog are scoped by it; without one they stay dormant.
   */
  sessionId?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  /**
   * The Cowork chat this composer writes to, on a directly controlled
   * computer. Its `/` menu lists that chat's inventory through a standalone
   * target. Worktree chats use `chatId` instead.
   */
  standaloneInventoryChatId?: string;
  searchCloudFileMentions?: (query: string) => Promise<FileMentionOption[]>;
  multiRepo?: boolean;
  /**
   * Active chat's provider hint, sourced from the projected
   * `RemoteControlChatSummaryEntity.providerType` (worktree chats) or
   * `RemoteControlStandaloneChatEntity.providerType` (standalone chats). Drives both
   * the leading model logo (Claude/Codex/Ollama) and the thinking-level cycle
   * (Codex has no `max` tier).
   */
  providerType?: ChatThinkingProviderHint;
  /**
   * Thinking-only provider hint when execution controls cannot name a provider.
   * Cloud uses `unknown` here to suppress the historical Claude fallback while
   * leaving provider-scoped plugins, icons, and fast mode unset.
   */
  thinkingProviderHint?: ChatThinkingProviderHint;
  /**
   * Active chat's model display label, sourced from the projected
   * `RemoteControlChatSummaryEntity.modelLabel` (worktree chats) or
   * `RemoteControlStandaloneChatEntity.modelLabel` (standalone chats). Falls back to
   * a provider-derived label when unset.
   */
  modelLabel?: string;
  /**
   * Active chat's current model id (registry key), sourced from the projected
   * `RemoteControlChatSummaryEntity.model`. Seeds the model picker's selected row.
   */
  model?: string;
  /**
   * The connected desktop's projected model catalog (CAN-1218). When present
   * (and non-empty) together with {@link onSelectModel} and an active session,
   * the model chip becomes a functional picker; otherwise it stays the disabled
   * "managed in {brand}" chip.
   */
  availableModels?: ModelCatalog;
  /**
   * Model-library access for {@link availableModels}, from a host that has no
   * chat surface around it to read it from (the pre-session composer). Cloud
   * chats read their work owner's access from the surface instead.
   */
  modelLibraryAccess?: ModelLibraryAccess;
  /**
   * The viewer has no session, so {@link availableModels} is the server's
   * signed-out projection with every row unlocked: the picker shows no billing
   * cues, and the account and AI Credits ask comes at Send (CAN-7493). Set
   * only by the pre-session composer for a visitor with no session; a legacy
   * anonymous session keeps its locked catalog and its billing cues.
   */
  hideModelBilling?: boolean;
  /**
   * Cheap desktop projection of native provider auth (CAN-1217). Greys out
   * unavailable providers in the picker; an omitted provider key ("unknown",
   * cold cache) is treated optimistically as available.
   */
  providerAvailability?: RemoteControlChatProviderAvailability;
  /**
   * Execution harness captured by the desktop for this started session
   * (projected `executionHarness`). Filters resumable model choices in the
   * picker; absent for legacy payloads and not-yet-pinned chats.
   */
  capturedHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  /**
   * Running token/cost/turn usage projected on the cloud chat summary
   * (REG-2943). Renders the composer's context meter for cloud chats; the
   * desktop-relay scope omits it and renders no meter.
   */
  usage?: RemoteControlChatUsage;
  /**
   * Select a model; fires `portal.chat.set_model` on the host. Its presence
   * (with a non-empty {@link availableModels}) is what upgrades the disabled
   * model chip to a live picker.
   */
  onSelectModel?: (
    modelId: string,
    harness?: AgentExecutionHarness,
  ) => void | Promise<boolean>;
  /** Persisted Auto mode, independent from the last concrete model. */
  modelSelectionMode?: 'auto';
  /** Paired desktop advertises this bit; cloud is supported by its server. */
  modelRoutingSupported?: boolean;
  /** Select Auto without inventing a model id. */
  onSelectAuto?: () => void;
  /**
   * Currently persisted plugin/collection/skill/MCP selections projected from
   * the chat summary (CAN-1219). Seeds the plugins selector and the chip badge.
   */
  pluginSelections?: RemoteControlChatTabPluginSelections;
  /**
   * The pre-chat host has not set an explicit selection override, so a
   * workspace inventory's defaults still participate in enable-on-select.
   * False for explicit empty selections, existing chats, and remote scopes.
   */
  inheritWorkspacePluginSelections?: boolean;
  /**
   * The part of {@link pluginSelections} a cloud chat inherits from its
   * project's default plugins; the selector badges those rows.
   */
  inheritedPluginSelections?: RemoteControlChatTabPluginSelections;
  /**
   * Persist a new plugin selection set; fires `portal.chat.set_plugin_selections`
   * on the host. Its presence (with an active session) is what upgrades the
   * disabled Plugins chip to a live selector — the worktree scope wires it; the
   * standalone scope wires it when the host projects its selections.
   */
  deferredPluginPolicy?: RemoteControlPluginsPickerProps['deferredTools'];
  onChangePluginSelections?: (
    selections: RemoteControlChatTabPluginSelections,
    base?: PluginsPickerSaveBase,
  ) => void | Promise<void>;
  /** The stamp of the defaults `pluginSelections` used (CAN-9977). */
  pluginDefaultsRevision?: string;
  /**
   * Called synchronously from the plugins selector's Save click with the
   * saved and the previous selection, so the cloud host can start sign-in
   * for the MCP servers the save attached inside the user's gesture
   * (REG-3030).
   */
  onPluginSelectionsApplied?: (
    next: RemoteControlChatTabPluginSelections,
    previous: RemoteControlChatTabPluginSelections,
  ) => void;
  /**
   * The cloud host's records of selected capabilities the chat's bundle could
   * not carry (REG-3042), which the plugins selector renders as rows with a
   * status and Remove. Omitted on the desktop-relay scope.
   */
  pluginSelectionsUnavailable?: readonly CapabilityUnavailable[];
  /**
   * Whether plan-mode is available for this chat. Defaults to `true`. The
   * standalone (cowork) scope passes `false` so the plan chip is hidden,
   * matching the desktop composer, which disables plan-mode for cowork chat
   * targets (`!isCoworkChatTarget`) — cowork sends are dispatched with
   * `planMode: false` regardless.
   */
  canUsePlanMode?: boolean;
  /** Pipeline/terminal exclusion and effective read-only Plan capability. */
  planHintPipelineMode?: boolean;
  planHintReadOnly?: boolean;
  planHintActive?: boolean;
  /**
   * Offer the GitHub star prompt (CAN-5604). The New Task composer opts out,
   * as desktop Home does: its send navigates into the chat, which shows it.
   */
  githubStarPromptEnabled?: boolean;
  /**
   * Controlled plan-mode. The worktree scope wires this to the shared chat
   * store (so the store stays the single source of truth `buildChatSendPayload`
   * reads from); omit it and the composer keeps plan-mode in local state
   * (the standalone scope, whose send path does not carry plan-mode).
   */
  planMode?: boolean;
  /** Toggle callback for controlled plan-mode; receives the next value. */
  onPlanModeChange?: (next: boolean) => void | Promise<boolean>;
  /**
   * Controlled thinking level. Wired to the shared chat store in the worktree
   * scope; omit for local state (standalone). Paired with {@link onCycleThinking}.
   */
  thinkingLevel?: ThinkingLevel;
  /** Whether this host supports clearing a sticky thinking override. */
  allowThinkingDefault?: boolean;
  /** Whether the cleared model/provider default is currently selected. */
  thinkingDefaultSelected?: boolean;
  /** Apply the next controlled thinking setting selected by the model-aware cycle. */
  onCycleThinking?: (next: ThinkingSetting) => void;
  /** Disable only the thinking control while leaving composer send state unchanged. */
  thinkingDisabled?: boolean;
  /**
   * Controlled fast-mode. The worktree scope owns this optimistically (there is
   * no projected fast-mode yet — CAN-1217) and carries it inline on send via
   * `modelConfig.fastMode`; omit it and the composer keeps fast-mode in local
   * state. Only rendered when the provider supports it (Codex today, matching
   * desktop's `modelConfigForProviderSupportsFastMode`).
   */
  fastMode?: boolean;
  /** Per-model Fast capability. Omit to keep the desktop harness fallback. */
  fastModeSupported?: boolean;
  /** Toggle callback for controlled fast-mode; receives the next value. */
  onFastModeChange?: (next: boolean) => void;
  /**
   * Exact projected Codex speed. `ultrafast` shows the desktop-managed Ultra
   * fast state on the fast chip: the web cannot choose Ultra fast, and
   * selecting the chip sends the legacy Fast command, which replaces it.
   */
  speed?: CodexSpeed;
  /**
   * Multi-repo child repos for the directory picker. Present only for
   * multi-repo worktree workspaces; the picker chip renders when this is
   * non-empty and {@link onSelectRepo} is supplied.
   */
  childRepos?: DirectoryPickerOption[];
  /**
   * Currently selected repo id (seeded from the projected
   * `RemoteControlChatSummaryEntity.selectedRepoId`). `undefined` means the workspace
   * root.
   */
  selectedRepoId?: string;
  /** Select a working directory; carried inline on send as `selectedRepoId`. */
  onSelectRepo?: (repoId: string | undefined) => void;
  /**
   * Locks the directory picker once the chat's provider session has started
   * (the cwd is fixed for the life of the session). Mirrors desktop, which
   * disables its picker after `hasStartedSession`.
   */
  directorySessionLocked?: boolean;
  /** Hide chat-only controls when the New Task draft is in pipeline mode. */
  chatControlsVisible?: boolean;
  /**
   * The host's own `+` rows after the chat composer's (New Task's Workflow
   * row, CAN-7261). Shown with the other rows, while the chat controls are.
   */
  extraPlusItems?: readonly ComposerMenuItem[];
  /**
   * The host's Workflow chip beside + while a workflow is attached
   * (CAN-7513). With the chat controls hidden, + still shows, offering the
   * host's own rows, so the workflow can be changed.
   */
  workflowChip?: ChatComposerToolbarChipConfig;
  /**
   * Optional row rendered below the composer toolbar, inside the same bordered
   * shell. The New Task surface uses it for the workspace + branch target
   * pickers, matching the desktop Home composer without duplicating the rich
   * editor or toolbar.
   */
  footerSlot?: ReactNode;
  /**
   * What the footer band holds AT PHONE WIDTH, when anything survives there.
   *
   * The phone drops the footer band by default, because for most hosts that
   * band is only the workspace pill and dropping it is the whole point of
   * plan 3.4/3.6. But the signed-in code-workspace New Task composer puts
   * MORE than the pill down there: the branch-target picker and the
   * pipeline/chat mode toggle live in the same row, and blanket-suppressing
   * the band would make two working controls unreachable on a phone rather
   * than decluttering one decorative one.
   *
   * So a host that has something worth keeping passes the reduced row here.
   * Absent (the default) keeps the band absent on phone, which is right for
   * the guest entry, the homepage, and the provisioning branch, where the
   * pill is all there was.
   *
   * NOTE THE PAIRING RULE STILL HOLDS. `footerStatus` never renders in this
   * band on phone — it moves out of flow into the toolbar row either way — so
   * whichever branch a host takes, the band's presence does not change between
   * the idle and the sending state and the composer's box cannot grow
   * mid-interaction.
   */
  phoneFooterSlot?: ReactNode;
  /**
   * The controls from a first-screen data region (CAN-3751). The plugins,
   * model, plan, fast and effort controls then render inside one, filled from
   * the server's reads while the host's own data is still on its way. Called
   * inside the region with the render for a set of control data; the host
   * renders it with the data its reads give, or `null` to keep these props'.
   */
  controlsFromFirstScreen?: (
    render: (data: ComposerControlsData | null) => ReactNode,
  ) => ReactNode;
  /**
   * Optional progress row pinned to the right of the footer band, under the
   * send button. It renders out of flow so an in-progress status can never
   * wrap, grow the composer, or shift the surrounding page: the composer's box
   * is identical whether or not a status is showing.
   */
  footerStatus?: ReactNode;
}

/** What the rail controls render from. */
interface ComposerControlState {
  readonly view: ComposerModelView;
  readonly availableModels: ModelCatalog | undefined;
  readonly model: string | undefined;
  readonly modelLabel: string | undefined;
  readonly providerType: ChatThinkingProviderHint | undefined;
  readonly providerAvailability:
    | RemoteControlChatProviderAvailability
    | undefined;
  readonly planMode: boolean;
  readonly fastMode: boolean;
  readonly supportsFastMode: boolean;
  readonly executionHarness: ChatThinkingProviderHint | undefined;
}

/** Controls projected from props or the initial first-screen data region. */
interface ToolbarControls {
  readonly pluginsSlot: ReactNode;
  readonly modelSlot: ReactNode;
  readonly thinkingSlot: ReactNode;
  /** The pending-change cue after the controls it describes. */
  readonly pendingSlot: ReactNode;
}

function ToolbarControlsGroup({
  controls,
}: {
  readonly controls: ToolbarControls;
}): ReactNode {
  return (
    <>
      {controls.pluginsSlot}
      {controls.modelSlot}
      {controls.thinkingSlot}
      {controls.pendingSlot}
    </>
  );
}

/**
 * Pixel-faithful port of Canopy's desktop ChatInput composer.
 *
 * The outer container, padding, focus-within ring, and bottom-row control
 * layout all mirror `apps/desktop-app/src/renderer/src/components/chat/ChatInput.tsx`.
 * The portal cannot drive Canopy's plugin/model/plan/thinking state from the
 * browser, so the corresponding controls render as disabled chips with a
 * tooltip explaining "Managed in Canopy" — but they keep the desktop chip
 * styling so the visual identity matches.
 */
export function ChatInput(props: ChatInputProps): ReactNode {
  return (
    <ComposerTipArbiterProvider>
      <ChatInputContent {...props} />
    </ComposerTipArbiterProvider>
  );
}

function ChatInputContent({
  beforeComposer,
  afterComposer,
  chatId,
  voiceModeChatId = chatId,
  insertChatId = chatId,
  composerText,
  initialText,
  onDraftReady,
  initialFileReferences,
  setComposerText,
  onDraftChange,
  onFileReferencesChange,
  onPendingAttachmentsChange,
  commandsDisabled,
  hideSubmitControl = false,
  sendBlocked = false,
  scriptActionsTarget = null,
  modChat = null,
  autoFocus = false,
  turnInFlight,
  runningTurnSendMode = 'queue',
  settingApplication,
  turnSettings,
  placeholderOverride,
  visibleStatus,
  planReview,
  onApprovePlan,
  question = null,
  onSend,
  recovery,
  attachmentsEnabled = false,
  cloudAttachmentChatId,
  deferAttachmentUploads = false,
  onStop,
  sessionId,
  workspaceLocalId,
  worktreeLocalId,
  standaloneInventoryChatId,
  searchCloudFileMentions,
  multiRepo = false,
  providerType,
  thinkingProviderHint,
  modelLabel,
  model,
  availableModels,
  modelLibraryAccess,
  hideModelBilling = false,
  providerAvailability,
  capturedHarness,
  modelHarnessLocked,
  usage,
  onSelectModel,
  modelSelectionMode,
  modelRoutingSupported = false,
  onSelectAuto,
  pluginSelections,
  inheritWorkspacePluginSelections = false,
  inheritedPluginSelections,
  pluginDefaultsRevision,
  onChangePluginSelections,
  deferredPluginPolicy,
  onPluginSelectionsApplied,
  pluginSelectionsUnavailable,
  canUsePlanMode = true,
  planHintPipelineMode = false,
  planHintReadOnly = false,
  planHintActive = true,
  githubStarPromptEnabled = true,
  planMode,
  onPlanModeChange,
  thinkingLevel,
  allowThinkingDefault = false,
  thinkingDefaultSelected = false,
  onCycleThinking,
  thinkingDisabled,
  fastMode,
  fastModeSupported,
  onFastModeChange,
  speed,
  childRepos,
  selectedRepoId,
  onSelectRepo,
  directorySessionLocked = false,
  chatControlsVisible = true,
  extraPlusItems = NO_PLUS_ITEMS,
  workflowChip,
  footerSlot,
  phoneFooterSlot,
  footerStatus,
  controlsFromFirstScreen,
}: ChatInputProps): ReactNode {
  const brand = useBrandOptional();
  /**
   * The app name for "managed in ..." prose, already resolved to a fallback.
   * Distinct from the raw `brand?.displayName` the model picker takes, which
   * defaults itself to `AI Credits` for vendorless gateway rows — passing this
   * one there would put "the desktop app" in a section heading.
   */
  const managingAppName = brand?.displayName ?? 'the desktop app';
  // Soft read: outside a provider this is a no-op gate, so remote-control-only
  // trees and unit harnesses keep exactly today's behavior.
  const guestGate = useGuestGate();
  // Plan-mode and thinking-level are controlled when the host supplies the
  // value (worktree scope, backed by the shared chat store) and fall back to
  // local state otherwise (standalone scope).
  const [closedPlanReviewId, setClosedPlanReviewId] = useState<string>();
  const [approvingPlanId, setApprovingPlanId] = useState<string>();
  const approvingPlanRef = useRef<string | undefined>(undefined);
  const [planApprovalError, setPlanApprovalError] = useState<{
    requestId: string;
    chatId: string | undefined;
    message: string;
    /** Stays visible after the computer clears the review (CAN-7435). */
    persistsAfterReview: boolean;
  }>();
  // A chat switch, or a turn starting or ending by any route, retires the
  // error: an approved-but-not-started notice must not outlive the work it
  // waits for, even when its rejection lands after that work began.
  const [planApprovalErrorScope, setPlanApprovalErrorScope] = useState({
    chatId,
    turnInFlight,
  });
  if (
    planApprovalErrorScope.chatId !== chatId ||
    planApprovalErrorScope.turnInFlight !== turnInFlight
  ) {
    setPlanApprovalErrorScope({ chatId, turnInFlight });
    setPlanApprovalError(undefined);
  }
  // Voice mode (CAN-8468) is the shared composer control. On the web it
  // calls the paired computer, which runs the conversation (CAN-8620); the
  // composite offers it only in that computer's chats. While it runs it owns
  // the box, as on desktop: its bar replaces the text row and the toolbar,
  // or its view covers the chat panel (`VoiceModeViewHost`) when narrow.
  const voiceMode = useComposerVoiceMode(
    workspaceLocalId && worktreeLocalId && voiceModeChatId
      ? {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          chatId: voiceModeChatId,
        }
      : null,
    Boolean(workspaceLocalId && worktreeLocalId && voiceModeChatId),
  );
  const voiceModeActive = voiceMode?.active === true;
  const planReviewAvailable = planReview != null && onApprovePlan !== undefined;
  // Copy plan reads this exact proposal's revision in full: the transcript's
  // copy may be truncated, and the plan may have a newer revision (CAN-5354).
  const planReviewCopy = usePinnedPlanCopy(
    planReview != null &&
      onApprovePlan !== undefined &&
      workspaceLocalId &&
      worktreeLocalId
      ? {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          planId: planReview.planId,
          revisionNumber: planReview.revisionNumber,
        }
      : null,
  );
  const planReviewOpen =
    planReviewAvailable && closedPlanReviewId !== planReview.requestId;
  const onAnswerQuestion = question?.onAnswer;
  const questionPrompt = useQuestionPrompt({
    requestId: question?.requestId ?? '',
    questions: question?.questions ?? NO_QUESTIONS,
    onSubmit: useCallback(
      (answers: RemoteControlAskUserQuestionAnswer[]): void =>
        onAnswerQuestion?.(answers),
      [onAnswerQuestion],
    ),
  });
  const questionPromptClosed = useQuestionPromptClosed(question?.requestId);
  const questionPromptOpen = question !== null && !questionPromptClosed;
  const questionReady = question !== null && !questionPromptOpen;
  // Answers cannot go while one is in flight, after a send that got no
  // decision, or for a viewer who cannot answer.
  const questionLocked =
    question === null ||
    question.busy !== null ||
    question.locked ||
    question.readOnlyHint !== undefined;
  // Closing or reopening the prompt moves the editor: focus it once moved.
  const [questionFocusRequest, setQuestionFocusRequest] = useState(0);
  const closeQuestionPrompt = (): void => {
    if (question) setQuestionPromptClosed(question.requestId, true);
    setQuestionFocusRequest((count) => count + 1);
  };
  const reopenQuestionPrompt = (): void => {
    if (question) setQuestionPromptClosed(question.requestId, false);
    setQuestionFocusRequest((count) => count + 1);
  };
  const skipQuestion = (): void => {
    questionPrompt.discard();
    question?.onSkip();
  };
  const approvePlan = (): void => {
    if (
      !planReview ||
      !onApprovePlan ||
      commandsDisabled ||
      sendBlocked ||
      turnInFlight ||
      approvingPlanRef.current
    )
      return;
    const { requestId, planId, revisionNumber } = planReview;
    approvingPlanRef.current = requestId;
    setApprovingPlanId(requestId);
    setPlanApprovalError(undefined);
    void onApprovePlan({ requestId, planId, revisionNumber })
      .catch((error: unknown) => {
        const outcome =
          error instanceof PlanApprovalOutcomeError ? error : undefined;
        setPlanApprovalError({
          requestId,
          chatId,
          message: outcome?.message ?? 'Could not approve the plan. Try again.',
          persistsAfterReview: outcome?.persistsAfterReview ?? false,
        });
      })
      .finally(() => {
        approvingPlanRef.current = undefined;
        setApprovingPlanId(undefined);
      });
  };
  const planModeControlled = planMode !== undefined;
  const [localPlanMode, setLocalPlanMode] = useState(false);
  const effectivePlanMode = planModeControlled ? planMode : localPlanMode;

  const thinkingControlled = thinkingLevel !== undefined;
  const [localThinkingLevel, setLocalThinkingLevel] =
    useState<ThinkingLevel>('off');
  const effectiveThinkingLevel = thinkingControlled
    ? thinkingLevel
    : localThinkingLevel;
  const effectiveThinkingDisabled = thinkingDisabled ?? commandsDisabled;

  const fastModeControlled = fastMode !== undefined;
  const [localFastMode, setLocalFastMode] = useState(false);
  const effectiveFastMode = fastModeControlled ? fastMode : localFastMode;
  const selectionMetadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: model,
    executionHarness: capturedHarness,
    providerHint: providerType,
  });
  const executionHarness = selectionMetadata.executionHarness ?? providerType;
  // Native Cloud supplies exact per-model support from Core metadata. Remote
  // Control omits it and keeps the desktop's established Codex-harness rule.
  const supportsFastMode = fastModeSupported ?? executionHarness === 'codex';
  // Ultra fast projects `fastMode: false`; name it instead of showing an idle
  // Fast chip that reads as Regular.

  const directoryOptions = childRepos ?? [];
  const showDirectoryPicker =
    multiRepo && directoryOptions.length > 0 && onSelectRepo !== undefined;

  const editorRef = useRef<RemoteControlSlateEditorHandle | null>(null);
  // Stable for the composer's life; resolves the editor only when called, so
  // a tip that outlives the editor focuses nothing.
  const [composerTools] = useState(
    (): ChatInputComposerTools => ({
      focusComposer: (): void => editorRef.current?.focus(),
    }),
  );
  const scriptTypeaheadRef = useRef<RemoteControlScriptTypeaheadHandle | null>(
    null,
  );
  const scriptAnchorRef = useRef<HTMLSpanElement | null>(null);
  const scriptTypeaheadActive =
    scriptActionsTarget !== null && !commandsDisabled;
  const handleScriptKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      scriptTypeaheadRef.current?.handleKeyDown(event);
    },
    [],
  );
  const handleScriptSelectionChange = useCallback((): void => {
    scriptTypeaheadRef.current?.onSelectionChange();
  }, []);
  const getScriptSelection = useCallback(
    () => editorRef.current?.editor.selection,
    [],
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentSequenceRef = useRef(0);
  const attachmentUploadQueueRef = useRef<string[]>([]);
  const activeAttachmentUploadsRef = useRef(0);
  const sendingAttachmentIdsRef = useRef(new Set<string>());
  const detachedSendingAttachmentsRef = useRef(
    new Map<string, CloudAttachmentTarget & { attachmentId: string }>(),
  );
  // A directly controlled computer (CAN-5985) serves the composer's menus
  // through its own client.
  const directClient = useDirectComposerClient();
  // Attachments go through the target's client: the computer stores them for
  // a directly controlled desktop, cloud storage for a cloud chat (CAN-5386).
  const client = useOptionalCanopyClient();
  // Read at cleanup, so a new client doesn't rerun target-change cleanup.
  const clientRef = useRef(client);
  useLayoutEffect(() => {
    clientRef.current = client;
  }, [client]);
  const draftScope = JSON.stringify([cloudAttachmentChatId]);
  const drainAttachmentUploadQueueRef = useRef<() => void>((): void => {});
  // Composer drag affordance (CAN-2871). `fileDragDepthRef` is the same
  // enter/leave depth counter desktop's attachments dropzone uses
  // (`AttachmentsSection.tsx`): `dragenter`/`dragleave` also fire when the
  // pointer crosses the composer's nested children (editor, chips, toolbar),
  // so a plain boolean would flicker the highlight off mid-drag.
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const fileDragDepthRef = useRef(0);
  const [pendingAttachments, setPendingAttachments] = useState<
    PendingCloudAttachment[]
  >([]);
  const [attachmentIngestionError, setAttachmentIngestionError] = useState<
    string | null
  >(null);
  const pendingAttachmentsRef = useRef<PendingCloudAttachment[]>([]);
  const inputRevisionRef = useRef(0);
  const recoveryHostRef = useRef(recovery);
  useLayoutEffect(() => {
    recoveryHostRef.current = recovery;
  }, [recovery]);
  const hasPendingAttachments = pendingAttachments.length > 0;
  useEffect(() => {
    onPendingAttachmentsChange?.(hasPendingAttachments);
  }, [hasPendingAttachments, onPendingAttachmentsChange]);
  // Nothing is held once the composer is gone.
  useEffect(
    () => (): void => onPendingAttachmentsChange?.(false),
    [onPendingAttachmentsChange],
  );
  const [draftFileReferences, setDraftFileReferences] = useState({
    chatId,
    references: initialFileReferences ?? [],
  });
  const currentFileReferences = useMemo(
    () =>
      draftFileReferences.chatId === chatId
        ? draftFileReferences.references
        : (initialFileReferences ?? []),
    [chatId, draftFileReferences, initialFileReferences],
  );
  const observedEditorDraftRef = useRef({
    scope: draftScope,
    text: composerText,
    fileReferences: initialFileReferences ?? [],
  });
  useLayoutEffect(() => {
    if (observedEditorDraftRef.current.scope !== draftScope) {
      observedEditorDraftRef.current = {
        scope: draftScope,
        text: composerText,
        fileReferences: initialFileReferences ?? [],
      };
    }
  }, [composerText, initialFileReferences, draftScope]);
  const handleTextChange = useCallback(
    (text: string): void => {
      if (observedEditorDraftRef.current.text !== text) {
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        observedEditorDraftRef.current.text = text;
      }
      setComposerText(text);
    },
    [setComposerText],
  );
  // A picked script fills the whole draft; a command that reached the
  // terminal, or a typed answer to a question, clears it. Neither goes
  // through the chat send.
  const replaceScriptDraft = useCallback(
    (text: string): void => {
      editorRef.current?.replaceDraft(text, []);
      handleTextChange(text);
      editorRef.current?.focus();
    },
    [handleTextChange],
  );
  const clearDraft = useCallback((): void => {
    editorRef.current?.reset();
    handleTextChange('');
    editorRef.current?.focus();
  }, [handleTextChange]);
  // A picked answer takes the typed text with it, as a send would.
  const takeQuestionText = useCallback((): string => {
    const text = editorRef.current?.serialize().text ?? '';
    if (!text.trim()) return '';
    editorRef.current?.reset();
    handleTextChange('');
    return text;
  }, [handleTextChange]);
  const handleFileReferencesChange = useCallback(
    (references: SerializedFileReference[]): void => {
      if (
        JSON.stringify(observedEditorDraftRef.current.fileReferences) !==
        JSON.stringify(references)
      ) {
        observedEditorDraftRef.current.fileReferences = references;
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
      }
      setDraftFileReferences({ chatId, references });
      onFileReferencesChange?.(references);
    },
    [chatId, onFileReferencesChange],
  );
  const handleDraftChange = useCallback(
    (draft: {
      readonly text: string;
      readonly fileReferences: readonly SerializedFileReference[];
    }): void => {
      const references = draft.fileReferences.map((reference) => ({
        ...reference,
      }));
      if (
        observedEditorDraftRef.current.text !== draft.text ||
        JSON.stringify(observedEditorDraftRef.current.fileReferences) !==
          JSON.stringify(references)
      ) {
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        observedEditorDraftRef.current = {
          scope: draftScope,
          text: draft.text,
          fileReferences: references,
        };
      }
      setDraftFileReferences({ chatId, references });
      if (onDraftChange)
        onDraftChange({ text: draft.text, fileReferences: references });
      else {
        setComposerText(draft.text);
        onFileReferencesChange?.(references);
      }
    },
    [
      chatId,
      draftScope,
      onDraftChange,
      onFileReferencesChange,
      setComposerText,
    ],
  );
  const attachmentCount = countComposerCloudAttachments(
    pendingAttachments,
    currentFileReferences,
  );
  const replacePendingAttachments = useCallback(
    (
      update:
        | PendingCloudAttachment[]
        | ((current: PendingCloudAttachment[]) => PendingCloudAttachment[]),
    ): void => {
      const next =
        typeof update === 'function'
          ? update(pendingAttachmentsRef.current)
          : update;
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [],
  );

  const updatePendingAttachment = useCallback(
    (localId: string, update: Partial<PendingCloudAttachment>): void => {
      replacePendingAttachments((current) =>
        current.map((attachment) =>
          attachment.localId === localId
            ? { ...attachment, ...update }
            : attachment,
        ),
      );
    },
    [replacePendingAttachments],
  );

  const runAttachmentUpload = useCallback(
    async (attachment: PendingCloudAttachment): Promise<void> => {
      const abort = new AbortController();
      try {
        if (!cloudAttachmentChatId) return;
        updatePendingAttachment(attachment.localId, {
          state: 'uploading',
          error: undefined,
          abort,
        });
        if (client === null || !workspaceLocalId) {
          throw new Error('Attachment upload failed');
        }
        const uploaded = await uploadComposerAttachment(client, {
          workspaceLocalId,
          worktreeLocalId,
          chatId: cloudAttachmentChatId,
          file: attachment.file,
          signal: abort.signal,
        });
        if (abort.signal.aborted) {
          await client
            .command('chat.attachments.delete', {
              workspaceLocalId,
              chatId: cloudAttachmentChatId,
              attachmentId: uploaded.attachmentId,
            })
            .catch(() => undefined);
          return;
        }
        updatePendingAttachment(attachment.localId, {
          state: 'ready',
          uploaded,
          abort: undefined,
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        updatePendingAttachment(attachment.localId, {
          state: 'error',
          error:
            error instanceof Error ? error.message : 'Attachment upload failed',
          retryable: isRetryableCloudAttachmentError(error),
          abort: undefined,
        });
      } finally {
        activeAttachmentUploadsRef.current -= 1;
        drainAttachmentUploadQueueRef.current();
      }
    },
    [
      client,
      cloudAttachmentChatId,
      updatePendingAttachment,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );

  const drainAttachmentUploadQueue = useCallback((): void => {
    if (commandsDisabled || !attachmentsEnabled || !cloudAttachmentChatId) {
      return;
    }
    while (
      activeAttachmentUploadsRef.current < MAX_CONCURRENT_ATTACHMENT_UPLOADS
    ) {
      const localId = attachmentUploadQueueRef.current.shift();
      if (localId === undefined) return;
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) =>
          candidate.localId === localId && candidate.state === 'uploading',
      );
      if (!attachment) continue;
      activeAttachmentUploadsRef.current += 1;
      void runAttachmentUpload(attachment);
    }
  }, [
    attachmentsEnabled,
    cloudAttachmentChatId,
    commandsDisabled,
    runAttachmentUpload,
  ]);
  useEffect(() => {
    drainAttachmentUploadQueueRef.current = drainAttachmentUploadQueue;
    drainAttachmentUploadQueue();
  }, [drainAttachmentUploadQueue]);

  const enqueueAttachmentUpload = useCallback(
    (attachment: PendingCloudAttachment): void => {
      updatePendingAttachment(attachment.localId, {
        state: 'uploading',
        error: undefined,
        abort: undefined,
      });
      attachmentUploadQueueRef.current.push(attachment.localId);
      drainAttachmentUploadQueue();
    },
    [drainAttachmentUploadQueue, updatePendingAttachment],
  );

  /**
   * What the composer currently holds, for stashing across the guest sign-in
   * navigation. Reads through the editor handle when there is one so `@`-mention
   * pills survive too, and falls back to the controlled text otherwise.
   */
  const draftSnapshot = useCallback((): GuestDraftSnapshot => {
    const handle = editorRef.current;
    const payload =
      handle && typeof handle.serialize === 'function'
        ? handle.serialize()
        : { text: composerText, fileReferences: [] };
    return {
      target: chatId ? { kind: 'chat', chatId } : { kind: 'new-task' },
      text: payload.text,
      fileReferences: payload.fileReferences,
      ...(model !== undefined ? { modelId: model } : {}),
    };
  }, [chatId, composerText, model]);

  useEffect(
    () =>
      guestGate.registerAttachmentDraftSource(
        chatId ? { kind: 'chat', chatId } : { kind: 'new-task' },
        draftSnapshot,
      ),
    [chatId, draftSnapshot, guestGate],
  );

  const addAttachmentFiles = useCallback(
    (files: readonly File[]): void => {
      // Backstop for every ingestion path at once. Drop and paste reach staging
      // only through here, so guarding the funnel means a guest never gets a
      // file staged that the server would then 401 on.
      if (guestGate.interceptAttachment(draftSnapshot())) return;
      if (
        commandsDisabled ||
        !attachmentsEnabled ||
        (!cloudAttachmentChatId && !deferAttachmentUploads)
      ) {
        return;
      }
      const remaining =
        CLOUD_ATTACHMENTS_MAX_PER_MESSAGE -
        countComposerCloudAttachments(
          pendingAttachmentsRef.current,
          editorRef.current?.serialize().fileReferences ??
            currentFileReferences,
        );
      setAttachmentIngestionError(
        files.length > Math.max(0, remaining)
          ? 'Attach up to eight files per message. Remove a file before adding more.'
          : null,
      );
      for (const file of files.slice(0, Math.max(0, remaining))) {
        attachmentSequenceRef.current += 1;
        const localId = `cloud-attachment-${Date.now()}-${attachmentSequenceRef.current}`;
        const validationError = !isCloudAttachmentFilename(file.name)
          ? 'Attachment filename is not supported'
          : file.size === 0
            ? 'Attachment is empty'
            : file.size > CLOUD_ATTACHMENT_MAX_BYTES
              ? 'Attachment is too large'
              : !isCloudAttachmentMediaType(file.type)
                ? 'Attachment type is not supported'
                : undefined;
        const attachment: PendingCloudAttachment = {
          localId,
          file,
          filename: file.name || 'Pasted image',
          sizeBytes: file.size,
          mediaType: file.type,
          state: validationError
            ? 'error'
            : deferAttachmentUploads
              ? 'staged'
              : 'uploading',
          error: validationError,
          retryable: validationError === undefined,
        };
        const host = recoveryHostRef.current;
        inputRevisionRef.current += 1;
        if (host) host.store.noteUserInput(host.targetKey);
        replacePendingAttachments((current) => [...current, attachment]);
        if (!validationError && !deferAttachmentUploads) {
          enqueueAttachmentUpload(attachment);
        }
      }
    },
    [
      attachmentsEnabled,
      cloudAttachmentChatId,
      commandsDisabled,
      currentFileReferences,
      deferAttachmentUploads,
      draftSnapshot,
      enqueueAttachmentUpload,
      guestGate,
      replacePendingAttachments,
    ],
  );

  // Dropping files onto the composer already worked; only the affordance was
  // missing (CAN-2871). These handlers add the visual state and change nothing
  // about ingestion — drop still funnels into `addAttachmentFiles`, exactly as
  // paste does.
  const fileDropEnabled =
    guestGate.isGuest || (!commandsDisabled && attachmentsEnabled);

  const resetFileDrag = useCallback((): void => {
    fileDragDepthRef.current = 0;
    setIsDraggingFiles(false);
  }, []);

  const handleFileDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      // A text/link/element drag must not light up an attachment target.
      if (!fileDropEnabled || !dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      fileDragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [fileDropEnabled],
  );

  const handleFileDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (fileDragDepthRef.current === 0) return;
      event.preventDefault();
      fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
      if (fileDragDepthRef.current === 0) {
        setIsDraggingFiles(false);
      }
    },
    [],
  );

  const handleFileDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!fileDropEnabled || !dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [fileDropEnabled],
  );

  const handleFileDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      resetFileDrag();
      if (!fileDropEnabled) return;
      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;
      event.preventDefault();
      addAttachmentFiles(files);
    },
    [addAttachmentFiles, fileDropEnabled, resetFileDrag],
  );

  // A drag can end without ever firing `dragleave` on the composer — released
  // over another window, cancelled with Escape, or dropped elsewhere on the
  // page — which would otherwise leave the highlight stuck on. Window-level
  // `dragend`/`drop` are the backstop; both run after React's own drop handler
  // (the event bubbles out of the root), so ingestion is unaffected.
  useEffect(() => {
    if (!isDraggingFiles) return undefined;
    window.addEventListener('dragend', resetFileDrag);
    window.addEventListener('drop', resetFileDrag);
    return (): void => {
      window.removeEventListener('dragend', resetFileDrag);
      window.removeEventListener('drop', resetFileDrag);
    };
  }, [isDraggingFiles, resetFileDrag]);

  // Derived rather than an effect: attachments can be switched off mid-drag
  // (a relay disconnect flips `commandsDisabled`), and the highlight must go
  // with them without a setState-in-effect round trip.
  const showFileDropOverlay =
    !guestGate.isGuest && isDraggingFiles && fileDropEnabled;

  const removePendingAttachment = useCallback(
    (localId: string): void => {
      if (sendingAttachmentIdsRef.current.has(localId)) return;
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) => candidate.localId === localId,
      );
      if (!attachment) return;
      const host = recoveryHostRef.current;
      inputRevisionRef.current += 1;
      if (host) host.store.noteUserInput(host.targetKey);
      replacePendingAttachments((current) =>
        current.filter((candidate) => candidate.localId !== localId),
      );
      attachmentUploadQueueRef.current =
        attachmentUploadQueueRef.current.filter(
          (candidate) => candidate !== localId,
        );
      attachment.abort?.abort();
      if (
        attachment.uploaded &&
        cloudAttachmentChatId &&
        workspaceLocalId &&
        !attachment.sendStarted
      ) {
        void client
          ?.command('chat.attachments.delete', {
            workspaceLocalId,
            chatId: cloudAttachmentChatId,
            attachmentId: attachment.uploaded.attachmentId,
          })
          .catch(() => undefined);
      }
    },
    [
      client,
      cloudAttachmentChatId,
      replacePendingAttachments,
      workspaceLocalId,
    ],
  );

  const retryPendingAttachment = useCallback(
    (localId: string): void => {
      if (commandsDisabled || !attachmentsEnabled || !cloudAttachmentChatId) {
        return;
      }
      const attachment = pendingAttachmentsRef.current.find(
        (candidate) => candidate.localId === localId,
      );
      if (attachment) enqueueAttachmentUpload(attachment);
    },
    [
      attachmentsEnabled,
      cloudAttachmentChatId,
      commandsDisabled,
      enqueueAttachmentUpload,
    ],
  );

  const cleanupPendingAttachments = useCallback(
    (
      target: CloudAttachmentTarget | undefined,
      clearLocalState: boolean,
    ): void => {
      attachmentUploadQueueRef.current = [];
      for (const attachment of pendingAttachmentsRef.current) {
        attachment.abort?.abort();
        if (attachment.uploaded && target) {
          if (
            attachment.sendStarted ||
            sendingAttachmentIdsRef.current.has(attachment.localId)
          ) {
            if (
              !detachedSendingAttachmentsRef.current.has(attachment.localId)
            ) {
              detachedSendingAttachmentsRef.current.set(attachment.localId, {
                ...target,
                attachmentId: attachment.uploaded.attachmentId,
              });
            }
            continue;
          }
          void clientRef.current
            ?.command('chat.attachments.delete', {
              ...target,
              attachmentId: attachment.uploaded.attachmentId,
            })
            .catch(() => undefined);
        }
      }
      if (clearLocalState) replacePendingAttachments([]);
    },
    [replacePendingAttachments],
  );
  const attachmentTarget = useMemo<CloudAttachmentTarget | undefined>(
    () =>
      cloudAttachmentChatId && workspaceLocalId
        ? { workspaceLocalId, chatId: cloudAttachmentChatId }
        : undefined,
    [cloudAttachmentChatId, workspaceLocalId],
  );
  const previousAttachmentChatIdRef = useRef(attachmentTarget);
  useEffect(() => {
    const previousAttachmentChatId = previousAttachmentChatIdRef.current;
    previousAttachmentChatIdRef.current = attachmentTarget;
    if (previousAttachmentChatId === attachmentTarget) return;
    cleanupPendingAttachments(previousAttachmentChatId, true);
  }, [attachmentTarget, cleanupPendingAttachments]);
  useEffect(
    () => () => {
      cleanupPendingAttachments(previousAttachmentChatIdRef.current, false);
    },
    [cleanupPendingAttachments],
  );
  const onDraftReadyRef = useRef(onDraftReady);
  useLayoutEffect(() => {
    onDraftReadyRef.current = onDraftReady;
  }, [onDraftReady]);
  const restoredHostDraftRef = useRef<{
    chatId: string | undefined;
    text: string;
    references: string;
  } | null>(null);
  useEffect(() => {
    // Host callback changes must not replay an accepted snapshot over a live clear.
    const referencesKey = JSON.stringify(initialFileReferences ?? []);
    const restored = restoredHostDraftRef.current;
    if (
      restored !== null &&
      restored.chatId === chatId &&
      restored.text === composerText &&
      restored.references === referencesKey
    )
      return;
    restoredHostDraftRef.current = {
      chatId,
      text: composerText,
      references: referencesKey,
    };
    const handle = editorRef.current;
    if (!handle || typeof handle.serialize !== 'function') return;
    const liveText = handle.serialize().text;
    if (composerText === '') {
      if (liveText.length > 0) {
        observedEditorDraftRef.current = {
          scope: draftScope,
          text: '',
          fileReferences: [],
        };
        handle.reset();
      }
    } else if (
      liveText.length === 0 &&
      typeof handle.replaceDraft === 'function'
    ) {
      const references = initialFileReferences ?? [];
      observedEditorDraftRef.current = {
        scope: draftScope,
        text: composerText,
        fileReferences: references,
      };
      handle.replaceDraft(composerText, references);
      setDraftFileReferences({ chatId, references });
    }
    const accepted = handle.serialize();
    if (accepted.text === composerText)
      onDraftReadyRef.current?.(accepted, () => handle.focus());
  }, [chatId, composerText, initialFileReferences, draftScope]);
  // A slash command chosen from the Commands popup before the code-split Slate
  // editor has mounted is parked here and flushed by `attachEditorRef`.
  const composerScopeKey = JSON.stringify([
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
    chatId ?? cloudAttachmentChatId,
  ]);
  const pendingInsertRef = useRef<{ text: string; scopeKey: string } | null>(
    null,
  );
  // A destination can leave and return while enablement is pending. Scope
  // equality alone must not revive work selected in its previous lifetime.
  const commandGenerationRef = useRef(0);
  useLayoutEffect(
    () => (): void => {
      commandGenerationRef.current += 1;
      pendingInsertRef.current = null;
    },
    [composerScopeKey, commandsDisabled],
  );
  const pendingChatTextRef = useRef<
    Array<{ chatId: string | undefined; text: string }>
  >([]);
  const pendingFileReferencesRef = useRef<
    Array<{ chatId: string | undefined; ref: SerializedFileReference }>
  >([]);
  // Auto-focus fires once per composer instance; keyed remounts (the New Task
  // view keys ChatInput per workspace) intentionally refocus the new editor.
  // Read through a latest-ref so the callback ref below keeps a stable
  // identity — a dep on `autoFocus` would make React detach and re-attach the
  // editor handle if a caller ever toggled the prop reactively. The ref seeds
  // from the mount-time prop (callback refs attach before effects run) and
  // the effect tracks later changes.
  const didAutoFocusRef = useRef(false);
  const autoFocusRef = useRef(autoFocus);
  useEffect(() => {
    autoFocusRef.current = autoFocus;
  }, [autoFocus]);

  // Callback ref for the dynamic editor. When the handle mounts, flush any
  // command selected while the editor chunk was still loading, then apply the
  // one-shot auto-focus unless the user is already interacting elsewhere.
  const attachEditorRef = useCallback(
    (handle: RemoteControlSlateEditorHandle | null): void => {
      editorRef.current = handle;
      if (
        handle &&
        typeof handle.insertSlashCommand === 'function' &&
        pendingInsertRef.current !== null
      ) {
        const pending = pendingInsertRef.current;
        pendingInsertRef.current = null;
        if (pending.scopeKey === composerScopeKey && !commandsDisabled)
          handle.insertSlashCommand(pending.text);
      }
      if (handle) {
        for (const item of pendingChatTextRef.current.splice(0)) {
          if (item.chatId !== insertChatId) continue;
          handle.appendText(item.text);
          handle.focus();
        }
      }
      if (handle && typeof handle.insertFileReference === 'function') {
        for (const item of pendingFileReferencesRef.current.splice(0)) {
          if (item.chatId === chatId) handle.insertFileReference(item.ref);
        }
      }
      if (handle && typeof handle.serialize === 'function')
        onDraftReadyRef.current?.(handle.serialize(), () => handle.focus());
      if (
        handle &&
        autoFocusRef.current &&
        !didAutoFocusRef.current &&
        typeof handle.focus === 'function'
      ) {
        didAutoFocusRef.current = true;
        if (!focusIsIntentionallyElsewhere()) {
          handle.focus();
        }
      }
    },
    [chatId, composerScopeKey, commandsDisabled, insertChatId],
  );

  const canSubmitPayload = useCallback(
    (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): boolean => {
      if (commandsDisabled || sendBlocked) return false;
      const attachments = pendingAttachmentsRef.current;
      if (
        attachments.some(
          (attachment) =>
            attachment.state !== 'ready' && attachment.state !== 'staged',
        )
      )
        return false;
      return composerHasSendableContent({
        text: payload.text,
        fileReferenceCount: payload.fileReferences.length,
        attachmentCount: attachments.filter(
          (attachment) =>
            (attachment.uploaded !== undefined ||
              attachment.state === 'staged') &&
            !sendingAttachmentIdsRef.current.has(attachment.localId),
        ).length,
      });
    },
    [commandsDisabled, sendBlocked],
  );
  const draftHasSendableContent = composerHasSendableContent({
    text: composerText,
    fileReferenceCount: currentFileReferences.length,
    attachmentCount: pendingAttachments.filter(
      (attachment) =>
        attachment.uploaded !== undefined || attachment.state === 'staged',
    ).length,
  });
  const sendDisabled =
    commandsDisabled ||
    sendBlocked ||
    !draftHasSendableContent ||
    pendingAttachments.some(
      (attachment) =>
        attachment.state !== 'ready' && attachment.state !== 'staged',
    );
  const queuedWhileReconnecting =
    visibleStatus === 'reconnecting' && !commandsDisabled;

  // Canonical tri-state, legacy version-skew field, then the captured-harness
  // provider fallback — resolved through the shared helper so the send paths
  // (remote-control-chat-view / RemoteControlNewTaskView) transmit exactly what this composer
  // displays (CAN-2339).
  const effectiveThinkingLevels = useMemo<readonly ThinkingLevel[]>(
    () =>
      composerThinkingLevels(
        availableModels,
        model,
        thinkingProviderHint,
        providerType,
        capturedHarness,
      ),
    [
      availableModels,
      capturedHarness,
      model,
      providerType,
      thinkingProviderHint,
    ],
  );
  // What the model, effort and plugins controls show (CAN-3751): the same
  // function New Task's first-screen data region renders them with.
  const autoSelected =
    onSelectAuto !== undefined && modelSelectionMode === 'auto';
  const cloudWallet = useCloudComposerWallet();
  const isCloudScope = Boolean(
    workspaceLocalId && isCloudLocalId(workspaceLocalId),
  );
  const firstScreenShell = useContext(FirstScreenShellStateContext);
  const gatewayNotice =
    workspaceLocalId === undefined ||
    (isCloudScope && firstScreenShell?.catalogLanded(workspaceLocalId) === true)
      ? cloudWallet?.modelGatewayNotice
      : undefined;
  const controlsView = resolveComposerModelView(
    {
      isGuest: guestGate.isGuest,
      availableModels,
      model,
      modelLabel,
      providerType,
      thinkingProviderHint,
      capturedHarness,
      thinkingLevel: effectiveThinkingLevel,
      thinkingDefaultSelected,
      canSelectModel: onSelectModel !== undefined,
      hasModelNotice: gatewayNotice !== undefined,
      commandsDisabled,
      autoSelected,
      pluginSelections,
    },
    effectiveThinkingLevels,
  );
  // The meter reads the projected summary usage; the window falls back to the
  // catalog entry for the chat's model so a chat with no answer yet still
  // sizes its ring (desktop parity, CAN-2799).
  const usageModel = usage?.model ?? model;
  const usageCatalogModel = useMemo(
    () =>
      resolveModelSelectionMetadata({
        catalog: availableModels,
        selection: usageModel,
        executionHarness: capturedHarness,
      }).metadataRow,
    [availableModels, usageModel, capturedHarness],
  );
  const catalogContextWindow = usageCatalogModel?.contextWindow;
  const usageModelLabel =
    usageCatalogModel?.label ?? (usageModel === model ? modelLabel : undefined);
  const usageIndicatorIsCodex = resolveUsageIndicatorIsCodex(
    executionHarness,
    availableModels,
    model,
  );
  const usageIndicatorUsage = useMemo<UsageIndicatorUsage | undefined>(
    () => toUsageIndicatorUsage(usage, catalogContextWindow, model),
    [usage, catalogContextWindow, model],
  );
  const seededUsageIndicatorUsage = useMemo<UsageIndicatorUsage | undefined>(
    () =>
      catalogContextWindow !== undefined && catalogContextWindow > 0
        ? {
            contextTokens: 0,
            contextWindow: catalogContextWindow,
            totalCostUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            durationMs: 0,
            numTurns: 0,
            model: model ?? '',
          }
        : undefined,
    [catalogContextWindow, model],
  );

  const togglePlanMode = useCallback((): void => {
    if (planModeControlled) {
      onPlanModeChange?.(!effectivePlanMode);
      return;
    }
    setLocalPlanMode((prev) => !prev);
  }, [planModeControlled, onPlanModeChange, effectivePlanMode]);

  const changeThinking = useCallback(
    (next: ThinkingSetting): void => {
      if (effectiveThinkingDisabled) return;
      if (thinkingControlled) {
        onCycleThinking?.(next);
        return;
      }
      if (next !== 'default') setLocalThinkingLevel(next);
    },
    [effectiveThinkingDisabled, onCycleThinking, thinkingControlled],
  );

  const toggleFastMode = useCallback((): void => {
    if (fastModeControlled) {
      onFastModeChange?.(!effectiveFastMode);
      return;
    }
    setLocalFastMode((prev) => !prev);
  }, [fastModeControlled, onFastModeChange, effectiveFastMode]);

  // A directly controlled computer serves the `/` and `@` menus and the
  // plugin catalog for a worktree scope (CAN-7217). Embedded scopes such as
  // App Advisor share the page's direct client but are not editor targets.
  const canQueryEditorCatalog = Boolean(
    directClient !== null &&
    workspaceLocalId &&
    worktreeLocalId &&
    isRemoteControlInvocableWorkspace(workspaceLocalId),
  );

  // Cloud chats read the hosted capability catalog, which is scoped entirely
  // by the session cookie: it needs the cloud workspace + session, and no
  // worktree at all. Requiring one (as the relay path must) would leave the
  // picker dead in exactly the case the cloud flow exists for — a fresh cloud
  // workspace whose FIRST task has no chat, and therefore no worktree, yet.
  // A paired computer re-checks its providers after one was set up there,
  // then pushes the fresh catalog and setup states. An older computer
  // accepts the probe too but sends no setup states, so its picker keeps
  // the row-based reasons. A failed probe leaves the picker as it is.
  const refreshModels = useMemo(
    () =>
      client !== null && workspaceLocalId && !isCloudScope
        ? (): void => {
            void client
              .command('models.refresh', { workspaceLocalId })
              .catch(() => undefined);
          }
        : undefined,
    [client, isCloudScope, workspaceLocalId],
  );
  // The `/` menu reads the slash inventory catalog where the target serves it.
  const invocableCatalog =
    workspaceLocalId !== undefined &&
    client !== null &&
    (client.capabilitiesFor?.(workspaceLocalId) ?? client.capabilities)
      .chatInvocableCatalog === true;
  // Every cloud turn is billed to AI Credits, so a cloud chat in a Personal
  // workspace spends the viewer's own wallet; the meter shows what is left.
  const composerCredits = useCloudComposerAiCreditsBalance({
    enabled:
      cloudWallet !== null &&
      isCloudScope &&
      workspaceLocalId !== undefined &&
      chatControlsVisible &&
      cloudWallet.isPersonalWorkspace(workspaceLocalId),
    identityKey: cloudWallet?.identityKey ?? '',
    turnInFlight,
  });
  const autoAvailability = useBrowserModelRoutingAvailability(
    isCloudScope || modelRoutingSupported,
  );
  const composerModelLibrary = useComposerModelLibrary({
    catalog: availableModels,
    access: modelLibraryAccess,
    cloudScope: isCloudScope,
    cloudPersonal:
      cloudWallet !== null &&
      workspaceLocalId !== undefined &&
      cloudWallet.isPersonalWorkspace(workspaceLocalId),
    chatId,
    currentModel: model,
    onSelectModel,
    draftSnapshot,
  });
  const showGatewayNotice =
    chatControlsVisible &&
    !guestGate.isGuest &&
    !composerModelLibrary.loading &&
    availableModels?.length === 0 &&
    gatewayNotice !== undefined;
  const autoOption = useMemo<ModelPickerAutoOption | undefined>(() => {
    if (
      !onSelectAuto ||
      (!autoAvailability.offered && modelSelectionMode !== 'auto')
    ) {
      return undefined;
    }
    return {
      selected: modelSelectionMode === 'auto',
      onSelect: onSelectAuto,
      ...(autoAvailability.unavailableReason
        ? { unavailableReason: autoAvailability.unavailableReason }
        : {}),
      ...(autoAvailability.unavailableAction
        ? { unavailableAction: autoAvailability.unavailableAction }
        : {}),
    };
  }, [
    autoAvailability.offered,
    autoAvailability.unavailableAction,
    autoAvailability.unavailableReason,
    modelSelectionMode,
    onSelectAuto,
  ]);
  const canQueryCapabilityCatalog = isCloudScope
    ? Boolean(sessionId && workspaceLocalId)
    : canQueryEditorCatalog;
  const canQuerySlashCatalog = isCloudScope
    ? Boolean(sessionId && workspaceLocalId)
    : canQueryEditorCatalog;
  const canQueryFileMentions = isCloudScope
    ? Boolean(
        sessionId && workspaceLocalId && chatId && searchCloudFileMentions,
      )
    : canQueryEditorCatalog;

  useEffect(() => {
    const handler = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== 'object' || detail === null) return;
      if (
        !('displayPath' in detail) ||
        typeof detail.displayPath !== 'string' ||
        detail.displayPath.length === 0
      )
        return;
      const identity = isCloudScope
        ? 'absolutePath' in detail && typeof detail.absolutePath === 'string'
          ? detail.absolutePath
          : undefined
        : 'referenceId' in detail && typeof detail.referenceId === 'string'
          ? detail.referenceId
          : undefined;
      if (!identity) return;
      const target =
        'chatId' in detail && typeof detail.chatId === 'string'
          ? detail.chatId
          : undefined;
      if (
        isCloudScope
          ? chatId === undefined || target !== chatId
          : target !== undefined && target !== chatId
      )
        return;
      const reference: SerializedFileReference = {
        displayPath: detail.displayPath,
        absolutePath: identity,
        ...('repoName' in detail && typeof detail.repoName === 'string'
          ? { repoName: detail.repoName }
          : {}),
        ...('kind' in detail && typeof detail.kind === 'string'
          ? { kind: detail.kind }
          : {}),
      };
      const handle = editorRef.current;
      if (handle && typeof handle.insertFileReference === 'function')
        handle.insertFileReference(reference);
      else pendingFileReferencesRef.current.push({ chatId, ref: reference });
    };
    document.addEventListener('canopy:insert-file-reference', handler);
    return (): void => {
      document.removeEventListener('canopy:insert-file-reference', handler);
      pendingFileReferencesRef.current = [];
    };
  }, [chatId, isCloudScope]);

  useEffect(() => {
    const handler = (event: Event): void => {
      if (
        !(event instanceof CustomEvent) ||
        !isInsertChatTextDetail(event.detail)
      )
        return;
      const detail = event.detail;
      if (
        !insertChatTextIsFor(detail, {
          chatId: insertChatId,
          ownChatOnly: isCloudScope,
        })
      )
        return;
      const handle = editorRef.current;
      // Appended after the draft, never at the caret, so a request can't
      // replace or split selected text (CAN-6801), as desktop's composer.
      if (handle) {
        handle.appendText(detail.text);
        handle.focus();
      } else
        pendingChatTextRef.current.push({
          chatId: insertChatId,
          text: detail.text,
        });
      detail.markHandled?.();
    };
    document.addEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    return () => {
      document.removeEventListener(INSERT_CHAT_TEXT_EVENT, handler);
      pendingChatTextRef.current = [];
    };
  }, [insertChatId, isCloudScope]);

  // The Plugins chip becomes a live selector (CAN-1219) when the host wires a
  // change handler and the scope can query the catalog behind it. A host that
  // omits the handler keeps the disabled "managed in {brand}" chip. The
  // catalog is fetched lazily on first open.
  const pluginsSelectorEnabled =
    onChangePluginSelections !== undefined &&
    canQueryCapabilityCatalog &&
    !commandsDisabled;
  // The desktop-relay catalog is this composer's own; the cloud catalog is
  // read through the shared per-scope store (REG-2991) so a refresh from the
  // Activity rail's MCP Servers card (a Disconnect) lands here, and an inline
  // Connect here lands there.
  // A computer's catalog belongs to the computer and worktree it was read
  // from. Keep that scope with it so switching to another worktree or
  // computer never shows the previous one's plugins, even when a read for
  // the old scope lands after the switch.
  const [relayPluginCatalogEntry, setRelayPluginCatalogEntry] = useState<{
    client: CanopyClient;
    workspaceLocalId: string;
    worktreeLocalId: string;
    catalog: RemoteControlPluginCatalog;
  } | null>(null);
  const relayPluginCatalog =
    relayPluginCatalogEntry !== null &&
    relayPluginCatalogEntry.client === directClient &&
    relayPluginCatalogEntry.workspaceLocalId === workspaceLocalId &&
    relayPluginCatalogEntry.worktreeLocalId === worktreeLocalId
      ? relayPluginCatalogEntry.catalog
      : null;
  // The scope the composer shows now, so a read for a scope it has left
  // cannot replace the current scope's catalog or its failure.
  const relayPluginCatalogScopeRef = useRef({
    client: directClient,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  });
  useLayoutEffect(() => {
    relayPluginCatalogScopeRef.current = {
      client: directClient,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    };
  }, [directClient, sessionId, workspaceLocalId, worktreeLocalId]);
  // Resolve only the owning workspace's capability lanes (CAN-3458).
  const catalogWorkspaceId =
    cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  const cloudCatalog = useCloudCapabilityCatalog(
    sessionId,
    isCloudScope,
    catalogWorkspaceId,
  );
  const pluginCatalog = isCloudScope
    ? cloudCatalog.catalog
    : relayPluginCatalog;
  // The catalog loads still running in each scope: the picker shows only the
  // current scope's as loading, so leaving a scope mid-load neither ends nor
  // borrows another scope's spinner and empty copy (CAN-7506).
  const [pluginCatalogLoads, setPluginCatalogLoads] = useState<
    readonly PluginCatalogScopeLoads<PluginCatalogLoadScope>[]
  >([]);
  const pluginCatalogLoading = isPluginCatalogLoading(pluginCatalogLoads, {
    client: directClient,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  });
  // The scope whose last catalog load the picker opened or retried failed
  // (CAN-7473). Another computer, worktree or chat never shows it.
  const [pluginCatalogFailure, setPluginCatalogFailure] = useState<{
    client: CanopyClient | null;
    sessionId: string | undefined;
    workspaceLocalId: string | undefined;
    worktreeLocalId: string | undefined;
  } | null>(null);
  const pluginCatalogLoadError =
    pluginCatalogFailure !== null &&
    pluginCatalogFailure.client === directClient &&
    pluginCatalogFailure.sessionId === sessionId &&
    pluginCatalogFailure.workspaceLocalId === workspaceLocalId &&
    pluginCatalogFailure.worktreeLocalId === worktreeLocalId;
  const marketplacesEnabled =
    isCloudScope && cloudCatalog.catalog?.marketplacesEnabled === true;
  // The session-captured execution harness is authoritative once a turn has
  // answered (the projected model id may even be retired from the catalog).
  // Only a fresh cloud chat, where it is still unset, falls back to catalog
  // resolution — the same harness the invocables endpoint projects.
  const pluginPickerHarness = isCloudScope
    ? (executionHarness ??
      resolveCapabilityHarness({
        models: availableModels ?? [],
        pickerModelId: model,
        defaultModelId: availableModels?.find((option) => option.isDefault)?.id,
      }))
    : executionHarness;
  const providerScope: 'claude' | 'codex' | 'ollama' | undefined =
    executionHarness === 'claude' ||
    executionHarness === 'codex' ||
    executionHarness === 'ollama'
      ? executionHarness
      : undefined;
  // The latest load the picker started for each scope: only it decides
  // whether that scope's failure shows (CAN-7473).
  const pluginCatalogLoadsRef = useRef({
    last: 0,
    latest: new Map<CanopyClient | null, Map<string, number>>(),
  });
  const refreshPluginCatalog = useCallback(
    async (
      forceRefresh = true,
      isLatestLoad: () => boolean = () => true,
    ): Promise<void> => {
      if (!workspaceLocalId) return;
      // Cloud chats read the hosted capability catalog (session-cookie route,
      // REG-2782) with no worktree, scoped by the session. A directly
      // controlled computer's catalog is worktree-scoped and so has nothing
      // to ask for until a worktree exists.
      let load: Promise<void> | null = null;
      if (isCloudLocalId(workspaceLocalId)) {
        if (!sessionId) return;
        load = fetchCloudCapabilityCatalog({
          forceRefresh,
          scope: sessionId,
          ...(catalogWorkspaceId === undefined
            ? {}
            : { workspaceId: catalogWorkspaceId }),
        }).then((catalog) => {
          if (catalog === null) {
            // The store keeps the previously loaded catalog and flag; the
            // rejection reaches awaiting callers (the add-marketplace
            // dialog's refresh warning) instead of silently clearing
            // available plugins.
            throw new Error('The capability catalog could not be refreshed.');
          }
          // Published to every subscriber of the scope by the store.
        });
      } else if (worktreeLocalId && directClient !== null) {
        // A refused or failed read rejects, so the picker keeps the last
        // catalog it showed for this scope.
        load = directPluginCatalog(
          directClient,
          { workspaceLocalId, worktreeLocalId },
          providerScope,
        ).then((catalog) => {
          const current = relayPluginCatalogScopeRef.current;
          if (
            current.client !== directClient ||
            current.workspaceLocalId !== workspaceLocalId ||
            current.worktreeLocalId !== worktreeLocalId
          ) {
            return;
          }
          setRelayPluginCatalogEntry({
            client: directClient,
            workspaceLocalId,
            worktreeLocalId,
            catalog,
          });
        });
      }
      if (load === null) return;
      const scope = {
        client: directClient,
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      };
      setPluginCatalogLoads((loads) =>
        pluginCatalogLoadsAfterStart(loads, scope),
      );
      try {
        await load;
        const loaded = { scope, failed: false };
        const current = relayPluginCatalogScopeRef.current;
        const latest = isLatestLoad();
        setPluginCatalogFailure((shown) =>
          pluginCatalogFailureAfterLoad(shown, loaded, current, latest),
        );
      } finally {
        setPluginCatalogLoads((loads) =>
          pluginCatalogLoadsAfterSettle(loads, scope),
        );
      }
    },
    [
      catalogWorkspaceId,
      directClient,
      providerScope,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  /**
   * The picker is memoized, so this has to keep a stable identity across
   * renders or every parent render would re-render the whole catalog table.
   */
  const addMarketplaceSeam: AddMarketplaceSeam = useMemo(
    () => ({
      dialog: CloudMarketplaceAddDialog,
      onCatalogRefresh: refreshPluginCatalog,
    }),
    [refreshPluginCatalog],
  );
  const accountMcpSeam = useAccountMcpSeam(refreshPluginCatalog);
  const loadPluginCatalog = useCallback(
    (forceRefresh: boolean): void => {
      const loads = pluginCatalogLoadsRef.current;
      const forClient =
        loads.latest.get(directClient) ?? new Map<string, number>();
      loads.latest.set(directClient, forClient);
      const key = [sessionId, workspaceLocalId, worktreeLocalId].join('\u0000');
      loads.last += 1;
      const load = loads.last;
      forClient.set(key, load);
      const isLatestLoad = (): boolean => forClient.get(key) === load;
      void refreshPluginCatalog(forceRefresh, isLatestLoad).catch(() => {
        // The picker shows the failure with Try again, keeping any catalog
        // it already had (CAN-7473).
        const failed = {
          scope: {
            client: directClient,
            sessionId,
            workspaceLocalId,
            worktreeLocalId,
          },
          failed: true,
        };
        const current = relayPluginCatalogScopeRef.current;
        const latest = isLatestLoad();
        setPluginCatalogFailure((shown) =>
          pluginCatalogFailureAfterLoad(shown, failed, current, latest),
        );
      });
    },
    [
      directClient,
      refreshPluginCatalog,
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  const fetchPluginCatalog = useCallback((): void => {
    loadPluginCatalog(false);
  }, [loadPluginCatalog]);
  const retryPluginCatalog = useCallback((): void => {
    loadPluginCatalog(true);
  }, [loadPluginCatalog]);
  // A local chat that already selects connectors names the account each one
  // acts as before anything is sent (CAN-6227), so the relay catalog loads
  // once for it instead of waiting for the picker to open. One attempt per
  // worktree: a failure leaves the line hidden until the picker retries.
  const relayCatalogNeeded =
    !isCloudScope &&
    !commandsDisabled &&
    (pluginSelections?.mcpServerRefs?.length ?? 0) > 0 &&
    relayPluginCatalog === null;
  const relayCatalogAttemptRef = useRef<{
    client: CanopyClient | null;
    key: string;
  } | null>(null);
  useEffect(() => {
    if (!relayCatalogNeeded || !worktreeLocalId) return;
    const key = `${workspaceLocalId ?? ''}\u0000${worktreeLocalId}`;
    const previous = relayCatalogAttemptRef.current;
    if (previous?.client === directClient && previous.key === key) return;
    relayCatalogAttemptRef.current = { client: directClient, key };
    fetchPluginCatalog();
  }, [
    directClient,
    fetchPluginCatalog,
    relayCatalogNeeded,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  // The editor catalog is only usable for a live session: an inactive / ended /
  // pending session (`commandsDisabled`) must neither open the inline `/`+`@`
  // typeaheads nor the Commands popup, nor send slash-command or file-mention
  // reads — even when a previously-selected worktree/standalone chat's scope
  // ids are still cached. Gate every editor catalog path on this.
  const commandsAvailable = canQuerySlashCatalog && !commandsDisabled;
  const fileMentionsAvailable = canQueryFileMentions && !commandsDisabled;
  const workspaceDefaultPluginSelectionsByCommandRef = useRef(
    new WeakMap<
      SlashCommandOption,
      {
        workspaceId: string;
        selections: RemoteControlChatTabPluginSelections | null;
      }
    >(),
  );

  // The editor's `/` typeahead and the Commands popup treat a new
  // `fetchSlashCommands` identity as a new catalog scope: they drop the
  // in-flight request and start another. Hosts rebuild the selection handler
  // (and can rebuild an equal selections object) on every render, so keying
  // the fetcher on those identities cancelled any fetch slower than a render
  // cycle and left the menu discovering forever (REG-2917). Key it on what
  // changes the request instead: whether rows can be enabled here, and, for
  // the pre-chat project catalog only, the draft selections' content. The
  // fetch reads the current selections through a ref updated in a layout
  // effect, which runs before the editor's fetch effect in the same commit.
  const canEnableCommands = onChangePluginSelections !== undefined;
  const draftPluginSelectionsKey =
    isCloudScope && !chatId && pluginSelections !== undefined
      ? JSON.stringify(pluginSelections)
      : null;
  const draftPluginSelectionsRef = useRef(pluginSelections);
  useLayoutEffect(() => {
    draftPluginSelectionsRef.current = pluginSelections;
  }, [pluginSelections]);

  // A worktree chat, or a Cowork chat the computer resolves to its Work
  // Entry, lists inventory rows and resolves each selection's text on its
  // computer. Without a chat the menu lists the computer's discovery rows.
  // Embedded scopes such as App Advisor are not inventory targets. The target
  // is keyed on its id strings only, so `fetchSlashCommands` keeps its
  // identity across renders (REG-2917).
  const directInventoryEligible = Boolean(
    !isCloudScope &&
    directClient !== null &&
    worktreeLocalId &&
    workspaceLocalId &&
    isRemoteControlInvocableWorkspace(workspaceLocalId),
  );
  const directInventoryWorktreeChatId =
    directInventoryEligible && chatId ? chatId : null;
  const directInventoryStandaloneChatId =
    directInventoryEligible &&
    directInventoryWorktreeChatId === null &&
    standaloneInventoryChatId
      ? standaloneInventoryChatId
      : null;
  const directInventoryChat = useMemo<DirectInventoryChat | null>(() => {
    if (directInventoryWorktreeChatId !== null) {
      return { kind: 'worktree', chatId: directInventoryWorktreeChatId };
    }
    if (directInventoryStandaloneChatId !== null) {
      return { kind: 'standalone', chatId: directInventoryStandaloneChatId };
    }
    return null;
  }, [directInventoryStandaloneChatId, directInventoryWorktreeChatId]);

  const fetchSlashCommands = useMemo(() => {
    if (!commandsAvailable) return undefined;
    return async (): Promise<SlashCommandOption[]> => {
      if (!workspaceLocalId) return [];
      if (isCloudScope) {
        if (!sessionId || !invocableCatalog || client === null) return [];
        const modelHint =
          model === undefined ? {} : { modelDefinitionId: model };
        const list = (
          params: CatalogInvocablesListParams,
        ): Promise<CatalogInvocablesList> =>
          client.query('catalog.invocables.list', { workspaceLocalId, params });
        if (chatId) {
          return invocableRowsToCommands(
            await list({ chatId: cloudExternalIdOf(chatId), ...modelHint }),
          );
        }
        const workspaceId = cloudExternalIdOf(workspaceLocalId);
        const draftSelections =
          draftPluginSelectionsKey === null
            ? undefined
            : draftPluginSelectionsRef.current;
        const inventory = workspaceInvocableInventory(
          await list({
            workspaceId,
            ...modelHint,
            ...(draftSelections === undefined
              ? {}
              : { pluginSelections: draftSelections }),
          }),
        );
        const commands = canEnableCommands
          ? inventory.commands
          : inventory.commands.map((command) =>
              command.section === 'available'
                ? {
                    ...command,
                    disabledReason:
                      command.disabledReason ??
                      COMMAND_ENABLE_UNAVAILABLE_REASON,
                  }
                : command,
            );
        for (const command of commands) {
          workspaceDefaultPluginSelectionsByCommandRef.current.set(command, {
            workspaceId,
            selections: inventory.defaultPluginSelections,
          });
        }
        return commands;
      }
      if (!worktreeLocalId || directClient === null) return [];
      const scope = { workspaceLocalId, worktreeLocalId };
      // A failed inventory request must not quietly downgrade to the
      // discovery-only list, whose rows skip resolution on the computer.
      return directInventoryChat !== null
        ? directInvocables(directClient, scope, directInventoryChat)
        : directSlashCommands(directClient, scope);
    };
  }, [
    canEnableCommands,
    client,
    commandsAvailable,
    chatId,
    directClient,
    directInventoryChat,
    draftPluginSelectionsKey,
    invocableCatalog,
    isCloudScope,
    model,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  const searchFileMentions = useMemo(() => {
    if (!fileMentionsAvailable) return undefined;
    if (isCloudScope) return searchCloudFileMentions;
    return async (query: string): Promise<FileMentionOption[]> => {
      if (!workspaceLocalId || !worktreeLocalId || directClient === null)
        return [];
      return directFileMentions(
        directClient,
        { workspaceLocalId, worktreeLocalId },
        query,
      );
    };
  }, [
    directClient,
    fileMentionsAvailable,
    isCloudScope,
    searchCloudFileMentions,
    workspaceLocalId,
    worktreeLocalId,
  ]);

  // The composer menu: `/`, `@` and the `+` open one menu, the desktop
  // composer's. The editor (its own chunk) runs the session and publishes it
  // on this channel; `ComposerEditorMenu` in the toolbar renders it.
  const [composerMenuChannel] = useState(createComposerMenuChannel);
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null);
  const composerBoxRef = useRef<HTMLDivElement | null>(null);
  const [composerBox, setComposerBox] = useState<HTMLDivElement | null>(null);
  const attachComposerBox = useCallback(
    (element: HTMLDivElement | null): void => {
      composerBoxRef.current = element;
      setComposerBox(element);
    },
    [],
  );
  // A Claude Mod reads this chat's draft, and the person's selection in its
  // transcript, through this composer once the person used it last (site
  // group M3), as on desktop. The desktop sends no fill or copy here
  // (canopy#56), so `fill` stays only to complete the shared answerer.
  const threadVisible = useContext(ChatThreadVisibleContext);
  const claudeModComposer = useMemo<ClaudeModComposerAnswerer>(
    () => ({
      read: () => editorRef.current?.readDraft() ?? null,
      fill: (fill): (() => boolean) | null => {
        const handle = editorRef.current;
        const box = composerBoxRef.current;
        // A fill is a change the person sees: never into a disabled
        // composer, nor while a dialog holds the keys. A hidden one is not
        // registered at all (below).
        if (
          handle === null ||
          box === null ||
          commandsDisabled ||
          box.ownerDocument.querySelector(
            '[role="dialog"][aria-modal="true"]',
          ) !== null
        ) {
          return null;
        }
        return handle.fillDraft(fill.text, fill.mode, fill.cursor);
      },
      selection: (): string | null => readChatSelection(composerBoxRef.current),
    }),
    [commandsDisabled],
  );
  // A chat panel behind another tab stays mounted: it neither answers nor
  // keeps the chat's requests, which go back to the desktop.
  useClaudeModComposerAnswerer(
    threadVisible ? modChat : null,
    claudeModComposer,
    composerBox,
  );
  // A question that shows, or its next step, puts the cursor in the
  // composer's input (a step with its own field focuses that instead), unless
  // the user is typing elsewhere. A touch screen only follows a close or
  // reopen, so a question arriving does not raise the keyboard.
  const questionFocusKey = questionPromptOpen
    ? `${question?.requestId ?? ''}:${questionPrompt.step}`
    : null;
  const questionStepHasField =
    questionPromptOpen && questionPrompt.kind === 'field';
  const handledQuestionFocusRequest = useRef(0);
  useEffect(() => {
    const requested =
      handledQuestionFocusRequest.current !== questionFocusRequest;
    handledQuestionFocusRequest.current = questionFocusRequest;
    if (questionStepHasField) return undefined;
    if (questionFocusKey === null && !requested) return undefined;
    if (!requested && window.matchMedia?.('(pointer: coarse)').matches)
      return undefined;
    // The prompt moves the editor: wait for it to render there first.
    const frame = requestAnimationFrame(() => {
      if (!isTypingOutside(composerBoxRef.current)) editorRef.current?.focus();
    });
    return (): void => cancelAnimationFrame(frame);
  }, [questionFocusKey, questionFocusRequest, questionStepHasField]);
  // A question that closes on its own also moves the editor out of its
  // row; focus goes back if that dropped it mid-typing. A touch screen does
  // not raise its keyboard for it.
  useRefocusAfterPromptClose(questionPromptOpen, {
    rootRef: composerBoxRef,
    focusEditor: (): void => editorRef.current?.focus(),
    canFocus: (): boolean =>
      window.matchMedia?.('(pointer: coarse)').matches !== true,
  });
  const statusRowRef = useRef<HTMLDivElement | null>(null);
  const statusCompact = useStatusRowCompact(statusRowRef);
  const [pluginsOpenFor, setPluginsOpenFor] = useState<string | null>(null);
  const pluginsOpen = pluginsOpenFor === composerScopeKey;
  const plusCompact = useComposerChipsCompact(composerBox);

  const [overlayScope, setOverlayScope] = useState(composerScopeKey);
  if (
    overlayScope !== composerScopeKey ||
    (commandsDisabled && !guestGate.isGuest && pluginsOpen)
  ) {
    setOverlayScope(composerScopeKey);
    setPluginsOpenFor(null);
  }
  const activeScopeRef = useRef<string | null>(composerScopeKey);
  useLayoutEffect(() => {
    activeScopeRef.current = composerScopeKey;
    return (): void => {
      activeScopeRef.current = null;
    };
  }, [composerScopeKey]);

  const prepareSlashCommand = useCallback(
    async (cmd: SlashCommandOption): Promise<SlashCommandPreparation> => {
      if (directInventoryChat !== null && directClient !== null) {
        // The computer enables the row when needed and returns the only text
        // this chat may insert.
        if (
          !workspaceLocalId ||
          !worktreeLocalId ||
          !isRemoteControlInvocableCommandData(cmd.data)
        ) {
          return false;
        }
        return (
          (await directResolveInvocable(
            directClient,
            { workspaceLocalId, worktreeLocalId },
            directInventoryChat,
            cmd.data.portalInvocableEntryId,
          )) ?? false
        );
      }
      if (cmd.section !== 'available') return true;
      // Fetch-time validation in `fetchCloudInvocables` established the
      // shape: an available cloud row carries its enable ref in `data`. A row
      // that reaches here without one (or without a save handler) cannot be
      // enabled, so it must not be inserted.
      if (!isCapabilityInvocableEnableRef(cmd.data)) return false;
      const enableRef = cmd.data;
      if (!onChangePluginSelections) return false;
      const emptySelections: RemoteControlChatTabPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      };
      const current = pluginSelections ?? emptySelections;
      const workspaceId =
        !chatId && isCloudScope && workspaceLocalId
          ? cloudExternalIdOf(workspaceLocalId)
          : undefined;
      const defaultSnapshot =
        workspaceDefaultPluginSelectionsByCommandRef.current.get(cmd);
      const inheritedDefaults =
        inheritWorkspacePluginSelections &&
        workspaceId !== undefined &&
        defaultSnapshot?.workspaceId === workspaceId
          ? (defaultSnapshot.selections ?? undefined)
          : undefined;
      const selectionBase = inheritedDefaults
        ? mergePluginSelectionSnapshots(inheritedDefaults, current)
        : current;
      // A matching ref in `pluginSelections` is NOT proof the skill reached the
      // effective bundle: the host holds an optimistic override there while the
      // authoritative capability save is still in flight, and keeps holding it
      // when a concurrent save's failure rolled back a different fingerprint.
      // So never short-circuit on it — a server-reported `available` row always
      // awaits the save, made idempotent (no duplicate ref) so the redundant
      // request resolves to the same digest. The host serializes the save
      // behind any in-flight hot swap for the chat and rejects when it fails,
      // so returning `true` means the skill is authoritatively enabled. A
      // genuinely promoted row short-circuits above, before reaching here.
      try {
        if ('sourceId' in enableRef) {
          const alreadySelected = selectionBase.skillRefs.some(
            (ref) =>
              ref.sourceId === enableRef.sourceId &&
              ref.skillName === enableRef.skillName,
          );
          await onChangePluginSelections({
            ...selectionBase,
            skillRefs: alreadySelected
              ? selectionBase.skillRefs
              : [...selectionBase.skillRefs, enableRef],
          });
        } else {
          const alreadySelected = selectionBase.pluginRefs.some(
            (ref) =>
              ref.marketplaceId === enableRef.marketplaceId &&
              ref.pluginName === enableRef.pluginName,
          );
          await onChangePluginSelections({
            ...selectionBase,
            pluginRefs: alreadySelected
              ? selectionBase.pluginRefs
              : [...selectionBase.pluginRefs, enableRef],
          });
        }
        return true;
      } catch {
        return false;
      }
    },
    [
      chatId,
      directClient,
      directInventoryChat,
      inheritWorkspacePluginSelections,
      isCloudScope,
      onChangePluginSelections,
      pluginSelections,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );

  // The enable-before-insert gate for a command picked from the composer
  // menu: one pending selection at a time, no insert on failure or when the
  // destination changed while it was pending. The menu holds the picked
  // trigger meanwhile, so the insert lands where the command was picked and
  // never over text typed since.
  const { selectCommand: gateMenuSelect } =
    usePendingSlashCommand(prepareSlashCommand);

  // Reports `false` when the menu session inserted nothing: the trigger the
  // command was picked from changed while it was enabling.
  const insertCommand = useCallback(
    (cmd: SlashCommandOption): boolean => {
      const text = getSlashCommandInsertText(cmd);
      // The menu session replaces the typed `/query` with the command.
      const session = composerMenuChannel.getSnapshot();
      const handle = editorRef.current;
      if (session) {
        return session.insertCommandText(text);
      } else if (handle && typeof handle.insertSlashCommand === 'function') {
        handle.insertSlashCommand(text);
      } else {
        // The Slate editor chunk can still be loading; hold the selection and
        // insert it the moment the editor handle mounts (see `attachEditorRef`)
        // so the chosen command is never silently dropped.
        pendingInsertRef.current = { text, scopeKey: composerScopeKey };
      }
      return true;
    },
    [composerMenuChannel, composerScopeKey],
  );

  // A command that must be enabled first hands its outcome back to the menu,
  // which shows the row enabling and reports a failure in place. Nothing
  // inserted (`stale`) means the trigger changed meanwhile; dismissing the
  // menu aborts the pick, and the menu then ignores its outcome.
  const handleCommandSelect = useCallback(
    (
      cmd: SlashCommandOption,
      pick: ComposerMenuPick,
    ): Promise<ComposerMenuCommandOutcome> | undefined => {
      if (commandsDisabled || cmd.disabledReason !== undefined)
        return undefined;
      const generation = commandGenerationRef.current;
      return gateMenuSelect(
        cmd,
        insertCommand,
        () =>
          pick.signal.aborted || commandGenerationRef.current !== generation,
        pick.signal,
      )?.then((outcome) =>
        outcome === 'inserted'
          ? 'done'
          : outcome === 'failed'
            ? 'failed'
            : 'skipped',
      );
    },
    [gateMenuSelect, insertCommand, commandsDisabled],
  );

  const [fileReferenceError, setFileReferenceError] = useState<{
    message: string;
    text: string;
    chatId: string | undefined;
  } | null>(null);
  const sendComposerPayload = useCallback(
    async (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): Promise<void> => {
      if (isCloudScope) {
        try {
          workspaceFileReferencesForMessage(payload.fileReferences);
          setFileReferenceError(null);
        } catch (error) {
          setFileReferenceError({
            message:
              error instanceof Error
                ? error.message
                : 'Mention up to 20 workspace files per message.',
            text: composerText,
            chatId,
          });
          return;
        }
      }
      const attachments = pendingAttachmentsRef.current.filter(
        (attachment) =>
          (attachment.uploaded !== undefined ||
            attachment.state === 'staged') &&
          !sendingAttachmentIdsRef.current.has(attachment.localId),
      );
      const localIds = new Set(
        attachments.map((attachment) => attachment.localId),
      );
      const recoveryHost = recoveryHostRef.current;
      const submissionGeneration = recoveryHost?.store.beginSubmission(
        recoveryHost.targetKey,
      );
      const submittedInputRevision = inputRevisionRef.current;
      let recoveryGeneration: number | undefined;
      const onSubmissionIdentity = (userMessageId: string): void => {
        if (!recoveryHost?.canRecord) return;
        recoveryGeneration = recoveryHost.store.record(
          recoveryHost.targetKey,
          {
            editorValue: payload,
            reservedInputs: {
              attachments: attachments.map(
                (attachment): PendingCloudAttachment => {
                  const snapshot = { ...attachment };
                  delete snapshot.abort;
                  return snapshot;
                },
              ),
              clearedRevision: recoveryHost.draftRevision + 1,
            },
            outboundText: payload.text.trim(),
            userMessageId,
            priorLastUserMessageId: composerRecoveryTranscriptHead(
              recoveryHost.transcript ?? [],
            ).lastUserMessageId,
            composerCleared:
              inputRevisionRef.current === submittedInputRevision,
          },
          submissionGeneration,
        );
      };
      for (const localId of localIds) {
        sendingAttachmentIdsRef.current.add(localId);
      }
      replacePendingAttachments((current) =>
        current.map((attachment) =>
          localIds.has(attachment.localId)
            ? { ...attachment, sendStarted: true }
            : attachment,
        ),
      );
      try {
        const cloudAttachments = attachments.flatMap((attachment) =>
          attachment.uploaded ? [attachment.uploaded] : [],
        );
        const cloudAttachmentFiles = attachments.flatMap((attachment) =>
          attachment.state === 'staged' ? [attachment.file] : [],
        );
        await onSend({
          ...payload,
          ...(recoveryHost?.canRecord ? { onSubmissionIdentity } : {}),
          ...(cloudAttachments.length > 0 ? { cloudAttachments } : {}),
          ...(cloudAttachmentFiles.length > 0 ? { cloudAttachmentFiles } : {}),
        });
        // A sent message starts the work an approved-but-not-started plan
        // was waiting for.
        setPlanApprovalError(undefined);
        for (const localId of localIds) {
          detachedSendingAttachmentsRef.current.delete(localId);
        }
        if (localIds.size > 0) {
          replacePendingAttachments((current) =>
            current.filter((attachment) => !localIds.has(attachment.localId)),
          );
        }
        if (recoveryHost && recoveryGeneration !== undefined) {
          recoveryHost.store.settle(
            recoveryHost.targetKey,
            recoveryGeneration,
            'accepted',
          );
        }
      } catch (error) {
        if (recoveryHost && recoveryGeneration !== undefined) {
          recoveryHost.store.release(
            recoveryHost.targetKey,
            recoveryGeneration,
          );
        }
        const discarded = error instanceof AttachmentSendDiscardedError;
        const cancelled = discarded && error.reason === 'cancelled';
        if (discarded) {
          replacePendingAttachments((current) =>
            cancelled
              ? current.filter(
                  (attachment) => !localIds.has(attachment.localId),
                )
              : current.map((attachment) =>
                  localIds.has(attachment.localId)
                    ? invalidatePendingAttachmentUpload(attachment)
                    : attachment,
                ),
          );
        }
        // The host owns transport error presentation. Retain ready refs so the
        // user can retry without uploading the same bytes again.
        for (const localId of localIds) {
          const detached = detachedSendingAttachmentsRef.current.get(localId);
          if (!detached) continue;
          detachedSendingAttachmentsRef.current.delete(localId);
        }
      } finally {
        for (const localId of localIds) {
          sendingAttachmentIdsRef.current.delete(localId);
        }
      }
    },
    [chatId, composerText, isCloudScope, onSend, replacePendingAttachments],
  );

  const runComposerRecovery = useCallback((): void => {
    const host = recoveryHostRef.current;
    const handle = editorRef.current;
    if (!host || !handle) return;
    let entry = host.store.get(host.targetKey);
    if (!entry) return;
    if (
      host.succeededUserMessageIds?.includes(entry.submission.userMessageId)
    ) {
      host.store.release(host.targetKey, entry.generation);
      return;
    }
    if (host.refusedUserMessageIds.includes(entry.submission.userMessageId)) {
      host.store.recordAbort(host.targetKey, {
        lastUserMessageId: entry.submission.userMessageId,
        userMessageCount: 0,
      });
      entry = host.store.get(host.targetKey);
      if (!entry) return;
    }
    const draft = handle.serialize();
    const decision = decideComposerRecovery(entry, {
      composerHydrated:
        host.draftRevision >= entry.submission.reservedInputs.clearedRevision,
      transcript: host.transcript,
      occupancy: {
        editorContent: draft.text.length > 0 || draft.fileReferences.length > 0,
        attachments: pendingAttachmentsRef.current.length > 0,
        selections: false,
        revertAttachment: false,
        savedDraft: false,
      },
      mode: 'compose',
    });
    if (decision.kind === 'wait') return;
    if (decision.kind === 'skip') {
      host.store.release(host.targetKey, entry.generation);
      return;
    }
    const attachmentsBefore = pendingAttachmentsRef.current;
    const restore = (
      value: WebComposerRecoveryValue,
      attachments: PendingCloudAttachment[],
    ): void => {
      observedEditorDraftRef.current = { scope: draftScope, ...value };
      handle.replaceDraft(value.text, value.fileReferences);
      setComposerText(value.text);
      setDraftFileReferences({ chatId, references: value.fileReferences });
      onFileReferencesChange?.(value.fileReferences);
      replacePendingAttachments(attachments);
    };
    const restored = applyComposerRecovery(
      host.store,
      host.targetKey,
      decision.generation,
      () =>
        restore(
          entry.submission.editorValue,
          entry.submission.reservedInputs.attachments.map((attachment) => ({
            ...attachment,
            sendStarted: true,
          })),
        ),
      () => restore(draft, attachmentsBefore),
    );
    if (restored) host.onRestored?.(entry.submission.userMessageId);
  }, [
    chatId,
    onFileReferencesChange,
    draftScope,
    replacePendingAttachments,
    setComposerText,
  ]);
  const recoveryStore = recovery?.store;
  const recoveryTargetKey = recovery?.targetKey;
  useEffect(() => {
    if (!recoveryStore || !recoveryTargetKey) return undefined;
    recoveryStore.retryApplication(recoveryTargetKey);
    runComposerRecovery();
    return recoveryStore.subscribe(runComposerRecovery);
  }, [recoveryStore, recoveryTargetKey, runComposerRecovery]);
  useEffect(() => {
    runComposerRecovery();
  }, [recovery, runComposerRecovery]);

  // While a question shows, send answers it whenever its step takes the
  // composer's text (or nothing typed); other text goes out as a message.
  const answersQuestion = useCallback(
    (text: string): boolean =>
      questionPromptOpen && questionPrompt.sendAnswers(text),
    [questionPromptOpen, questionPrompt],
  );
  const canSubmitComposer = useCallback(
    (payload: { text: string; fileReferences: SerializedFileReference[] }) =>
      answersQuestion(payload.text)
        ? !questionLocked && questionPrompt.canSend(payload.text)
        : canSubmitPayload(payload),
    [answersQuestion, canSubmitPayload, questionLocked, questionPrompt],
  );
  /** Answers the question from the composer; false when send is a message. */
  const answerFromComposer = useCallback(
    (text: string): boolean => {
      if (!answersQuestion(text)) return false;
      if (questionLocked || !questionPrompt.canSend(text)) return true;
      questionPrompt.send(text);
      clearDraft();
      return true;
    },
    [answersQuestion, clearDraft, questionLocked, questionPrompt],
  );

  const handleSubmit = useCallback(
    async (payload: {
      text: string;
      fileReferences: SerializedFileReference[];
    }): Promise<void> => {
      if (await scriptTypeaheadRef.current?.send()) return;
      if (answerFromComposer(payload.text)) return;
      if (!canSubmitPayload(payload)) return;
      await sendComposerPayload(payload);
    },
    [answerFromComposer, canSubmitPayload, sendComposerPayload],
  );

  const handleSendClick = useCallback(async (): Promise<void> => {
    if (await scriptTypeaheadRef.current?.send()) return;
    const handle = editorRef.current;
    const payload =
      handle && typeof handle.serialize === 'function'
        ? handle.serialize()
        : { text: composerText, fileReferences: [] };
    if (answerFromComposer(payload.text)) return;
    if (!canSubmitPayload(payload)) return;
    await sendComposerPayload(payload);
  }, [answerFromComposer, canSubmitPayload, composerText, sendComposerPayload]);

  // Plan mode keeps the default composer shell; the warning chip is the mode
  // indicator, matching the desktop and Home composers.
  // The drag-active shell borrows desktop's accent language (accent outline +
  // tinted fill) rather than a second nested box, so the composer keeps its
  // exact size and the toolbar never reflows mid-drag.
  // The narrow-only tier. `useIsMobile()` covers a 1000px tablet too, which has
  // room for the full desktop control row and the long placeholder; none of the
  // treatments gated on this may reach it.
  const isPhoneComposer = useIsPhone();

  // Built once and placed in exactly one of two homes, so the phone and desktop
  // paths cannot drift into showing different numbers.
  // A personal cloud chat's meter mounts with its balance, once the first
  // read answers: the figure would otherwise widen a meter already on
  // screen and shift the composer row as the page loads.
  const usageIndicatorNode: ReactNode =
    (isCloudScope || usage !== undefined || executionHarness === 'opencode') &&
    chatControlsVisible &&
    !composerCredits.awaitingFirstRead ? (
      <div className="shrink-0" data-testid="remote-control-chat-usage">
        <UsageIndicator
          usage={usageIndicatorUsage}
          responseUsage={
            executionHarness === 'opencode'
              ? createOpenCodeUsageResponse(usage?.opencodeReportedUsage)
              : undefined
          }
          modelLabel={
            usageModelLabel === usageModel ? '' : (usageModelLabel ?? '')
          }
          isCodex={usageIndicatorIsCodex}
          seedUsage={seededUsageIndicatorUsage}
          // Every cloud turn bills to AI Credits with no provider subscription,
          // so it shows no USD (CAN-5028); a Portal chat follows its desktop.
          hideCost={isCloudScope}
          {...(composerCredits.credits !== null
            ? {
                creditBalance: {
                  credits: composerCredits.credits,
                  ...(composerModelLibrary.labelAccess !== undefined
                    ? { libraryAccess: composerModelLibrary.labelAccess }
                    : {}),
                },
              }
            : {})}
        />
      </div>
    ) : null;

  // `placeholderOverride` sits BELOW the state placeholders, not above them:
  // a host's idle copy must never mask "your message will queue", the
  // plan-mode prompt or the running-turn hint, each of which describes what
  // the next Enter actually does.
  const placeholder = resolveComposerPlaceholder({
    queuedWhileReconnecting,
    planMode: effectivePlanMode,
    runningTurn: turnInFlight ? runningTurnSendMode : undefined,
    placeholderOverride,
    commandsAvailable,
    fileMentionsAvailable,
    phone: isPhoneComposer,
  });

  /**
   * The plugins, model, plan, fast and effort controls for a set of control
   * data: this composer's props, or a first-screen data region's reads.
   */
  const toolbarControlsFor = (
    controls: ComposerControlState,
  ): ToolbarControls => {
    const { view } = controls;
    return {
      pluginsSlot:
        chatControlsVisible &&
        pluginsSelectorEnabled &&
        onChangePluginSelections ? (
          <RemoteControlPluginsPicker
            open={pluginsOpen}
            onOpenChange={(open): void =>
              setPluginsOpenFor(open ? composerScopeKey : null)
            }
            hideTrigger
            returnFocusRef={plusTriggerRef}
            canRestoreFocus={(): boolean =>
              activeScopeRef.current === composerScopeKey && !commandsDisabled
            }
            scopeKey={composerScopeKey}
            catalog={pluginCatalog}
            selections={view.plugins}
            providerType={pluginPickerHarness}
            loading={pluginCatalogLoading}
            loadError={pluginCatalogLoadError}
            onRetryLoad={retryPluginCatalog}
            brandDisplayName={managingAppName}
            onChange={onChangePluginSelections}
            {...(deferredPluginPolicy
              ? { deferredTools: deferredPluginPolicy }
              : {})}
            onOpen={fetchPluginCatalog}
            cloudScope={isCloudScope}
            marketplacesEnabled={marketplacesEnabled}
            addMarketplace={addMarketplaceSeam}
            accountMcp={accountMcpSeam}
            {...(pluginSelectionsUnavailable === undefined
              ? {}
              : { unavailable: pluginSelectionsUnavailable })}
            inheritedSelections={inheritedPluginSelections}
            {...(pluginDefaultsRevision === undefined
              ? {}
              : { defaultsRevision: pluginDefaultsRevision })}
            {...(onPluginSelectionsApplied === undefined
              ? {}
              : { onApplied: onPluginSelectionsApplied })}
          />
        ) : undefined,
      // `view.model.live` implies a host select handler and a non-empty
      // catalog; the guards narrow both.
      modelSlot:
        chatControlsVisible &&
        view.model.live &&
        controls.availableModels &&
        composerModelLibrary.onSelectModel ? (
          <RemoteControlModelPicker
            hideAgents={isCloudScope}
            // The picker is shared now, so the brand runtime stops being its
            // concern and the host supplies the label. Raw
            // `brand?.displayName`: the picker has its own `AI Credits`
            // fallback for gateway rows, not this file's desktop-app one.
            statusRow
            compact={statusCompact}
            menuAlignRef={composerBoxRef}
            triggerTooltip={footerSlot ? 'Model for this task' : null}
            brandDisplayName={brand?.displayName}
            catalog={
              composerModelLibrary.rowsOf(controls.availableModels) ??
              controls.availableModels
            }
            currentModel={controls.model}
            currentModelLabel={controls.modelLabel}
            providerType={controls.providerType}
            providerAvailability={controls.providerAvailability}
            selectedHarness={capturedHarness}
            capturedHarness={
              modelHarnessLocked === false ? undefined : capturedHarness
            }
            autoOption={showGatewayNotice ? undefined : autoOption}
            modelLibrary={composerModelLibrary.modelLibrary}
            libraryAccess={composerModelLibrary.labelAccess}
            // A visitor with no session explores the whole catalog with no
            // billing cues; the account and AI Credits ask comes at Send
            // (CAN-7493).
            hideBilling={hideModelBilling}
            disabled={composerModelLibrary.loading}
            onSelect={composerModelLibrary.onSelectModel}
            {...(refreshModels === undefined
              ? {}
              : { onRefreshModels: refreshModels })}
            {...(gatewayNotice === undefined ? {} : { gatewayNotice })}
          />
        ) : chatControlsVisible ? (
          <Tooltip
            label={`Model selection is managed in ${managingAppName}`}
            allowShrink
          >
            <ModelPickerTriggerControl
              disabled
              aria-label="Model"
              icon={
                <ModelProviderIcon provider={view.model.provider} size="md" />
              }
              label={view.model.label}
              labelClassName="max-w-full"
              hideChevron
              compact={statusCompact}
            />
          </Tooltip>
        ) : undefined,
      // A mid-turn model or effort change on a session that applies setters
      // only from its next turn (OpenCode) stays marked until that turn ends.
      pendingSlot: ((): ReactNode => {
        if (!chatControlsVisible) return undefined;
        const pending = pendingTurnSettings({
          turnActive: turnInFlight,
          ...(settingApplication ? { settingApplication } : {}),
          ...(turnSettings ? { turnSettings } : {}),
          selected: {
            ...(controls.model === undefined ? {} : { model: controls.model }),
            // A chat on the workspace default holds no level of its own to
            // compare with the one the running turn resolved.
            ...(allowThinkingDefault && thinkingDefaultSelected
              ? {}
              : { thinkingLevel: effectiveThinkingLevel }),
          },
          supportedThinkingLevels: view.effort.levels,
        });
        // The controls pad themselves, so the cue's lead-in sits on a
        // wrapper, never on the badge.
        return pending ? (
          <span className="flex shrink-0 pl-2">
            <PendingTurnSettingsHint
              pending={pending}
              data-testid="remote-control-chat-pending-turn-settings"
            />
          </span>
        ) : undefined;
      })(),
      thinkingSlot:
        !chatControlsVisible ||
        (!view.effort.visible && !controls.supportsFastMode) ? undefined : (
          <ThinkingLevelProviderHint providerHint={controls.executionHarness}>
            <ThinkingLevelPanelPicker
              testId="remote-control-chat-thinking"
              value={view.effort.level}
              supportedLevels={view.effort.levels}
              includeLow
              allowWorkspaceDefault={allowThinkingDefault}
              workspaceDefaultSelected={
                allowThinkingDefault && thinkingDefaultSelected
              }
              selectionKey={`${composerScopeKey}:${controls.model ?? ''}`}
              speedOnly={!view.effort.visible}
              onChange={(next): void => changeThinking(next ?? 'default')}
              disabled={effectiveThinkingDisabled}
              allowTriggerShrink
              hideTriggerChevron
              menuAlignEdge="left"
              menuAlignOffset={-8}
              {...(controls.supportsFastMode
                ? {
                    fastMode: {
                      on: controls.fastMode || speed === 'ultrafast',
                      ultra: speed === 'ultrafast',
                      disabled: commandsDisabled,
                      onToggle: toggleFastMode,
                    },
                  }
                : {})}
            />
          </ThinkingLevelProviderHint>
        ),
    };
  };
  const propsControlState: ComposerControlState = {
    view: controlsView,
    availableModels,
    model,
    modelLabel,
    providerType,
    providerAvailability,
    planMode: effectivePlanMode,
    fastMode: effectiveFastMode,
    supportsFastMode,
    executionHarness,
  };
  /** The control state a first-screen data region's reads give. */
  const controlStateFor = (
    data: ComposerControlsData,
  ): ComposerControlState => {
    const harness =
      resolveModelSelectionMetadata({
        catalog: data.availableModels,
        selection: data.model,
        executionHarness: capturedHarness,
        providerHint: data.providerType,
      }).executionHarness ?? data.providerType;
    return {
      view: resolveComposerModelView({
        isGuest: guestGate.isGuest,
        availableModels: data.availableModels,
        model: data.model,
        modelLabel: data.modelLabel,
        providerType: data.providerType,
        thinkingProviderHint: data.thinkingProviderHint,
        capturedHarness,
        thinkingLevel: thinkingControlled
          ? data.thinkingLevel
          : localThinkingLevel,
        thinkingDefaultSelected,
        canSelectModel: onSelectModel !== undefined,
        commandsDisabled,
        autoSelected,
        pluginSelections: data.pluginSelections,
      }),
      availableModels: data.availableModels,
      model: data.model,
      modelLabel: data.modelLabel,
      providerType: data.providerType,
      providerAvailability: data.providerAvailability,
      planMode: planModeControlled ? data.planMode : localPlanMode,
      fastMode: data.fastMode ?? localFastMode,
      supportsFastMode: data.fastModeSupported ?? harness === 'codex',
      executionHarness: harness,
    };
  };
  const propsControls = toolbarControlsFor(propsControlState);
  // The controls as a first-screen data region (CAN-3751): filled from the
  // server's reads, with the props' controls standing in, inert, until they
  // arrive.
  const regionControls =
    controlsFromFirstScreen !== undefined && chatControlsVisible ? (
      <FirstScreenRegion
        fallback={
          <span inert aria-hidden="true" className="contents">
            <ToolbarControlsGroup controls={propsControls} />
          </span>
        }
      >
        {controlsFromFirstScreen((data) => (
          <ToolbarControlsGroup
            controls={
              data === null
                ? propsControls
                : toolbarControlsFor(controlStateFor(data))
            }
          />
        ))}
      </FirstScreenRegion>
    ) : null;

  const hintRootRef = useRef<HTMLDivElement>(null);
  const hintActivity = useComposerHintActivity(
    hintRootRef,
    planHintActive && !commandsDisabled,
  );
  const hint = usePlanModeSuggestion({
    suggestionsClaimApi: useSuggestionsClaimApi(workspaceLocalId),
    text: composerText,
    draftKey: `portal:${sessionId}:${workspaceLocalId}:${worktreeLocalId}:${chatId}`,
    activationKey: capturedHarness ?? providerType,
    planMode: effectivePlanMode,
    planAvailable:
      canUsePlanMode &&
      chatControlsVisible &&
      (!planModeControlled || onPlanModeChange !== undefined),
    planReadOnly: planHintReadOnly,
    pipelineMode: planHintPipelineMode,
    ...hintActivity,
    store: usePlanModeHintStore(),
    onEnablePlanMode: async () => {
      if (effectivePlanMode) return true;
      if (planModeControlled) {
        if (!onPlanModeChange) return false;
        return (await onPlanModeChange(true)) !== false;
      } else setLocalPlanMode(true);
      return true;
    },
    focusComposer: composerTools.focusComposer,
  });
  // The GitHub star prompt (CAN-5604). Web has no in-app star, so Star
  // opens the repository; the plan-mode hint tracks no telemetry here, and
  // neither does this. A null store (guests, brands without a repository)
  // never shows it.
  const starPrompt = useGitHubStarPrompt({
    store: useGitHubStarPromptStore(),
    repository: githubStarPromptEnabled ? githubStarRepositoryFor(brand) : null,
    starLogin: null,
    active: hintActivity.active && !planHintPipelineMode,
    turnActive: turnInFlight,
    focusComposer: composerTools.focusComposer,
  });
  const composerTips = (
    <>
      <PlanModeHint hint={hint} />
      <GitHubStarPrompt
        prompt={starPrompt}
        appName={brand?.displayName ?? ''}
        starLogin={null}
      />
    </>
  );

  // Nothing but the text line (or voice mode's row in its place) fills the
  // box: no plan card, attachments, file references or errors.
  const composerHoldsOneRow =
    !planReviewAvailable &&
    pendingAttachments.length === 0 &&
    currentFileReferences.length === 0 &&
    !attachmentIngestionError &&
    (fileReferenceError === null ||
      fileReferenceError.text !== composerText ||
      fileReferenceError.chatId !== chatId) &&
    (pluginSelections?.unresolvedCapabilities?.length ?? 0) === 0;
  const composerInline = useOneLineComposer({
    boxRef: composerBoxRef,
    measurementText: composerText,
    hasDraftText: composerText.length > 0,
    draftRevision: composerText,
    minTextWidth: CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
    sideContentKey: `${effectivePlanMode}:${plusCompact}`,
    // Voice mode's bar spans the box and its live words wrap; the shell
    // keeps it a pill on its own (`voiceOnly`).
    allowed: composerHoldsOneRow && !voiceModeActive,
  });
  useAnimatedComposerBox(composerBoxRef);
  const pluginCount = countRemoteControlPluginSelections(controlsView.plugins);
  // The `+` menu's own actions. Commands are reached by typing `/`, as on
  // desktop; the menu lists files and commands from the session.
  const plusItems: ComposerMenuItem[] = [
    {
      id: 'attachment',
      label: 'Files and folders',
      description: guestGate.isGuest
        ? ATTACHMENT_SIGN_IN_COPY.title
        : attachmentsEnabled
          ? 'Add an attachment'
          : sessionId
            ? 'Update the desktop app and reconnect to attach files. Text messages still work.'
            : `Attachments are managed in ${managingAppName}`,
      icon: <FileIcon />,
      popupRole: 'dialog',
      disabled:
        !guestGate.isGuest &&
        (commandsDisabled ||
          !attachmentsEnabled ||
          attachmentCount >= CLOUD_ATTACHMENTS_MAX_PER_MESSAGE),
      dataTestId: 'remote-control-chat-plus-attachment',
      onSelect: (): void => {
        if (guestGate.interceptAttachment(draftSnapshot())) return;
        fileInputRef.current?.click();
      },
    },
    ...(pluginsSelectorEnabled
      ? [
          {
            id: 'plugins',
            label: 'Plugins',
            value: pluginCount > 0 ? String(pluginCount) : undefined,
            ariaChecked: pluginCount > 0,
            description: 'Choose capabilities for this chat',
            icon: <PluginsIcon size="sm" />,
            popupRole: 'dialog' as const,
            disabled: commandsDisabled,
            dataTestId: 'remote-control-chat-plus-plugins',
            onSelect: (): void => {
              setPluginsOpenFor(composerScopeKey);
            },
          },
        ]
      : []),
    ...(canUsePlanMode
      ? [
          {
            id: 'plan',
            label: 'Plan mode',
            description: effectivePlanMode ? 'Turn off' : 'Turn on',
            icon: <PlanModeIcon size="sm" active={effectivePlanMode} />,
            ariaChecked: effectivePlanMode,
            disabled: commandsDisabled,
            dataTestId: 'remote-control-chat-plus-plan',
            onSelect: togglePlanMode,
          },
        ]
      : []),
    ...extraPlusItems,
  ];
  // + shows with the chat controls, or for an attached workflow's own rows.
  const plusVisible = chatControlsVisible || workflowChip !== undefined;
  // One menu for the session: in the toolbar beside its +, or, while the
  // toolbar's controls are hidden, without the + and its own actions.
  const composerMenu = (
    <ComposerEditorMenu
      channel={composerMenuChannel}
      composerAnchorRef={composerBoxRef}
      additionalItems={
        chatControlsVisible
          ? plusItems
          : workflowChip
            ? [...extraPlusItems]
            : NO_PLUS_ITEMS
      }
      loadCommands={fetchSlashCommands}
      onSelectCommand={handleCommandSelect}
      searchFiles={searchFileMentions}
      multiRepo={multiRepo || isCloudScope}
      triggerRef={plusTriggerRef}
      hideTrigger={!plusVisible}
      capsuleTrigger
      tapTarget="touch"
      disabled={commandsDisabled && !guestGate.isGuest}
      dataTestIdPrefix="remote-control-chat"
    />
  );
  const composerMenuSession = useMemo(
    (): ComposerEditorMenuSession => ({
      channel: composerMenuChannel,
      enabled: !commandsDisabled,
      scopeKey: composerScopeKey,
      // `fetchSlashCommands` and `searchFileMentions` exist exactly when these
      // are available.
      hasCommands: commandsAvailable,
      hasFiles: fileMentionsAvailable,
    }),
    [
      commandsAvailable,
      commandsDisabled,
      composerMenuChannel,
      composerScopeKey,
      fileMentionsAvailable,
    ],
  );

  // The question takes over the composer as on desktop: it asks above the
  // text row, which holds the editor and its controls. It stays mounted, only
  // collapsed, while no question shows, so opening or closing it never moves
  // (and remounts) the editor.
  const secretRequest = question?.secretRequest;
  const wrapInQuestionPrompt = (textRow: ReactNode): ReactNode =>
    secretRequest !== undefined && question !== null ? (
      // The secret form replaces the editor while it shows, as on desktop.
      // The editor stays mounted (hidden), so closing the form never
      // remounts it, and nothing typed in the form reaches its draft.
      <div
        className={questionPromptOpen ? PLAN_APPROVAL_BOX_CLASS : 'contents'}
      >
        {questionPromptOpen && (
          <ChatInputSecretPrompt
            question={question}
            secretRequest={secretRequest}
            onClose={closeQuestionPrompt}
          />
        )}
        <div className={questionPromptOpen ? 'hidden' : 'contents'}>
          {textRow}
        </div>
      </div>
    ) : (
      <div
        className={questionPromptOpen ? PLAN_APPROVAL_BOX_CLASS : 'contents'}
      >
        <QuestionPrompt
          prompt={questionPrompt}
          expanded={questionPromptOpen}
          busy={question?.busy ?? null}
          errorKind={question?.errorKind ?? null}
          locked={question?.locked ?? false}
          {...(question?.readOnlyHint === undefined
            ? {}
            : { readOnlyHint: question.readOnlyHint })}
          onRetry={(): void => question?.onRetry()}
          onClose={closeQuestionPrompt}
          takeText={takeQuestionText}
        >
          {textRow}
        </QuestionPrompt>
      </div>
    );

  const composerEditor = (
    <RemoteControlComposerEditor
      key={composerScopeKey}
      ref={attachEditorRef}
      disabled={commandsDisabled}
      typeToFocus
      initialText={initialText}
      draftText={composerText}
      initialFileReferences={initialFileReferences}
      placeholder={
        questionPromptOpen
          ? questionPromptPlaceholder(questionPrompt.question)
          : planReviewOpen
            ? 'Tell the agent what to change'
            : placeholder
      }
      density={planReviewOpen || questionPromptOpen ? 'minimal' : 'comfortable'}
      editableClassName="min-h-5 whitespace-pre-wrap break-words bg-transparent text-s pointer-coarse:text-m leading-5 fg-primary outline-none"
      containerClassName={
        planReviewOpen || questionPromptOpen
          ? PLAN_APPROVAL_EDITOR_CONTAINER_CLASS
          : composerInline
            ? TOUCH_ONE_LINE_EDITOR_CONTAINER_CLASS
            : expandedComposerEditorContainerClassName('comfortable')
      }
      onDraftChange={onDraftChange ? handleDraftChange : undefined}
      onTextChange={onDraftChange ? undefined : handleTextChange}
      onFileReferencesChange={
        onDraftChange ? undefined : handleFileReferencesChange
      }
      onSubmit={handleSubmit}
      {...(scriptTypeaheadActive
        ? {
            onKeyDown: handleScriptKeyDown,
            onSelectionChange: handleScriptSelectionChange,
          }
        : {})}
      canSubmit={canSubmitComposer}
      onPasteFiles={fileDropEnabled ? addAttachmentFiles : undefined}
      composerMenu={composerMenuSession}
    />
  );

  return (
    // `shrink-0` keeps the composer from being squeezed by the flex-1 transcript
    // when it grows multi-line; `relative z-30` matches desktop's stacking
    // context so the composer's `bottom-full` typeahead menus layer correctly.
    // The bottom padding grows to the home-indicator safe area on mobile
    // (CAN-1206); `max(0.75rem, …)` keeps the desktop `py-3` value since
    // `env(safe-area-inset-bottom)` is 0 there.
    //
    // NO HORIZONTAL PADDING, deliberately. The composer used to carry its own
    // `px-4`, which every host then paid on top of its own page gutter — on the
    // marketing homepage that stacked to a 40px inset against a 24px heading,
    // and the box read as indented from the section it belongs to. The side
    // gutter is a property of the surface, not of the control, so each host
    // states it: the transcript views and `ComposerHeroLayout` keep the same
    // 16px they always had, and the homepage lets its section padding decide.
    // Do not re-add it here.
    <div
      ref={hintRootRef}
      className="relative z-30 shrink-0 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      {composerModelLibrary.dialog}
      {showGatewayNotice ? (
        <ComposerNoticeStack>
          <ComposerNoticeRank kind="gateway-key">
            <ModelGatewayNotice notice={gatewayNotice} />
          </ComposerNoticeRank>
        </ComposerNoticeStack>
      ) : null}
      <ModelSelectionNotice
        failure={composerModelLibrary.failure}
        onDismiss={composerModelLibrary.dismissFailure}
      />
      {voiceMode?.failure ? (
        // Why voice mode ended early, with Try again, above the composer
        // (desktop shows it in its own notice stack).
        <ComposerNoticeStack data-testid="voice-mode-failure-stack">
          <ComposerVoiceModeFailure voiceMode={voiceMode} />
        </ComposerNoticeStack>
      ) : null}
      {typeof beforeComposer === 'function' ? (
        beforeComposer(composerTips, composerTools)
      ) : (
        <>
          {hint.visible ||
          starPrompt.visible ||
          starPrompt.done === 'starred' ? (
            <ComposerDrawer
              edge="top"
              data-testid="remote-control-composer-tip-drawer"
            >
              {composerTips}
            </ComposerDrawer>
          ) : null}
          {beforeComposer}
        </>
      )}
      <ChatComposerShell
        shellRef={attachComposerBox}
        layout={
          questionPromptOpen ? 'question' : composerInline ? 'one-line' : 'full'
        }
        tapTarget="touch"
        voiceOnly={
          voiceModeActive && composerHoldsOneRow && !questionPromptOpen
        }
        dragActive={showFileDropOverlay}
        dataTestId="remote-control-chat-composer-container"
        onDragEnter={handleFileDragEnter}
        onDragLeave={handleFileDragLeave}
        onDragOver={handleFileDragOver}
        onDrop={handleFileDrop}
        onPasteCapture={(event): void => {
          // Capture file gestures even when Slate is read-only. Do not change
          // editor eligibility or consume ordinary text paste.
          if (!guestGate.isGuest) return;
          const clipboard = event.clipboardData;
          const hasFiles =
            (clipboard.files?.length ?? 0) > 0 ||
            Array.from(clipboard.items ?? []).some(
              (item) => item.kind === 'file',
            );
          if (!hasFiles) return;
          event.preventDefault();
          event.stopPropagation();
          guestGate.interceptAttachment(draftSnapshot());
        }}
      >
        {/* Decorative only: `aria-hidden` + `pointer-events-none` keep the
            overlay out of the a11y tree and out of the drag's hit-testing, so
            the depth counter keeps working and drop still lands on the
            container. The tinted backdrop covers the editor placeholder rather
            than overprinting it. */}
        {showFileDropOverlay ? (
          <AttachmentDropOverlay testId="remote-control-chat-composer-dropzone" />
        ) : null}

        {scriptTypeaheadActive && scriptActionsTarget !== null ? (
          <>
            <span
              ref={scriptAnchorRef}
              aria-hidden
              className="pointer-events-none absolute inset-0"
            />
            <RemoteControlScriptTypeahead
              ref={scriptTypeaheadRef}
              target={{
                ...scriptActionsTarget,
                selectedRepoId: selectedRepoId ?? null,
                multiRepo,
              }}
              draftText={composerText}
              getSelection={getScriptSelection}
              replaceDraft={replaceScriptDraft}
              onSent={clearDraft}
              anchorRef={scriptAnchorRef}
            />
          </>
        ) : null}
        <UnresolvedCapabilitySelection
          capabilities={pluginSelections?.unresolvedCapabilities}
        />
        {wrapInQuestionPrompt(
          <>
            <div
              className={
                questionPromptOpen
                  ? 'min-w-0 flex-1'
                  : composerInline
                    ? ONE_LINE_COMPOSER_CLASS_NAMES.editor
                    : undefined
              }
            >
              {planReviewAvailable && !planReviewOpen && (
                <div className="px-3 pt-2">
                  <ComposerIconButton
                    autoWidth
                    onClick={() => setClosedPlanReviewId(undefined)}
                    data-testid="chat-plan-approval-reopen"
                  >
                    Review plan
                  </ComposerIconButton>
                </div>
              )}
              <div
                key="plan-composer"
                className={planReviewOpen ? PLAN_APPROVAL_BOX_CLASS : undefined}
              >
                <PlanApprovalPrompt
                  expanded={planReviewOpen}
                  {...(planReview?.revisionNumber === undefined
                    ? {}
                    : { revisionNumber: planReview.revisionNumber })}
                  {...(planReviewCopy ? { planCopy: planReviewCopy } : {})}
                  options={[
                    {
                      label: 'Yes, implement this plan',
                      onSelect: approvePlan,
                      disabled:
                        commandsDisabled ||
                        sendBlocked ||
                        turnInFlight ||
                        approvingPlanId !== undefined,
                      testId: 'chat-plan-implement',
                    },
                  ]}
                  onClose={() => setClosedPlanReviewId(planReview?.requestId)}
                >
                  {/* Voice mode's bar takes the editor's place, as on
                      desktop, so a question or plan approval still shows
                      above it. The editor stays mounted, only hidden, so
                      ending voice mode never drops the draft. */}
                  {voiceModeActive && voiceMode !== null ? (
                    <div key="voice-mode" className="min-w-0 flex-1">
                      <ComposerVoiceModeSurface
                        voiceMode={voiceMode}
                        promptKey={
                          questionPromptOpen && question !== null
                            ? `question:${question.requestId}`
                            : planReviewOpen
                              ? `plan:${planReview.requestId}`
                              : null
                        }
                      />
                    </div>
                  ) : null}
                  <div
                    key="editor"
                    className={voiceModeActive ? 'hidden' : 'min-w-0 flex-1'}
                  >
                    {composerEditor}
                  </div>
                </PlanApprovalPrompt>
              </div>
              {planApprovalError &&
                planApprovalError.chatId === chatId &&
                (planApprovalError.requestId === planReview?.requestId ||
                  (planApprovalError.persistsAfterReview &&
                    planReview == null &&
                    !turnInFlight)) && (
                  <div className="px-3 pb-2">
                    <ErrorBanner
                      errorSource="chat-input-plan-approval"
                      className=""
                      error={planApprovalError.message}
                      onDismiss={(): void => setPlanApprovalError(undefined)}
                    />
                  </div>
                )}

              {fileReferenceError !== null &&
                fileReferenceError.text === composerText &&
                fileReferenceError.chatId === chatId && (
                  <div className="px-3 pb-2">
                    <ErrorBanner
                      errorSource="chat-input-file-reference"
                      className=""
                      error={fileReferenceError.message}
                    />
                  </div>
                )}
              <PendingAttachmentRow
                attachments={pendingAttachments}
                onRemove={removePendingAttachment}
                onRetry={retryPendingAttachment}
              />
              {attachmentIngestionError && (
                <div className="px-3 pb-2">
                  <ErrorBanner
                    errorSource="chat-input-attachment-ingestion"
                    className=""
                    error={attachmentIngestionError}
                    onDismiss={(): void => setAttachmentIngestionError(null)}
                  />
                </div>
              )}
            </div>
            {/* Voice mode's bar holds its own controls (Mute, Expand, End). */}
            <div className={voiceModeActive ? 'hidden' : 'contents'}>
              <ChatComposerToolbar
                capsuleLayout
                // In the question's text row the controls sit on its one line.
                inline={composerInline || questionPromptOpen}
                measureInline
                dataTestId="remote-control-chat-composer-toolbar"
                // Beside a question's action, voice mode stays a quiet
                // button; beside Stop it is hidden. With an idle composer it
                // is in the trailing slot instead, or gives that slot to Send.
                voiceSlot={
                  voiceMode !== null && questionPromptOpen ? (
                    <ComposerVoiceModeButton voiceMode={voiceMode} />
                  ) : undefined
                }
                leadingSlot={
                  plusVisible ? (
                    <div
                      data-composer-inline-fixed
                      data-testid="remote-control-chat-plus-controls"
                      data-plugin-count={pluginCount}
                      // The question shows no +, but + stays mounted out of view:
                      // its menu is the popup @ and / open over the box.
                      className={
                        questionPromptOpen
                          ? 'sr-only'
                          : composerInline
                            ? 'relative shrink-0 order-1'
                            : 'relative shrink-0'
                      }
                      inert={questionPromptOpen}
                    >
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        data-testid="remote-control-chat-attachment-input"
                        onChange={(event): void => {
                          addAttachmentFiles(
                            Array.from(event.currentTarget.files ?? []),
                          );
                          event.currentTarget.value = '';
                        }}
                      />
                      {composerMenu}
                    </div>
                  ) : undefined
                }
                planMode={
                  questionPromptOpen
                    ? undefined
                    : questionReady
                      ? buildQuestionReadyChip({
                          compact: plusCompact,
                          onOpen: reopenQuestionPrompt,
                        })
                      : chatControlsVisible &&
                          canUsePlanMode &&
                          effectivePlanMode
                        ? buildPlanModeChip({
                            presentation: 'dismissible',
                            readOnly: false,
                            disabled: commandsDisabled,
                            onDisable: togglePlanMode,
                            compact: plusCompact,
                            dataTestId: 'remote-control-chat-plan-mode',
                          })
                        : workflowChip
                }
                // ONE BUTTON IN THIS SLOT, ALWAYS: send when idle, stop while the
                // turn is running. It used to render both side by side whenever the
                // host allowed a mid-turn send, which put a second control in the
                // row at the exact moment the composer was busiest and made Send
                // look like it had shifted sideways rather than changed meaning.
                // This is the desktop renderer's trailing-button contract (see
                // `ChatInput.tsx`'s priority list) and the pattern every consumer
                // chat surface uses.
                //
                // WHAT THIS COSTS, stated rather than discovered: the mid-turn
                // follow-up queue (CAN-1433) keeps its Enter path, which is how
                // desktop has always reached it — but `RemoteControlSlateEditor` leaves
                // Enter on `insertBreak` for a coarse pointer (CAN-1987), so on a
                // touch device the queue has no affordance while a turn is running.
                // The draft is untouched and sends the moment the turn ends.
                trailingSlot={
                  // The desktop composer's own control (`ComposerSendButton`), with
                  // a 44px tap target below `lg`.
                  hideSubmitControl ? undefined : questionPromptOpen &&
                    question !== null &&
                    (questionPrompt.skips(composerText) ||
                      answersQuestion(composerText)) ? (
                    // An open question owns this slot, even mid-turn: Skip until
                    // something is answered, then send. Stop returns once the
                    // question is closed (x or Escape).
                    questionPrompt.skips(composerText) ? (
                      <QuestionSkipButton
                        busy={question.busy}
                        disabled={
                          question.locked || question.readOnlyHint !== undefined
                        }
                        onSkip={skipQuestion}
                      />
                    ) : (
                      <ComposerSendButton
                        kind="send"
                        onSend={() => void handleSendClick()}
                        disabled={
                          questionLocked ||
                          !questionPrompt.canSend(composerText)
                        }
                        pending={false}
                        dataTestId="chat-question-send"
                        tapTarget="touch"
                      />
                    )
                  ) : turnInFlight ? (
                    <ComposerSendButton
                      kind="stop"
                      onStop={() => void onStop?.()}
                      disabled={commandsDisabled || onStop === undefined}
                      dataTestId="remote-control-chat-stop"
                      tapTarget="touch"
                    />
                  ) : voiceMode !== null &&
                    !questionPromptOpen &&
                    !draftHasSendableContent &&
                    pendingAttachments.length === 0 ? (
                    // Nothing to send: voice mode is the primary action, in
                    // Send's slot and Send's look. Typing swaps only the
                    // icon there.
                    <ComposerVoiceModeButton
                      voiceMode={voiceMode}
                      primary
                      tapTarget="touch"
                    />
                  ) : (
                    <ComposerSendButton
                      kind="send"
                      onSend={() => void handleSendClick()}
                      disabled={sendDisabled}
                      pending={false}
                      dataTestId="remote-control-chat-send"
                      tapTarget="touch"
                    />
                  )
                }
              />
            </div>
            {/* Without the toolbar's +, `/` and `@` in the draft still open
                the menu (Workflow mode keeps the editor session). */}
            {plusVisible ? null : composerMenu}
          </>,
        )}
      </ChatComposerShell>
      {afterComposer}
      {/*
          The status row, the phone status overlay and the footer bands share
          this box, so the overlay's `bottom-0` is the band's bottom edge (or
          the status row's when there is no band), not the outer wrapper's
          safe-area padding.
        */}
      <div className="relative">
        {chatControlsVisible ? (
          <ComposerStatusRow
            rowRef={statusRowRef}
            fill="start"
            start={
              <>
                {regionControls ?? (
                  <ToolbarControlsGroup controls={propsControls} />
                )}
                {showDirectoryPicker ? (
                  <RemoteControlDirectoryPicker
                    statusRow
                    compact={statusCompact}
                    currentRepoId={selectedRepoId}
                    childRepos={directoryOptions}
                    onSelect={(repoId): void => onSelectRepo?.(repoId)}
                    disabled={directorySessionLocked}
                  />
                ) : null}
              </>
            }
            end={<ComposerAccessUsage usage={usageIndicatorNode} />}
          />
        ) : null}
        {/*
          The phone's home for `footerStatus`: pinned over the bottom of the
          status area (the phone band when a host passes one, otherwise the
          status row) rather than under it.

          OUT OF FLOW, so it cannot change the composer's height — the single
          constraint the footer band was carrying and the reason the band could
          not simply be dropped. It is opaque because it overlaps whatever sits
          at the composer's bottom edge (the toolbar row, or the reduced
          `phoneFooterSlot` band where a host passes one), and unreadable text
          stacked on controls would be worse than either alone. Covering them
          costs nothing: every control down there is disabled while a send is in
          flight, so they are inert for exactly as long as this is showing.
        */}
        {isPhoneComposer && footerStatus ? (
          <ComposerFooterStatusOverlay testId="remote-control-chat-composer-phone-status">
            {footerStatus}
          </ComposerFooterStatusOverlay>
        ) : null}

        {/*
          THE BAND IS ABSENT ON PHONE, IN BOTH STATES, AND THAT PAIRING IS THE
          WHOLE POINT.

          `footerSlot` is the workspace pill — a `min-h-10` bordered row below a
          divider, the largest object on a first-run phone screen and the least
          important control on it. It is dropped where it is decoration (the
          guest entry and the homepage both hard-code its label) and
          relocated to the top bar where the workspace is real.

          But omitting only `footerSlot` would be a bug, not a fix. This band
          renders when EITHER prop is occupied, so a phone would show no band
          until the visitor taps send — at which point `footerStatus`
          ("Starting chat…") brings it back and the composer grows ~40px in the
          middle of the interaction, on the one control they are aiming at.
          That is precisely the layout pop `ComposerWorkspacePlaceholder`'s own
          docstring exists to prevent. So the status moves into the toolbar row
          instead, out of flow, and the band is unconditionally absent —
          leaving the composer's box identical in both states.

          THE ONE EXCEPTION IS `phoneFooterSlot`. A host whose footer carries
          more than the pill — the signed-in code-workspace New Task composer
          keeps a branch-target picker and a pipeline/chat mode toggle there —
          passes the reduced row, and the band renders with that instead.
          Suppressing it for those hosts would not be decluttering; it would
          make two working controls unreachable on a phone. `footerStatus`
          still stays out of this band on phone in both branches, so the
          pairing rule above is unaffected: the band's presence never changes
          between the idle and the sending state.
        */}
        {isPhoneComposer && phoneFooterSlot ? (
          <Surface variant="section" boundary="top">
            <div
              // Same divider as the desktop band below. `` is the
              // default border colour the repo's unlayered global rule paints
              // anyway, so this is the one place the utility is not a trap.
              className="relative px-3 py-2"
              data-testid="remote-control-chat-composer-footer"
              data-phone-footer="true"
            >
              {phoneFooterSlot}
            </div>
          </Surface>
        ) : null}
        {!isPhoneComposer && (footerSlot || footerStatus) && (
          <Surface variant="section" boundary="top">
            <div
              className="relative px-3 py-2"
              data-testid="remote-control-chat-composer-footer"
            >
              {footerSlot}
              {footerStatus && (
                <div
                  className="pointer-events-none absolute inset-y-0 right-3 flex max-w-3/5 min-w-0 items-center"
                  data-testid="remote-control-chat-composer-footer-status"
                >
                  {footerStatus}
                </div>
              )}
            </div>
          </Surface>
        )}
      </div>
    </div>
  );
}
