import { homeModelRecoveryTarget } from '@/lib/composerModelRecoveryTarget';
import { useSuggestionsClaimApi } from '@canopy/ui-app/suggestions';
import { isPlanModeReadOnly } from '@canopy/ui-shared/lib/plan-mode-suggestion';
import {
  buildWorkflowMenuItem,
  PendingAttachmentRow,
  usePlanModeSuggestion,
  useComposerHintActivity,
  type PlanModeSuggestion,
} from '@canopy/ui-app';
import { useNavigationStore } from '@/stores/navigationStore';
import { getPlanModeHintStore } from '@/lib/planModeHint';
import { trackPlanModeHintAction } from '@/lib/planModeHintTelemetry';
import { useDesktopFilesGuestGate } from '@/hooks/useDesktopFilesGuestGate';
import { useVoiceDictationGate } from '@/hooks/useVoiceDictationGate';
import {
  getExecutionHarnessForModel,
  getProviderForModel,
} from '@canopy/desktop-shared/types';
import { mergeChatPluginSelections } from '@/lib/chatPluginSelections';
import type { ComposerPlusMenuProps } from '../shared/ComposerPlusMenu';
import type { ComposerMenuController } from '@/hooks/useComposerMenu';
import type { FileMentionOption } from '@canopy/ui-rich/types';
import { useComposerActions } from '@/hooks/useComposerActions';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import { isOrgGatewayRoute } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/shallow';
import type { ChatEditor } from '@canopy/ui-rich/types';
import { focusEditor } from '@canopy/ui-rich/editor';
import type {
  ApprovalMode,
  ChatTabPluginSelections,
  LinearTicketSearchResult,
  SlashCommandData,
} from '@canopy/desktop-shared/types';
import {
  PlanModeIcon,
  PluginsIcon,
  ScheduleIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  DictationComposerRow,
  LoadingSpinner,
} from '@canopy/ui-shared/components';
import { createEmptySelections } from '@/lib/pluginSelections';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useAutoModelRoutingAvailability } from '@/hooks/useAutoModelRouting';
import {
  importChatAttachments,
  pickCloudAttachmentFiles,
} from '@/lib/chatAttachments';
import { stageLinearTicketAttachment } from '@/lib/linearTicketStaging';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { resolveChatBillingFramework } from '@/lib/chatBillingFramework';
import { useVoiceTranscription } from '@/hooks/useVoiceTranscription';
import { createSlateVoiceTarget } from '@/lib/voice/insert-into-slate';
import {
  createOptionsForBranchTarget,
  resolveHomeEffectiveDefaults,
  resolveHomeEffectiveProviderType,
  isHomeSendEnabled,
  pluginSelectionsSignature,
  resolveHomeAttachmentWorktreeId,
  resolveHomeSpeed,
  useHomeComposerStore,
  type HomeSelectedWorkflow,
} from '@/stores/homeComposerStore';
import { useContextualCodexSpeedControl } from '@/hooks/useContextualCodexSpeedControl';
import { useCodexSpeedDowngrade } from '@/hooks/useCodexSpeedDowngrade';
import { resolveLaneForTarget, useChatStore } from '@/stores/chatStore';
import {
  getApprovalDefaultsGeneration,
  subscribeApprovalDefaultsGeneration,
} from '@/stores/chat/approval-defaults';
import { useComposerShortcutRequests } from '@/hooks/useComposerShortcutRequests';
import type { ComposerShortcutScope } from '@/lib/composerShortcutRequests';
import { ApprovalModePicker } from '@/components/chat/ApprovalModePicker';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { useComposerChipsCompact } from '@/components/chat/ComposerLayout';
import {
  buildPlanModeChip,
  buildWorkflowChip,
  ChatComposerToolbarChip,
  WorkflowChipDescription,
  ComposerSendButton,
  ThinkingLevelPanelPicker,
  offersThinkingLevelChoice,
  nextCodexSpeed,
} from '@canopy/ui-shared';
import { useHoldToDictate } from '@/hooks/useHoldToDictate';
import { useSpeechModelPrompt } from '@/hooks/useSpeechModelPrompt';
import { useDictationKeys } from '@/hooks/useDictationKeys';
import { DICTATION_SHORTCUT_LABEL } from '@/lib/keyboardShortcuts';
import { ChatPluginsModal } from '@/components/chat/ChatPluginsModal';
import { ScheduleMessageModal } from '@/components/chat/ScheduleMessageModal';
import { AttachmentPillCarousel } from '@/components/chat/AttachmentPillCarousel';
import { VoiceInputButton } from '@/components/shared/VoiceInputButton';
import { VoiceDictationErrorModal } from '@/components/shared/VoiceDictationErrorModal';
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeSurface,
  useComposerVoiceMode,
} from '@canopy/ui-app/voice';
import { ComposerPlusMenu } from '@/components/shared/ComposerPlusMenu';
import { LinearTicketPickerModal } from '@/components/shared/linear/LinearTicketPickerModal';
import { isHomeCloudTarget } from './homeScope';
import { useHomeEffectiveModelSettings } from './useHomeEffectiveModelSettings';
import { useDropUnfitWorkflowPick } from './useHomeTaskWorkflows';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { rememberedBillingSeed } from '@/stores/chat/defaults';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';

interface HomeComposerActionMenuProps {
  composerMenu?: ComposerMenuController;
  searchFiles?: (query: string) => FileMentionOption[];
  onSelectFile?: (file: FileMentionOption) => void;

  disabled: boolean;
  isChatMode: boolean;
  isCodex: boolean;
  planMode: boolean;
  /** Cursor and Copilot present Plan mode as read-only mode. */
  planReadOnly: boolean;
  /** The workflow attached to the next Send, or null. */
  selectedWorkflow: HomeSelectedWorkflow | null;
  /** Opens the Attach a workflow dialog. */
  onAttachWorkflow: () => void;
  /** The + trigger, for the Plan mode onboarding highlight. */
  triggerRef: RefObject<HTMLButtonElement | null>;
  hasPluginSelections: boolean;
  commands: SlashCommandData[];
  discoveryLoading: boolean;
  onSelectCommand: (cmd: SlashCommandData) => void;
  onPickAttachment: () => void;
  onPickLinear: () => void;
  onOpenPlugins: () => void;
  pluginSelections: ComposerPlusMenuProps['pluginSelections'];
  onSelectPlugin: ComposerPlusMenuProps['onSelectPlugin'];
  providerScope: ComposerPlusMenuProps['providerScope'];
  onTogglePlanMode: () => void;
  scheduleDisabled: boolean;
  /** Tooltip body explaining why scheduling is unavailable (varies by the
   * disabling condition). */
  scheduleDisabledDescription: string;
  onOpenSchedule: () => void;
}

/**
 * Home's consolidated `+` menu. Plan mode, Pipeline and the secondary
 * composer actions live here, so the box's row holds only +, the model,
 * effort and permission, voice and send.
 */
function HomeComposerActionMenu({
  composerMenu,
  searchFiles,
  onSelectFile,
  disabled,
  isChatMode,
  planMode,
  planReadOnly,
  selectedWorkflow,
  onAttachWorkflow,
  triggerRef,
  hasPluginSelections,
  commands,
  discoveryLoading,
  onSelectCommand,
  onPickAttachment,
  onPickLinear,
  onOpenPlugins,
  pluginSelections,
  onSelectPlugin,
  providerScope,
  onTogglePlanMode,
  scheduleDisabled,
  scheduleDisabledDescription,
  onOpenSchedule,
}: HomeComposerActionMenuProps): JSX.Element {
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);

  useCurrentUiStateReporter('home.toolbar', {
    plusMenuOpen,
  });

  function handleCommandSelect(cmd: SlashCommandData): void {
    onSelectCommand(cmd);
  }

  // The Workflow row opens the Attach a workflow dialog (CAN-7513); with a
  // workflow attached it changes it, and the chip beside + removes it.
  const pipelineItem = buildWorkflowMenuItem({
    attachedName: selectedWorkflow?.name ?? null,
    onOpen: onAttachWorkflow,
    dataTestId: 'home-pipeline-mode-button',
  });
  const chatItems = isChatMode
    ? [
        // Plugins stay available for every harness: Cursor loads the MCP
        // servers a selection declares and the skills and commands it carries.
        {
          id: 'plugins',
          label: 'Plugins',
          icon: <PluginsIcon size="sm" />,
          onSelect: onOpenPlugins,
          ariaChecked: hasPluginSelections,
          dataTestId: 'home-plugins-button',
        },
        {
          id: 'schedule',
          label: 'Schedule message',
          icon: <ScheduleIcon size="sm" />,
          onSelect: onOpenSchedule,
          disabled: scheduleDisabled,
          dataTestId: 'home-schedule-button',
          disabledTooltip: {
            title: 'Scheduling unavailable',
            description: scheduleDisabledDescription,
          },
        },
        {
          id: 'plan-mode',
          label: planReadOnly ? 'Read-only mode' : 'Plan mode',
          description: planMode ? 'Turn plan mode off' : 'Turn plan mode on',
          value: planMode ? 'On' : undefined,
          icon: <PlanModeIcon size="sm" active={planMode} />,
          onSelect: onTogglePlanMode,
          ariaChecked: planMode,
          dataTestId: 'home-plan-mode-button',
        },
      ]
    : [];
  const additionalItems = [...chatItems, pipelineItem];

  return (
    <div className="relative shrink-0">
      <ComposerPlusMenu
        controller={composerMenu}
        placement="bottom-left"
        allowFlip={false}
        searchFiles={searchFiles}
        onSelectFile={onSelectFile}
        onPickAttachment={onPickAttachment}
        onPickLinear={onPickLinear}
        disabled={disabled}
        dataTestIdPrefix="home-composer"
        triggerRef={triggerRef}
        onOpenChange={(open): void => {
          setPlusMenuOpen(open);
        }}
        commands={isChatMode ? commands : []}
        includeCommandsInAddMenu
        pluginSelections={pluginSelections}
        onSelectPlugin={isChatMode ? onSelectPlugin : undefined}
        providerScope={providerScope}
        onSelectCommand={handleCommandSelect}
        isRefreshing={discoveryLoading}
        additionalItems={additionalItems}
        // Plan and Workflow each show their own chip beside +.
        capsuleTrigger
      />
    </div>
  );
}

/**
 * A Home send as it starts: null when Home refused it (nothing to send to,
 * an import still running, a dialog to answer first); otherwise whether it
 * went out.
 */
export type HomeSendAttempt = Promise<boolean> | null;

export interface HomeComposerControlsProps {
  /** Opens the Attach a workflow dialog, which `HomeSurface` hosts. */
  onAttachWorkflow: () => void;
  /** Text-only replacements reset the hint without invalidating attachment imports. */
  hintDraftRevision?: number;
  composerMenu?: ComposerMenuController;
  searchFiles?: (query: string) => FileMentionOption[];
  onSelectFile?: (file: FileMentionOption) => void;

  composerActionScope?: ComposerShortcutScope;
  /** Slate editor instance owned by `HomeSurface`, used only as the voice
   * dictation insertion target. */
  editor: ChatEditor;
  /**
   * True while there is no send target: nothing selectable, or Personal's
   * Chats not yet set up or unavailable (CAN-7038). The editor stays
   * editable; these controls lock.
   */
  disabled: boolean;
  /** The send target is still being set up: Send shows its spinner. */
  targetPending?: boolean;
  /**
   * Sends go to the Orchestrator (CAN-10441). Its chat opens with its own
   * model, tools and approval mode, so only the text, voice and Send stay,
   * as a cloud project keeps only what it can carry.
   */
  botTarget?: boolean;
  /** True only for the standalone Home page that owns global shortcuts. */
  shortcutEnabled: boolean;
  onSend: () => void;
  /**
   * Sends voice mode's first spoken turn like Send, reporting whether the
   * send started (null when Home refused it) and then whether it went out.
   */
  sendSpokenTurn: () => HomeSendAttempt;
  /**
   * Filled with the billing send guard (billing setup gate, 2026-11-25):
   * returns true, and opens the model picker, when nothing can pay for the
   * staged Claude or Codex model. `HomeSurface.handleSend` calls it so the
   * button, Enter and dictation send all keep the draft instead of starting
   * a chat main would refuse.
   */
  billingSendGuardRef?: MutableRefObject<(() => boolean) | null>;
  /** Re-syncs `HomeSurface`'s local editor value/text state after voice
   * dictation mutates the Slate editor directly. */
  onEditorExternallyChanged: () => void;
  /**
   * Task F2: the SAME merged discovered + available-to-enable command list
   * fed to the inline `/` typeahead in `HomeSurface` — owned there (via
   * `useHomeSlashCommands`) so both surfaces share one
   * `useInvocableInventory` subscription instead of double-fetching.
   */
  commands: SlashCommandData[];
  /** True while agent discovery is in flight (Commands popup spinner). */
  commandsRefreshing: boolean;
  /** Effective-model-derived provider flag from `useHomeSlashCommands`,
   * threaded down instead of being recomputed locally so every consumer
   * agrees on the same "Skills" vs. "Commands" label. */
  isCodex: boolean;
  /** Commands-popup selection handler owned by `HomeSurface` (mirrors the
   * inline menu's discovered-vs-available branch and preserves the draft). */
  onSelectCommand: (cmd: SlashCommandData) => void;
  /** The composer box, which the model and permission menus align to. */
  composerBoxRef?: RefObject<HTMLElement | null>;
  /** Reports when dictation starts and ends, so the editor can prompt for it. */
  onVoiceRecordingChange?: (recording: boolean) => void;
  /**
   * The plan mode suggestion (CAN-4008), for the surface to draw as the tip
   * in the composer's top drawer; null once this composer unmounts.
   */
  onPlanModeHintChange?: (hint: PlanModeSuggestion | null) => void;
  /**
   * The draft this composer writes into: its workspace and draft generation.
   * A new one ends any speech model offer the old one started (CAN-7341).
   */
  voiceDestinationKey: string;
}

/**
 * Home composer's controls, in the box's bottom row: `+` and, while Plan mode
 * is on, its tile; then the model and its effort (truncating as the box
 * narrows), then the permission level, voice and send. The selectors take
 * the chat composer's look (no chevrons, the effort panel with fast mode, the
 * permission named). Plugins, commands/skills, scheduling, Plan mode and
 * Pipeline live in the `+` menu.
 * Project and branch context remain above—not inside—the composer.
 */
export function HomeComposerControls({
  onAttachWorkflow,
  hintDraftRevision = 0,
  composerMenu,
  searchFiles,
  onSelectFile,
  composerActionScope,
  editor,
  disabled,
  targetPending = false,
  botTarget = false,
  shortcutEnabled,
  onSend,
  sendSpokenTurn,
  billingSendGuardRef,
  onEditorExternallyChanged,
  commands,
  commandsRefreshing,
  isCodex,
  onSelectCommand,
  composerBoxRef,
  onVoiceRecordingChange,
  onPlanModeHintChange,
  voiceDestinationKey,
}: HomeComposerControlsProps): JSX.Element {
  const providerAvailability = useProviderAvailability();

  const {
    workspaceId,
    draftGeneration,
    mode,
    selectedWorkflow,
    model,
    modelSelectionMode,
    setModelSelectionMode,
    executionHarness,
    thinkingLevel,
    speed,
    fastMode,
    planMode,
    approvalMode,
    pluginSelections,
    selectedRepoId,
    attachments,
    cloudFiles,
    pendingAttachmentImportIds,
    text,
    isSending,
    scheduledSendDraft,
    setModel,
    setThinkingLevel,
    setSpeed,
    cycleThinkingLevel,
    togglePlanMode,
    setApprovalMode,
    setPluginSelections,
    addAttachments,
    removeAttachment,
    addCloudFiles,
    removeCloudFile,
    setSendError,
    loadDiscovery,
    setScheduledSendDraft,
  } = useHomeComposerStore(
    useShallow((s) => ({
      workspaceId: s.workspaceId,
      draftGeneration: s.draftGeneration,
      mode: s.mode,
      selectedWorkflow: s.selectedWorkflow,
      model: s.model,
      modelSelectionMode: s.modelSelectionMode,
      setModelSelectionMode: s.setModelSelectionMode,
      executionHarness: s.executionHarness,
      thinkingLevel: s.thinkingLevel,
      speed: s.speed,
      fastMode: s.fastMode,
      planMode: s.planMode,
      approvalMode: s.approvalMode,
      pluginSelections: s.pluginSelections,
      selectedRepoId: s.selectedRepoId,
      attachments: s.attachments,
      cloudFiles: s.cloudFiles,
      pendingAttachmentImportIds: s.pendingAttachmentImportIds,
      text: s.text,
      isSending: s.isSending,
      scheduledSendDraft: s.scheduledSendDraft,
      setModel: s.setModel,
      setThinkingLevel: s.setThinkingLevel,
      setSpeed: s.setSpeed,
      cycleThinkingLevel: s.cycleThinkingLevel,
      togglePlanMode: s.togglePlanMode,
      setApprovalMode: s.setApprovalMode,
      setPluginSelections: s.setPluginSelections,
      addAttachments: s.addAttachments,
      removeAttachment: s.removeAttachment,
      addCloudFiles: s.addCloudFiles,
      removeCloudFile: s.removeCloudFile,
      setSendError: s.setSendError,
      loadDiscovery: s.loadDiscovery,
      setScheduledSendDraft: s.setScheduledSendDraft,
    })),
  );

  const [commandModelPickerOpenSignal, setCommandModelPickerOpenSignal] =
    useState(0);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [linearPickerOpen, setLinearPickerOpen] = useState(false);
  const [pluginsModalOpen, setPluginsModalOpen] = useState(false);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);

  const isCowork = workspaceId !== null && isCoworkChatTarget(workspaceId);
  // A cloud project's chat takes the web core's default model and its own
  // settings once it opens; nothing here is read for it, and no local IPC
  // carries its id (CAN-6757).
  const cloudTarget = isHomeCloudTarget(workspaceId);
  const autoRouting = useAutoModelRoutingAvailability();
  const autoSelected = modelSelectionMode === 'auto';
  const handleSelectAuto = useCallback((): void => {
    setModelSelectionMode('auto');
  }, [setModelSelectionMode]);
  const autoPickerOption = useMemo(() => {
    if (!autoRouting.offered) return undefined;
    return {
      selected: autoSelected,
      onSelect: handleSelectAuto,
      ...(autoRouting.unavailableReason
        ? { unavailableReason: autoRouting.unavailableReason }
        : {}),
      ...(autoRouting.unavailableAction
        ? { unavailableAction: autoRouting.unavailableAction }
        : {}),
    };
  }, [
    autoRouting.offered,
    autoRouting.unavailableAction,
    autoRouting.unavailableReason,
    autoSelected,
    handleSelectAuto,
  ]);
  const isChatMode = mode === 'chat';

  // ⌥M / ⌥T (ECW-7984 follow-up). The standalone and embedded Home surfaces
  // can be mounted concurrently; only the standalone page is visible while
  // the global handler emits the `home` scope.
  const composerShortcutTarget = useMemo(
    (): ComposerShortcutScope | null =>
      isChatMode && shortcutEnabled ? { scope: 'home' } : null,
    [isChatMode, shortcutEnabled],
  );

  const effectiveSettings = useHomeEffectiveModelSettings(
    workspaceId,
    model,
    thinkingLevel,
  );
  const {
    model: effectiveModel,
    thinkingLevel: effectiveThinkingLevel,
    supportedThinkingLevels,
  } = effectiveSettings;
  // `effectiveSettings` is re-resolved whenever the defaults' inputs change,
  // so it stands in for them here.
  const inheritedDefaultModel = useMemo(
    () => resolveHomeEffectiveDefaults(workspaceId).model,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspaceId, effectiveSettings],
  );
  // Home has no chat yet: a model's billing menu sets the billing the next
  // chat starts with, the same value a credits pick used to remember.
  // Read through the same seed helper the new chat uses, so a remembered AI
  // Credits choice at a settled zero balance neither seeds the chat nor
  // claims credits routing here; the stored choice applies again once
  // credits are eligible. The lane facts subscription re-renders this when
  // credits eligibility settles; the helper is a cheap read.
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const homeModelDefaults = useChatStore((s) => s.modelDefaults);
  const nextChatBilling = rememberedBillingSeed(homeModelDefaults);
  // Home obeys the same eligibility as an existing chat. A remembered explicit
  // subscription choice stays honored; a fresh signed-out choice cannot bypass
  // the credits lock merely because its chat has not been created (CAN-5349).
  // In routing mode `off` without a remembered credits choice, a sign-out is
  // not consent: the picker shows the No billing source lock and its sign-in
  // remedy, and the chat this creates shows the banner (CAN-7062) unless the
  // default lane seeds it onto AI Credits (a known gap). Home has no banner of
  // its own.
  const { routingMode: aiCreditsRoutingMode } = useAiCreditsUsage();
  const billingProvider = getProviderForModel(effectiveModel) ?? 'claude';
  const billingResolution = resolveChatBillingFramework({
    model: effectiveModel,
    provider: billingProvider,
    availability: providerAvailability[billingProvider],
    aiCreditsRoutingActive: nextChatBilling === 'ai-credits',
    subscriptionBillingOverride: nextChatBilling === 'subscription',
    routingActiveForChat: false,
    aiCreditsRoutingMode,
  });
  // Same rule as `ChatInput`'s billing send block: a Claude or Codex model
  // under the No billing source lock with no spendable credits. Home has no
  // banner, so a blocked send opens the model picker, which shows the lock
  // and its remedies; the draft stays.
  // A confirmed lane dead end blocks too, as in `ChatInput` (plan fix 5).
  // Home has no notice to say "contact your admin", so a policy dead end
  // also opens the picker, which shows what the policy allows.
  const laneDeadEnd = useMemo(
    (): boolean =>
      workspaceId !== null &&
      !cloudTarget &&
      resolveLaneForTarget(workspaceId, homeModelDefaults)?.outcome ===
        'no-dispatchable-model',
    // The lane and model fact versions stand for module-level runtimes the
    // resolver reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      workspaceId,
      cloudTarget,
      homeModelDefaults,
      laneFactsVersion,
      modelFactsVersion,
    ],
  );
  const billingSendBlocked =
    isChatMode &&
    !cloudTarget &&
    (billingProvider === 'claude' || billingProvider === 'codex') &&
    getProviderForModel(effectiveModel) === billingProvider &&
    !isOrgGatewayRoute(effectiveModel) &&
    ((billingResolution.lockKind === 'no-billing-source' &&
      providerAvailability[billingProvider].creditsEligible !== true) ||
      laneDeadEnd);
  useEffect(() => {
    if (!billingSendGuardRef) return undefined;
    billingSendGuardRef.current = billingSendBlocked
      ? (): boolean => {
          setCommandModelPickerOpenSignal((signal) => signal + 1);
          return true;
        }
      : null;
    return (): void => {
      billingSendGuardRef.current = null;
    };
  }, [billingSendBlocked, billingSendGuardRef]);
  // The exact speed the next chat requests: the staged choice, then the
  // Codex default; `undefined` for providers without a Codex speed.
  const resolvedSpeed = resolveHomeSpeed(
    effectiveModel,
    { speed, fastMode },
    executionHarness,
  );
  const speedControl = useContextualCodexSpeedControl({
    enabled: resolvedSpeed !== undefined && !cloudTarget,
    context: {
      kind: 'home',
      ...(workspaceId && !cloudTarget ? { projectId: workspaceId } : {}),
      billingFramework: nextChatBilling,
      executionHarness:
        executionHarness === 'antigravity' ||
        executionHarness === 'copilot' ||
        executionHarness === 'opencode'
          ? undefined
          : executionHarness,
    },
    route: {
      model: effectiveModel,
      auto: autoSelected,
      capturedHarness: executionHarness,
      aiCreditsRouted: nextChatBilling === 'ai-credits',
    },
  });
  // A model that cannot run Ultra fast steps the draft down to Fast (or
  // Regular) rather than staging a choice the new chat would be refused.
  const downgradedSpeed = useCodexSpeedDowngrade({
    enabled: resolvedSpeed !== undefined,
    speed: resolvedSpeed ?? 'standard',
    control: speedControl,
    apply: setSpeed,
  });
  const effectiveSpeed =
    resolvedSpeed === undefined ? undefined : downgradedSpeed;
  // Quick cycle through the speeds this draft can run: Regular → Fast →
  // Ultra fast, where the route offers it.
  const cycleSpeed = (): void => {
    if (effectiveSpeed === undefined) return;
    setSpeed(nextCodexSpeed(effectiveSpeed, speedControl.states));
  };
  // A model with a single effort level leaves nothing to pick, but keeps its
  // speed toggle in the speed-only panel when it runs fast mode.
  const effortLevelChoice = offersThinkingLevelChoice(supportedThinkingLevels);
  const speedOnlyEffort =
    !effortLevelChoice &&
    supportedThinkingLevels.length === 1 &&
    effectiveSpeed !== undefined;
  const approvalDefaultForWorkspace = useChatStore((s) =>
    workspaceId ? s.approvalDefaultsCache[workspaceId] : undefined,
  );
  const approvalDefaultsGeneration = useSyncExternalStore(
    subscribeApprovalDefaultsGeneration,
    getApprovalDefaultsGeneration,
    getApprovalDefaultsGeneration,
  );
  const [approvalDefaultLookupResult, setApprovalDefaultLookupResult] =
    useState<{
      workspaceId: string;
      requestId: number;
      generation: number;
      mode: ApprovalMode;
    } | null>(null);
  const approvalDefaultSelectionRef = useRef({ workspaceId, requestId: 0 });
  if (approvalDefaultSelectionRef.current.workspaceId !== workspaceId) {
    approvalDefaultSelectionRef.current = {
      workspaceId,
      requestId: approvalDefaultSelectionRef.current.requestId + 1,
    };
  }
  const approvalDefaultRequestId =
    approvalDefaultSelectionRef.current.requestId;
  const settledApprovalDefault =
    approvalDefaultLookupResult?.workspaceId === workspaceId &&
    approvalDefaultLookupResult?.requestId === approvalDefaultRequestId &&
    approvalDefaultLookupResult?.generation === approvalDefaultsGeneration
      ? approvalDefaultLookupResult.mode
      : undefined;
  const effectiveApprovalMode: ApprovalMode | undefined =
    approvalMode ?? approvalDefaultForWorkspace ?? settledApprovalDefault;

  useEffect(() => {
    if (!workspaceId || cloudTarget) return;
    if (workspaceId in useChatStore.getState().approvalDefaultsCache) return;
    let active = true;
    void useChatStore
      .getState()
      .fetchApprovalDefault(workspaceId)
      .then((mode): void => {
        if (
          !active ||
          approvalDefaultsGeneration !== getApprovalDefaultsGeneration()
        ) {
          return;
        }
        setApprovalDefaultLookupResult({
          workspaceId,
          requestId: approvalDefaultRequestId,
          generation: approvalDefaultsGeneration,
          mode,
        });
      });
    return (): void => {
      active = false;
    };
  }, [
    approvalDefaultForWorkspace,
    approvalDefaultRequestId,
    approvalDefaultsGeneration,
    cloudTarget,
    workspaceId,
  ]);
  const sendDisabled = botTarget
    ? disabled || isSending || text.trim().length === 0
    : disabled ||
      isSending ||
      pendingAttachmentImportIds.length > 0 ||
      !workspaceId ||
      !isHomeSendEnabled(mode, text, attachments);
  // Nothing typed or attached: voice mode takes Send's slot (see the
  // trailing controls below), as in the chat composer. This holds in chat
  // mode too, where an empty draft can still start a work area: by design
  // (Daniil, 2026-12-09) Home matches the chat composer, so that blank start
  // is Enter's alone while the box is empty.
  const voiceModePrimary =
    text.trim().length === 0 &&
    attachments.length === 0 &&
    pendingAttachmentImportIds.length === 0 &&
    !isSending &&
    !targetPending;

  // Reload discovery (slash commands, MCP servers) whenever the workspace,
  // branch target, working directory, model provider, or plugin selections
  // change. Complex store values use stable string signatures for
  // dependency-array comparison.
  const branchTarget = useHomeComposerStore((s) => s.branchTarget);
  const branchTargets = useHomeComposerStore((s) => s.branchTargets);
  // `pr`/`linear-issue` intentionally collapse to the `new-worktree` key: like
  // `new-worktree` they discover against the default-branch baseline shadow (no
  // worktree exists yet — see `resolveHomeDiscoveryTarget`), so they reload
  // discovery on the same key.
  const branchTargetKey =
    branchTarget.kind === 'worktree'
      ? `worktree:${branchTarget.worktreeId}`
      : branchTarget.kind === 'branch'
        ? `branch:${branchTarget.branchName}:${String(branchTarget.isRemote)}`
        : 'new-worktree';
  const pluginSelectionsKey = pluginSelectionsSignature(pluginSelections);
  useEffect(() => {
    if (!workspaceId) return;
    void loadDiscovery();
    // `isCodex` (from `useHomeSlashCommands` in `HomeSurface`, already
    // resolved against the EFFECTIVE model per the Task F2 carry-forward
    // fix) distinguishes the discovery providers; the store clears discovery
    // for Cursor without loading any.
  }, [
    workspaceId,
    branchTargetKey,
    selectedRepoId,
    isCodex,
    pluginSelectionsKey,
    loadDiscovery,
  ]);

  // Scheduled sends that provision a new worktree/branch/PR/Linear-issue fire
  // the `worktree_prompt` automation action, and scheduled cowork sends fire
  // `standalone_prompt` — neither carries attachment fields (there is no
  // target chat/worktree to stage them in until fire time) — see homeSend.ts.
  const scheduleDisabledByAttachments =
    attachments.length > 0 &&
    (isCowork ||
      branchTarget.kind === 'new-worktree' ||
      branchTarget.kind === 'branch' ||
      branchTarget.kind === 'pr' ||
      branchTarget.kind === 'linear-issue');

  // A `linear-issue` target whose suggested branch does not exist yet resolves
  // to a create-new-named-branch (`{ branchName }`), which `worktree_prompt`'s
  // persisted wire shape cannot defer to fire time. (`baseBranch` selects
  // ancestry for an otherwise fresh branch; it is not the new branch's name.)
  // The homeSend guard rejects that schedule; disable the control here so the
  // UI communicates it up front. `createOptionsForBranchTarget` returning a
  // `branchName` (vs `existingBranch`/`undefined`) is exactly the create-new case.
  const scheduleDisabledByMissingLinearBranch =
    branchTarget.kind === 'linear-issue' &&
    createOptionsForBranchTarget(branchTarget, branchTargets?.branches ?? [])
      ?.branchName !== undefined;
  const scheduleDisabledByCursor = isCursorModel(effectiveModel);
  const scheduleDisabled =
    scheduleDisabledByCursor ||
    scheduleDisabledByAttachments ||
    scheduleDisabledByMissingLinearBranch;
  const scheduleDisabledDescription = scheduleDisabledByCursor
    ? 'Cursor currently supports interactive chats only. Choose another model to schedule this message.'
    : scheduleDisabledByMissingLinearBranch
      ? 'Scheduling is not available for a Linear issue whose branch does not exist yet. Send now, or pick its PR or an existing branch.'
      : "Attachments (including Linear tickets) aren't supported for scheduled sends to this destination yet";

  useCurrentUiStateReporter('home.controls', {
    executionHarness:
      executionHarness ?? getExecutionHarnessForModel(effectiveModel) ?? null,
    scheduleModalOpen,
    linearPickerOpen,
    pluginsModalOpen,
    scheduleDisabledByAttachments,
    scheduleDisabledByCursor,
  });

  const draftWorktreeId = resolveHomeAttachmentWorktreeId(
    isCowork,
    branchTarget,
  );
  // The media viewer reads a staged video under the scope it was imported
  // into: a branch change keeps the draft's files, so the current target
  // need not be theirs. A restored draft's files have no recorded scope;
  // they read under the draft's current one.
  const attachmentImportTargets = useHomeComposerStore(
    (s) => s.attachmentImportTargets,
  );
  const attachmentViewerTargetFor = useCallback(
    (
      absolutePath: string,
    ): { projectId: string; worktreeId: string } | undefined =>
      attachmentImportTargets[absolutePath] ??
      (workspaceId
        ? { projectId: workspaceId, worktreeId: draftWorktreeId }
        : undefined),
    [attachmentImportTargets, workspaceId, draftWorktreeId],
  );

  // Cloud targets take their own path above the gate; files for this
  // computer need no account.
  const filesGuestGate = useDesktopFilesGuestGate(
    `${workspaceId}/${branchTargetKey}`,
    { requireAccount: false },
  );
  async function handleImportAttachments(): Promise<void> {
    if (cloudTarget) {
      if (disabled) return;
      // Held until Send uploads them to the new task's chat (CAN-6763).
      const picked = await pickCloudAttachmentFiles();
      // The project may have changed while the picker was open.
      if (
        picked.length === 0 ||
        !isHomeCloudTarget(useHomeComposerStore.getState().workspaceId)
      )
        return;
      const problems = addCloudFiles(picked);
      setSendError(problems.length > 0 ? problems.join('\n') : null);
      return;
    }
    if (filesGuestGate.interceptAttachment() || disabled || !workspaceId)
      return;
    const isCurrent = filesGuestGate.captureAccess();
    const importToken = useHomeComposerStore.getState().beginAttachmentImport();
    const target = { projectId: workspaceId, worktreeId: draftWorktreeId };
    try {
      const imported = await importChatAttachments(
        target,
        [],
        undefined,
        isCurrent,
      );
      const store = useHomeComposerStore.getState();
      if (!isCurrent() || store.draftGeneration !== importToken.draftGeneration)
        return;
      addAttachments(imported, target);
      setSendError(null);
    } catch {
      // Surface the failure instead of letting the fire-and-forget `void`
      // swallow it — a rejected import otherwise leaves no UI trace at all.
      if (
        isCurrent() &&
        useHomeComposerStore.getState().draftGeneration ===
          importToken.draftGeneration
      )
        setSendError('Failed to import attachments. Please try again.');
    } finally {
      useHomeComposerStore.getState().finishAttachmentImport(importToken);
    }
  }

  useComposerActions(
    composerActionScope ?? composerShortcutTarget,
    {
      plugins: () => setPluginsModalOpen(true),
      attach: () => {
        void handleImportAttachments();
      },
      model: () => {
        setCommandModelPickerOpenSignal((signal) => signal + 1);
      },
      thinking: cycleThinkingLevel,
      plan: togglePlanMode,
      ...(effectiveSpeed !== undefined ? { fast: cycleSpeed } : {}),
      ...(scheduleDisabled
        ? {}
        : { schedule: (): void => setScheduleModalOpen(true) }),
      pipeline: onAttachWorkflow,
    },
    // Every action here is this computer's (CAN-6757), and none reaches the
    // bot target, which sends text only.
    !disabled && isChatMode && !cloudTarget && !botTarget,
  );

  /**
   * Stages a picked Linear ticket as a snapshot-markdown attachment, using
   * the same draft target `handleImportAttachments` resolves to (the
   * `draftWorktreeId` sentinel dance above). Surfaces failures the same way
   * attachment-import failures are surfaced today.
   */
  async function handleSelectLinearTicket(
    ticket: LinearTicketSearchResult,
  ): Promise<void> {
    if (!workspaceId) return;
    const target = { projectId: workspaceId, worktreeId: draftWorktreeId };
    try {
      await stageLinearTicketAttachment(target, ticket, addAttachments);
      setSendError(null);
    } catch {
      setSendError('Failed to attach Linear ticket. Please try again.');
    }
  }

  // Voice dictation. Same gating as ChatInput: feature-detect on mount and
  // respect the user's dictation preference; the mic button is simply
  // omitted when unsupported so there's no dead affordance.
  const { voiceSupported, voiceEnabledPref } = useVoiceDictationGate();

  const voiceTarget = useMemo(() => createSlateVoiceTarget(editor), [editor]);
  const voice = useVoiceTranscription({
    target: voiceTarget,
    speechModelOffer: { destinationKey: voiceDestinationKey },
    onFinalCommitted: (): void => {
      onEditorExternallyChanged();
    },
  });
  // With no speech model, the mic downloads it in the recording row, then
  // starts the take (CAN-7341).
  const speechModelPrompt = useSpeechModelPrompt({
    voice,
    enabled: voiceSupported && voiceEnabledPref && !disabled,
    resetKey: voiceDestinationKey,
  });

  // Hold ⌃M to dictate (a tap leaves the take running hands-free).
  const holdToDictate = useHoldToDictate(voice, {
    blocked: speechModelPrompt.preparing,
    interceptStart: speechModelPrompt.interceptStart,
  });
  const modelPickerOpenSignal = useComposerShortcutRequests({
    target: composerShortcutTarget,
    onCycleEffort: cycleThinkingLevel,
    ...(voiceSupported && voiceEnabledPref ? holdToDictate : {}),
    enabled: shortcutEnabled && !disabled,
  });
  // Dictation's controls take the toolbar's place while it runs.
  const voiceRecording =
    voice.state === 'connecting' || voice.state === 'listening';
  // Voice mode on Home (CAN-8468): there is no chat yet, so the first
  // finished turn is sent as Home sends typed text, and voice mode carries
  // on in the chat it opens. Not for a cloud task, whose chat isn't on this
  // computer.
  const voiceMode = useComposerVoiceMode(null, !cloudTarget);
  const voiceModeActive = voiceMode?.active === true && !voiceRecording;
  const voiceModeClient = voiceMode?.client;
  useEffect(() => {
    if (!voiceModeClient) return undefined;
    return voiceModeClient.onHomeTurn((text) => {
      voiceTarget.commitFinal(text);
      onEditorExternallyChanged();
      // Before sending: a send can open its chat before it returns.
      voiceModeClient.continueInNextChat();
      // The voice agent waits for this before it promises an answer
      // (CAN-8638): a refused send, or one that fails, says so instead.
      const sending = sendSpokenTurn();
      if (sending === null) {
        voiceModeClient.reportHomeSend('blocked');
        return;
      }
      voiceModeClient.reportHomeSend('started');
      void sending.then(
        (sent) => {
          if (!sent) voiceModeClient.reportHomeSend('blocked');
        },
        () => voiceModeClient.reportHomeSend('blocked'),
      );
    });
  }, [voiceModeClient, voiceTarget, onEditorExternallyChanged, sendSpokenTurn]);
  useEffect(() => {
    if (!voiceRecording) return undefined;
    onVoiceRecordingChange?.(true);
    return (): void => onVoiceRecordingChange?.(false);
  }, [voiceRecording, onVoiceRecordingChange]);
  // The recording row also shows the speech model download a first take
  // waits for.
  const dictationRowShown = voiceRecording || speechModelPrompt.downloading;
  const cancelDictation = useCallback((): void => {
    if (speechModelPrompt.downloading) speechModelPrompt.cancel();
    else void voice.cancel();
  }, [speechModelPrompt.downloading, speechModelPrompt.cancel, voice]);
  // Enter while dictating: stop the take, and send once its words have
  // landed in the draft (the session reports idle after committing them).
  const sendAfterVoiceRef = useRef(false);
  const sendDictation = useCallback((): void => {
    sendAfterVoiceRef.current = true;
    void voice.stop({ send: true });
  }, [voice]);
  useEffect(() => {
    if (!sendAfterVoiceRef.current) return;
    if (voice.state === 'error') {
      sendAfterVoiceRef.current = false;
      return;
    }
    if (voice.state !== 'idle') return;
    sendAfterVoiceRef.current = false;
    onSend();
  }, [voice.state, onSend]);
  useDictationKeys({
    editor,
    active: dictationRowShown,
    recording: voiceRecording,
    menuOpen: composerMenu?.open === true,
    onCancel: cancelDictation,
    onSend: sendDictation,
  });

  // Plan controls retain their existing toggle behavior.
  const handleTogglePlanMode = useCallback((): void => {
    togglePlanMode();
  }, [togglePlanMode]);

  // One provider for the + menu's scope and Plan's presentation: Cursor and
  // Copilot call Plan read-only mode, as in a chat.
  const effectiveProviderType = resolveHomeEffectiveProviderType(
    workspaceId,
    model,
    executionHarness,
  );
  const planReadOnly = isPlanModeReadOnly(effectiveProviderType);
  // While Plan is on, its tile sits beside + and turns it off in one click,
  // as in a chat. Pipeline hides it; Plan stays on for the way back. A narrow
  // box draws it as the glyph alone, at the chat composer's breakpoint.
  const [toolbarElement, setToolbarElement] = useState<HTMLDivElement | null>(
    null,
  );
  const chipsCompact = useComposerChipsCompact(toolbarElement);
  const hintRootRef = useRef<HTMLDivElement>(null);
  const activity = useComposerHintActivity(
    composerBoxRef ?? hintRootRef,
    !disabled,
  );
  const hint = usePlanModeSuggestion({
    suggestionsClaimApi: useSuggestionsClaimApi(),
    text,
    draftKey: `home:${workspaceId}:${selectedRepoId}:${draftGeneration}:${hintDraftRevision}`,
    activationKey: effectiveProviderType,
    planMode,
    planAvailable: isChatMode && !isCowork && !cloudTarget && !disabled,
    planReadOnly,
    pipelineMode: !isChatMode,
    ...activity,
    store: getPlanModeHintStore(),
    onEnablePlanMode: () => {
      const current = useHomeComposerStore.getState();
      if (
        current.workspaceId !== workspaceId ||
        current.mode !== 'chat' ||
        resolveHomeEffectiveProviderType(
          current.workspaceId,
          current.model,
          current.executionHarness,
        ) !== effectiveProviderType
      )
        return false;
      if (!current.planMode) current.togglePlanMode();
      return useHomeComposerStore.getState().planMode;
    },
    focusComposer: () => focusEditor(editor),
    onShown: () => trackPlanModeHintAction('shown', 'home'),
    onAccepted: () => trackPlanModeHintAction('accepted', 'home'),
    onDismissed: () => trackPlanModeHintAction('dismissed', 'home'),
  });
  // The drawer that holds the tip belongs to the surface, outside this box.
  const { visible: hintVisible, pending: hintPending } = hint;
  const { accept: acceptHint, dismiss: dismissHint } = hint;
  useEffect(() => {
    onPlanModeHintChange?.({
      visible: hintVisible,
      pending: hintPending,
      accept: acceptHint,
      dismiss: dismissHint,
    });
  }, [onPlanModeHintChange, hintVisible, hintPending, acceptHint, dismissHint]);
  useEffect(
    () => (): void => onPlanModeHintChange?.(null),
    [onPlanModeHintChange],
  );
  const planChip =
    isChatMode && planMode && !cloudTarget && !botTarget
      ? buildPlanModeChip({
          readOnly: planReadOnly,
          compact: chipsCompact,
          disabled,
          dataTestId: 'home-plan-mode-inline-button',
          onDisable: (): void => {
            handleTogglePlanMode();
            focusEditor(editor);
          },
        })
      : null;
  // Cowork runs task workflows in its folder, not a worktree.
  const workflowScope: PipelineExecutionScope =
    workspaceId !== null && isCoworkChatTarget(workspaceId)
      ? 'directory'
      : 'worktree';
  // Home stays mounted while hidden: coming back from Workflows checks the
  // attached workflow again.
  const activePage = useNavigationStore((s) => s.activePage);
  useDropUnfitWorkflowPick(selectedWorkflow, workflowScope, activePage);
  // Workflow mode names the workflow Send runs, beside + (CAN-7261).
  const workflowChipNameId = useId();
  const workflowChip =
    mode === 'pipeline' && !cloudTarget
      ? buildWorkflowChip({
          workflowName: selectedWorkflow?.name ?? null,
          compact: chipsCompact,
          disabled,
          descriptionId: workflowChipNameId,
          dataTestId: 'home-workflow-chip',
          onDisable: (): void => {
            useHomeComposerStore.getState().setMode('chat');
            focusEditor(editor);
          },
        })
      : null;

  return (
    <>
      {/* Measures visibility when the surface passes no composer box. */}
      <div ref={hintRootRef} />
      {attachments.length > 0 && (
        <AttachmentPillCarousel
          attachments={attachments}
          onRemove={removeAttachment}
          viewerTargetFor={attachmentViewerTargetFor}
        />
      )}
      {cloudTarget && (
        // The web composer's row for files staged before they upload.
        <PendingAttachmentRow
          attachments={cloudFiles.map(({ id, file }) => ({
            localId: id,
            filename: file.name,
            state: 'staged' as const,
          }))}
          onRemove={removeCloudFile}
          // Nothing here has failed yet: a held file has no retry.
          onRetry={(): void => undefined}
        />
      )}

      {/* Dictation's controls replace the toolbar, as in the chat composer;
          its words show at the caret in the text above. */}
      {voiceModeActive && voiceMode !== null ? (
        <ComposerVoiceModeSurface voiceMode={voiceMode} />
      ) : dictationRowShown ? (
        <DictationComposerRow
          phase={
            speechModelPrompt.downloading
              ? 'preparing'
              : voice.finishing
                ? 'finishing'
                : voice.state === 'listening'
                  ? 'listening'
                  : 'starting'
          }
          percent={speechModelPrompt.percent}
          readLevel={voice.readLevel}
          inline={false}
          onCancel={cancelDictation}
          onAccept={(): void => void voice.stop()}
        />
      ) : (
        <div
          ref={setToolbarElement}
          data-testid="home-composer-toolbar"
          className="flex items-center justify-between gap-2 p-2"
        >
          {/* Every other + row reads or stages something on this computer
              (plugins, Linear, schedule, plan, workflow), so a cloud project
              offers only files, which upload to its chat at Send (CAN-6763);
              its chat has the rest once it opens. */}
          {cloudTarget && (
            <ComposerPlusMenu
              onPickAttachment={(): void => void handleImportAttachments()}
              disabled={disabled}
              placement="bottom-left"
              allowFlip={false}
              dataTestIdPrefix="home-composer"
              triggerRef={plusTriggerRef}
              capsuleTrigger
            />
          )}
          {!cloudTarget && !botTarget && (
            <HomeComposerActionMenu
              composerMenu={composerMenu}
              searchFiles={searchFiles}
              onSelectFile={onSelectFile}
              disabled={disabled}
              isChatMode={isChatMode}
              isCodex={isCodex}
              planMode={planMode}
              planReadOnly={planReadOnly}
              selectedWorkflow={selectedWorkflow}
              onAttachWorkflow={onAttachWorkflow}
              triggerRef={plusTriggerRef}
              hasPluginSelections={
                (pluginSelections?.collectionIds.length ?? 0) > 0 ||
                (pluginSelections?.skillRefs.length ?? 0) > 0 ||
                (pluginSelections?.pluginRefs.length ?? 0) > 0 ||
                (pluginSelections?.mcpServerRefs?.length ?? 0) > 0
              }
              commands={commands}
              discoveryLoading={commandsRefreshing}
              onSelectCommand={onSelectCommand}
              onPickAttachment={(): void => void handleImportAttachments()}
              onPickLinear={() => setLinearPickerOpen(true)}
              pluginSelections={pluginSelections ?? undefined}
              providerScope={effectiveProviderType ?? 'mixed'}
              onSelectPlugin={(ref, { label, enabled }): void => {
                composerMenu?.insertPlugin({ ...ref, label });
                if (enabled) return;
                // Merge into the store's live draft, not this render's snapshot.
                setPluginSelections(
                  mergeChatPluginSelections(
                    useHomeComposerStore.getState().pluginSelections ??
                      createEmptySelections(),
                    { ...createEmptySelections(), pluginRefs: [ref] },
                  ),
                );
              }}
              onOpenPlugins={() => setPluginsModalOpen(true)}
              onTogglePlanMode={handleTogglePlanMode}
              scheduleDisabled={scheduleDisabled}
              scheduleDisabledDescription={scheduleDisabledDescription}
              onOpenSchedule={() => setScheduleModalOpen(true)}
            />
          )}
          {planChip ? (
            <div className="flex shrink-0 items-center">
              <ChatComposerToolbarChip {...planChip} />
            </div>
          ) : null}
          {workflowChip ? (
            <div className="flex min-w-0 shrink items-center">
              <ChatComposerToolbarChip {...workflowChip} />
              <WorkflowChipDescription
                id={workflowChipNameId}
                workflowName={selectedWorkflow?.name ?? null}
              />
            </div>
          ) : null}

          {/* The task settings sit in the box: the model and its effort
                after +, truncating as the box narrows; the permission level
                before voice and send. */}
          <div
            data-testid="home-composer-settings"
            className="flex min-w-0 flex-1 items-center gap-0"
          >
            {isChatMode && !cloudTarget && !botTarget && (
              <>
                <div
                  // Nothing on the row collapses: the model name truncates as
                  // the row narrows, its icon folding away at the first ellipsis.
                  className="relative flex min-w-0 items-center"
                >
                  <ModelPicker
                    key={draftGeneration}
                    recoveryTarget={homeModelRecoveryTarget(
                      useHomeComposerStore.getState,
                    )}
                    browserLayout="harnesses"
                    allowAntigravity={Boolean(workspaceId)}
                    allowCursor={Boolean(workspaceId)}
                    allowCopilot={Boolean(workspaceId)}
                    allowOpenCode={Boolean(workspaceId)}
                    currentModel={effectiveModel}
                    inheritedDefaultModel={inheritedDefaultModel}
                    executionHarness={executionHarness}
                    executionHarnessExplicitlyChosen={
                      executionHarness !== undefined
                    }
                    onModelChange={(
                      selectedModel,
                      billingFramework,
                      harness,
                    ): void => {
                      setModel(selectedModel, billingFramework, harness);
                    }}
                    aiCreditsRoutingMode={aiCreditsRoutingMode}
                    billing={{
                      value: billingResolution.framework ?? nextChatBilling,
                      provider: billingProvider,
                      disabled: billingResolution.toggleDisabled,
                      lockedReason: billingResolution.lockedReason,
                      lockKind: billingResolution.lockKind,
                      onChange: (framework): void =>
                        useChatStore
                          .getState()
                          .rememberBillingFramework(framework),
                    }}
                    {...(autoPickerOption ? { auto: autoPickerOption } : {})}
                    providerAvailability={providerAvailability}
                    disabled={disabled}
                    capsule
                    allowTriggerShrink
                    foldTriggerIconWhenTight
                    foldTriggerIconOnTruncate
                    hideTriggerChevron
                    {...(composerBoxRef
                      ? {
                          menuAlignRef: composerBoxRef,
                          menuAlignEdge: 'left' as const,
                        }
                      : {})}
                    openSignal={
                      modelPickerOpenSignal + commandModelPickerOpenSignal
                    }
                    onRestoreFocus={(): void => {
                      // Restore after the floating menu finishes focusing its trigger.
                      requestAnimationFrame(() => focusEditor(editor));
                    }}
                    triggerTooltip="Model for this task"
                  />
                </div>
                {/* Tri-state contract: an explicit empty supported set
                      means the model does not think, so the control is
                      hidden entirely (matching the web composer). A single
                      level leaves nothing to pick, so only its speed shows,
                      when it has one. An absent declaration already resolved
                      to the provider fallback upstream. */}
                {(effortLevelChoice || speedOnlyEffort) && (
                  <ThinkingLevelPanelPicker
                    testId="home-thinking-level-button"
                    speedOnly={speedOnlyEffort}
                    // Every level the model declares, None and Low
                    // included.
                    value={effectiveThinkingLevel}
                    supportedLevels={supportedThinkingLevels}
                    includeLow
                    onChange={(next): void => {
                      if (next !== undefined) setThinkingLevel(next);
                    }}
                    disabled={disabled}
                    allowTriggerShrink
                    hideTriggerChevron
                    // Opens over its own trigger, 8px left of its edge.
                    menuAlignEdge="left"
                    menuAlignOffset={-8}
                    // Fast mode rides in the effort panel, for models that
                    // offer it; Ultra fast is its third, purple state.
                    {...(effectiveSpeed !== undefined
                      ? {
                          fastMode: {
                            on: effectiveSpeed !== 'standard',
                            ultra: effectiveSpeed === 'ultrafast',
                            disabled,
                            onToggle: cycleSpeed,
                          },
                        }
                      : {})}
                  />
                )}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {isChatMode && !cloudTarget && !botTarget && (
              <>
                {effectiveApprovalMode ? (
                  <ApprovalModePicker
                    mode={effectiveApprovalMode}
                    onChange={setApprovalMode}
                    disabled={disabled}
                    hideTriggerIcon
                    hideTriggerChevron
                    {...(composerBoxRef
                      ? {
                          menuAlignRef: composerBoxRef,
                          menuAlignEdge: 'right' as const,
                        }
                      : {})}
                  />
                ) : workspaceId ? (
                  <span
                    role="status"
                    aria-label="Loading tool approval mode"
                    data-testid="home-approval-mode-loading"
                    className="inline-flex h-5 w-11 shrink-0 items-center justify-center"
                  >
                    <LoadingSpinner decorative tone="tertiary" />
                  </span>
                ) : null}
              </>
            )}
            {/* As in the chat composer: with an empty box voice mode is the
                primary action, in Send's slot and Send's look, and typing
                swaps that slot to Send, so voice mode leaves the row. The
                microphone stays quiet in place. */}
            <div className="flex shrink-0 items-center empty:hidden">
              {voiceSupported && voiceEnabledPref && (
                <VoiceInputButton
                  state={voice.state}
                  error={voice.error}
                  onStart={(): void => {
                    if (!speechModelPrompt.interceptStart()) void voice.start();
                  }}
                  onStop={(): void => void voice.stop()}
                  disabled={disabled}
                  capsule
                  shortcut={DICTATION_SHORTCUT_LABEL}
                  preparing={speechModelPrompt.preparing}
                />
              )}
            </div>
            {voiceMode !== null && voiceModePrimary ? (
              <ComposerVoiceModeButton
                voiceMode={voiceMode}
                disabled={disabled}
                primary
              />
            ) : (
              <ComposerSendButton
                kind="send"
                onSend={onSend}
                disabled={sendDisabled}
                pending={targetPending}
                {...(targetPending
                  ? { blockedReason: 'Setting up Chats…' }
                  : {})}
                dataTestId="home-send-button"
              />
            )}
          </div>
        </div>
      )}

      <VoiceDictationErrorModal
        guidance={voice.errorGuidance}
        onDismiss={voice.dismissError}
      />

      {pluginsModalOpen && (
        <ChatPluginsModal
          restoreFocusRef={plusTriggerRef}
          effectiveProviderType={
            effectiveModel === 'cursor-default' ? 'cursor' : undefined
          }
          initial={pluginSelections ?? createEmptySelections()}
          onSave={(selections: ChatTabPluginSelections) => {
            setPluginSelections(selections);
            setPluginsModalOpen(false);
          }}
          onClose={() => setPluginsModalOpen(false)}
        />
      )}

      {scheduleModalOpen && (
        <ScheduleMessageModal
          initialRunAt={scheduledSendDraft?.runAt}
          onCancel={(): void => setScheduleModalOpen(false)}
          onSave={(runAtIso: string): void => {
            setScheduledSendDraft({ runAt: runAtIso });
            setScheduleModalOpen(false);
          }}
        />
      )}

      {linearPickerOpen && (
        <LinearTicketPickerModal
          onSelect={(ticket): void => void handleSelectLinearTicket(ticket)}
          onClose={() => setLinearPickerOpen(false)}
        />
      )}
    </>
  );
}
