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
  useLayoutEffect,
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
import { stageIssueAttachment } from '@/lib/issueAttachmentStaging';
import {
  issueSnapshotNoun,
  issueTrackerLabel,
  type IssueTrackerIssueSummary,
} from '@canopy/protocol/issue-trackers';
import { useOfferedIssueTrackers } from '@/lib/offeredIssueTrackers';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { resolveChatBillingFramework } from '@/lib/chatBillingFramework';
import { HOME_BILLING_KEY, showBillingSource } from '@/lib/pressedBilling';
import { useAccountProxyRoutes } from '@/stores/accountProxyStore';
import {
  useDictationSend,
  useVoiceTranscription,
} from '@/hooks/useVoiceTranscription';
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
import { IssueAttachPicker } from '@/components/shared/issue-trackers/IssueAttachPicker';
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
  planAvailable: boolean;
  planMode: boolean;
  planReadOnly: boolean;
  selectedWorkflow: HomeSelectedWorkflow | null;
  onAttachWorkflow: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  hasPluginSelections: boolean;
  commands: SlashCommandData[];
  discoveryLoading: boolean;
  onSelectCommand: (cmd: SlashCommandData) => void;
  onPickAttachment: () => void;
  onPickIssue: () => void;
  issueProjectId: string | null;
  onOpenPlugins: () => void;
  pluginSelections: ComposerPlusMenuProps['pluginSelections'];
  onSelectPlugin: ComposerPlusMenuProps['onSelectPlugin'];
  providerScope: ComposerPlusMenuProps['providerScope'];
  onTogglePlanMode: () => void;
  scheduleDisabled: boolean;
  scheduleDisabledDescription: string;
  onOpenSchedule: () => void;
}

function HomeComposerActionMenu({
  composerMenu,
  searchFiles,
  onSelectFile,
  disabled,
  isChatMode,
  planAvailable,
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
  onPickIssue,
  issueProjectId,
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

  const pipelineItem = buildWorkflowMenuItem({
    attachedName: selectedWorkflow?.name ?? null,
    onOpen: onAttachWorkflow,
    dataTestId: 'home-pipeline-mode-button',
  });
  const chatItems = isChatMode
    ? [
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
        ...(planAvailable
          ? [
              {
                id: 'plan-mode',
                label: planReadOnly ? 'Read-only mode' : 'Plan mode',
                description: planMode
                  ? 'Turn plan mode off'
                  : 'Turn plan mode on',
                value: planMode ? 'On' : undefined,
                icon: <PlanModeIcon size="sm" active={planMode} />,
                onSelect: onTogglePlanMode,
                ariaChecked: planMode,
                dataTestId: 'home-plan-mode-button',
              },
            ]
          : []),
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
        onPickIssue={onPickIssue}
        issueProjectId={issueProjectId}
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
        capsuleTrigger
      />
    </div>
  );
}

export type HomeSendAttempt = Promise<boolean> | null;

export interface HomeComposerControlsProps {
  onAttachWorkflow: () => void;
  hintDraftRevision?: number;
  composerMenu?: ComposerMenuController;
  searchFiles?: (query: string) => FileMentionOption[];
  onSelectFile?: (file: FileMentionOption) => void;

  composerActionScope?: ComposerShortcutScope;
  editor: ChatEditor;
  disabled: boolean;
  targetPending?: boolean;
  botTarget?: boolean;
  shortcutEnabled: boolean;
  onSend: () => void;
  sendSpokenTurn: () => HomeSendAttempt;
  billingSendGuardRef?: MutableRefObject<(() => boolean) | null>;
  onEditorExternallyChanged: () => void;
  commands: SlashCommandData[];
  commandsRefreshing: boolean;
  isCodex: boolean;
  onSelectCommand: (cmd: SlashCommandData) => void;
  composerBoxRef?: RefObject<HTMLElement | null>;
  onVoiceRecordingChange?: (recording: boolean) => void;
  onPlanModeHintChange?: (hint: PlanModeSuggestion | null) => void;
  voiceDestinationKey: string;
}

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
  const [issuePickerOpen, setIssuePickerOpen] = useState(false);
  const [pluginsModalOpen, setPluginsModalOpen] = useState(false);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);

  const isCowork = workspaceId !== null && isCoworkChatTarget(workspaceId);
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
  const inheritedDefaultModel = useMemo(
    () => resolveHomeEffectiveDefaults(workspaceId).model,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspaceId, effectiveSettings],
  );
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
  const { routingMode: aiCreditsRoutingMode } = useAiCreditsUsage();
  const billingProvider = getProviderForModel(effectiveModel) ?? 'claude';
  const accountProxyRoutes = useAccountProxyRoutes({
    providerType: billingProvider,
    model: effectiveModel,
  });
  const billingResolution = resolveChatBillingFramework({
    model: effectiveModel,
    provider: billingProvider,
    availability: providerAvailability[billingProvider],
    aiCreditsRoutingActive: nextChatBilling === 'ai-credits',
    subscriptionBillingOverride: nextChatBilling === 'subscription',
    routingActiveForChat: false,
    aiCreditsRoutingMode,
    accountProxyRoutes,
  });
  useLayoutEffect(
    () => showBillingSource(HOME_BILLING_KEY, billingResolution.source),
    [billingResolution.source],
  );
  const laneDeadEnd = useMemo(
    (): boolean =>
      workspaceId !== null &&
      !cloudTarget &&
      resolveLaneForTarget(workspaceId, homeModelDefaults)?.outcome ===
        'no-dispatchable-model',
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
  const downgradedSpeed = useCodexSpeedDowngrade({
    enabled: resolvedSpeed !== undefined,
    speed: resolvedSpeed ?? 'standard',
    control: speedControl,
    apply: setSpeed,
  });
  const effectiveSpeed =
    resolvedSpeed === undefined ? undefined : downgradedSpeed;
  const cycleSpeed = (): void => {
    if (effectiveSpeed === undefined) return;
    setSpeed(nextCodexSpeed(effectiveSpeed, speedControl.states));
  };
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
  const voiceModePrimary =
    text.trim().length === 0 &&
    attachments.length === 0 &&
    pendingAttachmentImportIds.length === 0 &&
    !isSending &&
    !targetPending;

  const branchTarget = useHomeComposerStore((s) => s.branchTarget);
  const branchTargets = useHomeComposerStore((s) => s.branchTargets);
  const offeredTrackers = useOfferedIssueTrackers();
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
  }, [
    workspaceId,
    branchTargetKey,
    selectedRepoId,
    isCodex,
    pluginSelectionsKey,
    loadDiscovery,
  ]);

  const scheduleDisabledByAttachments =
    attachments.length > 0 &&
    (isCowork ||
      branchTarget.kind === 'new-worktree' ||
      branchTarget.kind === 'branch' ||
      branchTarget.kind === 'pr' ||
      branchTarget.kind === 'issue');

  const scheduleDisabledByMissingIssueBranch =
    branchTarget.kind === 'issue' &&
    createOptionsForBranchTarget(branchTarget, branchTargets?.branches ?? [])
      ?.branchName !== undefined;
  const scheduleDisabledByCursor = isCursorModel(effectiveModel);
  const scheduleDisabled =
    scheduleDisabledByCursor ||
    scheduleDisabledByAttachments ||
    scheduleDisabledByMissingIssueBranch;
  const scheduleDisabledDescription = scheduleDisabledByCursor
    ? 'Cursor currently supports interactive chats only. Choose another model to schedule this message.'
    : branchTarget.kind === 'issue' && scheduleDisabledByMissingIssueBranch
      ? `Scheduling is not available for a ${issueTrackerLabel(branchTarget.providerId)} issue whose branch does not exist yet. Send now, or pick its PR or an existing branch.`
      : `Attachments (including ${issueSnapshotNoun(offeredTrackers.map((provider) => provider.id))}s) aren't supported for scheduled sends to this destination yet`;

  useCurrentUiStateReporter('home.controls', {
    executionHarness:
      executionHarness ?? getExecutionHarnessForModel(effectiveModel) ?? null,
    scheduleModalOpen,
    issuePickerOpen,
    linearPickerOpen: issuePickerOpen,
    pluginsModalOpen,
    scheduleDisabledByAttachments,
    scheduleDisabledByCursor,
  });

  const draftWorktreeId = resolveHomeAttachmentWorktreeId(
    isCowork,
    branchTarget,
  );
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

  const filesGuestGate = useDesktopFilesGuestGate(
    `${workspaceId}/${branchTargetKey}`,
    { requireAccount: false },
  );
  async function handleImportAttachments(): Promise<void> {
    if (cloudTarget) {
      if (disabled) return;
      const picked = await pickCloudAttachmentFiles();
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
      ...(isCowork ? {} : { plan: togglePlanMode }),
      ...(effectiveSpeed !== undefined ? { fast: cycleSpeed } : {}),
      ...(scheduleDisabled
        ? {}
        : { schedule: (): void => setScheduleModalOpen(true) }),
      pipeline: onAttachWorkflow,
    },
    !disabled && isChatMode && !cloudTarget && !botTarget,
  );

  const issueProjectId = useHomeComposerStore((s) =>
    s.workspaceSelectionExplicit ? s.workspaceId : null,
  );
  const setPickedIssue = useHomeComposerStore((s) => s.setPickedIssue);

  async function handleSelectIssue(
    issue: IssueTrackerIssueSummary,
  ): Promise<void> {
    if (!workspaceId) return;
    const target = { projectId: workspaceId, worktreeId: draftWorktreeId };
    try {
      const attachmentPaths = await stageIssueAttachment(
        target,
        issue,
        addAttachments,
      );
      setPickedIssue({ ...issue, attachmentPaths });
      setSendError(null);
    } catch {
      setSendError(
        `Failed to attach ${issueSnapshotNoun([issue.providerId])}. Please try again.`,
      );
    }
  }

  const { voiceSupported, voiceEnabledPref } = useVoiceDictationGate();

  const voiceTarget = useMemo(() => createSlateVoiceTarget(editor), [editor]);
  const voice = useVoiceTranscription({
    target: voiceTarget,
    destinationKey: voiceDestinationKey,
    speechModelOffer: { destinationKey: voiceDestinationKey },
    onFinalCommitted: (): void => {
      onEditorExternallyChanged();
    },
  });
  const speechModelPrompt = useSpeechModelPrompt({
    voice,
    enabled: voiceSupported && voiceEnabledPref && !disabled,
    resetKey: voiceDestinationKey,
  });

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
  const voiceRecording =
    voice.state === 'connecting' || voice.state === 'listening';
  const voiceMode = useComposerVoiceMode(null, !cloudTarget);
  const voiceModeActive = voiceMode?.active === true && !voiceRecording;
  const voiceModeClient = voiceMode?.client;
  useEffect(() => {
    if (!voiceModeClient) return undefined;
    return voiceModeClient.onHomeTurn((text) => {
      voiceTarget.commitFinal(text);
      onEditorExternallyChanged();
      voiceModeClient.continueInNextChat();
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
  const dictationRowShown = voiceRecording || speechModelPrompt.downloading;
  const cancelDictation = useCallback((): void => {
    if (speechModelPrompt.downloading) speechModelPrompt.cancel();
    else void voice.cancel();
  }, [speechModelPrompt.downloading, speechModelPrompt.cancel, voice]);
  const sendDictation = useDictationSend(voice, voiceDestinationKey, onSend);
  useDictationKeys({
    editor,
    active: dictationRowShown,
    recording: voiceRecording,
    menuOpen: composerMenu?.open === true,
    onCancel: cancelDictation,
    onSend: sendDictation,
  });

  const handleTogglePlanMode = useCallback((): void => {
    togglePlanMode();
  }, [togglePlanMode]);

  const effectiveProviderType = resolveHomeEffectiveProviderType(
    workspaceId,
    model,
    executionHarness,
  );
  const planReadOnly = isPlanModeReadOnly(effectiveProviderType);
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
    isChatMode && planMode && !isCowork && !cloudTarget && !botTarget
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
  const workflowScope: PipelineExecutionScope =
    workspaceId !== null && isCoworkChatTarget(workspaceId)
      ? 'directory'
      : 'worktree';
  const activePage = useNavigationStore((s) => s.activePage);
  useDropUnfitWorkflowPick(selectedWorkflow, workflowScope, activePage);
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
      <div ref={hintRootRef} />
      {attachments.length > 0 && (
        <AttachmentPillCarousel
          attachments={attachments}
          onRemove={removeAttachment}
          viewerTargetFor={attachmentViewerTargetFor}
        />
      )}
      {cloudTarget && (
        <PendingAttachmentRow
          attachments={cloudFiles.map(({ id, file }) => ({
            localId: id,
            filename: file.name,
            state: 'staged' as const,
          }))}
          onRemove={removeCloudFile}
          onRetry={(): void => undefined}
        />
      )}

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
              planAvailable={!isCowork}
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
              onPickIssue={() => setIssuePickerOpen(true)}
              issueProjectId={issueProjectId}
              pluginSelections={pluginSelections ?? undefined}
              providerScope={effectiveProviderType ?? 'mixed'}
              onSelectPlugin={(ref, { label, enabled }): void => {
                composerMenu?.insertPlugin({ ...ref, label });
                if (enabled) return;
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

          <div
            data-testid="home-composer-settings"
            className="flex min-w-0 flex-1 items-center gap-0"
          >
            {isChatMode && !cloudTarget && !botTarget && (
              <>
                <div className="relative flex min-w-0 items-center">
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
                      requestAnimationFrame(() => focusEditor(editor));
                    }}
                    triggerTooltip="Model for this task"
                  />
                </div>
                {(effortLevelChoice || speedOnlyEffort) && (
                  <ThinkingLevelPanelPicker
                    testId="home-thinking-level-button"
                    speedOnly={speedOnlyEffort}
                    value={effectiveThinkingLevel}
                    supportedLevels={supportedThinkingLevels}
                    includeLow
                    onChange={(next): void => {
                      if (next !== undefined) setThinkingLevel(next);
                    }}
                    disabled={disabled}
                    allowTriggerShrink
                    hideTriggerChevron
                    menuAlignEdge="left"
                    menuAlignOffset={-8}
                    {...(effectiveSpeed !== undefined
                      ? {
                          fastMode: {
                            on: effectiveSpeed !== 'standard',
                            ultra: effectiveSpeed === 'ultrafast',
                            disabled,
                            ...(speedControl.ultraFastNote === null
                              ? {}
                              : {
                                  note: {
                                    text: speedControl.ultraFastNote,
                                    checking: speedControl.refreshing,
                                    onCheckAgain: speedControl.refresh,
                                  },
                                }),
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

      {issuePickerOpen && (
        <IssueAttachPicker
          projectId={issueProjectId}
          onSelect={(issue): void => void handleSelectIssue(issue)}
          onClose={() => setIssuePickerOpen(false)}
        />
      )}
    </>
  );
}
