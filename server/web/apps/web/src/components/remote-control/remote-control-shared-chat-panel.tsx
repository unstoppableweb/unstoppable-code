'use client';
import { useQueuedHeldOn } from '@/components/chat/direct-remote-control-provider';
import {
  canRestoreComposerDraft,
  createComposerRecoveryStore,
  composerRefusedUserMessageId,
  composerRecoveryRemoteControlTranscript,
  type ComposerRecoveryStore,
} from '@canopy/ui-app/composer-recovery';
import { useRouter } from 'next/navigation';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';
import type { CanopyClient } from '@canopy/app-core';
import { ClaudeConnectorNotice } from '@canopy/ui-app/chat-panel';
import {
  conversationV2SendRefusals,
  withRefusedSends,
} from '@/lib/cloud-client/session-v2/send-refusals';
import {
  ClaudeModLogNotices,
  ClaudeModStatusDrawer,
  ClaudeModsComposerNotice,
  ClaudeModsSkippedHostProvider,
  useClaudeModBandKinds,
  useClaudeModSurface,
  useClaudeModSurfaceToasts,
  type ClaudeModsSkippedHost,
} from '@canopy/ui-app/capability';
import type { ClaudeModPluginDetailsTarget } from '@canopy/protocol/claude-mods';
import { pluginDetailPath } from './plugins/plugin-browse-paths';
import { useGitHubStarPromptStore, usePlanModeHintStore } from '@canopy/ui-app';

import { collectRemoteControlTurnFiles } from '@canopy/agent-transcript/lib/remote-control-turn-files';
import {
  locateTurnFilePath,
  turnFileHref,
  type TurnFileRecord,
} from '@canopy/protocol/turn-files';

import type {
  RemoteControlChatPlanReview,
  RemoteControlChatSettingApplication,
  RemoteControlChatTurnSettings,
  ClaudeConnectorAvailability,
} from '@canopy/protocol/remote-control/shell';
import { approveRemoteControlPlan } from '@/lib/remote-control/plan-review';
import { SharedChatAccessLost } from './shared-chat-access-lost';
import {
  beginCloudHistoryRecovery,
  isCloudHistoryRecoveryCurrent,
  markCloudHistoryRecoveryNeeded,
  settleCloudHistoryRecovery,
} from '@/lib/remote-control/cloud-history-recovery';

import {
  isPlanModeReadOnly,
  isGenuinePlanModeUse,
} from '@canopy/ui-shared/lib/plan-mode-suggestion';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  isTranscriptPageForCurrentWindow,
  isOptimisticMessage,
  onboardingTipTranscript,
  useCanopyClient,
  ChatThreadVisibleContext,
  useChatStore,
  useChatStoreApi,
  useRetainChatThread,
  useOnboardingTipsStore,
  useWorkspaceCapabilities,
} from '@canopy/app-state';
import {
  BackgroundTray,
  type BackgroundTrayAgent,
  remoteControlBackgroundProcessToTask,
  remoteControlBackgroundTrayAgents,
  remoteControlBackgroundTrayRuns,
  remoteControlBackgroundTrayWatchers,
  isFinishedTrayRun,
  ChatPanel,
  ChatTranscript,
  isFirstTurnHeldForSetup,
  AskUserQuestionInteractionProvider,
  DeliverableInteractionProvider,
  TurnWorkingStatusProvider,
  ChatMessageAttachmentInteractionProvider,
  TranscriptFileLinkInteractionProvider,
  type ChatMessageAttachmentInteraction,
  type TranscriptFileLinkInteraction,
  type FileLinkLineLocation,
  type DeliverableInteraction,
  type AskUserQuestionInteraction,
  type ChatComposerHostControls,
  type ChatPanelSendContext,
  type ChatTranscriptWorktreeSetup,
  type ChatTranscriptProps,
} from '@canopy/ui-app';
import { composerQuestionStates } from '@/components/chat/use-cloud-composer-question';
import { useWebCoreCloudChatThread } from '@/components/chat/web-core-cloud-chat-thread';
import {
  type ThinkingLevel,
  type ThinkingSetting,
} from '@canopy/protocol/thinking';
import type {
  RemoteControlFileRoot,
  RemoteControlChatUsageLimit,
  RemoteControlChatUsage,
  RemoteControlChatStreamingStatus,
  RemoteControlChatMessage,
  RemoteControlWatcherEntity,
  RemoteControlChatTurnGroup,
  RemoteControlChatMessageView,
  RemoteControlChatProviderAvailability,
  RemoteControlQueuedMessage,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatThinkingLevel,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import type {
  AgentSentReceivingContext,
  ModelCatalog,
} from '@canopy/ui-shared';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import { carriedComposerDrafts } from '@/lib/remote-control/composer-draft-cache';
import { RemoteControlUsageLimitBanner } from './remote-control-usage-limit-banner';
import { RemoteControlApprovalsUpgradeNotice } from './remote-control-approvals-upgrade-notice';
import {
  OnboardingTipSlot,
  type OnboardingTipContext,
} from '@canopy/ui-app/onboarding-tips';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import {
  ComposerDrawer,
  ComposerNoticeRank,
  ComposerNoticeScope,
  ComposerNoticeStack,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  Notice,
  OlderFormatChatNotice,
  TurnWorkHeader,
  resolveTurnStartingStatus,
} from '@canopy/ui-shared/components';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type { CodexSpeed } from '@canopy/protocol/automations';
import {
  ChatInput,
  type ChatInputQuestion,
  type WebComposerRecoveryValue,
  type WebComposerRecoveryInputs,
} from './chat/chat-input';
import { remoteControlScriptActionsTarget } from './chat/remote-control-script-typeahead';
import type { RemoteControlPluginsPickerProps } from '@canopy/ui-app';
import { useCloudFileMentionSearch } from './chat/use-cloud-file-mention-search';
import type { DirectoryPickerOption } from '@canopy/ui-app';
import { BrandLogo } from '@/components/canopy-logo';
import { WebTranscriptHostProviders } from './chat/web-agent-artifact-tile-host';
import { useCloudManagedDelegations } from './chat/use-cloud-managed-delegations';
import { useLiveDelegationCards } from './chat/use-live-delegation-cards';
import {
  managedDelegationIdsKey,
  withCurrentDelegations,
} from '@/lib/remote-control/cloud-delegation-overlay';
import { useBrandOptional } from '@/components/brand-provider';
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';
export { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';

interface WebComposerRecoveryRegistry {
  store: ComposerRecoveryStore<
    WebComposerRecoveryValue,
    WebComposerRecoveryInputs
  >;
  targets: Map<string, string>;
  draftRevisions: Map<string, number>;
}
const composerRecoveries = new WeakMap<
  CanopyClient,
  WebComposerRecoveryRegistry
>();
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { useDirectChatVisualHost } from '@/lib/canopy-client/direct-chat-visual-host';
import { RemoteControlModComposerBusy } from './panels/remote-control-mod-pane-panels';
import {
  cloudFileReferencesForMessage,
  remoteFileReferencesForMessage,
} from '@/lib/remote-control/remote-file-references';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { buildDeliverableLocator } from '@/lib/cloud-client/cloud-deliverables';
import { downloadCloudDeliverable } from '@/lib/cloud/download-deliverable';
import {
  cloudSandboxFileRootId,
  cloudChatAttachmentsFileRootId,
  cloudChatAttachmentRelativePath,
} from '@canopy/protocol/cloud-session';
import type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import { downloadCloudAttachment } from '@/lib/cloud-client/cloud-attachments';
import { useCloudAttachmentImageSrc } from './use-cloud-attachment-image-src';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import {
  takeGuestDraft,
  peekGuestDraft,
  writeGuestDraft,
} from '@/lib/guest-draft-store';
import { useOptionalRemoteControlToastStore } from './notifications/remote-control-toast-context';
import { settleTryItLaunch } from '@/lib/try-it/try-it-launch-store';
import { tryItStagedMessage } from '@canopy/protocol/try-it/staging';
import {
  appendDraftText,
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';

import { CloudTurnPaintObserver } from '@/components/chat/cloud-turn-paint-observer';
import type { McpSignInOnAdd } from './mcp-sign-in-on-add';
import { useSubagentChatActions } from '@canopy/ui-app/subagents';
import { usePipelineRunReceiptHost } from '@canopy/ui-app/agent-activity';
import { fileLinkTargetOrNull } from '@canopy/ui-app/file-link-status';
import { useDirectComposerClient } from './chat/direct-composer-client';
import { useDirectComposerSkippedMods } from './chat/use-direct-composer-skipped-mods';

const WORKTREE_CHAT_TIPS: readonly OnboardingTipId[] = ['worktree-chat'];

const appliedTranscriptEpochsByClient = new WeakMap<
  object,
  Map<string, number>
>();

/**
 * The pipeline runs the background drawer saw live and the ones the user
 * dismissed, by `${chatId}\0${dedupeKey}`.
 */
interface RunMemory {
  readonly seen: ReadonlySet<string>;
  readonly dismissed: ReadonlySet<string>;
}

const EMPTY_RUN_MEMORY: RunMemory = { seen: new Set(), dismissed: new Set() };

function isHarnessWarning(message: RemoteControlChatMessage): boolean {
  return (
    message.role === 'system' &&
    (message.messageId.includes(':harness-warning:') ||
      message.messageId.includes(':compaction:'))
  );
}

/** Working-indicator label while the harness compacts context (REG-2943). */
const COMPACTING_STATUS_LABEL = 'Compacting context…';

const WARNING_HISTORY_UNAVAILABLE_MESSAGE_SUFFIX =
  ':harness-warning:canopy:harness-warning-history-unavailable';

function isWarningHistoryUnavailable(
  message: RemoteControlChatMessage,
): boolean {
  return message.messageId.endsWith(WARNING_HISTORY_UNAVAILABLE_MESSAGE_SUFFIX);
}

function omitWarningHistoryUnavailable(
  messages: readonly RemoteControlChatMessage[],
  turnGroups: readonly RemoteControlChatTurnGroup[],
): {
  messages: readonly RemoteControlChatMessage[];
  turnGroups: readonly RemoteControlChatTurnGroup[];
} {
  const hiddenIds = new Set(
    messages
      .filter(isWarningHistoryUnavailable)
      .map((message) => message.messageId),
  );
  if (hiddenIds.size === 0) return { messages, turnGroups };

  return {
    messages: messages.filter((message) => !hiddenIds.has(message.messageId)),
    turnGroups: turnGroups.map((group) => ({
      ...group,
      intermediateMessageIds: group.intermediateMessageIds.filter(
        (messageId) => !hiddenIds.has(messageId),
      ),
      finalMessageIds: group.finalMessageIds.filter(
        (messageId) => !hiddenIds.has(messageId),
      ),
      ...(group.expandedMessageIds
        ? {
            expandedMessageIds: group.expandedMessageIds.filter(
              (messageId) => !hiddenIds.has(messageId),
            ),
          }
        : {}),
    })),
  };
}

/**
 * Harness notices (warnings, compactions) are not the agent's answer. Keep
 * them in the always-visible final suffix without letting them move the real
 * answer into the collapsed intermediate section: a trailing notice stays
 * after the answer, and a compaction that landed mid-turn is lifted out of
 * the collapsed tool activity so the banner is seen without expanding it.
 */
export function keepHarnessWarningsWithFinalAnswer(
  messages: readonly RemoteControlChatMessage[],
  turnGroups: readonly RemoteControlChatTurnGroup[],
): readonly RemoteControlChatTurnGroup[] {
  const messagesById = new Map(
    messages.map((message) => [message.messageId, message]),
  );
  const isNotice = (id: string): boolean => {
    const message = messagesById.get(id);
    return message !== undefined && isHarnessWarning(message);
  };
  const isCompactionNotice = (id: string): boolean =>
    isNotice(id) && id.includes(':compaction:');

  return turnGroups.map((group) => {
    const messageIds = [
      ...group.intermediateMessageIds,
      ...group.finalMessageIds,
    ];
    let finalAnswerIndex = -1;
    for (let index = messageIds.length - 1; index >= 0; index -= 1) {
      const message = messagesById.get(messageIds[index]);
      if (
        message &&
        !isHarnessWarning(message) &&
        message.text.trim().length > 0
      ) {
        finalAnswerIndex = index;
        break;
      }
    }
    if (finalAnswerIndex === -1) return group;
    const before = messageIds.slice(0, finalAnswerIndex);
    const trailingNotice = messageIds
      .slice(finalAnswerIndex + 1)
      .some(isNotice);
    const liftedCompactions = before.filter(isCompactionNotice);
    if (!trailingNotice && liftedCompactions.length === 0) return group;

    return {
      ...group,
      intermediateMessageIds: before.filter((id) => !isCompactionNotice(id)),
      finalMessageIds: [
        ...liftedCompactions,
        ...messageIds.slice(finalAnswerIndex),
      ],
    };
  });
}

/** Preserve canonical model levels, including Low, for the shared effort panel. */
export function toUiThinkingLevel(
  level: RemoteControlChatThinkingLevel | undefined,
): ThinkingLevel {
  if (level === undefined) return 'off';
  return level;
}

/**
 * Web adapter around the shared `@canopy/ui-app` {@link ChatPanel} (CAN-742).
 *
 * Responsibilities:
 *  - seed the shared `@canopy/app-state` chat store's transcript for the active
 *    `chatId` from the poller-driven session snapshot (mapped from the browser
 *    `RemoteControlChatMessageView` shape to the neutral wire `RemoteControlChatMessage`), then
 *  - let `client.subscribe('chat.message')` (owned by the store) drive live
 *    deltas. It never hand-hydrates live frames — the store's multiplexer
 *    subscription delivers those.
 *  - forward the host send/stop transport to the shared panel.
 *
 * Must be rendered under a `CanopyClientProvider` (the portal page mounts one
 * around `RemoteControlShell`), so `useChatStore` resolves the portal-scoped client.
 *
 * `@`-mention file references serialized by the unified {@link ChatInput}
 * composer flow through the shared panel's send context
 * (`ChatPanelSendContext.fileReferences`) into the host `portal.chat.send`
 * payload. Composer settings persist per-browser via
 * `chat.persistTabSettings` (session-scoped storage in the web adapter) and are
 * restored on chat open through `chat.getTabSettings`; sends carry the live
 * settings inline, so the desktop honors them without any settings relay.
 */
export interface RemoteControlSharedChatPanelProps {
  readonly planReview?: RemoteControlChatPlanReview | null;
  /** The question the agent waits on, asked in the composer. */
  readonly question?: ChatInputQuestion | null;
  readonly chatId: string;
  /**
   * False for teammate-granted chats whose settings remain owner-controlled.
   * CAN-3290 intentionally keeps one owner composer and projects recipient
   * policy through these gates. Revisit as capability composition when the
   * shared composer is restructured across hosts, not during this UI polish.
   */
  readonly ownerControlsEnabled?: boolean;
  /** False when the viewer retains read access but cannot prompt or interrupt. */
  readonly promptingEnabled?: boolean;
  /** A v1 chat, read-only on the web: a notice replaces the composer (CAN-7747). */
  readonly olderFormatChat?: boolean;
  /** Starts a new chat beside this one, from the older-format notice. */
  readonly onCreateChat?: () => void;
  /** The recipient grant was revoked; replace transcript and composer with one state. */
  readonly lostShareId?: string | null;
  /** Host action rendered beside the latest transcript turn. */
  readonly renderLatestTurnAction?: (context: {
    readonly disabled: boolean;
  }) => ReactNode;
  /** Optional host-specific notice placed directly above the composer. */
  readonly composerNotice?: ReactNode;
  /** A custom Bot's chat: fold its silent background turns (BOTS-09). */
  readonly foldSilentRuns?: boolean;
  readonly forkContext?: ChatTranscriptProps['forkContext'];
  /**
   * Set for a worktree chat: the names its onboarding tip mentions
   * (CAN-4904). The tip attaches to the composer's top edge.
   */
  readonly worktreeTipContext?: OnboardingTipContext;
  /**
   * Text to put back in an empty composer, once per `key`: a first message
   * the host sent for the user that did not go out.
   */
  readonly restoreDraft?: { readonly key: string; readonly text: string };
  /** Keeps the composer editable but sends nothing (see `ChatInput`). */
  readonly sendBlocked?: boolean;
  /**
   * Keeps the draft, in memory, for the next panel with the same key: a
   * worktree's first composer is a new pane once its first chat exists.
   */
  readonly draftCarryKey?: string;
  /**
   * Snapshot transcript for `chatId`, already mapped to the neutral wire shape.
   * Seeds the store once per `chatId`; subsequent live deltas arrive via the
   * store's own `chat.message` subscription.
   */
  readonly snapshotMessages: readonly RemoteControlChatMessage[];
  readonly watchedGitHubItems?: readonly RemoteControlWatcherEntity[];
  readonly onDeleteWatcher?: import('@canopy/ui-app').DeleteBackgroundTrayWatcher;
  readonly snapshotTurnGroups?: readonly RemoteControlChatTurnGroup[];
  readonly projectName?: string;
  /** False when the host could not load this chat's latest snapshot. */
  readonly snapshotMessagesAuthoritative?: boolean;
  /** Changes when this chat's authoritative transcript identity changes. */
  readonly transcriptEpoch?: number;
  /** Authoritative host lifecycle for the latest relayed turn. */
  readonly turnActive?: boolean;
  /** See `RemoteControlChatSummaryEntity.settingApplication`. */
  readonly settingApplication?: RemoteControlChatSettingApplication;
  /** See `RemoteControlChatSummaryEntity.turnSettings`. */
  readonly turnSettings?: RemoteControlChatTurnSettings;
  readonly queuedMessages?: readonly RemoteControlQueuedMessage[];
  readonly waitingDelegationIds?: readonly string[];
  /**
   * This chat's background tasks, for the shared background drawer above
   * the composer (turn-state phase 41e); its live subagents come from the
   * transcript. The Portal has no task or agent Stop, so the drawer offers
   * none.
   */
  readonly backgroundProcesses?: readonly import('@canopy/protocol/remote-control/shell').RemoteControlBackgroundProcessEntity[];
  /**
   * Background tasks the host already holds in the portable shape (cloud
   * chats: Core's task rows, CAN-4050), listed beside `backgroundProcesses`.
   */
  readonly backgroundTasks?: readonly import('@canopy/protocol/background-tasks').BackgroundTask[];
  /** What the host can do with `backgroundTasks`: the detail modal, Stop. */
  readonly backgroundTaskActions?: import('@canopy/ui-app').BackgroundTaskHostActions;
  /** The drawer's Stop all background work (cloud chats, CAN-5205). */
  readonly onStopAllBackgroundWork?: () => Promise<boolean>;
  /**
   * A drawer section above the background work: the cloud warning that the
   * work stops soon because the chat is idle (CAN-5280).
   */
  readonly backgroundWorkNotice?: ReactNode;
  /**
   * The chat's live and queued background delegations, from its summary:
   * the drawer counts those its transcript window does not reach.
   */
  readonly backgroundDelegations?: number;
  readonly inputDelivery?: readonly import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  readonly steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  /** Whether host queue mutations can address this chat's canonical id. */
  readonly queueTargetReady?: boolean;
  /** Provider hint for the shared composer's thinking-level cycle. */
  readonly providerType?: string;
  /** Receiving identity for agent-sent titles when the route cannot name it. */
  readonly receivingContext?: AgentSentReceivingContext;
  /** Optional thinking-only hint; `unknown` suppresses legacy fallback. */
  readonly thinkingProviderHint?: string;
  /**
   * Send the drafted text through the host portal transport. Omit (e.g. while
   * the relay is disconnected) to render the shared composer read-only — the
   * shared ChatPanel disables its send control when `onSend` is absent.
   *
   * Receives the drafted `text` plus the panel-minted {@link ChatPanelSendContext}
   * (CAN-1429). The portal host reads `context.optimisticLocalId` to roll a
   * pre-host rejection back and `context.fileReferences` to carry serialized
   * `@`-mention pills on the send payload; this component just forwards the
   * callback to {@link ChatPanel} unchanged.
   */
  readonly onSend?: (
    text: string,
    context: ChatPanelSendContext,
  ) => void | Promise<void>;
  /** Stop the in-flight turn through the host portal transport. */
  readonly onStop?: () => void;
  /** Remove a host-buffered queued entry before it has a canonical chat id. */
  readonly onCancelQueuedMessage?: (messageId: string) => boolean;
  /**
   * Whether the host is still fetching this chat's snapshot history. While true
   * and the transcript is still empty, the shared panel shows a loading
   * indicator instead of its generic "send a message" empty state (which would
   * misleadingly imply the chat has no history).
   */
  readonly historyLoading?: boolean;
  /**
   * Copy for the {@link historyLoading} placeholder. Defaults to the
   * history-fetch wording. A chat whose first send is still in flight uses
   * {@link firstSendInFlight} instead.
   */
  readonly historyLoadingLabel?: string;
  /**
   * The chat's first send is queued and has not produced a turn yet. Renders
   * the shared "starting your chat" status under the queued bubble, inside
   * the transcript column, instead of a full-area placeholder.
   */
  readonly firstSendInFlight?: boolean;
  /**
   * The chat's worktree setup phase and creation time: a first turn that
   * starts while its Git setup is pending reads as that setup, with a clock.
   */
  readonly worktreeSetup?: Omit<ChatTranscriptWorktreeSetup, 'projectName'>;
  /**
   * The host holds this chat's first message until setup finishes: the
   * composer shows Stop, which takes the message back.
   */
  readonly firstMessageHeld?: boolean;
  /**
   * Chat-level provider usage-limit banner state from the chat summary
   * (CAN-2601). When present, the shared composer renders the portal
   * usage-limit banner directly above the input — the same placement as the
   * desktop's composer banner. The raw limit frames are never part of the
   * transcript.
   */
  readonly usageLimit?: RemoteControlChatUsageLimit;
  readonly claudeConnectorAvailability?: ClaudeConnectorAvailability;
  /** Global one-time tool-approvals notice mirrored from desktop. */
  readonly approvalsUpgradeNoticeVisible?: boolean;
  readonly onDismissApprovalsUpgradeNotice?: () => void;
  /**
   * Connected session id + worktree scope, threaded into the unified
   * {@link ChatInput} composer so the `@`-mention and `/`-command typeaheads
   * (and the Commands popup) can query the portal editor service. Absent while
   * the relay is disconnected, which keeps the typeaheads dormant.
   */
  readonly sessionId?: string;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  /** Active chat's model display label for the composer's model chip. */
  readonly modelLabel?: string;
  /**
   * Active chat's current model id (projected `RemoteControlChatSummaryEntity.model`),
   * the connected desktop's projected model catalog, and its native-provider
   * availability — threaded into the {@link ChatInput} model picker (CAN-1218).
   * When {@link onSelectModel} is wired and the catalog is non-empty, the model
   * chip becomes a live picker.
   */
  readonly model?: string;
  readonly availableModels?: ModelCatalog;
  readonly modelLibraryScope?: 'app_advisor';
  readonly providerAvailability?: RemoteControlChatProviderAvailability;
  /**
   * Harness captured by the desktop for this started session (projected
   * `executionHarness`); filters resumable model choices in the picker.
   */
  readonly capturedHarness?: AgentExecutionHarness;
  readonly modelHarnessLocked?: boolean;
  /**
   * Running usage for the composer's context meter (REG-2943), projected on
   * the cloud chat summary. Absent on hosts that do not report it, which
   * hides the meter.
   */
  readonly usage?: RemoteControlChatUsage;
  /** Transient in-flight phase shown in the working indicator. */
  readonly streamingStatus?: RemoteControlChatStreamingStatus;
  /** Fire a persistent `portal.chat.set_model` setter for the chosen model id. */
  readonly onSelectModel?: (
    modelId: string,
    harness?: AgentExecutionHarness,
  ) => void | Promise<boolean>;
  readonly modelSelectionMode?: 'auto';
  readonly modelRoutingSupported?: boolean;
  readonly onSelectAuto?: () => void;
  /**
   * Full projected plugin selections + the persistent
   * `portal.chat.set_plugin_selections` setter (CAN-1219). When both are wired,
   * the Plugins chip becomes a live selector.
   */
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  /** Project-default part of `pluginSelections`; see `ChatInputProps`. */
  readonly inheritedPluginSelections?: RemoteControlChatTabPluginSelections;
  readonly deferredPluginPolicy?: RemoteControlPluginsPickerProps['deferredTools'];
  readonly onChangePluginSelections?: (
    selections: RemoteControlChatTabPluginSelections,
  ) => void | Promise<void>;
  /**
   * Sign-in on add for the MCP servers a picker save or a Getting started
   * row attaches (REG-3030); the leftovers show on the Activity rail.
   */
  readonly mcpSignIn?: McpSignInOnAdd;
  /** Selected capabilities the bundle could not carry; see `ChatInputProps`. */
  readonly pluginSelectionsUnavailable?: readonly CapabilityUnavailable[];
  /** Relay connection status, used for the composer's reconnecting hint. */
  readonly visibleStatus?: RemoteControlConnectionStatus;
  /**
   * Optimistic fast-mode toggle (no projected value yet — CAN-1217). Carried
   * inline on send via `modelConfig.fastMode`; the composer only renders the
   * chip when the provider supports it (Codex).
   */
  readonly fastMode?: boolean;
  readonly fastModeSupported?: boolean;
  readonly onFastModeChange?: (next: boolean) => void;
  /**
   * Exact effective Codex speed. `ultrafast` shows the desktop-managed state
   * on the fast chip instead of a Regular or Fast indicator.
   */
  readonly speed?: CodexSpeed;
  /**
   * Fire a persistent `portal.chat.set_plan_mode` setter when the plan chip is
   * toggled (CAN-1217), in addition to the shared store's optimistic toggle.
   * Receives the next plan-mode value.
   */
  readonly onPlanModeCommand?: (next: boolean) => Promise<boolean>;
  /** Whether this row's host can enable and submit plan mode. */
  readonly canUsePlanMode?: boolean;
  /**
   * Fire a persistent `portal.chat.set_thinking_level` setter when the thinking
   * chip is cycled (CAN-1217). Receives the next UI thinking level.
   */
  readonly onThinkingLevelCommand?: (next: ThinkingSetting) => void;
  /** Host-resolved visual level for an implicit default or pending setter. */
  readonly thinkingLevelOverride?: ThinkingLevel;
  /** Show the explicit Default/reset state for hosts that support it. */
  readonly allowThinkingDefault?: boolean;
  readonly thinkingDefaultSelected?: boolean;
  /** Multi-repo directory-picker inputs (worktree multi-repo workspaces only). */
  readonly multiRepo?: boolean;
  readonly childRepos?: DirectoryPickerOption[];
  readonly selectedRepoId?: string;
  readonly onSelectRepo?: (repoId: string | undefined) => void;
  /** Locks the directory picker once the active chat's session has started. */
  readonly directorySessionLocked?: boolean;
  /**
   * Interactive AskUserQuestion surface (projected states + answer/dismiss
   * callbacks). When provided, the shared transcript renders interactive
   * question cards / read-only answer bubbles instead of raw tool JSON. Absent
   * keeps the generic tool-call rendering.
   */
  readonly askUserInteraction?: AskUserQuestionInteraction | null;
  readonly onOpenCode?: (selection: RemoteControlCodeViewerSelection) => void;
}

/** Map the snapshot's per-chat view messages into seedable wire messages. */
export function snapshotChatMessages(
  views: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessage[] {
  return views.map(viewToRemoteControlChatMessage);
}

function fileReferencesMatch(
  left: readonly SerializedFileReference[],
  right: readonly SerializedFileReference[],
): boolean {
  return (
    left.length === right.length &&
    left.every((reference, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        reference.displayPath === other.displayPath &&
        reference.absolutePath === other.absolutePath &&
        reference.repoName === other.repoName &&
        reference.kind === other.kind &&
        reference.textStart === other.textStart
      );
    })
  );
}

export function RemoteControlSharedChatPanel({
  chatId,
  ownerControlsEnabled = true,
  promptingEnabled = true,
  olderFormatChat = false,
  onCreateChat,
  lostShareId,
  renderLatestTurnAction,
  composerNotice,
  foldSilentRuns,
  forkContext,
  worktreeTipContext,
  restoreDraft,
  sendBlocked = false,
  draftCarryKey,
  usageLimit,
  claudeConnectorAvailability,
  approvalsUpgradeNoticeVisible = false,
  onDismissApprovalsUpgradeNotice,
  snapshotMessages,
  watchedGitHubItems,
  onDeleteWatcher,
  snapshotTurnGroups,
  projectName,
  snapshotMessagesAuthoritative = true,
  transcriptEpoch = 0,
  turnActive,
  settingApplication,
  turnSettings,
  queuedMessages,
  waitingDelegationIds,
  backgroundProcesses,
  backgroundTasks: hostBackgroundTasks,
  backgroundTaskActions,
  onStopAllBackgroundWork,
  backgroundWorkNotice,
  backgroundDelegations = 0,
  inputDelivery,
  steeringCapabilities,
  queueTargetReady = true,
  providerType,
  receivingContext,
  thinkingProviderHint,
  onSend,
  onStop,
  onCancelQueuedMessage,
  historyLoading = false,
  historyLoadingLabel = 'Loading conversation…',
  firstSendInFlight = false,
  worktreeSetup,
  firstMessageHeld = false,
  sessionId,
  workspaceLocalId,
  worktreeLocalId,
  modelLabel,
  model,
  availableModels,
  modelLibraryScope,
  providerAvailability,
  capturedHarness,
  modelHarnessLocked,
  usage,
  streamingStatus,
  onSelectModel,
  modelSelectionMode,
  modelRoutingSupported,
  onSelectAuto,
  pluginSelections,
  inheritedPluginSelections,
  onChangePluginSelections,
  deferredPluginPolicy,
  mcpSignIn,
  pluginSelectionsUnavailable,
  visibleStatus = 'active',
  fastMode,
  fastModeSupported,
  onFastModeChange,
  speed,
  planReview,
  question,
  onPlanModeCommand,
  canUsePlanMode = true,
  onThinkingLevelCommand,
  thinkingLevelOverride,
  allowThinkingDefault = false,
  thinkingDefaultSelected = false,
  multiRepo,
  childRepos,
  selectedRepoId,
  onSelectRepo,
  directorySessionLocked,
  askUserInteraction,
  onOpenCode,
}: RemoteControlSharedChatPanelProps): JSX.Element {
  const planModeHintStore = usePlanModeHintStore();
  const gitHubStarPromptStore = useGitHubStarPromptStore();
  const capabilities = useWorkspaceCapabilities(workspaceLocalId ?? '');
  const queuedHeldOn = useQueuedHeldOn();
  const chatWatchers = useMemo(
    () =>
      capabilities.chatWatchers === true
        ? remoteControlBackgroundTrayWatchers(watchedGitHubItems, {
            projectId: workspaceLocalId ?? '',
            worktreeId: worktreeLocalId ?? '',
            chatId,
          })
        : [],
    [
      capabilities.chatWatchers,
      watchedGitHubItems,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
    ],
  );
  const client = useCanopyClient();
  // Chat visuals read from the paired computer (CAN-7432); a cloud chat
  // serves none.
  const visualsEnabled = capabilities.chatVisuals === true;
  const visualHost = useDirectChatVisualHost(
    client,
    visualsEnabled,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  );
  // The summary is authoritative: no ids means none are waiting. Keyed by
  // content so an equal array from a new snapshot does not rehydrate.
  const waitingDelegationIdsKey = (waitingDelegationIds ?? []).join('\n');
  const backgroundTasks = useMemo(
    () =>
      hostBackgroundTasks === undefined || hostBackgroundTasks.length === 0
        ? (backgroundProcesses ?? []).map(remoteControlBackgroundProcessToTask)
        : [
            ...hostBackgroundTasks,
            ...(backgroundProcesses ?? []).map(
              remoteControlBackgroundProcessToTask,
            ),
          ],
    [backgroundProcesses, hostBackgroundTasks],
  );
  // A cloud chat's delegates, live (CAN-6303): its cards keep the first
  // snapshot, so the tray, the cards and Stop read the current one. The
  // snapshot gets a turn's messages only when the turn ends, so the cards a
  // running turn has streamed are added after its own (CAN-6788): the tray
  // lists those delegates, with Stop all, while the parent works.
  const liveDelegationCards = useLiveDelegationCards(chatId);
  const delegationMessages = useMemo(
    () =>
      liveDelegationCards.length === 0
        ? snapshotMessages
        : [...snapshotMessages, ...liveDelegationCards],
    [snapshotMessages, liveDelegationCards],
  );
  const delegationIdsKey = managedDelegationIdsKey(delegationMessages);
  const cloudDelegations = useCloudManagedDelegations({
    chatId,
    enabled: capabilities.delegationStop === true,
    delegationIdsKey,
    changeKey: `${delegationIdsKey}\u0000${turnActive === true ? 'turn' : ''}`,
    parentActive: turnActive === true,
  });
  const currentMessages = useMemo(
    () =>
      withCurrentDelegations(delegationMessages, cloudDelegations.snapshots),
    [delegationMessages, cloudDelegations.snapshots],
  );
  const backgroundAgents = useMemo(
    () =>
      remoteControlBackgroundTrayAgents(currentMessages, backgroundTasks, {
        canStopDelegates: cloudDelegations.stop !== undefined,
      }),
    [currentMessages, backgroundTasks, cloudDelegations.stop],
  );
  const stopCloudDelegation = cloudDelegations.stop;
  const onStopTrayAgent = useMemo(
    () =>
      stopCloudDelegation === undefined
        ? undefined
        : (agent: BackgroundTrayAgent): Promise<boolean> =>
            agent.kind === 'delegate' && agent.target?.kind === 'managed'
              ? stopCloudDelegation(agent.target.id)
              : Promise.resolve(false),
    [stopCloudDelegation],
  );
  const unlistedDelegations = Math.max(
    0,
    backgroundDelegations -
      backgroundAgents.filter((agent) => agent.kind === 'delegate').length,
  );
  // A worktree chat's pipeline runs, from its run host. Live runs belong
  // to the drawer. Finished records remain in chat and are also available
  // from completed-work history until hidden. Memory lasts with the panel.
  const pipelineRunHost = usePipelineRunReceiptHost();
  const knownRuns = useMemo(
    () =>
      remoteControlBackgroundTrayRuns(
        snapshotMessages,
        pipelineRunHost,
        capabilities.watchedGitHubItems === true
          ? watchedGitHubItems
          : undefined,
        {
          projectId: workspaceLocalId ?? '',
          worktreeId: worktreeLocalId ?? '',
          chatId,
        },
      ),
    [
      pipelineRunHost,
      snapshotMessages,
      watchedGitHubItems,
      capabilities.watchedGitHubItems,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
    ],
  );
  const githubUrls = knownRuns.githubUrls;
  const openGitHubRun = useCallback(
    (runKey: string): void => {
      const url = githubUrls[runKey];
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    },
    [githubUrls],
  );
  const [runMemory, setRunMemory] = useState(EMPTY_RUN_MEMORY);
  const runMemoryKey = (runKey: string): string => `${chatId}\0${runKey}`;
  const liveKnownRunsKey = knownRuns.runs
    .filter((run) => !isFinishedTrayRun(run.status))
    .map((run) => `${chatId}\0${run.id}`)
    .join('\n');
  // Marks live runs seen while rendering, so a run that finishes between
  // renders is still held.
  const unseenLive =
    liveKnownRunsKey === ''
      ? []
      : liveKnownRunsKey.split('\n').filter((key) => !runMemory.seen.has(key));
  if (unseenLive.length > 0) {
    const seen = new Set(runMemory.seen);
    for (const key of unseenLive) seen.add(key);
    setRunMemory({ ...runMemory, seen });
  }
  const backgroundRuns = knownRuns.runs.filter(
    (run) =>
      run.kind === 'github-pr' ||
      !isFinishedTrayRun(run.status) ||
      (runMemory.seen.has(runMemoryKey(run.id)) &&
        !runMemory.dismissed.has(runMemoryKey(run.id))),
  );
  const dismissRun = useCallback(
    (runKey: string): void =>
      setRunMemory((memory) => ({
        ...memory,
        dismissed: new Set(memory.dismissed).add(`${chatId}\0${runKey}`),
      })),
    [chatId],
  );
  const liveRunKeysKey = backgroundRuns
    .filter((run) => !isFinishedTrayRun(run.status))
    .map((run) => run.id)
    .join('\n');
  const liveRunKeys = useMemo(
    (): ReadonlySet<string> | undefined =>
      liveRunKeysKey ? new Set(liveRunKeysKey.split('\n')) : undefined,
    [liveRunKeysKey],
  );
  // Stop sits under the run cards' Cancel gate; the Portal has no Respond
  // or Resume yet.
  const onCancelRun = pipelineRunHost?.actions.onCancel;
  const runExecutionIds = knownRuns.executionIds;
  const stopRun = useMemo(
    () =>
      onCancelRun === undefined
        ? undefined
        : (runKey: string): void => {
            const executionId = runExecutionIds[runKey];
            if (executionId !== undefined) onCancelRun(executionId);
          },
    [onCancelRun, runExecutionIds],
  );
  // The chat pane's provider (`RemoteControlSubagentChatActionsProvider`) opens a
  // subagent's chat panel, as the transcript's agent cards do.
  const { onOpenSubagentChat } = useSubagentChatActions();
  const stableWaitingDelegationIds = useMemo(
    (): readonly string[] =>
      waitingDelegationIdsKey ? waitingDelegationIdsKey.split('\n') : [],
    [waitingDelegationIdsKey],
  );
  const brand = useBrandOptional();
  // A directly controlled computer (CAN-5985) has no Portal session: its
  // composer stores attachments on the computer through its own client.
  const directClient = useDirectComposerClient();
  const directAttachments =
    directClient !== null &&
    workspaceLocalId !== undefined &&
    !isCloudLocalId(workspaceLocalId) &&
    capabilities.chatAttachments === true;
  const cloudAttachmentChatId =
    workspaceLocalId !== undefined &&
    isCloudLocalId(workspaceLocalId) &&
    isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const attachmentAssetContext = useMemo(
    () => ({
      client,
      chatId,
      workspaceLocalId,
      worktreeLocalId,
      cloudAttachmentChatId,
    }),
    [client, chatId, workspaceLocalId, worktreeLocalId, cloudAttachmentChatId],
  );
  const fileLinkGeneration = useRef(0);
  const attachmentsEnabled =
    ownerControlsEnabled &&
    capabilities.chatAttachments === true &&
    queueTargetReady &&
    (cloudAttachmentChatId !== undefined || directAttachments);
  const downloadDeliverable = useCallback<DeliverableInteraction['onDownload']>(
    (deliverable): void => {
      if (cloudAttachmentChatId === undefined) return;
      downloadCloudDeliverable({
        chatId: cloudAttachmentChatId,
        deliverableId: deliverable.deliverableId,
      });
    },
    [cloudAttachmentChatId],
  );
  const openDeliverable = useCallback<DeliverableInteraction['onOpen']>(
    (deliverable): void => {
      if (
        cloudAttachmentChatId === undefined ||
        workspaceLocalId === undefined ||
        worktreeLocalId === undefined ||
        onOpenCode === undefined
      ) {
        return;
      }
      const relativePath = buildDeliverableLocator({
        chatId: cloudAttachmentChatId,
        deliverableId: deliverable.deliverableId,
        filename: deliverable.filename,
      });
      onOpenCode({
        kind: 'file',
        title: deliverable.filename,
        request: {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          fileRootLocalId: cloudSandboxFileRootId(
            worktreeLocalId,
            cloudAttachmentChatId,
          ),
          relativePath,
        },
      });
    },
    [cloudAttachmentChatId, onOpenCode, workspaceLocalId, worktreeLocalId],
  );
  const deliverableInteraction = useMemo<DeliverableInteraction | null>(
    () =>
      capabilities.chatDeliverables === true &&
      cloudAttachmentChatId !== undefined &&
      workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      onOpenCode !== undefined
        ? { onDownload: downloadDeliverable, onOpen: openDeliverable }
        : null,
    [
      capabilities.chatDeliverables,
      cloudAttachmentChatId,
      downloadDeliverable,
      onOpenCode,
      openDeliverable,
      workspaceLocalId,
      worktreeLocalId,
    ],
  );
  const openAttachment = useCallback<
    NonNullable<ChatMessageAttachmentInteraction['onOpen']>
  >(
    (attachment): void => {
      if (
        cloudAttachmentChatId === undefined ||
        workspaceLocalId === undefined ||
        worktreeLocalId === undefined ||
        onOpenCode === undefined
      ) {
        return;
      }
      onOpenCode({
        kind: 'file',
        title: attachment.filename,
        mediaType: attachment.mediaType,
        request: {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          fileRootLocalId: cloudChatAttachmentsFileRootId(
            worktreeLocalId,
            cloudAttachmentChatId,
          ),
          relativePath: cloudChatAttachmentRelativePath(
            attachment.attachmentId,
            attachment.filename,
          ),
        },
      });
    },
    [cloudAttachmentChatId, onOpenCode, workspaceLocalId, worktreeLocalId],
  );
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const downloadAttachment = useCallback<
    ChatMessageAttachmentInteraction['onDownload']
  >(
    async (attachment): Promise<void> => {
      if (cloudAttachmentChatId === undefined) {
        throw new Error('Attachment chat is unavailable');
      }
      await downloadCloudAttachment({
        chatId: cloudAttachmentChatId,
        attachmentId: attachment.attachmentId,
        filename: attachment.filename,
        webCore,
      });
    },
    [cloudAttachmentChatId, webCore],
  );
  const attachmentImageSrc = useCloudAttachmentImageSrc(
    cloudAttachmentChatId,
    webCore,
  );
  const attachmentInteraction =
    useMemo<ChatMessageAttachmentInteraction | null>(
      () =>
        capabilities.chatAttachments === true &&
        cloudAttachmentChatId !== undefined
          ? {
              downloadContext: attachmentAssetContext,
              ...(workspaceLocalId !== undefined &&
              worktreeLocalId !== undefined &&
              onOpenCode !== undefined
                ? { onOpen: openAttachment }
                : {}),
              onDownload: downloadAttachment,
              imageSrc: attachmentImageSrc,
            }
          : null,
      [
        attachmentImageSrc,
        capabilities.chatAttachments,
        attachmentAssetContext,
        cloudAttachmentChatId,
        downloadAttachment,
        onOpenCode,
        openAttachment,
        workspaceLocalId,
        worktreeLocalId,
      ],
    );

  // Agent links to files in the working directory open the file viewer
  // (CAN-3172). Cloud resolves against the sandbox; paired Remote Control
  // asks the desktop to resolve against its canonical workspace roots.
  //
  // A resolve can be slow (cloud sandboxes take seconds), so the result is
  // dropped when a newer link opens or the link's target changed in flight:
  // a different chat, worktree, or client, or the panel unmounted. `onOpenCode`
  // is deliberately not part of that identity. Hosts rebuild it on every
  // render, and a re-render must not turn a slow link "unavailable"; the
  // latest callback is read from a ref when the resolve lands instead.
  const currentFileLinkContext = useRef<object | null>(null);
  const latestOnOpenCode = useRef(onOpenCode);
  useLayoutEffect(() => {
    latestOnOpenCode.current = onOpenCode;
  }, [onOpenCode]);
  useLayoutEffect(() => {
    const context = {
      chatId,
      client,
      cloudAttachmentChatId,
      workspaceLocalId,
      worktreeLocalId,
    };
    currentFileLinkContext.current = context;
    return () => {
      if (currentFileLinkContext.current === context) {
        currentFileLinkContext.current = null;
      }
    };
  }, [
    chatId,
    client,
    cloudAttachmentChatId,
    workspaceLocalId,
    worktreeLocalId,
  ]);
  const canOpenCode = onOpenCode !== undefined;
  const turnFiles = useMemo(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      capabilities.fileSystemAccess === 'none'
    )
      return undefined;
    let rootsPromise: Promise<RemoteControlFileRoot[]> | undefined;
    return {
      collect: collectRemoteControlTurnFiles,
      filesByTurn: Object.fromEntries(
        (snapshotTurnGroups ?? []).map((group) => [
          group.userMessageId,
          group.files ?? [],
        ]),
      ),
      resolve: async (file: TurnFileRecord) => {
        if (
          file.target &&
          (file.target.projectId !== workspaceLocalId ||
            file.target.worktreeId !== worktreeLocalId)
        )
          return null;
        const resolution =
          file.state === 'ready' && !file.removed
            ? await fileLinkTargetOrNull(
                client.query('file.resolveLink', {
                  projectId: workspaceLocalId,
                  worktreeId: worktreeLocalId,
                  href: turnFileHref(file.path),
                  ...(cloudAttachmentChatId !== undefined
                    ? { chatId: cloudAttachmentChatId }
                    : {}),
                }),
              )
            : null;
        const roots = await (rootsPromise ??= client
          .query('file.roots', {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
          })
          .catch((error: unknown) => {
            rootsPromise = undefined;
            throw error;
          }));
        const lexical = locateTurnFilePath(
          file.path,
          roots.map((root) => ({
            id: root.fileRootLocalId,
            absolutePath: root.absolutePath,
          })),
        );
        const root = roots.find(
          (entry) => entry.fileRootLocalId === resolution?.fileRootLocalId,
        );
        const insensitive = /^(?:[a-z]:\/|\/\/)/i.test(
          root?.absolutePath ?? '',
        );
        const identity =
          lexical?.identity ??
          (resolution
            ? `${resolution.fileRootLocalId}:${insensitive ? resolution.relativePath.toLowerCase() : resolution.relativePath}`
            : undefined);
        return identity
          ? {
              identity,
              exists: resolution !== null,
              projectName: projectName ?? worktreeTipContext?.projectName,
            }
          : null;
      },
    };
  }, [
    workspaceLocalId,
    worktreeLocalId,
    capabilities.fileSystemAccess,
    snapshotTurnGroups,
    client,
    cloudAttachmentChatId,
    projectName,
    worktreeTipContext?.projectName,
  ]);
  const fileLinkInteraction = useMemo<TranscriptFileLinkInteraction>(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      capabilities.fileSystemAccess === 'none' ||
      !canOpenCode
    ) {
      return {};
    }
    return {
      turnFiles,
      ...(!isCloudLocalId(workspaceLocalId) && !cloudAttachmentChatId
        ? {
            previewScope: {
              projectId: workspaceLocalId,
              worktreeId: worktreeLocalId,
              chatId,
            },
          }
        : {}),
      openFileLink: async (
        href: string,
        location?: FileLinkLineLocation,
      ): Promise<boolean> => {
        const generation = ++fileLinkGeneration.current;
        const requestContext = currentFileLinkContext.current;
        const resolution = await client.query('file.resolveLink', {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          href,
          ...(cloudAttachmentChatId !== undefined
            ? { chatId: cloudAttachmentChatId }
            : {}),
        });
        const openCode = latestOnOpenCode.current;
        if (
          generation !== fileLinkGeneration.current ||
          requestContext === null ||
          currentFileLinkContext.current !== requestContext
        ) {
          // Rejection restores the shared anchor to idle so it can be retried.
          throw new DOMException('File link opening canceled', 'AbortError');
        }
        if (resolution === null || openCode === undefined) return false;
        openCode({
          kind: 'file',
          ...(location === undefined ? {} : { reveal: location }),
          title:
            resolution.relativePath.split('/').pop() ?? resolution.relativePath,
          request: {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
            fileRootLocalId: resolution.fileRootLocalId,
            relativePath: resolution.relativePath,
          },
        });
        return true;
      },
    };
  }, [
    canOpenCode,
    turnFiles,
    capabilities.fileSystemAccess,
    client,
    cloudAttachmentChatId,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  ]);

  const recoveryTargetKey = JSON.stringify([
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  ]);
  // The unified composer is a controlled input; the panel owns its draft text
  // so a send can clear it (which also resets the Slate editor).
  const [composerDraft, setComposerDraft] = useState<{
    text: string;
    fileReferences: SerializedFileReference[];
    revision: number;
  }>(() => ({
    text: '',
    fileReferences: [],
    ...(draftCarryKey === undefined
      ? {}
      : carriedComposerDrafts.get(draftCarryKey)),
    // Recovery can outlive this panel. Keep the accepted-clear revision in
    // the same client/target lifetime instead of resetting it on remount.
    revision:
      composerRecoveries.get(client)?.draftRevisions.get(recoveryTargetKey) ??
      0,
  }));
  const currentChatIdRef = useRef(chatId);
  const recoveryRegistry = useMemo(() => {
    const existing = composerRecoveries.get(client);
    if (existing) return existing;
    const store = createComposerRecoveryStore<
      WebComposerRecoveryValue,
      WebComposerRecoveryInputs
    >();
    const registry = {
      store,
      targets: new Map<string, string>(),
      draftRevisions: new Map<string, number>(),
    };
    composerRecoveries.set(client, registry);
    return registry;
  }, [client]);
  const recoveryStore = recoveryRegistry.store;
  useLayoutEffect(() => {
    recoveryRegistry.draftRevisions.set(
      recoveryTargetKey,
      composerDraft.revision,
    );
  }, [composerDraft.revision, recoveryRegistry, recoveryTargetKey]);
  const chatStoreApi = useChatStoreApi();
  useEffect(() => {
    recoveryRegistry.targets.set(chatId, recoveryTargetKey);
    return chatStoreApi.subscribe((state, previous) => {
      for (const [id, key] of recoveryRegistry.targets) {
        if (previous.threads[id] && !state.threads[id]) {
          recoveryRegistry.store.forget(key);
          recoveryRegistry.draftRevisions.delete(key);
          recoveryRegistry.targets.delete(id);
        }
      }
    });
  }, [chatId, chatStoreApi, recoveryRegistry, recoveryTargetKey]);
  const pendingRecovery = useSyncExternalStore(
    recoveryStore.subscribe,
    useCallback(
      () => recoveryStore.get(recoveryTargetKey),
      [recoveryStore, recoveryTargetKey],
    ),
    () => undefined,
  );
  const recoveryMessages = useChatStore((state) =>
    pendingRecovery ? state.threads[chatId]?.messages : undefined,
  );
  // Cloud sends refused before any turn: their drafts may come back (CAN-6401).
  const sendRefusedUserMessageIds = useSyncExternalStore(
    conversationV2SendRefusals.subscribe,
    useCallback(
      () => conversationV2SendRefusals.refusedUserMessageIds(chatId),
      [chatId],
    ),
    () => conversationV2SendRefusals.refusedUserMessageIds(chatId),
  );
  const recoveryTranscript = useMemo(
    () =>
      withRefusedSends(
        recoveryMessages
          ? composerRecoveryRemoteControlTranscript(recoveryMessages)
          : null,
        sendRefusedUserMessageIds,
      ),
    [recoveryMessages, sendRefusedUserMessageIds],
  );
  const refusedUserMessageIds = useMemo(
    () => [
      ...(recoveryMessages?.flatMap((message) => {
        const id = composerRefusedUserMessageId(message);
        return id ? [id] : [];
      }) ?? []),
      ...sendRefusedUserMessageIds,
    ],
    [recoveryMessages, sendRefusedUserMessageIds],
  );
  const succeededUserMessageIds = useMemo(
    () =>
      recoveryMessages?.flatMap((message) => {
        if (
          message.status !== 'complete' ||
          !message.messageId.endsWith(':turn-timer')
        )
          return [];
        const completed = message.parts?.some(
          (part) =>
            part.kind === 'turn_timer' &&
            typeof part.data === 'object' &&
            part.data !== null &&
            'completedAt' in part.data &&
            typeof part.data.completedAt === 'number' &&
            (!('endReason' in part.data) || part.data.endReason === undefined),
        );
        return completed
          ? [message.messageId.slice(0, -':turn-timer'.length)]
          : [];
      }) ?? [],
    [recoveryMessages],
  );
  useLayoutEffect(() => {
    currentChatIdRef.current = chatId;
  }, [chatId]);
  const setComposerText = useCallback((value: string): void => {
    setComposerDraft((current) =>
      current.text === value
        ? current
        : { ...current, text: value, revision: current.revision + 1 },
    );
  }, []);
  const setComposerFileReferences = useCallback(
    (fileReferences: SerializedFileReference[]): void => {
      setComposerDraft((current) =>
        fileReferencesMatch(current.fileReferences, fileReferences)
          ? current
          : {
              ...current,
              fileReferences,
              revision: current.revision + 1,
            },
      );
    },
    [],
  );
  // Clear the draft when the active chat changes so composer text never leaks
  // across chats. Uses the derived-state-from-previous-render pattern (adjust
  // state during render, not in an effect) so it stays clear of the
  // setState-in-effect rule and applies before the composer paints.
  // A composer that carries its draft (`draftCarryKey`) takes it back instead.
  const [draftChatId, setDraftChatId] = useState(chatId);
  if (chatId !== draftChatId) {
    setDraftChatId(chatId);
    setComposerDraft((current) => ({
      text: '',
      fileReferences: [],
      ...(draftCarryKey === undefined
        ? {}
        : carriedComposerDrafts.get(draftCarryKey)),
      revision: current.revision + 1,
    }));
  }
  useEffect(() => {
    if (draftCarryKey === undefined) return;
    if (
      composerDraft.text.trim() === '' &&
      composerDraft.fileReferences.length === 0
    ) {
      carriedComposerDrafts.delete(draftCarryKey);
    } else {
      carriedComposerDrafts.set(draftCarryKey, {
        text: composerDraft.text,
        fileReferences: composerDraft.fileReferences,
      });
    }
  }, [composerDraft, draftCarryKey]);
  // Restore a draft the guest stashed on their way to sign in (see
  // `guest-draft-store`), but only into the chat it came from. A one-shot mount
  // effect rather than a lazy initializer: `/chat` is server-rendered, so
  // seeding rendered composer content from `localStorage` during the first
  // client render would be a hydration mismatch. Bumping `revision` is what
  // re-seeds the Slate editor with the text and mention pills.
  const stagedChatRef = useRef<string | null>(null);
  const stagedFocusFrameRef = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (stagedFocusFrameRef.current !== undefined)
        cancelAnimationFrame(stagedFocusFrameRef.current);
    },
    [chatId],
  );
  const tryItToast = useOptionalRemoteControlToastStore();
  // The chat's Claude Mod surface, pushed by the directly controlled computer
  // (CAN-7436). Worktree chats only: the desktop's session bridge addresses a chat by worktree.
  const modChat = useMemo(
    () =>
      workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      !chatId.startsWith('cloud:')
        ? { projectId: workspaceLocalId, worktreeId: worktreeLocalId, chatId }
        : null,
    [workspaceLocalId, worktreeLocalId, chatId],
  );
  const { logs: modLogs } = useClaudeModSurface(modChat);
  const modBandKinds = useClaudeModBandKinds(modChat);
  // Attachments live only in the composer; the Mod focus rule counts them.
  const [composerAttachmentsPending, setComposerAttachmentsPending] =
    useState(false);
  // A Mod's toast shows as the web's own, under the Mod's name; its text
  // can hold conversation content, as on desktop.
  useClaudeModSurfaceToasts(modChat, (toast) =>
    tryItToast?.add({
      type: 'info',
      message: `${toast.plugin}: ${toast.text}`,
      blockMessageFromReplay: true,
    }),
  );
  useEffect(() => {
    // Scoped to this chat: the store leaves a draft addressed elsewhere in
    // place, so a sibling composer mounting first cannot consume it.
    const draft = takeGuestDraft(CHAT_SHELL_SESSION_ID, {
      kind: 'chat',
      chatId,
    });
    if (!draft) return;
    if (draft.tryItLaunch?.intent === 'stage-draft') {
      stagedChatRef.current = chatId;
    }
    // Reading `localStorage` is exactly the external-system synchronization
    // effects are for, and the read is one-shot (it clears the entry), so this
    // cannot cascade.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setComposerDraft((current) => {
      const appended =
        draft.tryItLaunch?.intent === 'stage-draft' &&
        (current.text.trim().length > 0 || current.fileReferences.length > 0) &&
        (current.text !== draft.text ||
          JSON.stringify(current.fileReferences) !==
            JSON.stringify(draft.fileReferences))
          ? draft.tryItLaunch.editorAccepted
            ? current
            : serializeEditorValue(
                appendDraftText(
                  buildEditorValueFromMessage(
                    current.text,
                    current.fileReferences,
                  ),
                  draft.text,
                ),
              )
          : draft;
      return {
        text: appended.text,
        fileReferences: [...appended.fileReferences],
        revision: current.revision + 1,
      };
    });
    // Mount-only by design: the read clears the entry, so re-running on a
    // `chatId` change would find nothing anyway — and the render-time reset
    // above is what clears the composer across chats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (stagedChatRef.current !== chatId || composerDraft.revision === 0)
      return;
    const saved = peekGuestDraft(CHAT_SHELL_SESSION_ID);
    if (saved?.target.kind === 'chat' && saved.target.chatId === chatId) {
      writeGuestDraft(CHAT_SHELL_SESSION_ID, {
        ...saved,
        text: composerDraft.text,
        fileReferences: composerDraft.fileReferences,
      });
    }
  }, [chatId, composerDraft]);

  const acceptStagedDraft = useCallback(
    (
      snapshot: { text: string; fileReferences: SerializedFileReference[] },
      focus: () => void,
    ): void => {
      if (
        stagedChatRef.current !== chatId ||
        composerDraft.revision === 0 ||
        snapshot.text !== composerDraft.text
      )
        return;
      const saved = peekGuestDraft(CHAT_SHELL_SESSION_ID);
      const launch = saved?.tryItLaunch;
      if (
        !saved ||
        saved.target.kind !== 'chat' ||
        saved.target.chatId !== chatId ||
        !launch ||
        launch.editorAccepted
      )
        return;
      if (
        !writeGuestDraft(CHAT_SHELL_SESSION_ID, {
          ...saved,
          text: snapshot.text,
          fileReferences: snapshot.fileReferences,
          tryItLaunch: { ...launch, editorAccepted: true },
        })
      )
        return;
      // Let route focus restoration finish before focusing the accepted draft.
      stagedFocusFrameRef.current = requestAnimationFrame(() => {
        stagedFocusFrameRef.current = undefined;
        focus();
      });
      settleTryItLaunch(launch, 'completed');
      if (launch.capabilityName)
        tryItToast?.add({
          type: 'success',
          message: tryItStagedMessage(launch.capabilityName),
        });
    },
    [chatId, composerDraft, tryItToast],
  );

  // Like a failed send's own restore: only into a composer the user has not
  // typed in since, and with a revision bump that re-seeds the editor.
  const restoredDraftKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!restoreDraft || restoredDraftKeyRef.current === restoreDraft.key)
      return;
    restoredDraftKeyRef.current = restoreDraft.key;
    setComposerDraft((current) =>
      current.text.trim() !== ''
        ? current
        : {
            text: restoreDraft.text,
            fileReferences: [],
            revision: current.revision + 1,
          },
    );
  }, [restoreDraft]);

  const snapshotHasWarningHistoryFallback = snapshotMessages.some(
    isWarningHistoryUnavailable,
  );
  // The portal-scoped client changes on a re-pair (new session id), yielding a
  // fresh provider-scoped store that this component seeds from current history.
  const searchCloudFileMentions = useCloudFileMentionSearch({
    client,
    enabled: workspaceLocalId !== undefined && isCloudLocalId(workspaceLocalId),
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  });
  // A failed reload projects an empty snapshot, which is not evidence that the
  // prior fallback became stale. Retain each chat's last authoritative
  // visibility across navigation until that chat produces a successful snapshot.
  const [warningFallbackState, setWarningFallbackState] = useState<{
    client: typeof client;
    visibilityByChat: Record<string, boolean>;
  }>(() => ({
    client,
    visibilityByChat: {
      [chatId]:
        !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback,
    },
  }));
  let warningFallbackVisible =
    warningFallbackState.visibilityByChat[chatId] ?? true;
  if (warningFallbackState.client !== client) {
    warningFallbackVisible =
      !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: { [chatId]: warningFallbackVisible },
    });
  } else if (warningFallbackState.visibilityByChat[chatId] === undefined) {
    warningFallbackVisible =
      !snapshotMessagesAuthoritative || snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: {
        ...warningFallbackState.visibilityByChat,
        [chatId]: warningFallbackVisible,
      },
    });
  } else if (
    snapshotMessagesAuthoritative &&
    warningFallbackVisible !== snapshotHasWarningHistoryFallback
  ) {
    warningFallbackVisible = snapshotHasWarningHistoryFallback;
    setWarningFallbackState({
      client,
      visibilityByChat: {
        ...warningFallbackState.visibilityByChat,
        [chatId]: warningFallbackVisible,
      },
    });
  }
  // Zustand store actions are closure-based (they capture `set`/`get`, never
  // `this`), so selecting `hydrate` by reference and calling it is safe.
  // Keep the host's snapshot hydrate protected even when the nested shared
  // panel is not mounted yet (for example while its transcript chunk loads).
  useRetainChatThread(chatId);
  const hydrate = useChatStore((state) => state.hydrate);
  const getResidencyGeneration = useChatStore(
    (state) => state.getResidencyGeneration,
  );
  const setPlanMode = useChatStore((state) => state.setPlanMode);
  const pendingPlanMutations = useRef(new Map<string, symbol>());
  const hasHarnessWarning = useChatStore(
    (state) => state.threads[chatId]?.messages.some(isHarnessWarning) === true,
  );
  // A pane kept mounted behind another tab releases its thread, so showing it
  // again re-runs both hydrates below.
  const paneVisible = useContext(ChatThreadVisibleContext);
  // With the web core flag on, the web core writes this cloud chat's
  // transcript and live reply (CAN-6092); the host keeps its status and queue.
  const cloudThread = useWebCoreCloudChatThread(chatId, paneVisible);
  // The host's last turnActive for this chat: its turn ending settles a reply
  // the thread already finished, since the thread leaves status to the host.
  const hostTurnActive = useRef<{ chatId: string; active: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (cloudThread === null || !paneVisible) return;
    cloudThread.setLive(true);
    return (): void => cloudThread.setLive(false);
  }, [cloudThread, paneVisible]);

  const historyPage = useRef<{
    chatId: string;
    transcriptEpoch: number;
    cursor: string | null;
    loading: boolean;
  }>({ chatId, transcriptEpoch, cursor: '50', loading: false });
  useEffect(() => {
    historyPage.current = {
      chatId,
      transcriptEpoch,
      cursor: '50',
      loading: false,
    };
  }, [chatId, transcriptEpoch]);

  // An evicted cloud thread reopens from the page snapshot, which lacks rows
  // that streamed while no view showed it, so also fetch the newest history.
  // Declared before the snapshot hydrate, which clears `historyIncomplete`.
  const recoveryRead = useRef<{ chatId: string; token: number } | null>(null);
  useEffect(() => {
    if (!paneVisible || !chatId?.startsWith('cloud:') || cloudThread !== null)
      return;
    if (chatStoreApi.getState().threads[chatId]?.historyIncomplete === true) {
      markCloudHistoryRecoveryNeeded(chatStoreApi, chatId);
    }
    // One read at a time: the cloud client is rebuilt as shell state changes.
    const token = beginCloudHistoryRecovery(chatStoreApi, chatId);
    if (token === undefined) return;
    recoveryRead.current = { chatId, token };
    const residencyGeneration = getResidencyGeneration(chatId);
    const requested = { chatId, generation: transcriptEpoch };
    client
      .query('chat.history', { chatId, scope: 'worktree', before: null })
      .then(
        (chunk) => {
          if (!isCloudHistoryRecoveryCurrent(chatStoreApi, chatId, token))
            return;
          const page = historyPage.current;
          const landed = isTranscriptPageForCurrentWindow(requested, {
            chatId: page.chatId,
            generation: page.transcriptEpoch,
          });
          settleCloudHistoryRecovery(chatStoreApi, chatId, token, landed);
          if (!landed) return;
          hydrate(chatId, chunk.messages, { residencyGeneration });
          // Older pages continue from the newest page just read.
          page.cursor = chunk.nextCursor;
        },
        (): void => {
          settleCloudHistoryRecovery(chatStoreApi, chatId, token, false);
        },
      );
  }, [
    chatStoreApi,
    client,
    chatId,
    cloudThread,
    getResidencyGeneration,
    hydrate,
    paneVisible,
    transcriptEpoch,
  ]);
  // A read that outlives its pane must not settle against that pane's
  // frozen window; leave the recovery needed for the next pane instead.
  useEffect(
    () => (): void => {
      const read = recoveryRead.current;
      if (read?.chatId !== chatId) return;
      recoveryRead.current = null;
      settleCloudHistoryRecovery(chatStoreApi, read.chatId, read.token, false);
    },
    [chatStoreApi, chatId],
  );

  // Re-apply each authoritative snapshot growth. `hydrate` is merge-capable:
  // a later full-history response fills older rows while retaining live and
  // optimistic frames that arrived after the cached tail.
  useEffect(() => {
    if (!chatId) return;
    let appliedEpochs = appliedTranscriptEpochsByClient.get(client);
    if (appliedEpochs === undefined) {
      appliedEpochs = new Map();
      appliedTranscriptEpochsByClient.set(client, appliedEpochs);
    }
    // The host can replace a transcript (bumping its epoch) while no panel
    // shows the chat, after cached rows already reached the store. Treat an
    // unseen chat as epoch 0, the initial merge, so a later epoch replaces
    // those rows on first open instead of merging with them.
    const previousEpoch = appliedEpochs.get(chatId) ?? 0;
    const replaceMessages = previousEpoch !== transcriptEpoch;
    appliedEpochs.set(chatId, transcriptEpoch);
    const turnEnded =
      cloudThread !== null &&
      turnActive === false &&
      hostTurnActive.current?.chatId === chatId &&
      hostTurnActive.current.active;
    if (turnActive !== undefined)
      hostTurnActive.current = { chatId, active: turnActive };
    // While the web core serves this chat, the store keeps only the runtime
    // state below: the thread's claim fences REST messages (CAN-6092).
    hydrate(chatId, snapshotMessages, {
      replaceMessages,
      ...(turnEnded ? { status: 'idle' as const } : {}),
      turnActive,
      queuedMessages,
      waitingDelegationIds: stableWaitingDelegationIds,
      inputDelivery,
      steeringCapabilities,
      ...(queueTargetReady && workspaceLocalId && worktreeLocalId
        ? {
            route: {
              scope: 'worktree',
              workspaceLocalId,
              worktreeLocalId,
            },
          }
        : {}),
    });
  }, [
    client,
    chatId,
    cloudThread,
    snapshotMessages,
    transcriptEpoch,
    turnActive,
    queuedMessages,
    stableWaitingDelegationIds,
    inputDelivery,
    steeringCapabilities,
    queueTargetReady,
    workspaceLocalId,
    worktreeLocalId,
    hydrate,
    paneVisible,
  ]);

  const loadOlder = async (): Promise<void> => {
    if (!chatId?.startsWith('cloud:')) return;
    if (cloudThread !== null) return cloudThread.loadOlder();
    const page = historyPage.current;
    if (page.loading || page.cursor === null) return;
    const requestedIdentity = {
      chatId: page.chatId,
      generation: transcriptEpoch,
    };
    const residencyGeneration = getResidencyGeneration(chatId);
    page.loading = true;
    try {
      const chunk = await client.query('chat.history', {
        chatId,
        scope: 'worktree',
        before: page.cursor,
      });
      const currentIdentity =
        historyPage.current === page
          ? { chatId: page.chatId, generation: page.transcriptEpoch }
          : undefined;
      if (!isTranscriptPageForCurrentWindow(requestedIdentity, currentIdentity))
        return;
      hydrate(chatId, chunk.messages, { residencyGeneration });
      page.cursor = chunk.nextCursor;
    } finally {
      page.loading = false;
    }
  };

  useEffect(() => {
    if (chatId) client.activateChat?.(chatId);
  }, [client, chatId]);

  // Restore persisted composer settings (plan mode / thinking level) once per
  // (client, chat) via `chat.getTabSettings` — the counterpart of the store's
  // `chat.persistTabSettings`. On web the read is session-scoped browser
  // storage (no network), so it resolves before a user can realistically
  // toggle anything; `seedTabSettings` applies without re-persisting.

  // Thread the brand app icon into the shared transcript so tool/agent cards and
  // the collapsed-turn "app" chip render the product logo (matching desktop and
  // the sibling standalone view), rather than the shared neutral wrench fallback.

  const seedTabSettings = useChatStore((state) => state.seedTabSettings);
  const setThinkingLevel = useChatStore((state) => state.setThinkingLevel);
  const settingsSeedState = useRef<{ client: unknown; ids: Set<string> }>({
    client: null,
    ids: new Set(),
  });
  useEffect(() => {
    if (settingsSeedState.current.client !== client) {
      settingsSeedState.current = { client, ids: new Set() };
    }
    if (!chatId || settingsSeedState.current.ids.has(chatId)) {
      return;
    }
    settingsSeedState.current.ids.add(chatId);
    void client
      .query('chat.getTabSettings', { chatId })
      .then((settings) => {
        if (settings) {
          seedTabSettings(chatId, settings, { ifAbsent: true });
        }
      })
      .catch(() => {
        // No persisted settings (or an inert host stub): keep store defaults.
      });
  }, [client, chatId, seedTabSettings]);

  // `firstSendInFlight` follows the poller snapshot; live turn events can fill
  // the transcript first, and the status must not outlive an empty chat.
  const transcriptHasMessages = useChatStore(
    (state) => (state.threads[chatId]?.messages.length ?? 0) > 0,
  );
  // The host holds this chat's first turn for its worktree's setup; the
  // composer offers Stop for it as for any running turn, whoever sent it.
  const worktreeSetupPhase = worktreeSetup?.phase;
  const firstTurnHeldForSetup = useChatStore((state) => {
    const thread = state.threads[chatId];
    if (
      thread === undefined ||
      worktreeSetupPhase !== 'git-pending' ||
      thread.turnGroups.length !== 1
    )
      return false;
    return isFirstTurnHeldForSetup(
      thread.turnGroups,
      Object.fromEntries(
        thread.messages.map((message) => [message.messageId, message]),
      ),
      worktreeSetupPhase,
    );
  });
  // The worktree tip shows only to a first-time worktree user (CAN-5005),
  // so it needs this chat's own history. No thread yet, a history fetch in
  // flight, or a snapshot the host could not load is not an empty chat.
  const worktreeTipTranscript = useChatStore(
    (state): 'loading' | 'empty' | 'used' => {
      const thread = state.threads[chatId];
      return onboardingTipTranscript(
        thread?.messages.filter((message) => !isOptimisticMessage(message)),
        thread !== undefined &&
          !historyLoading &&
          snapshotMessagesAuthoritative,
      );
    },
  );
  const noteOnboardingTurnSent = useOnboardingTipsStore(
    (state) => state.noteTurnSent,
  );
  const transcriptWorktreeSetup = useMemo(
    (): ChatTranscriptWorktreeSetup | undefined =>
      worktreeSetup === undefined
        ? undefined
        : {
            ...worktreeSetup,
            ...(projectName === undefined ? {} : { projectName }),
          },
    [worktreeSetup, projectName],
  );
  // The setup clock runs from the worktree's creation; a row without it
  // (an older paired desktop) falls back to the first send's queue time.
  // The panel's mount time stands in for now, except that an origin recorded
  // since then is already past; the ticker shows a skewed future origin as
  // 0:00 until it catches up.
  const [mountedAtMs] = useState(() => Date.now());
  const setupCreatedAt = worktreeSetup?.createdAt;
  const setupCreatedAtMs =
    typeof setupCreatedAt === 'string'
      ? Date.parse(setupCreatedAt)
      : setupCreatedAt;
  const firstSendQueuedAtMs = queuedMessages?.find(
    (message) => message.enqueuedAtMs > 0,
  )?.enqueuedAtMs;
  const setupOriginMs =
    setupCreatedAtMs !== undefined && Number.isFinite(setupCreatedAtMs)
      ? setupCreatedAtMs
      : firstSendQueuedAtMs;
  const firstSendStartingStatus = resolveTurnStartingStatus({
    starting: firstSendInFlight && !transcriptHasMessages,
    worktreeSetupPhase: worktreeSetup?.phase,
    worktreeCreatedAt: worktreeSetup?.createdAt,
    fallbackStartedAtMs: firstSendQueuedAtMs,
    projectName,
    nowMs:
      setupOriginMs === undefined
        ? mountedAtMs
        : Math.max(mountedAtMs, setupOriginMs),
  });
  const firstSendStatus =
    firstSendStartingStatus !== null ? (
      <TurnWorkHeader
        starting
        {...(firstSendStartingStatus.kind === 'setup'
          ? { setup: firstSendStartingStatus }
          : {})}
        dataTestId="remote-control-chat-first-send-pending"
      />
    ) : undefined;

  // An ended cloud chat's continuation (`continuing`) keeps the ordinary
  // working label: the resume is silent.
  const workingStatusLabel =
    streamingStatus === 'compacting' ? COMPACTING_STATUS_LABEL : null;
  const composerQuestions = useMemo(
    () => composerQuestionStates(question),
    [question],
  );

  // Skipped-Mod notices act for the directly controlled computer's chat;
  // cloud chats load no Mods.
  const router = useRouter();
  const modsSkippedHost = useMemo<ClaudeModsSkippedHost | null>(() => {
    if (
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined ||
      isCloudLocalId(workspaceLocalId) ||
      chatId.startsWith('cloud:')
    ) {
      return null;
    }
    return {
      context: {
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        chatId,
        ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
      },
      onOpenDetails: (details: ClaudeModPluginDetailsTarget): void => {
        router.push(
          pluginDetailPath(details.marketplaceId, details.pluginName),
        );
      },
    };
  }, [chatId, router, selectedRepoId, workspaceLocalId, worktreeLocalId]);
  // The composer's skipped-Mod notice reads the directly controlled
  // computer's forecast for this chat (CAN-7436); the hook reads nothing
  // without a direct client with Mod admission.
  const pluginSelectionsKey = useMemo(
    () => JSON.stringify(pluginSelections ?? null),
    [pluginSelections],
  );
  const composerSkippedMods = useDirectComposerSkippedMods({
    client: directClient,
    context: modsSkippedHost?.context ?? null,
    selectionsKey: pluginSelectionsKey,
  });

  if (lostShareId !== undefined) {
    return <SharedChatAccessLost containerId={lostShareId} />;
  }

  return (
    <AskUserQuestionInteractionProvider
      value={askUserInteraction ?? null}
      composerQuestions={composerQuestions}
      // A host that passes `question` routes every pending question to the
      // composer, one at a time, so the transcript keeps no question card.
      composerAsks={question !== undefined}
    >
      <DeliverableInteractionProvider value={deliverableInteraction}>
        <ChatMessageAttachmentInteractionProvider value={attachmentInteraction}>
          <TranscriptFileLinkInteractionProvider value={fileLinkInteraction}>
            <TurnWorkingStatusProvider value={workingStatusLabel}>
              {isCloudLocalId(workspaceLocalId ?? '') ? (
                <CloudTurnPaintObserver chatId={chatId} />
              ) : null}
              <WebTranscriptHostProviders
                visualHost={visualHost}
                managedDelegations={cloudDelegations.live}
              >
                {/* One composer notice at a time for this chat, across the
                    panel's queue list and the composer it renders. */}
                <ComposerNoticeScope scopeKey={chatId}>
                  <ClaudeModsSkippedHostProvider value={modsSkippedHost}>
                    <ChatPanel
                      composerWorkDrawer
                      // Composite key: a chat/worktree switch REMOUNTS the panel so its
                      // unmount cleanup releases any in-flight queue edit lock with the
                      // correctly captured entry/target pair.
                      key={`${workspaceLocalId ?? ''}:${worktreeLocalId ?? ''}:${chatId}`}
                      onLoadOlder={
                        chatId.startsWith('cloud:') ? loadOlder : undefined
                      }
                      chatId={chatId}
                      forkContext={forkContext}
                      transcriptTail={
                        modLogs.length > 0 ? (
                          <ClaudeModLogNotices chat={modChat} />
                        ) : undefined
                      }
                      // A supplied composer notice owns this scope's recovery copy.
                      queuedCreditNoticeHandled={
                        composerNotice !== undefined && composerNotice !== null
                      }
                      findScope={{ title: 'Chat' }}
                      onSend={
                        promptingEnabled && onSend
                          ? async (text, context): Promise<void> => {
                              if (sendBlocked)
                                throw new Error(
                                  'Wait for the model selection to finish.',
                                );
                              await onSend(text, context);
                            }
                          : undefined
                      }
                      onStop={promptingEnabled ? onStop : undefined}
                      onCancelQueuedMessage={
                        ownerControlsEnabled && promptingEnabled
                          ? onCancelQueuedMessage
                          : undefined
                      }
                      queuedHeldOn={queuedHeldOn}
                      queueActionsEnabled={
                        ownerControlsEnabled && promptingEnabled
                      }
                      queuesSendsBehindPendingMessages={isCloudLocalId(
                        workspaceLocalId ?? '',
                      )}
                      providerType={providerType}
                      receivingContext={receivingContext}
                      appIcon={
                        brand ? (
                          <BrandLogo
                            brand={brand}
                            size={14}
                            aria-hidden={true}
                          />
                        ) : undefined
                      }
                      transcriptInitialized={!historyLoading}
                      emptyState={
                        historyLoading ? (
                          <div
                            data-testid="remote-control-chat-history-loading"
                            className="h-full"
                          >
                            <DelayedLoadingPlaceholder
                              slowNote={historyLoadingLabel}
                            >
                              {/* The remote transcript and attachment shapes have not arrived. */}
                              <CenteredLoadingSpinner />
                            </DelayedLoadingPlaceholder>
                          </div>
                        ) : undefined
                      }
                      footerStatus={firstSendStatus}
                      worktreeSetup={transcriptWorktreeSetup}
                      foldSilentRuns={foldSilentRuns}
                      firstSendStartingEnabled={
                        streamingStatus !== 'continuing' &&
                        streamingStatus !== 'compacting'
                      }
                      renderLatestTurnAction={renderLatestTurnAction}
                      liveRunKeys={liveRunKeys}
                      renderTranscript={
                        hasHarnessWarning
                          ? ({
                              messages,
                              turnGroups,
                              status,
                              error,
                              renderLatestTurnAction: renderTurnAction,
                              footerStatus,
                              firstSendStartingEnabled,
                              worktreeSetup: hostWorktreeSetup,
                              chatId: transcriptChatId,
                              queuedPromptCount,
                              queuedPromptIds,
                              queuedPromptMessageIds,
                              initialized,
                              deliveringMessages,
                            }): JSX.Element => {
                              const visibleTranscript = warningFallbackVisible
                                ? { messages, turnGroups }
                                : omitWarningHistoryUnavailable(
                                    messages,
                                    turnGroups,
                                  );
                              return (
                                <ChatTranscript
                                  forkContext={forkContext}
                                  onLoadOlder={
                                    chatId.startsWith('cloud:')
                                      ? loadOlder
                                      : undefined
                                  }
                                  messages={visibleTranscript.messages}
                                  turnGroups={keepHarnessWarningsWithFinalAnswer(
                                    visibleTranscript.messages,
                                    visibleTranscript.turnGroups,
                                  )}
                                  liveRunKeys={liveRunKeys}
                                  status={status}
                                  error={error}
                                  renderLatestTurnAction={renderTurnAction}
                                  footerStatus={footerStatus}
                                  firstSendStartingEnabled={
                                    firstSendStartingEnabled
                                  }
                                  worktreeSetup={hostWorktreeSetup}
                                  foldSilentRuns={foldSilentRuns}
                                  chatId={transcriptChatId}
                                  queuedPromptCount={queuedPromptCount}
                                  queuedPromptIds={queuedPromptIds}
                                  queuedPromptMessageIds={
                                    queuedPromptMessageIds
                                  }
                                  initialized={initialized}
                                  deliveringMessages={deliveringMessages}
                                  appIcon={
                                    brand ? (
                                      <BrandLogo
                                        brand={brand}
                                        size={14}
                                        aria-hidden={true}
                                      />
                                    ) : undefined
                                  }
                                  emptyState={
                                    historyLoading ? (
                                      <div
                                        data-testid="remote-control-chat-history-loading"
                                        className="h-full"
                                      >
                                        <DelayedLoadingPlaceholder
                                          slowNote={historyLoadingLabel}
                                        >
                                          {/* The remote transcript and attachment shapes have not arrived. */}
                                          <CenteredLoadingSpinner />
                                        </DelayedLoadingPlaceholder>
                                      </div>
                                    ) : undefined
                                  }
                                />
                              );
                            }
                          : undefined
                      }
                      renderComposer={(
                        controls: ChatComposerHostControls,
                      ): JSX.Element =>
                        olderFormatChat ? (
                          // The page's notices (a history-load failure and its
                          // retry among them) stay above the older-format one.
                          <div className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 pb-4 [&>div>*]:m-0">
                            <ComposerNoticeStack data-testid="remote-control-composer-notices">
                              {composerNotice}
                              <ComposerNoticeRank kind="older-format-chat">
                                <OlderFormatChatNotice
                                  onCreateChat={(): void => onCreateChat?.()}
                                  disabled={onCreateChat === undefined}
                                />
                              </ComposerNoticeRank>
                            </ComposerNoticeStack>
                          </div>
                        ) : (
                          <div data-composer-motion-scope className="shrink-0">
                            {/* The composer's notices share its shell width and
                      gutter, take its corners, and stack with one gap. The
                      stack owns that spacing, so a notice's own margins are
                      reset here. With none up, the stack collapses and this
                      gutter has no height. */}
                            <div
                              data-testid="remote-control-composer-notice-gutter"
                              className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 [&>div>*]:m-0"
                            >
                              <ComposerNoticeStack data-testid="remote-control-composer-notices">
                                <ComposerNoticeRank kind="connector-problem">
                                  <ClaudeConnectorNotice
                                    chatKey={JSON.stringify([
                                      workspaceLocalId,
                                      worktreeLocalId,
                                      chatId,
                                    ])}
                                    availability={
                                      providerType === undefined ||
                                      providerType === 'claude'
                                        ? claudeConnectorAvailability
                                        : undefined
                                    }
                                    appName={brand?.displayName ?? 'the app'}
                                    onManageConnections={(): void =>
                                      router.push(
                                        customizeManagementPath('mcp'),
                                      )
                                    }
                                  />
                                </ComposerNoticeRank>
                                {approvalsUpgradeNoticeVisible &&
                                onDismissApprovalsUpgradeNotice ? (
                                  <ComposerNoticeRank kind="approvals-upgrade">
                                    <RemoteControlApprovalsUpgradeNotice
                                      onDismiss={
                                        onDismissApprovalsUpgradeNotice
                                      }
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                                {usageLimit ? (
                                  <ComposerNoticeRank
                                    // A new limit event resets local dismissal.
                                    key={`${chatId}:${usageLimit.dismissKey}`}
                                    kind="usage-limit"
                                  >
                                    <RemoteControlUsageLimitBanner
                                      usageLimit={usageLimit}
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                                {composerNotice}
                                {!promptingEnabled ? (
                                  <Notice
                                    icon={null}
                                    composerRank="prompting-paused"
                                    data-testid="shared-chat-prompting-paused"
                                  >
                                    Prompting is paused for this organization.
                                    You can still read the chat.
                                  </Notice>
                                ) : null}
                                {modsSkippedHost?.context &&
                                composerSkippedMods.length > 0 ? (
                                  <ComposerNoticeRank
                                    key={modsSkippedHost.context.chatId}
                                    kind="mods-skipped"
                                  >
                                    <ClaudeModsComposerNotice
                                      context={modsSkippedHost.context}
                                      mods={composerSkippedMods}
                                      {...(modsSkippedHost.onOpenDetails
                                        ? {
                                            onOpenDetails:
                                              modsSkippedHost.onOpenDetails,
                                          }
                                        : {})}
                                    />
                                  </ComposerNoticeRank>
                                ) : null}
                              </ComposerNoticeStack>
                            </div>
                            {/* The surface's composer gutter, matching the notices above.
                      `ChatInput` no longer carries a horizontal inset of its
                      own, so the 16px is stated here; `shrink-0` moves out with
                      it, because this wrapper is now the flex item the flex-1
                      transcript would otherwise squeeze. */}
                            <div className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4">
                              <RemoteControlModComposerBusy
                                chat={modChat}
                                busy={
                                  controls.isStreaming ||
                                  firstMessageHeld ||
                                  firstTurnHeldForSetup ||
                                  composerDraft.text.trim() !== '' ||
                                  composerDraft.fileReferences.length > 0 ||
                                  composerAttachmentsPending
                                }
                              />
                              <ChatInput
                                modChat={modChat}
                                beforeComposer={(composerTip) => (
                                  // As on desktop: the chat's work pills (with one
                                  // per Mod band), then the composer's top drawer
                                  // with the tip (the draft's plan hint, then an
                                  // arrival tip).
                                  <>
                                    <BackgroundTray
                                      presentation="grouped"
                                      composerQueue={{
                                        count: controls.queuedCount ?? 0,
                                        panel: controls.queuedPanel,
                                        waitingForBackgroundWork:
                                          controls.queuedWaitingForBackgroundWork,
                                      }}
                                      composerExtraKinds={modBandKinds}
                                      chatId={chatId}
                                      tasks={backgroundTasks}
                                      taskActions={backgroundTaskActions}
                                      onStopAllBackgroundWork={
                                        onStopAllBackgroundWork
                                      }
                                      agents={backgroundAgents}
                                      unlistedDelegations={unlistedDelegations}
                                      runs={backgroundRuns}
                                      watchers={chatWatchers}
                                      onDeleteWatcher={onDeleteWatcher}
                                      onOpenAgent={onOpenSubagentChat}
                                      {...(onStopTrayAgent === undefined
                                        ? {}
                                        : { onStopAgent: onStopTrayAgent })}
                                      {...(cloudDelegations.stopAll ===
                                      undefined
                                        ? {}
                                        : {
                                            onStopAllDelegations:
                                              cloudDelegations.stopAll,
                                          })}
                                      onOpenGitHubRun={openGitHubRun}
                                      onStopRun={stopRun}
                                      onDismissRun={dismissRun}
                                    />
                                    <ComposerDrawer
                                      edge="top"
                                      data-testid="remote-control-composer-drawer"
                                    >
                                      {composerTip}
                                      {worktreeTipContext !== undefined &&
                                      worktreeLocalId !== undefined ? (
                                        <OnboardingTipSlot
                                          placement="composer"
                                          eligible={WORKTREE_CHAT_TIPS}
                                          arrivalKey={chatId}
                                          worktreeChat={{
                                            chatId,
                                            workspaceLocalId:
                                              workspaceLocalId ?? '',
                                            worktreeLocalId:
                                              worktreeLocalId ?? '',
                                            transcript: worktreeTipTranscript,
                                          }}
                                          scopeLocalId={worktreeLocalId}
                                          context={worktreeTipContext}
                                          data-testid="remote-control-composer-onboarding-tip"
                                        />
                                      ) : null}
                                      {backgroundWorkNotice}
                                    </ComposerDrawer>
                                  </>
                                )}
                                afterComposer={
                                  <ClaudeModStatusDrawer chat={modChat} />
                                }
                                key={chatId}
                                recovery={{
                                  store: recoveryStore,
                                  targetKey: recoveryTargetKey,
                                  draftRevision: composerDraft.revision,
                                  canRecord:
                                    !controls.isStreaming &&
                                    (controls.queuedCount ?? 0) === 0,
                                  transcript: recoveryTranscript,
                                  refusedUserMessageIds,
                                  succeededUserMessageIds,
                                  onRestored: (userMessageId) =>
                                    conversationV2SendRefusals.recovered(
                                      chatId,
                                      userMessageId,
                                    ),
                                }}
                                initialText={composerDraft.text}
                                onDraftReady={acceptStagedDraft}
                                searchCloudFileMentions={
                                  ownerControlsEnabled
                                    ? searchCloudFileMentions
                                    : undefined
                                }
                                chatId={chatId}
                                composerText={composerDraft.text}
                                onPendingAttachmentsChange={
                                  setComposerAttachmentsPending
                                }
                                initialFileReferences={
                                  composerDraft.fileReferences
                                }
                                setComposerText={setComposerText}
                                onFileReferencesChange={
                                  setComposerFileReferences
                                }
                                commandsDisabled={controls.onSend === undefined}
                                sendBlocked={sendBlocked}
                                scriptActionsTarget={remoteControlScriptActionsTarget(
                                  {
                                    capabilities,
                                    workspaceLocalId,
                                    worktreeLocalId,
                                    writable:
                                      promptingEnabled &&
                                      ownerControlsEnabled &&
                                      controls.onSend !== undefined,
                                  },
                                )}
                                hideSubmitControl={!promptingEnabled}
                                turnInFlight={
                                  controls.isStreaming ||
                                  firstMessageHeld ||
                                  firstTurnHeldForSetup
                                }
                                settingApplication={settingApplication}
                                turnSettings={turnSettings}
                                visibleStatus={visibleStatus}
                                attachmentsEnabled={attachmentsEnabled}
                                cloudAttachmentChatId={
                                  cloudAttachmentChatId ??
                                  (directAttachments ? chatId : undefined)
                                }
                                planReview={planReview}
                                question={question}
                                onApprovePlan={
                                  capabilities.planProposalReview === true &&
                                  promptingEnabled &&
                                  planReview
                                    ? (approval) =>
                                        approveRemoteControlPlan(
                                          {
                                            send: controls.onSend,
                                            resolvePlanExit: (args) =>
                                              client.command(
                                                'chat.resolvePlanExit',
                                                args,
                                              ),
                                            target:
                                              workspaceLocalId !== undefined &&
                                              worktreeLocalId !== undefined
                                                ? {
                                                    projectId: workspaceLocalId,
                                                    worktreeId: worktreeLocalId,
                                                    chatId,
                                                  }
                                                : null,
                                          },
                                          planReview,
                                          approval,
                                        )
                                    : undefined
                                }
                                onSend={async (input): Promise<void> => {
                                  // `controls.onSend` adds the optimistic echo and forwards to the
                                  // host `portal.chat.send` transport. Serialized `@`-mention pills
                                  // ride along so the desktop receives the same file references a
                                  // local composer send would carry (prompt pills are expanded
                                  // desktop-side, in main's portal chat adapter).
                                  const raw = input?.text ?? composerDraft.text;
                                  const text = raw.trim();
                                  if (
                                    !text &&
                                    (input?.cloudAttachments?.length ?? 0) ===
                                      0 &&
                                    (input?.fileReferences?.length ?? 0) === 0
                                  )
                                    return;
                                  // `textStart` offsets are relative to the serialized editor text;
                                  // trimming removes leading whitespace, so shift each offset by the
                                  // trimmed amount to keep pill positions exact on the wire.
                                  const leadingTrimmed =
                                    raw.length - raw.trimStart().length;
                                  const submittedFileReferences =
                                    input?.fileReferences ??
                                    composerDraft.fileReferences;
                                  const submittingChatId = chatId;
                                  const submittedPlanMode =
                                    isGenuinePlanModeUse({
                                      planMode: controls.planMode,
                                      planAvailable:
                                        canUsePlanMode && ownerControlsEnabled,
                                      planReadOnly:
                                        isPlanModeReadOnly(providerType),
                                      pipelineMode: false,
                                    });
                                  const submittedDraftRevision =
                                    composerDraft.revision + 1;
                                  const fileReferences =
                                    submittedFileReferences.map((ref) =>
                                      ref.textStart !== undefined &&
                                      leadingTrimmed > 0
                                        ? {
                                            ...ref,
                                            textStart:
                                              ref.textStart - leadingTrimmed,
                                          }
                                        : ref,
                                    );
                                  setComposerDraft({
                                    text: '',
                                    fileReferences: [],
                                    revision: submittedDraftRevision,
                                  });
                                  try {
                                    await controls.onSend?.(
                                      text,
                                      input?.onSubmissionIdentity !==
                                        undefined ||
                                        fileReferences.length > 0 ||
                                        (input?.cloudAttachments?.length ?? 0) >
                                          0
                                        ? {
                                            ...(input?.onSubmissionIdentity
                                              ? {
                                                  onSubmissionIdentity:
                                                    input.onSubmissionIdentity,
                                                }
                                              : {}),
                                            ...(fileReferences.length > 0
                                              ? {
                                                  fileReferences:
                                                    isCloudLocalId(
                                                      workspaceLocalId ?? '',
                                                    )
                                                      ? cloudFileReferencesForMessage(
                                                          fileReferences,
                                                        )
                                                      : remoteFileReferencesForMessage(
                                                          fileReferences,
                                                        ),
                                                }
                                              : {}),
                                            ...(input?.cloudAttachments &&
                                            input.cloudAttachments.length > 0
                                              ? {
                                                  cloudAttachments:
                                                    input.cloudAttachments,
                                                }
                                              : {}),
                                          }
                                        : undefined,
                                    );
                                    if (controls.onSend && submittedPlanMode)
                                      void planModeHintStore
                                        ?.getState()
                                        .markTried();
                                    if (controls.onSend) {
                                      // An accepted turn counts toward the GitHub
                                      // star prompt, except in App Advisor.
                                      if (modelLibraryScope !== 'app_advisor')
                                        void gitHubStarPromptStore
                                          ?.getState()
                                          .noteTurnSent();
                                      // The host accepted a new turn. In a chat that
                                      // carries the worktree tip, the beginner tip
                                      // has served its purpose; App Advisor, cowork
                                      // and cloud chats only lift a notice hold.
                                      noteOnboardingTurnSent({
                                        worktreeChat:
                                          worktreeTipContext !== undefined &&
                                          worktreeLocalId !== undefined &&
                                          !isCloudLocalId(
                                            workspaceLocalId ?? '',
                                          ),
                                      });
                                    }
                                  } catch (error) {
                                    // Only the send that most recently cleared this chat's
                                    // composer may restore it. An empty composer is not enough:
                                    // a newer send can also clear the draft while an older
                                    // request is still in flight.
                                    if (
                                      currentChatIdRef.current ===
                                      submittingChatId
                                    ) {
                                      setComposerDraft((current) =>
                                        canRestoreComposerDraft({
                                          submittedTarget: submittingChatId,
                                          currentTarget:
                                            currentChatIdRef.current,
                                          submittedRevision:
                                            submittedDraftRevision,
                                          currentRevision: current.revision,
                                        })
                                          ? {
                                              text: raw,
                                              fileReferences:
                                                submittedFileReferences,
                                              revision: current.revision + 1,
                                            }
                                          : current,
                                      );
                                    }
                                    throw error;
                                  }
                                }}
                                onStop={controls.onStop}
                                sessionId={
                                  ownerControlsEnabled ? sessionId : undefined
                                }
                                workspaceLocalId={
                                  ownerControlsEnabled
                                    ? workspaceLocalId
                                    : undefined
                                }
                                worktreeLocalId={
                                  ownerControlsEnabled
                                    ? worktreeLocalId
                                    : undefined
                                }
                                providerType={providerType}
                                thinkingProviderHint={thinkingProviderHint}
                                modelLabel={
                                  ownerControlsEnabled ? modelLabel : undefined
                                }
                                model={ownerControlsEnabled ? model : undefined}
                                // App Advisor neither counts nor shows the GitHub
                                // star prompt, as on desktop (CAN-5604).
                                githubStarPromptEnabled={
                                  modelLibraryScope !== 'app_advisor'
                                }
                                availableModels={
                                  ownerControlsEnabled
                                    ? availableModels
                                    : undefined
                                }
                                providerAvailability={providerAvailability}
                                capturedHarness={capturedHarness}
                                modelHarnessLocked={modelHarnessLocked}
                                usage={usage}
                                onSelectModel={
                                  ownerControlsEnabled && onSelectModel
                                    ? (
                                        modelId,
                                        harness,
                                      ): void | Promise<boolean> => {
                                        return harness === undefined
                                          ? onSelectModel(modelId)
                                          : onSelectModel(modelId, harness);
                                      }
                                    : undefined
                                }
                                modelSelectionMode={modelSelectionMode}
                                modelRoutingSupported={modelRoutingSupported}
                                onSelectAuto={
                                  ownerControlsEnabled
                                    ? onSelectAuto
                                    : undefined
                                }
                                pluginSelections={
                                  ownerControlsEnabled
                                    ? pluginSelections
                                    : undefined
                                }
                                inheritedPluginSelections={
                                  ownerControlsEnabled
                                    ? inheritedPluginSelections
                                    : undefined
                                }
                                deferredPluginPolicy={
                                  ownerControlsEnabled
                                    ? deferredPluginPolicy
                                    : undefined
                                }
                                onChangePluginSelections={
                                  ownerControlsEnabled
                                    ? onChangePluginSelections
                                    : undefined
                                }
                                {...(ownerControlsEnabled &&
                                mcpSignIn !== undefined
                                  ? {
                                      onPluginSelectionsApplied:
                                        mcpSignIn.onApplied,
                                    }
                                  : {})}
                                pluginSelectionsUnavailable={
                                  pluginSelectionsUnavailable
                                }
                                chatControlsVisible={ownerControlsEnabled}
                                canUsePlanMode={
                                  ownerControlsEnabled && canUsePlanMode
                                }
                                planHintReadOnly={isPlanModeReadOnly(
                                  providerType,
                                )}
                                planMode={
                                  ownerControlsEnabled && canUsePlanMode
                                    ? controls.planMode
                                    : false
                                }
                                onPlanModeChange={
                                  ownerControlsEnabled && canUsePlanMode
                                    ? async (next): Promise<boolean> => {
                                        const previous = controls.planMode;
                                        const mutation = Symbol();
                                        pendingPlanMutations.current.set(
                                          chatId,
                                          mutation,
                                        );
                                        if (next !== previous)
                                          setPlanMode(chatId, next);
                                        try {
                                          const activated = onPlanModeCommand
                                            ? await onPlanModeCommand(
                                                next,
                                              ).catch(() => false)
                                            : true;
                                          if (
                                            !activated &&
                                            pendingPlanMutations.current.get(
                                              chatId,
                                            ) === mutation
                                          )
                                            setPlanMode(chatId, previous);
                                          return activated;
                                        } finally {
                                          if (
                                            pendingPlanMutations.current.get(
                                              chatId,
                                            ) === mutation
                                          )
                                            pendingPlanMutations.current.delete(
                                              chatId,
                                            );
                                        }
                                      }
                                    : undefined
                                }
                                thinkingLevel={
                                  thinkingLevelOverride ??
                                  toUiThinkingLevel(controls.thinkingLevel)
                                }
                                allowThinkingDefault={allowThinkingDefault}
                                thinkingDefaultSelected={
                                  thinkingDefaultSelected
                                }
                                // Mirrors the model/plugin chips: the control is live only when its
                                // persistent setter is wired AND the composer can deliver commands.
                                // A read-only composer (no `controls.onSend`) must always disable
                                // the chip, even when the host wires the thinking setter.
                                thinkingDisabled={
                                  controls.onSend === undefined ||
                                  !ownerControlsEnabled ||
                                  onThinkingLevelCommand === undefined
                                }
                                onCycleThinking={(next): void => {
                                  if (next !== 'default')
                                    setThinkingLevel(chatId, next);
                                  if (ownerControlsEnabled) {
                                    onThinkingLevelCommand?.(next);
                                  }
                                }}
                                fastMode={
                                  ownerControlsEnabled ? fastMode : undefined
                                }
                                fastModeSupported={
                                  ownerControlsEnabled
                                    ? fastModeSupported
                                    : false
                                }
                                onFastModeChange={
                                  ownerControlsEnabled
                                    ? onFastModeChange
                                    : undefined
                                }
                                speed={ownerControlsEnabled ? speed : undefined}
                                multiRepo={ownerControlsEnabled && multiRepo}
                                childRepos={
                                  ownerControlsEnabled ? childRepos : undefined
                                }
                                selectedRepoId={
                                  ownerControlsEnabled
                                    ? selectedRepoId
                                    : undefined
                                }
                                onSelectRepo={
                                  ownerControlsEnabled
                                    ? onSelectRepo
                                    : undefined
                                }
                                directorySessionLocked={
                                  ownerControlsEnabled && directorySessionLocked
                                }
                              />
                            </div>
                          </div>
                        )
                      }
                    />
                  </ClaudeModsSkippedHostProvider>
                </ComposerNoticeScope>
              </WebTranscriptHostProviders>
            </TurnWorkingStatusProvider>
          </TranscriptFileLinkInteractionProvider>
        </ChatMessageAttachmentInteractionProvider>
      </DeliverableInteractionProvider>
    </AskUserQuestionInteractionProvider>
  );
}
