// The automation form's fields: name, enabled, trigger, If Command, target,
// prompt or pipeline, and the notices under them, plus the pipeline picker
// they open. Hosts draw the chrome around it: `ActivityFormPanel` puts it in
// a modal with a footer, and a full-page editor can mount one body per
// section (`fieldGroup`) over the same `FormState`.

import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import {
  AutomationSendAs,
  AutomationSharedWrites,
  withAutomationSendAs,
  withAutomationSharedWrites,
} from '@canopy/ui-app/capability';
import { useAutomationSendAs } from './useAutomationSendAs';
import {
  ANSWER_SAVE_STARTED,
  shownElement,
  touchField,
  useFieldRequests,
} from '@canopy/ui-app/workflows';
import { useAutomationSharedWrites } from './useAutomationSharedWrites';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { AutomationAuthorTargetRequirement } from '@/components/automations/AutomationAuthorTargetRequirement';
import { usePipelineTaskList } from '@/components/automations/usePipelineTaskList';
import { ConfigurationChatComposer } from '@/components/shared/ConfigurationChatComposer';
import { resolveAutomationComposerContext } from '@/lib/configurationComposerTargets';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type {
  ChatInterfaceMode,
  MultiRepoSidebarItem,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/desktop-shared/types';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { canonicalizeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import {
  CHAT_UNIT_LABEL,
  ORCHESTRATOR_LABEL,
  WORKTREE_UNIT_LABEL,
} from '@canopy/protocol';
import { brandText } from '@/lib/brand';
import {
  AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES,
  AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_VAR_NAMES,
  AUTOMATION_IF_CMD_OUTPUT_VAR_NAMES,
  createAutomationPromptVariableToken,
  getAutomationChatRunModeLabel,
  getAutomationIfCommandVariableDefinitions,
  type AutomationChatRunMode,
} from '@canopy/desktop-shared/lib/automations';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type { useProjectsStore } from '@/stores/projectsStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { projectPickerOption } from './projectPickerOption';
import { automationContextNoteMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import type { WorktreeSessionTarget } from '@/components/automations/worktreeSessionPrompt';
import { AutomationSidebarGroupPicker } from '@/components/automations/AutomationSidebarGroupPicker';
import { AutomationPipelineDependenciesField } from './AutomationPipelineDependenciesField';
import { AutomationArtifactRepublishField } from './AutomationArtifactRepublishField';
import {
  PipelineTriggerModal,
  type PipelinePluginCollectionRunContext,
  type PipelineRepoChoice,
} from '@/components/activity/PipelineTriggerModal';
import { usePipelineWorktreeContext } from '@/components/activity/usePipelineWorktreeContext';
import { BrandLogo } from '@/components/BrandLogo';
import { useClaudeTuiChatsEnabled } from '@/lib/claude-tui-chats';
import {
  AppAdvisorIcon,
  ChatIcon,
  PipelineIcon,
  TerminalBorderedIcon,
} from '@canopy/ui-shared/icons';
import type { AutomationScope } from '@/hooks/useAutomationScope';
import { Tooltip } from '@canopy/ui-shared';
import {
  Badge,
  Stack,
  AutomationPipelineTargetFields,
  Button,
  DateField,
  Disclosure,
  ErrorBanner,
  FieldButton,
  FORM_FIELD_LABEL_CLASS,
  FormField,
  type FormFieldControlProps,
  isAutomationPipelineTaskStale,
  Notice,
  NoticeButton,
  SegmentedControl as SharedSegmentedControl,
  Select,
  Surface,
  TextArea,
  TextInput,
  ToggleSwitch,
  FieldError,
  toIsoDateValue,
  type SelectOption,
} from '@canopy/ui-shared/components';
import { buildTimeSlotOptions, passedTimeOn } from '@/lib/timeSlotOptions';
import { BotSchedulePresetPicker } from '@canopy/ui-app/bots';
import {
  scheduleTimeZoneNote,
  type ScheduleRunsIn,
} from '@/lib/scheduleRunsIn';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import { automationDestinationExecutionScope } from '@canopy/pipeline-interop/automation-target';
import type { AutomationTargetResolution } from '@canopy/pipeline-interop/automation-target';
import { SearchableSelect } from '@/components/shared/SearchableSelect';
import {
  AutomationChatTargetPicker,
  AUTOMATION_CHAT_TARGET_INCOMPLETE_ERROR,
  AUTOMATION_CHAT_TARGET_UNAVAILABLE_ERROR,
  type AutomationChatTargetStatus,
} from '@/components/automations/AutomationChatTargetPicker';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { AutomationFormBotField } from './AutomationFormBotField';
import { UsageCheckDestinationField } from './UsageCheckDestinationField';
import {
  applyAppAdvisorActionCategorySelection,
  applyAppAdvisorRunModeSelection,
  applyAutomationFormBot,
  chatTargetStatusAfterBotPick,
  applyChatRunModeSelection,
  applyChatTargetSelection,
  applyGlobalPipelineSelection,
  applyPipelineRunInSelection,
  applyWorkspaceActionSelection,
  automationFormActionCategory,
  automationFormChatRunMode,
  automationFormChatTarget,
  automationFormCustomBotId,
  actionTypeTakesPipelineDependencies,
  automationFormSidebarGroupScope,
  automationSharedWritesTooMany,
  buildAction,
  clearedPipelineSelection,
  displayedPipelineRunIn,
  FUTURE_TIME_ERROR,
  getAutomationWorktreeLabel,
  getPipelineModelAliasBlockingError,
  hasChatAuthoredPayload,
  resolveRepickedSharedPipeline,
  selectedAutomationWorkspaceId,
  usageCheckFormTarget,
  workspaceActionModeForType,
  type ActionCategory,
  type FormState,
  type WorkspaceActionMode,
  withArtifactRepublishForFormChange,
} from './automationFormState';
import {
  scheduleCronPreview,
  scheduleCronSyntaxProblem,
} from '@/lib/scheduleNextRuns';

/**
 * Which fields a body renders. `definition` is everything except the trigger
 * block; `trigger` is the schedule kind, the cron or one-time inputs with the
 * cron generator, and the If Command ("Only run if").
 */
export type ActivityFormFieldGroup = 'all' | 'definition' | 'trigger';

/**
 * Why the form changed. `mount` marks a normalization a field made on its own
 * before the user touched this body (for example the prompt editor settling
 * its value), so a host can take its clean baseline after it. Everything the
 * user does is `user`.
 */
export interface ActivityFormChangeMeta {
  origin: 'mount' | 'user';
}

/** How long cron typing pauses before it's scanned for runs. */
const CRON_SCAN_DELAY_MS = 150;

export interface ActivityFormBodyHandle {
  /**
   * Runs the checks the Save button runs (a pending prompt editor or an
   * unresolved chat destination blocks it), then calls `onSubmit`. Also drops
   * a cron or If Command generation still in flight.
   */
  submit: () => Promise<void>;
}

export interface ActivityFormBodyProps {
  state: FormState;
  saving: boolean;
  /** Every project, so a saved target resolves even outside the context. */
  projects: ReturnType<typeof useProjectsStore.getState>['projects'];
  /**
   * Personal/organization scope (CAN-3448). The Project picker offers only
   * projects in the selected context; omit to offer every project.
   */
  scope?: Pick<
    AutomationScope,
    'context' | 'projectsInContext' | 'labelForWorkspace' | 'memberOfWorkspace'
  > &
    Partial<Pick<AutomationScope, 'ownerLabel'>>;
  /**
   * A failed save (for example, turning on an automation whose target is in
   * another context), shown under the fields. With two bodies mounted, pass it
   * to one of them.
   */
  error?: string | null;
  ownerDocument?: Document;
  onChange: (next: FormState, meta: ActivityFormChangeMeta) => void;
  /** Called by `handleRef.submit()` once the form's own checks pass. */
  onSubmit?: () => void | Promise<void>;
  /** Defaults to `all`. */
  fieldGroup?: ActivityFormFieldGroup;
  /**
   * Whether this body is on screen. A host that keeps it mounted while
   * hidden (another section) passes false: its cron isn't scanned then.
   * Defaults to true.
   */
  active?: boolean;
  /** Defaults to true. A host that shows Enabled itself can hide it here. */
  showEnabledField?: boolean;
  handleRef?: Ref<ActivityFormBodyHandle>;
  /**
   * Whether Save can run, ignoring `saving`: false while the prompt editor is
   * pending or invalid, the chat destination is unresolved, or a pipeline
   * model alias still needs configuring. Reported on mount and on change. A
   * `trigger` body has no such checks and always reports true.
   */
  onSubmitAvailabilityChange?: (canSubmit: boolean) => void;
  /** Whether the visible composer contains a change it couldn't serialize. */
  onUncommittedPromptChange?: (hasUncommittedEdit: boolean) => void;
  /**
   * Draws the host's frame around the fields and notices. Without it they
   * render in a root that carries `data-testid="automations-form-body"`. The
   * pipeline picker always renders after the frame.
   */
  renderFrame?: (content: ReactNode) => ReactNode;
  /**
   * The schedule can't run now, so its next run time doesn't show
   * (CAN-8150). A one-time time in the past still says so.
   */
  hideNextRun?: boolean;
  /**
   * Where the schedule runs, which its times' zone follows: this computer
   * unless the host says otherwise (a workflow schedule moved to the cloud).
   */
  runsIn?: ScheduleRunsIn;
}

/**
 * Chat | Pipeline selector for the `project` action category: a rounded-full
 * bordered pill with a primary-filled active segment and visible labels next
 * to the icons.
 */
interface WorkspaceActionModeControlProps {
  value: WorkspaceActionMode;
  onChange: (value: WorkspaceActionMode) => void;
  disabled?: boolean;
}

const RUNS_ON_THIS_COMPUTER: ScheduleRunsIn = { kind: 'local' };

/** A repeating schedule's times: every quarter hour, plus the one it has. */
function botScheduleTimeOptions(keep: string): SelectOption[] {
  return buildTimeSlotOptions({ keep: [keep] });
}

function WorkspaceActionModeControl({
  value,
  onChange,
  disabled = false,
}: WorkspaceActionModeControlProps): JSX.Element {
  const options: Array<{
    value: WorkspaceActionMode;
    label: string;
    icon: JSX.Element;
  }> = [
    {
      value: 'chat',
      label: CHAT_UNIT_LABEL,
      icon: <ChatIcon size="sm" aria-hidden="true" />,
    },
    {
      value: 'pipeline',
      label: WORKFLOW_ITEM_LABEL,
      icon: <PipelineIcon size="sm" aria-hidden="true" />,
    },
  ];
  return (
    <div className="flex flex-col gap-1 text-xs fg-secondary">
      <span>Type</span>
      <SharedSegmentedControl
        value={value}
        options={options.map((option) => ({
          value: option.value,
          label: option.label,
          leading: option.icon,
          dataTestId: `automations-form-workspace-action-mode-${option.value}`,
        }))}
        onChange={onChange}
        label="Project action type"
        width="content"
        disabled={disabled}
        dataTestId="automations-form-workspace-action-mode"
      />
    </div>
  );
}

function InterfaceModeControl({
  value,
  onChange,
}: {
  value: ChatInterfaceMode | '';
  onChange: (value: ChatInterfaceMode | '') => void;
}): JSX.Element {
  const options: Array<{
    value: ChatInterfaceMode | '';
    label: string;
    icon?: JSX.Element;
  }> = [
    { value: '', label: 'Default' },
    {
      value: 'canopy',
      label: brandText.shortName,
      icon: <BrandLogo width={14} height={14} aria-hidden />,
    },
    {
      value: 'claude-code',
      label: 'Claude Code',
      icon: <TerminalBorderedIcon size="sm" aria-hidden="true" />,
    },
  ];

  return (
    <SharedSegmentedControl
      value={value}
      options={options.map((option) => ({
        value: option.value,
        label: option.label,
        leading: option.icon,
      }))}
      onChange={onChange}
      label="Claude chat mode"
      width="content"
      dataTestId="automations-form-interface-mode"
    />
  );
}

/**
 * The folder a multi-repo project-folder run uses, as main resolves it: the
 * chosen repository, else the project's source root. With neither, the picker
 * preselects the first repository, so discovery starts there.
 */
function projectFolderRepoPath(
  project: Pick<MultiRepoSidebarItem, 'repos' | 'sourceRepoPath'>,
  repoId: string | undefined,
): string | undefined {
  if (repoId && repoId !== WORKSPACE_ROOT_REPO_ID)
    return project.repos.find((repo) => repo.id === repoId)?.repoPath;
  return (
    project.sourceRepoPath ?? (repoId ? undefined : project.repos[0]?.repoPath)
  );
}

/**
 * Resolve the cowork workspace root (managed `home/` or attached external
 * folder) for the pipeline picker's cwd. Returns `undefined` while loading,
 * when no workspace is provided, or when resolution fails.
 */
function useCoworkRootCwd(workspaceId: string | undefined): string | undefined {
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    if (!workspaceId) {
      setCwd(undefined);
      return undefined;
    }
    setCwd(undefined);
    void window.api.homeGetCoworkRoot({ workspaceId }).then(
      (path): void => {
        if (!cancelled) setCwd(path || undefined);
      },
      (): void => {
        if (!cancelled) setCwd(undefined);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [workspaceId]);
  return workspaceId ? cwd : undefined;
}

export function ActivityFormBody({
  state,
  saving,
  projects,
  scope,
  error = null,
  ownerDocument,
  onChange: reportFormChange,
  onSubmit,
  fieldGroup = 'all',
  active = true,
  showEnabledField = true,
  handleRef,
  onSubmitAvailabilityChange,
  onUncommittedPromptChange,
  renderFrame,
  hideNextRun = false,
  runsIn = RUNS_ON_THIS_COMPUTER,
}: ActivityFormBodyProps): JSX.Element {
  // CAN-8014: an action change that leaves the artifact option unavailable
  // also drops its choice, so the disabled option holds no selection. A
  // workflow being picked keeps it until one is chosen.
  const reportChange = useCallback(
    (next: FormState, meta: ActivityFormChangeMeta): void =>
      reportFormChange(withArtifactRepublishForFormChange(next), meta),
    [reportFormChange],
  );
  const showDefinition = fieldGroup !== 'trigger';
  const showTrigger = fieldGroup !== 'definition';
  // Until the user interacts with this body, a change a child field reports
  // on its own is a mount normalization, not an edit.
  const userInteractedRef = useRef(false);
  const markUserInteraction = useCallback((): void => {
    userInteractedRef.current = true;
  }, []);
  const onChange = useCallback(
    (next: FormState): void => reportChange(next, { origin: 'user' }),
    [reportChange],
  );
  const onFieldChange = useCallback(
    (next: FormState): void =>
      reportChange(next, {
        origin: userInteractedRef.current ? 'user' : 'mount',
      }),
    [reportChange],
  );
  const claudeTuiChatsEnabled = useClaudeTuiChatsEnabled();
  const actionCategory = automationFormActionCategory(state);
  const workspaceActionMode = workspaceActionModeForType(state.actionType);
  const selectedWorkspaceId = selectedAutomationWorkspaceId(state);
  const selectedProject = projects.find((p) => p.id === selectedWorkspaceId);
  const pickerProjects = scope?.context ? scope.projectsInContext : projects;
  // A saved target outside the selected context stays selected (never
  // dropped or swapped); the note says where it runs.
  const selectedOutsideContext =
    selectedProject !== undefined &&
    !pickerProjects.some((project) => project.id === selectedProject.id);
  const contextNote =
    scope && selectedProject && selectedOutsideContext
      ? automationContextNoteMessage({
          targetName: getWorkspaceDisplayName(selectedProject),
          targetContext: scope.memberOfWorkspace(selectedProject)
            ? scope.labelForWorkspace(selectedProject)
            : null,
        })
      : null;
  const selectedIsCowork = selectedProject?.type === 'cowork';
  const selectedProjectWorktrees =
    selectedProject && selectedProject.type !== 'cowork'
      ? selectedProject.worktrees
      : [];
  const baseWorktree =
    selectedProjectWorktrees.find((worktree) =>
      isSavedReferenceOfWorktreeRow(worktree, state.baseWorktreeId),
    ) ?? selectedProjectWorktrees[0];
  const isCoworkPipeline =
    state.actionType === 'worktree_pipeline' && selectedIsCowork;
  const isGlobalPipeline = actionCategory === 'global';
  // Where a pipeline on a project runs; a legacy cowork action shows Project
  // folder, which is what it does.
  const pipelineRunIn = displayedPipelineRunIn(state, selectedIsCowork);
  // A task saved before UUID IDs names its worktree by its old ID.
  const pipelineTaskId =
    selectedProjectWorktrees.find((worktree) =>
      isSavedReferenceOfWorktreeRow(worktree, state.pipelineTaskId),
    )?.uuid ?? state.pipelineTaskId;
  const pipelineTaskWorktreeId =
    state.actionType === 'worktree_pipeline' &&
    pipelineRunIn === 'task' &&
    pipelineTaskId
      ? pipelineTaskId
      : undefined;
  // A task run discovers its project pipelines in that task, never another
  // worktree, so the picker waits for a task.
  const pipelineDiscoveryWorktreeId =
    pipelineRunIn === 'task' ? pipelineTaskWorktreeId : baseWorktree?.uuid;
  // The working directory chosen in the open picker, before it is saved.
  const [pickerRepoId, setPickerRepoId] = useState<string | undefined>();
  // A project-folder run on a code project needs no worktree; its project
  // pipelines are discovered in the folder main runs it in: the selected
  // repository on a multi-repo project, else the project's source root.
  const codeProjectFolderCwd =
    state.actionType === 'worktree_pipeline' &&
    pipelineRunIn === 'project' &&
    selectedProject !== undefined &&
    selectedProject.type !== 'cowork'
      ? selectedProject.type === 'single-repo'
        ? selectedProject.repoPath
        : projectFolderRepoPath(
            selectedProject,
            pickerRepoId !== undefined &&
              (pickerRepoId === WORKSPACE_ROOT_REPO_ID ||
                selectedProject.repos.some((repo) => repo.id === pickerRepoId))
              ? pickerRepoId
              : state.repoId,
          )
      : undefined;
  // That run uses one of the project's own repositories, not a worktree's, so
  // it offers them even when the project has no worktree.
  const codeProjectFolderRepoChoices: PipelineRepoChoice[] | undefined =
    state.actionType === 'worktree_pipeline' &&
    pipelineRunIn === 'project' &&
    selectedProject?.type === 'multi-repo'
      ? [
          ...(selectedProject.sourceRepoPath
            ? [
                {
                  repoId: WORKSPACE_ROOT_REPO_ID,
                  repoName: WORKSPACE_ROOT_REPO_NAME,
                },
              ]
            : []),
          ...selectedProject.repos.map((repo) => ({
            repoId: repo.id,
            repoName: repo.name,
          })),
        ]
      : undefined;
  const pipelineExecutionScope = automationDestinationExecutionScope(
    isGlobalPipeline || state.pipelineTargetExplicit
      ? state.pipelineTargetKind
      : undefined,
    selectedProject?.type,
  );
  // The pipeline picker and the prompt editor live in the definition fields,
  // so a trigger-only body skips the reads that feed them.
  const pipelineWorktreeContext = usePipelineWorktreeContext(
    showDefinition &&
      state.actionType === 'worktree_pipeline' &&
      !selectedIsCowork
      ? state.workspaceId
      : undefined,
    showDefinition &&
      state.actionType === 'worktree_pipeline' &&
      !selectedIsCowork
      ? pipelineDiscoveryWorktreeId
      : undefined,
  );
  const coworkRootCwd = useCoworkRootCwd(
    showDefinition && isCoworkPipeline ? state.workspaceId : undefined,
  );
  const pipelineTaskList = usePipelineTaskList(
    showDefinition &&
      state.actionType === 'worktree_pipeline' &&
      pipelineRunIn === 'task'
      ? selectedWorkspaceId || undefined
      : undefined,
  );
  const pipelineTasks = pipelineTaskList.tasks;
  const pipelineTaskStale =
    state.actionType === 'worktree_pipeline' &&
    pipelineRunIn === 'task' &&
    isAutomationPipelineTaskStale(pipelineTaskId, pipelineTasks);
  const ownerLabel =
    scope?.ownerLabel?.(
      state.mode === 'edit'
        ? (state.executionContext ?? 'personal')
        : undefined,
    ) ?? 'Personal';
  // The selected destination's verdict on the picked pipeline. `null` until
  // the action can be built (no pipeline picked yet).
  const [pipelineTargetStatus, setPipelineTargetStatus] = useState<
    AutomationTargetResolution['status'] | null
  >(null);
  // An explicit destination saves only once the picked pipeline is verified
  // to run there; a legacy destination keeps its existing save rules.
  const pipelineTargetBlocked =
    showDefinition &&
    state.actionType === 'worktree_pipeline' &&
    (pipelineTaskStale ||
      ((isGlobalPipeline || state.pipelineTargetExplicit) &&
        (pipelineTargetStatus === 'pending' ||
          pipelineTargetStatus === 'error')));
  const [pipelinePickerOpen, setPipelinePickerOpen] = useState(false);
  const [cronAssistantOpen, setCronAssistantOpen] = useState(false);
  const [cronAssistantText, setCronAssistantText] = useState('');
  const [cronGenerating, setCronGenerating] = useState(false);
  const [cronGenerationWarning, setCronGenerationWarning] = useState<
    string | null
  >(null);
  const [composerPending, setComposerPending] = useState(false);
  const [composerValidity, setComposerValidity] = useState({
    valid: true,
    hasUncommittedEdit: false,
  });
  const showPrompt =
    showDefinition &&
    (state.actionType === 'app_advisor_prompt' ||
      ((state.actionType === 'worktree_prompt' ||
        state.actionType === 'standalone_prompt') &&
        selectedProject !== undefined) ||
      state.actionType === 'worktree_session_prompt');
  const composerBlocked =
    (state.actionType === 'app_advisor_prompt' ||
      workspaceActionMode === 'chat') &&
    (composerPending || !composerValidity.valid);
  const uncommittedPrompt = showPrompt && composerValidity.hasUncommittedEdit;
  useEffect(() => {
    onUncommittedPromptChange?.(uncommittedPrompt);
  }, [onUncommittedPromptChange, uncommittedPrompt]);
  const [sessionPreview, setSessionPreview] = useState<{
    key: string;
    tab: PersistedChatTab;
  }>();
  const sessionTarget =
    showDefinition && state.actionType === 'worktree_session_prompt'
      ? state.worktreeSessionTarget
      : undefined;
  const sessionKey = sessionTarget
    ? `${sessionTarget.workspaceId}/${sessionTarget.worktreeId}/${sessionTarget.chatId}`
    : '';
  useEffect(() => {
    if (
      !sessionTarget?.workspaceId ||
      !sessionTarget.worktreeId ||
      !sessionTarget.chatId ||
      !window.api?.chat?.loadTabs
    )
      return;
    let cancelled = false;
    setSessionPreview(undefined);
    void window.api.chat
      .loadTabs({
        projectId: sessionTarget.workspaceId,
        worktreeId: sessionTarget.worktreeId,
      })
      .then((loaded) => {
        const tab = loaded.tabs.find(
          (entry) =>
            entry.id === sessionTarget.chatId &&
            (entry.kind ?? 'chat') === 'chat' &&
            !entry.readOnly,
        );
        if (!cancelled && tab) setSessionPreview({ key: sessionKey, tab });
      })
      .catch(() => {
        if (!cancelled) setSessionPreview(undefined);
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    sessionKey,
    sessionTarget?.workspaceId,
    sessionTarget?.worktreeId,
    sessionTarget?.chatId,
  ]);
  const previewTab =
    sessionPreview?.key === sessionKey ? sessionPreview.tab : undefined;
  const composerContext = resolveAutomationComposerContext({
    actionType: state.actionType,
    workspaceId: selectedWorkspaceId,
    isCowork: selectedIsCowork,
    baseWorktreeId: state.baseWorktreeId,
    existingWorktreeId: state.existingWorktreeId,
    sessionTarget,
    selectedRepoId: previewTab?.selectedRepoId,
    sessionReady: Boolean(previewTab),
  });
  const [ifCommandOpen, setIfCommandOpen] = useState<boolean>(
    () => state.ifCommand.trim().length > 0,
  );
  const [ifCommandAssistantOpen, setIfCommandAssistantOpen] = useState(false);
  const [ifCommandAssistantText, setIfCommandAssistantText] = useState('');
  const [ifCommandGenerating, setIfCommandGenerating] = useState(false);
  const [ifCommandWarning, setIfCommandWarning] = useState<string | null>(null);
  const latestStateRef = useRef(state);
  // The cron and If command generators' requests: dropped when this form
  // unmounts, a save starts, or their field changes.
  const generations = useFieldRequests();

  useEffect(() => {
    latestStateRef.current = state;
  }, [state]);

  const isWorktreeSessionPrompt =
    state.actionType === 'worktree_session_prompt';
  const sidebarGroupScope = automationFormSidebarGroupScope(state);
  const chatRunMode = automationFormChatRunMode(state);
  // CAN-2937: the read-only gate is keyed on whether the payload was authored
  // from chat, not on the action type, so a form-authored existing-chat
  // automation round-trips and a composer-authored one can still be
  // re-pointed (Run-in + picker stay interactive below).
  const formReadOnly = hasChatAuthoredPayload(state);
  // CAN-8559: the Time field shows a passed one-time moment's reason, so a
  // refused Save's same reason isn't shown again under the form; once a
  // future time is picked, it no longer applies.
  const timeFieldShowsError =
    showTrigger && !formReadOnly && state.triggerKind === 'one_time';
  const shownError =
    error === FUTURE_TIME_ERROR && timeFieldShowsError ? null : error;
  const destinationOnlyEdit = hasChatAuthoredPayload(state);
  // "Send as" for each connector the prompt uses that the person holds
  // several accounts of (CAN-6233): a scheduled run never picks one, so Save
  // waits for a choice. A chat-authored payload can't change its plugins, so
  // it is never held up here; the run's own check still applies.
  const sendAsConnectors = useAutomationSendAs(
    state.pluginSelections,
    previewTab?.pluginSelections,
    showDefinition &&
      (state.actionType === 'app_advisor_prompt' ||
        workspaceActionMode === 'chat'),
  );
  const sendAsBlocked =
    !formReadOnly &&
    sendAsConnectors.some((connector) => connector.value === null);
  // "Allowed write actions" on an organization project's shared connections
  // (CAN-6252): a scheduled run reads from them and writes only through the
  // tools allowed here. It never holds up Save; a list that can't load just
  // offers nothing to allow, so the run writes nothing.
  const sharedWrites = useAutomationSharedWrites(
    selectedProject?.owner,
    showDefinition &&
      (state.actionType === 'standalone_prompt' ||
        state.actionType === 'worktree_prompt' ||
        state.actionType === 'worktree_session_prompt') &&
      selectedProject?.owner?.type === 'organization',
  );
  const isAppAdvisorTarget = actionCategory === 'app_advisor';
  // BOTS-15: with Bots on, the Orchestrator target is any Bot.
  const botsOn = useSharedBotsSnapshot().status === 'ready';
  // A custom Bot starts a new task each run: no Run in choice.
  const customBotId = automationFormCustomBotId(state);
  // The picker's scope: App Advisor Work Entries, or the selected project.
  const chatTargetWorkspaceId = isAppAdvisorTarget
    ? APP_ADVISOR_PROJECT_ID
    : selectedWorkspaceId;
  const showRunInSelector =
    chatRunMode !== undefined &&
    (isAppAdvisorTarget ||
      (actionCategory === 'workspace' &&
        workspaceActionMode === 'chat' &&
        Boolean(selectedProject)));
  const [chatTargetStatus, setChatTargetStatus] =
    useState<AutomationChatTargetStatus>(
      chatRunMode === 'existing_chat' ? 'incomplete' : 'ready',
    );
  // Both non-ready states block Save, but "you have not picked one yet" and
  // "the one you picked is gone" are different problems and read differently.
  // The destination picker is a definition field; a trigger-only body never
  // mounts it, so it never waits on it.
  // CAN-9862: a usage check's destination is read-only, so the picker that
  // reports this status isn't shown for it and never holds up Save.
  const usageCheckTarget = usageCheckFormTarget(state);
  const chatTargetBlocked =
    showDefinition &&
    usageCheckTarget === undefined &&
    chatRunMode === 'existing_chat' &&
    chatTargetStatus !== 'ready';
  const chatTargetBlockingMessage = !chatTargetBlocked
    ? null
    : chatTargetStatus === 'unavailable'
      ? AUTOMATION_CHAT_TARGET_UNAVAILABLE_ERROR
      : AUTOMATION_CHAT_TARGET_INCOMPLETE_ERROR;
  const droppedAttachmentCount =
    (state.attachmentPaths?.length ?? 0) + (state.fileReferences?.length ?? 0);

  // The cron's syntax as it's typed; whether it ever runs, and when next,
  // from one stepped scan once typing pauses, and only while these fields
  // show (CAN-7836 phase 07): a hidden form never scans.
  const cronText = state.triggerKind === 'cron' ? state.cronExpression : null;
  const cronSyntaxError = useMemo(
    () => (cronText === null ? null : scheduleCronSyntaxProblem(cronText)),
    [cronText],
  );
  const scans = showTrigger && active;
  const [cronScan, setCronScan] = useState<{
    readonly expression: string;
    readonly problem: string | null;
    readonly next: number | null;
  } | null>(null);
  useEffect(() => {
    if (!scans || cronText === null || cronSyntaxError !== null)
      return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void scheduleCronPreview(cronText, new Date(), controller.signal, 1).then(
        (worked) => {
          if (controller.signal.aborted || worked === null) return;
          setCronScan({
            expression: cronText,
            problem: worked.problem,
            next: worked.runs[0] ?? null,
          });
        },
      );
    }, CRON_SCAN_DELAY_MS);
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [scans, cronText, cronSyntaxError]);
  const scanned =
    cronText !== null && cronScan?.expression === cronText ? cronScan : null;
  const cronError = cronSyntaxError ?? scanned?.problem ?? null;
  const scannedNext = scanned?.next ?? null;
  const previewDate = useMemo(() => {
    if (state.triggerKind === 'cron')
      return scannedNext === null ? null : new Date(scannedNext);
    if (!state.oneTimeDate || !state.oneTimeTime) return null;
    const dt = new Date(`${state.oneTimeDate}T${state.oneTimeTime}:00`);
    if (Number.isNaN(dt.getTime())) return null;
    return dt;
  }, [scannedNext, state.oneTimeDate, state.oneTimeTime, state.triggerKind]);

  // The time picker lists every quarter hour, plus the time the form opened
  // with and the current one, so a saved time off the quarter hour (9:07)
  // stays selectable. Earlier today has passed: those slots can't be chosen.
  const [openedOneTimeTime, setOpenedOneTimeTime] = useState(state.oneTimeTime);
  if (!openedOneTimeTime && state.oneTimeTime) {
    setOpenedOneTimeTime(state.oneTimeTime);
  }
  const today = toIsoDateValue(new Date());
  const passedOneTimeTime = passedTimeOn(state.oneTimeDate);
  const timeOptions = useMemo(
    () =>
      buildTimeSlotOptions({
        keep: [openedOneTimeTime, state.oneTimeTime],
        passed: passedOneTimeTime,
      }),
    [openedOneTimeTime, passedOneTimeTime, state.oneTimeTime],
  );

  const update = <K extends keyof FormState>(
    key: K,
    value: FormState[K],
  ): void => {
    // A write to the timing or the command, changed or not, drops a
    // generated answer asked for before it.
    if (key === 'cronExpression' || key === 'triggerKind')
      touchField('automation-cron');
    if (key === 'ifCommand') touchField('automation-if-command');
    onChange({ ...state, [key]: value });
  };

  const resolveWorkspaceSelection = (
    id: string,
  ): { id: string; isCowork: boolean } | null => {
    if (!id) return null;
    const project = projects.find((p) => p.id === id);
    if (!project) return null;
    return { id, isCowork: project.type === 'cowork' };
  };

  const handleActionCategoryChange = (category: ActionCategory): void => {
    if (category === actionCategory) return;
    // The Run-in mode carries across targets; an existing destination does
    // not, because worktrees and Work Entries belong to one target.
    if (chatRunMode === 'existing_chat') setChatTargetStatus('incomplete');
    if (category === 'global') {
      onChange(applyGlobalPipelineSelection(state));
      return;
    }
    if (category === 'app_advisor') {
      onChange(
        applyAppAdvisorActionCategorySelection(
          state,
          chatRunMode ?? 'new_chat',
        ),
      );
      return;
    }
    // Re-enter the workspace category in Chat mode, restoring whichever
    // workspace selection survived the round trip through App Advisor. An
    // existing-chat automation parks its workspace on the session target, so
    // that is the third place worth looking.
    // A pipeline with no project stays a pipeline on the chosen project.
    onChange(
      applyWorkspaceActionSelection(
        state,
        isGlobalPipeline ? 'pipeline' : 'chat',
        resolveWorkspaceSelection(
          state.workspaceId ||
            state.chatProjectId ||
            state.worktreeSessionTarget?.workspaceId ||
            '',
        ),
      ),
    );
  };

  const handleWorkspaceChange = (nextId: string): void => {
    if (chatRunMode === 'existing_chat') setChatTargetStatus('incomplete');
    onChange(
      applyWorkspaceActionSelection(
        state,
        workspaceActionMode,
        resolveWorkspaceSelection(nextId),
      ),
    );
  };

  const handleWorkspaceActionModeChange = (mode: WorkspaceActionMode): void => {
    onChange(
      applyWorkspaceActionSelection(
        state,
        mode,
        resolveWorkspaceSelection(selectedWorkspaceId),
      ),
    );
  };

  const handleChatRunModeChange = (runMode: AutomationChatRunMode): void => {
    setChatTargetStatus(runMode === 'existing_chat' ? 'incomplete' : 'ready');
    onChange(
      isAppAdvisorTarget
        ? applyAppAdvisorRunModeSelection(state, runMode)
        : applyChatRunModeSelection(
            state,
            runMode,
            resolveWorkspaceSelection(selectedWorkspaceId),
          ),
    );
  };

  const handleBotChange = (botId: string): void => {
    const next = applyAutomationFormBot(state, botId);
    setChatTargetStatus((current) =>
      chatTargetStatusAfterBotPick(state, next, current),
    );
    onChange(next);
  };

  const handleChatTargetChange = (
    next: WorktreeSessionTarget | undefined,
  ): void => {
    setChatTargetStatus('incomplete');
    onChange(
      applyChatTargetSelection(
        state,
        chatTargetWorkspaceId,
        !isAppAdvisorTarget && selectedIsCowork,
        next,
      ),
    );
  };

  const runInControls = showRunInSelector && chatRunMode && (
    <>
      <SegmentedControl
        label="Run in"
        value={chatRunMode}
        options={[
          {
            label: getAutomationChatRunModeLabel('new_chat'),
            value: 'new_chat',
          },
          {
            label: getAutomationChatRunModeLabel('existing_chat'),
            value: 'existing_chat',
          },
        ]}
        onChange={handleChatRunModeChange}
        testId="automations-form-run-in"
      />
      {chatRunMode === 'existing_chat' && (
        <AutomationChatTargetPicker
          workspaceId={chatTargetWorkspaceId}
          value={automationFormChatTarget(state)}
          ownerDocument={ownerDocument}
          onChange={handleChatTargetChange}
          onStatusChange={setChatTargetStatus}
        />
      )}
      {destinationOnlyEdit && droppedAttachmentCount > 0 && (
        <p
          className="text-2xs fg-secondary"
          data-testid="automations-form-run-in-attachment-warning"
        >
          {isWorktreeSessionPrompt
            ? `Choosing a new ${CHAT_UNIT_LABEL.toLowerCase()} drops`
            : 'Saving this destination drops'}{' '}
          the {droppedAttachmentCount} attached file
          {droppedAttachmentCount === 1 ? '' : 's'} because a new chat cannot
          carry them.
        </p>
      )}
    </>
  );

  const { cancelAll: cancelGenerations } = generations;

  const handleSubmitForm = useCallback(async (): Promise<void> => {
    cancelGenerations(ANSWER_SAVE_STARTED);
    if (
      composerBlocked ||
      sendAsBlocked ||
      chatTargetBlocked ||
      pipelineTargetBlocked
    )
      return;
    await onSubmit?.();
  }, [
    cancelGenerations,
    onSubmit,
    composerBlocked,
    sendAsBlocked,
    chatTargetBlocked,
    pipelineTargetBlocked,
  ]);

  useImperativeHandle(
    handleRef,
    (): ActivityFormBodyHandle => ({
      submit: handleSubmitForm,
    }),
    [handleSubmitForm],
  );

  // `origin` is the control it was asked from: an answer that arrives while
  // it's hidden (another section) is dropped, never applied unseen.
  const handleGenerateCron = useCallback(
    async (origin: Element): Promise<void> => {
      const description = cronAssistantText.trim();
      if (!description || cronGenerating) return;
      setCronAssistantOpen(false);
      setCronGenerationWarning(null);
      setCronGenerating(true);
      // Applies only to the cron it was asked for: one changed since, here
      // or in the Designer's Setup over the same form, keeps its edit.
      const request = generations.request(
        'automation-cron',
        () => latestStateRef.current.cronExpression,
        shownElement(origin),
      );
      try {
        const response = await window.api.automations.generateCron({
          description,
        });
        // The save's check, in steps, before it's decided whether the
        // answer still applies: nothing waits between that and the write.
        const generated = response.ok ? response.expression.trim() : '';
        const validationError = response.ok
          ? (scheduleCronSyntaxProblem(generated) ??
            (await scheduleCronPreview(generated, new Date()))?.problem ??
            null)
          : null;
        const dropped = request.settle();
        if (dropped !== null) {
          setCronGenerationWarning(dropped);
          return;
        }
        if (!response.ok) {
          setCronGenerationWarning(response.error);
          return;
        }
        if (validationError !== null) {
          setCronGenerationWarning(
            validationError || 'Generated cron expression is invalid.',
          );
          return;
        }
        onChange({
          ...latestStateRef.current,
          cronExpression: response.expression.trim(),
        });
        setCronAssistantText('');
      } catch (error) {
        if (request.settle() !== null) return;
        setCronGenerationWarning(
          error instanceof Error
            ? error.message
            : 'Could not generate a cron expression.',
        );
      } finally {
        setCronGenerating(false);
      }
    },
    [cronAssistantText, cronGenerating, generations, onChange],
  );

  const handleGenerateIfCommand = useCallback(
    async (origin: Element): Promise<void> => {
      const description = ifCommandAssistantText.trim();
      if (!description || ifCommandGenerating) return;
      setIfCommandAssistantOpen(false);
      setIfCommandWarning(null);
      setIfCommandGenerating(true);
      // As the cron's: a command changed since, from any control, keeps its
      // edit.
      const request = generations.request(
        'automation-if-command',
        () => latestStateRef.current.ifCommand,
        shownElement(origin),
      );
      try {
        const response = await window.api.automations.generateIfCommand({
          description,
          currentCommand: state.ifCommand,
        });
        const dropped = request.settle();
        if (dropped !== null) {
          setIfCommandWarning(dropped);
          return;
        }
        if (!response.ok) {
          setIfCommandWarning(response.error);
          return;
        }
        onChange({ ...latestStateRef.current, ifCommand: response.command });
        setIfCommandAssistantText('');
      } catch (error) {
        if (request.settle() !== null) return;
        setIfCommandWarning(
          error instanceof Error
            ? error.message
            : 'Could not generate an If Command.',
        );
      } finally {
        setIfCommandGenerating(false);
      }
    },
    [
      generations,
      ifCommandAssistantText,
      ifCommandGenerating,
      onChange,
      state.ifCommand,
    ],
  );

  const ifCommandConfigured = state.ifCommand.trim().length > 0;
  const promptVariableItems = getAutomationIfCommandVariableDefinitions().map(
    (definition) => ({
      ...definition,
      disabled: !ifCommandConfigured,
      ...(ifCommandConfigured
        ? {}
        : {
            disabledReason:
              'Configure an If Command above to enable this variable.',
          }),
    }),
  );
  const modelAliasBlockingError = showDefinition
    ? getPipelineModelAliasBlockingError(state)
    : undefined;
  const canSubmit =
    !modelAliasBlockingError &&
    !chatTargetBlocked &&
    !composerBlocked &&
    !sendAsBlocked &&
    !pipelineTargetBlocked;
  // Before paint, so a host's Save button never shows a stale state.
  useLayoutEffect(() => {
    onSubmitAvailabilityChange?.(canSubmit);
  }, [canSubmit, onSubmitAvailabilityChange]);

  const applyPipelineSelection = useCallback(
    (
      _pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
    ): Promise<void> => {
      const info = pipeline.info;
      onChange({
        ...state,
        pipelineId: info.id,
        pipelineName: info.name,
        pipelineSource: info.source,
        projectPipelineFilename: info.source === 'project' ? info.filename : '',
        sharedPipeline: resolveRepickedSharedPipeline(
          state.sharedPipeline,
          info,
        ),
        repoId: selectedRepoId ?? '',
        pipelineInputs: Object.entries(inputs ?? {}).map(([key, value]) => ({
          key,
          value,
        })),
        pluginCollectionPreferences:
          Object.keys(pluginCollectionContext.preferences).length > 0
            ? pluginCollectionContext.preferences
            : undefined,
        modelAliasPreferences:
          pluginCollectionContext.modelAliasPreferences &&
          Object.keys(pluginCollectionContext.modelAliasPreferences).length > 0
            ? pluginCollectionContext.modelAliasPreferences
            : undefined,
        pipelineModelAliases: pipeline.content.model_aliases ?? [],
        pipelinePluginCollectionIds: (
          pipeline.content.plugin_collections ?? []
        ).map((collection) => collection.id),
        modelConfig: pluginCollectionContext.modelConfig,
      });
      setPipelinePickerOpen(false);
      return Promise.resolve();
    },
    [onChange, state],
  );

  // Any input inside the fields counts, including menus the fields portal
  // out, since React events bubble through portals.
  const interactionCapture = {
    onPointerDownCapture: markUserInteraction,
    onClickCapture: markUserInteraction,
    onKeyDownCapture: markUserInteraction,
    onInputCapture: markUserInteraction,
    onChangeCapture: markUserInteraction,
    onPasteCapture: markUserInteraction,
    onDropCapture: markUserInteraction,
  };

  // Which zone a repeating schedule's times are in: this computer's, named.
  const cronTimeZoneNote = scheduleTimeZoneNote(
    runsIn,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

  // Today's cron field and its generator: the whole schedule with Bots
  // off, and Custom in the Bot preset picker with Bots on (CAN-10511).
  const cronField = (
    <Stack gap={cronGenerating ? 'tight' : 'inline'}>
      <FormField label="Cron expression">
        {(control) => (
          <TextInput
            {...control}
            type="text"
            mono
            value={state.cronExpression}
            onChange={(event): void =>
              update('cronExpression', event.target.value)
            }
            disabled={cronGenerating}
            aria-busy={cronGenerating}
            spellCheck={false}
            data-testid="automations-form-cron"
            trailing={
              <FieldButton
                tone="ghost"
                aria-label="Generate cron expression"
                disabled={cronGenerating}
                onClick={(): void => {
                  setCronAssistantOpen((open) => !open);
                  setCronGenerationWarning(null);
                }}
                data-testid="automations-form-cron-assistant"
                icon={<AppAdvisorIcon size="sm" />}
              />
            }
          />
        )}
      </FormField>
      {cronAssistantOpen && !cronGenerating && (
        <div className="flex items-center gap-2">
          <TextInput
            type="text"
            aria-label="Describe schedule"
            value={cronAssistantText}
            onChange={(event): void => setCronAssistantText(event.target.value)}
            onKeyDown={(event): void => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              void handleGenerateCron(event.currentTarget);
            }}
            placeholder="Describe schedule in natural language"
            data-testid="automations-form-cron-natural-language"
            className="min-w-0 flex-1"
          />
          <Button
            size="compact"
            disabled={cronAssistantText.trim().length === 0}
            onClick={(event) => void handleGenerateCron(event.currentTarget)}
            data-testid="automations-form-cron-generate"
          >
            Generate
          </Button>
        </div>
      )}
      {cronGenerating && (
        <div className="text-xs fg-secondary">Generating…</div>
      )}
      {cronGenerationWarning && !cronGenerating && (
        <Notice
          errorSource="automations-form-cron-generation-warning"
          className=""
          intent="destructive"
          data-testid="automations-form-cron-generation-warning"
          actions={
            <NoticeButton
              variant="primary"
              onClick={(): void => {
                setCronGenerationWarning(null);
                setCronAssistantOpen(true);
              }}
              data-testid="automations-form-cron-generation-try-again"
            >
              Try again
            </NoticeButton>
          }
        >
          {cronGenerationWarning}
        </Notice>
      )}
    </Stack>
  );

  const content = (
    <>
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-s"
        {...interactionCapture}
      >
        {showDefinition && (
          <>
            <Field label="Name">
              {(control) => (
                <TextInput
                  {...control}
                  type="text"
                  value={state.name}
                  onChange={(event): void => update('name', event.target.value)}
                  readOnly={formReadOnly}
                  placeholder="Daily standup digest"
                  data-testid="automations-form-name"
                />
              )}
            </Field>
            {showEnabledField && (
              <div className="flex items-center gap-2 text-xs fg-primary">
                <ToggleSwitch
                  label="Enabled"
                  checked={state.enabled}
                  onChange={(next): void => update('enabled', next)}
                  disabled={formReadOnly}
                  dataTestId="automations-form-enabled"
                />
                <span aria-hidden="true">Enabled</span>
              </div>
            )}
          </>
        )}
        {showTrigger && (
          <>
            {formReadOnly ? (
              <Surface
                variant="subtle"
                corner="8"
                data-testid="automations-form-schedule-readonly"
              >
                <div className="flex flex-col px-3 py-2 gap-2">
                  <div className="text-xs font-medium fg-secondary">
                    Trigger
                  </div>
                  <Surface
                    variant="subtle"
                    corner="8"
                    className="inline-block self-start"
                  >
                    <div className="inline-flex self-start px-2 py-1 text-xs fg-primary">
                      One-time
                    </div>
                  </Surface>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Date">
                      {(control) => (
                        <DateField
                          {...control}
                          value={state.oneTimeDate}
                          onValueChange={ignoreReadOnlyChange}
                          disabled
                          data-testid="automations-form-date"
                        />
                      )}
                    </Field>
                    <Field label="Time">
                      {(control) => (
                        <Select
                          {...control}
                          options={timeOptions}
                          value={state.oneTimeTime || null}
                          onValueChange={ignoreReadOnlyChange}
                          disabled
                          data-testid="automations-form-time"
                        />
                      )}
                    </Field>
                  </div>
                  {previewDate && !hideNextRun ? (
                    <div className="text-xs fg-secondary">
                      Triggers at {previewDate.toLocaleString()}
                    </div>
                  ) : null}
                </div>
              </Surface>
            ) : (
              <SegmentedControl
                label="Trigger"
                value={state.triggerKind}
                options={[
                  { label: 'Scheduled', value: 'cron' },
                  { label: 'One-time', value: 'one_time' },
                ]}
                onChange={(value): void => update('triggerKind', value)}
                testId="automations-form-schedule-kind"
              />
            )}
            {!formReadOnly && state.triggerKind === 'cron' ? (
              <Stack gap="tight">
                {botsOn ? (
                  <BotSchedulePresetPicker
                    expression={state.cronExpression}
                    onExpressionChange={(next): void =>
                      update('cronExpression', next)
                    }
                    timeOptions={botScheduleTimeOptions}
                    timeZoneNote={cronTimeZoneNote}
                    disabled={cronGenerating}
                    testIdPrefix="automations-form-schedule-preset"
                    custom={cronField}
                  />
                ) : (
                  cronField
                )}
                {cronError ? (
                  <FieldError id="automations-form-cron-error">
                    {cronError}
                  </FieldError>
                ) : previewDate && !hideNextRun ? (
                  <div className="text-xs fg-secondary">
                    Next trigger: {previewDate.toLocaleString()}
                  </div>
                ) : null}
              </Stack>
            ) : !formReadOnly ? (
              <Stack gap="inline">
                <Field label="Date">
                  {(control) => (
                    <DateField
                      {...control}
                      value={state.oneTimeDate}
                      min={today}
                      onValueChange={(next): void =>
                        update('oneTimeDate', next)
                      }
                      data-testid="automations-form-date"
                    />
                  )}
                </Field>
                <Field label="Time">
                  {(control) => (
                    <Select
                      {...control}
                      options={timeOptions}
                      value={state.oneTimeTime || null}
                      placeholder="Choose a time"
                      onValueChange={(next): void =>
                        update('oneTimeTime', next)
                      }
                      data-testid="automations-form-time"
                    />
                  )}
                </Field>
                {previewDate ? (
                  previewDate.getTime() <= Date.now() ? (
                    <FieldError id="automations-form-time-error">
                      {FUTURE_TIME_ERROR}
                    </FieldError>
                  ) : hideNextRun ? null : (
                    <div className="text-xs fg-secondary">
                      Triggers at {previewDate.toLocaleString()}
                    </div>
                  )
                ) : null}
              </Stack>
            ) : null}
            {!formReadOnly && (
              <Disclosure
                variant="box"
                label={
                  <>
                    If command <span className="fg-secondary">(optional)</span>
                  </>
                }
                open={ifCommandOpen}
                onOpenChange={setIfCommandOpen}
                dataTestId="automations-form-if-command-section"
                toggleTestId="automations-form-if-command-toggle"
              >
                <p className="text-2xs fg-secondary">
                  Runs before the action. Exit 0 runs the action; any non-zero
                  exit skips it. Standard output is available to prompts as{' '}
                  <code className="font-mono">
                    {`{{${AUTOMATION_IF_CMD_OUTPUT_VAR_NAMES[0] ?? 'AUTOMATION_IF_CMD_OUTPUT'}}}`}
                  </code>
                  . To prevent duplicate processing, print{' '}
                  <code className="font-mono">
                    {`${AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES[0] ?? 'IDEMPOTENCY_KEY'}=value`}
                  </code>{' '}
                  on its own stdout line; workflows will be skipped if a recent
                  run used the same key. Scope defaults to this workflow only;
                  print{' '}
                  <code className="font-mono">
                    {`${AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_VAR_NAMES[0] ?? 'IDEMPOTENCY_SCOPE'}=global`}
                  </code>{' '}
                  to compare against all workflows. Idempotency lines are
                  stripped from prompt output.
                </p>
                <div className="flex items-start gap-2">
                  <TextArea
                    mono
                    aria-label="If command"
                    value={state.ifCommand}
                    onChange={(event): void =>
                      update('ifCommand', event.target.value)
                    }
                    disabled={ifCommandGenerating}
                    rows={2}
                    spellCheck={false}
                    placeholder="e.g. test -f ~/ready-to-run.txt"
                    data-testid="automations-form-if-command"
                    className="min-w-0 flex-1"
                  />
                  {/* A 36px cell centers the 28px button 4px below the
                          field's top edge, level with its first line. */}
                  <span className="flex h-9 shrink-0 items-center">
                    <Tooltip label="Generate if command">
                      <Button
                        variant="ghost"
                        size="compact"
                        iconOnly
                        aria-label="Generate if command"
                        disabled={ifCommandGenerating}
                        onClick={(): void => {
                          setIfCommandAssistantOpen((open) => !open);
                          setIfCommandWarning(null);
                        }}
                        data-testid="automations-form-if-command-assistant"
                      >
                        <AppAdvisorIcon size="sm" />
                      </Button>
                    </Tooltip>
                  </span>
                </div>
                {ifCommandAssistantOpen && !ifCommandGenerating && (
                  <div className="flex items-center gap-2">
                    <TextInput
                      type="text"
                      aria-label="Describe the gate"
                      value={ifCommandAssistantText}
                      onChange={(event): void =>
                        setIfCommandAssistantText(event.target.value)
                      }
                      onKeyDown={(event): void => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        void handleGenerateIfCommand(event.currentTarget);
                      }}
                      placeholder="Describe the gate in natural language"
                      data-testid="automations-form-if-command-natural-language"
                      className="min-w-0 flex-1"
                    />
                    <Button
                      size="compact"
                      disabled={ifCommandAssistantText.trim().length === 0}
                      onClick={(event) =>
                        void handleGenerateIfCommand(event.currentTarget)
                      }
                      data-testid="automations-form-if-command-generate"
                    >
                      Generate
                    </Button>
                  </div>
                )}
                {ifCommandGenerating && (
                  <div className="text-xs fg-secondary">Generating…</div>
                )}
                {ifCommandWarning && !ifCommandGenerating && (
                  <Notice
                    errorSource="automations-form-if-command-warning"
                    intent="destructive"
                    data-testid="automations-form-if-command-warning"
                  >
                    {ifCommandWarning}
                  </Notice>
                )}
              </Disclosure>
            )}
          </>
        )}
        {/* CAN-8019: a workflow's schedule is edited with the trigger
            fields alone, and the binding belongs to that schedule. */}
        {!showDefinition && state.actionType === 'worktree_pipeline' && (
          <AutomationArtifactRepublishField
            state={state}
            disabled={saving || formReadOnly}
            onChange={onFieldChange}
          />
        )}
        {/* A usage-limit resume runs one paused run where it is: only its
            name changes (CAN-4224). Choosing a target would replace it. */}
        {showDefinition && state.actionType !== 'pipeline_execution_resume' && (
          <>
            {usageCheckTarget ? (
              <UsageCheckDestinationField target={usageCheckTarget} />
            ) : (
              <>
                <SegmentedControl
                  label="Target"
                  value={actionCategory}
                  options={[
                    {
                      label: botsOn ? 'Bot' : ORCHESTRATOR_LABEL,
                      value: 'app_advisor',
                    },
                    { label: 'Project', value: 'workspace' },
                    { label: 'No project', value: 'global' },
                  ]}
                  onChange={handleActionCategoryChange}
                  testId="automations-form-action-type"
                  disabled={destinationOnlyEdit}
                />
                {isGlobalPipeline && (
                  <div
                    className="flex flex-col gap-1 text-xs fg-secondary"
                    data-testid="automations-form-global-owner"
                  >
                    <span className="fg-primary">Owner: {ownerLabel}</span>
                    <span>
                      Runs without a project. Uses this workflow’s owner.
                    </span>
                  </div>
                )}
                <AutomationAuthorTargetRequirement
                  action={buildAction(state).action}
                  requirement={state.targetRequirement}
                  installed={state.installed}
                  onStatusChange={setPipelineTargetStatus}
                  onChange={(contexts): void =>
                    onChange({
                      ...state,
                      targetRequirement: contexts ? { contexts } : undefined,
                    })
                  }
                />
                {isAppAdvisorTarget && (
                  <AutomationFormBotField
                    state={state}
                    disabled={saving || destinationOnlyEdit}
                    ownerDocument={ownerDocument}
                    onPick={handleBotChange}
                  />
                )}
                {isAppAdvisorTarget &&
                  customBotId === undefined &&
                  runInControls}
                {actionCategory === 'workspace' && (
                  <>
                    <Field label="Project">
                      {(control) => (
                        <SearchableSelect
                          id={control.id}
                          value={selectedWorkspaceId}
                          ownerDocument={ownerDocument}
                          selectedFallback={
                            selectedProject && selectedOutsideContext
                              ? projectPickerOption(selectedProject)
                              : undefined
                          }
                          options={pickerProjects.map(projectPickerOption)}
                          onChange={handleWorkspaceChange}
                          placeholder={
                            pickerProjects.length === 0
                              ? 'No projects available'
                              : 'Select a project'
                          }
                          searchPlaceholder="Search projects"
                          emptyListMessage="No matching projects"
                          disabled={pickerProjects.length === 0}
                          testId="automations-form-workspace"
                        />
                      )}
                    </Field>
                    {contextNote && (
                      <Notice data-testid="automations-form-context-note">
                        {contextNote}
                      </Notice>
                    )}
                    {selectedProject && (
                      <WorkspaceActionModeControl
                        value={workspaceActionMode}
                        onChange={handleWorkspaceActionModeChange}
                        disabled={destinationOnlyEdit}
                      />
                    )}
                    {runInControls}
                    {state.actionType === 'worktree_pipeline' &&
                      selectedProject && (
                        <AutomationPipelineTargetFields
                          projectKind={selectedIsCowork ? 'cowork' : 'code'}
                          value={pipelineRunIn}
                          onChange={(kind): void =>
                            onChange(
                              applyPipelineRunInSelection(
                                state,
                                kind,
                                pipelineRunIn,
                              ),
                            )
                          }
                          taskId={pipelineTaskId}
                          tasks={pipelineTasks}
                          onTaskChange={(taskId): void =>
                            onChange({ ...state, pipelineTaskId: taskId })
                          }
                          onRetryTasks={pipelineTaskList.retry}
                          disabled={saving}
                          testIdPrefix="automations-form"
                        />
                      )}
                    {selectedProject &&
                      chatRunMode !== 'existing_chat' &&
                      !selectedIsCowork &&
                      (state.actionType !== 'worktree_pipeline' ||
                        pipelineRunIn === 'new_worktree') && (
                        <Field label={`Base ${WORKTREE_UNIT_LABEL}`}>
                          {(control) => (
                            <SearchableSelect
                              id={control.id}
                              value={state.baseWorktreeId}
                              ownerDocument={ownerDocument}
                              options={selectedProjectWorktrees.map(
                                (worktree) => ({
                                  id: worktree.uuid,
                                  label: getAutomationWorktreeLabel(worktree),
                                }),
                              )}
                              onChange={(nextId): void =>
                                onChange({
                                  ...state,
                                  baseWorktreeId: nextId,
                                  ...(nextId ? { baseBranch: '' } : {}),
                                  ...clearedPipelineSelection(),
                                })
                              }
                              placeholder="Project default"
                              emptyOption={{
                                id: '',
                                label: 'Project default',
                                subtitle: "Use the project's default branch",
                              }}
                              searchPlaceholder="Search worktrees"
                              emptyListMessage="No matching worktrees"
                              testId="automations-form-base-worktree"
                            />
                          )}
                        </Field>
                      )}
                  </>
                )}
              </>
            )}
            {sidebarGroupScope &&
              (sidebarGroupScope.appAdvisor ||
                selectedProject !== undefined) && (
                <Field label="Sidebar group">
                  <AutomationSidebarGroupPicker
                    scope={sidebarGroupScope}
                    value={state.sidebarGroupName}
                    onChange={(name): void =>
                      onFieldChange({ ...state, sidebarGroupName: name })
                    }
                    disabled={saving || destinationOnlyEdit}
                  />
                </Field>
              )}
            {showPrompt && (
              <Field label="Prompt">
                {/* The composite field's six-pixel child rhythm previously
                    added to the note/mode margin. Keep those control-internal
                    distances on their parent while the label keeps its gap. */}
                <div
                  className={
                    state.actionType === 'worktree_prompt' &&
                    claudeTuiChatsEnabled
                      ? 'flex flex-col gap-4.5'
                      : 'flex flex-col gap-3.5'
                  }
                >
                  <ConfigurationChatComposer
                    editorId={`automation-${state.id ?? 'new'}`}
                    dataTestId="automations-form-prompt"
                    draftGeneration={0}
                    context={composerContext}
                    selectionMode="local"
                    readOnly={formReadOnly}
                    disabled={saving}
                    effectiveModel={previewTab?.model}
                    speedRouteContext={
                      isWorktreeSessionPrompt && state.worktreeSessionTarget
                        ? {
                            kind: 'chat',
                            projectId: state.worktreeSessionTarget.workspaceId,
                            worktreeId: state.worktreeSessionTarget.worktreeId,
                            chatId: state.worktreeSessionTarget.chatId,
                          }
                        : undefined
                    }
                    speedRouteModelSelection={previewTab?.modelSelectionMode}
                    effectiveModelConfig={
                      previewTab?.modelConfig ??
                      (previewTab?.thinkingLevel
                        ? { thinkingLevel: previewTab.thinkingLevel }
                        : undefined)
                    }
                    executionHarness={
                      previewTab?.executionHarness === 'claude' ||
                      previewTab?.executionHarness === 'codex'
                        ? previewTab.executionHarness
                        : undefined
                    }
                    effectivePlanMode={previewTab?.planMode}
                    effectiveApprovalMode={previewTab?.approvalMode}
                    inheritedSelections={previewTab?.pluginSelections}
                    value={{
                      prompt: state.prompt,
                      promptReferences: state.promptReferences,
                      model: state.model,
                      modelConfig: canonicalizeAgentModelConfig({
                        ...state.chatModelConfig,
                        ...(state.thinkingLevel !== undefined
                          ? { thinkingLevel: state.thinkingLevel }
                          : {}),
                        ...(state.fastMode !== undefined
                          ? { fastMode: state.fastMode }
                          : {}),
                      }),
                      planMode: state.planMode,
                      approvalMode: state.approvalMode,
                      plugins: state.plugins,
                      pluginSelections: state.pluginSelections,
                    }}
                    onChange={(next) =>
                      onFieldChange({
                        ...state,
                        prompt: next.prompt,
                        promptReferences: next.promptReferences,
                        model: next.model,
                        chatModelConfig: next.modelConfig,
                        thinkingLevel: next.modelConfig?.thinkingLevel,
                        fastMode: next.modelConfig?.fastMode,
                        planMode: next.planMode,
                        approvalMode: next.approvalMode,
                        plugins: next.plugins ?? [],
                        pluginSelections:
                          next.pluginSelections ?? emptyPluginSelections(),
                      })
                    }
                    onPendingChange={setComposerPending}
                    onValidityChange={setComposerValidity}
                    variables={promptVariableItems.map((variable) => ({
                      ...variable,
                      token: createAutomationPromptVariableToken(variable.name),
                    }))}
                  />
                  <AutomationSendAs
                    connectors={sendAsConnectors}
                    disabled={saving || formReadOnly}
                    onChange={(serverKey, configId) => {
                      const connector = sendAsConnectors.find(
                        (entry) => entry.serverKey === serverKey,
                      );
                      // The choice replaces every other ref of the connector,
                      // so the run acts as this account alone.
                      onFieldChange({
                        ...state,
                        pluginSelections: withAutomationSendAs(
                          state.pluginSelections,
                          serverKey,
                          configId,
                          (connector?.accounts ?? []).map(
                            (account) => account.configId,
                          ),
                        ),
                      });
                    }}
                  />
                  {!formReadOnly && isWorktreeSessionPrompt && (
                    <p className="text-2xs fg-secondary">
                      Settings changed here apply to this chat when the workflow
                      runs. Unchanged settings follow the chat.
                    </p>
                  )}
                  {!formReadOnly &&
                    state.actionType === 'worktree_prompt' &&
                    claudeTuiChatsEnabled && (
                      <div className="flex flex-col gap-1">
                        <span className="text-2xs font-medium fg-secondary">
                          Claude Code mode
                        </span>
                        <InterfaceModeControl
                          value={state.interfaceMode}
                          onChange={(nextMode) =>
                            update('interfaceMode', nextMode)
                          }
                        />
                      </div>
                    )}
                  <AutomationSharedWrites
                    connections={sharedWrites.connections}
                    value={state.sharedConnectionWrites}
                    tooMany={automationSharedWritesTooMany(state)}
                    disabled={saving || formReadOnly}
                    onRetry={sharedWrites.retry}
                    onChange={(connectionId, tools) => {
                      const sharedConnectionWrites = withAutomationSharedWrites(
                        state.sharedConnectionWrites,
                        connectionId,
                        tools,
                      );
                      onFieldChange({
                        ...state,
                        sharedConnectionWrites,
                      });
                    }}
                  />
                </div>
              </Field>
            )}
            {actionTypeTakesPipelineDependencies(state.actionType) &&
              (state.actionType === 'app_advisor_prompt' || selectedProject) &&
              !formReadOnly && (
                <Field label="Pipelines">
                  <AutomationPipelineDependenciesField
                    value={state.pipelineDependencies ?? []}
                    disabled={saving}
                    onChange={(pipelineDependencies) =>
                      onFieldChange({ ...state, pipelineDependencies })
                    }
                  />
                </Field>
              )}
            {/* CAN-8019: keep a shared artifact updated from each run. */}
            <AutomationArtifactRepublishField
              state={state}
              disabled={saving || formReadOnly}
              onChange={onFieldChange}
            />
            {state.actionType === 'worktree_pipeline' &&
              (selectedProject || isGlobalPipeline) && (
                <>
                  <Field label="Workflow">
                    <Surface
                      variant="sunken"
                      corner="8"
                      gap="inline"
                      padding="tight"
                    >
                      {state.pipelineId ? (
                        <div className="min-w-0">
                          <div className="truncate text-s font-medium fg-primary">
                            {state.pipelineName || state.pipelineId}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs fg-secondary">
                            {state.pipelineSource && (
                              <Badge size="compact">
                                {state.pipelineSource}
                              </Badge>
                            )}
                            {state.repoId && (
                              <Badge size="compact">{state.repoId}</Badge>
                            )}
                            <span>
                              {state.pipelineInputs.length === 1
                                ? '1 input'
                                : `${state.pipelineInputs.length} inputs`}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs fg-secondary">
                          {!state.workspaceId && !isGlobalPipeline
                            ? 'Select a project to load workflows.'
                            : 'Select a dispatch workflow and configure its inputs.'}
                        </div>
                      )}
                      <Button
                        size="compact"
                        disabled={
                          !isGlobalPipeline &&
                          (!state.workspaceId ||
                            (isCoworkPipeline
                              ? !coworkRootCwd
                              : !codeProjectFolderCwd &&
                                !pipelineDiscoveryWorktreeId &&
                                !codeProjectFolderRepoChoices?.length))
                        }
                        onClick={(): void => setPipelinePickerOpen(true)}
                        className="self-start"
                        data-testid="automations-form-pipeline"
                      >
                        {state.pipelineId
                          ? 'Change workflow'
                          : 'Select workflow'}
                      </Button>
                      <ErrorBanner
                        errorSource="automations-form-model-alias-error"
                        className=""
                        error={modelAliasBlockingError}
                        testId="automations-form-model-alias-error"
                      />
                    </Surface>
                  </Field>
                  {state.pipelineInputs.length > 0 && (
                    <Field label="Inputs">
                      <Surface
                        variant="subtle"
                        corner="8"
                        gap="tight"
                        padding="tight"
                        data-testid="automations-form-pipeline-inputs"
                      >
                        <div className="flex flex-col gap-1">
                          {state.pipelineInputs.map((row) => (
                            <div
                              key={row.key}
                              className="grid grid-cols-[minmax(0,0.4fr)_minmax(0,0.6fr)] gap-2 text-xs"
                            >
                              <span className="truncate fg-secondary">
                                {row.key}
                              </span>
                              <span
                                // Input values can carry the automation's prompt;
                                // keys stay recorded.
                                className={`${POSTHOG_REPLAY_BLOCK_CLASS} truncate fg-primary`}
                              >
                                {row.value || '(empty)'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </Surface>
                    </Field>
                  )}
                </>
              )}
          </>
        )}
      </div>
      {chatTargetBlockingMessage && (
        <Surface
          variant="section"
          boundary="top"
          padding="panel-actions"
          className="shrink-0"
        >
          <Notice
            errorSource="automations-form-chat-target-error"
            displayErrorCode="external.state_changed"
            intent={
              chatTargetStatus === 'unavailable' ? 'destructive' : 'neutral'
            }
            data-testid="automations-form-chat-target-error"
          >
            {chatTargetBlockingMessage}
          </Notice>
        </Surface>
      )}
      {shownError && (
        <div className="shrink-0 px-4 pb-3">
          <Notice
            errorSource="automations-form-error-activity-body"
            className=""
            intent="destructive"
            data-testid="automations-form-error"
          >
            {shownError}
          </Notice>
        </div>
      )}
    </>
  );

  return (
    <>
      {renderFrame ? (
        renderFrame(content)
      ) : (
        <div
          data-testid="automations-form-body"
          data-field-group={fieldGroup}
          className="flex min-h-0 flex-col"
        >
          {content}
        </div>
      )}
      {pipelinePickerOpen && state.actionType === 'worktree_pipeline' && (
        <PipelineTriggerModal
          triggerType="dispatch"
          labels={{
            title: 'Select dispatch workflow',
            selectSubtitle: 'Select a workflow with dispatch trigger',
            emptyMessage:
              'No compatible workflows. Choose another destination or create a compatible workflow.',
          }}
          // A pipeline with no project discovers no project pipelines.
          cwd={
            isGlobalPipeline
              ? undefined
              : isCoworkPipeline
                ? coworkRootCwd
                : (codeProjectFolderCwd ?? pipelineWorktreeContext.cwd)
          }
          repoChoices={
            isGlobalPipeline || isCoworkPipeline
              ? []
              : (codeProjectFolderRepoChoices ??
                pipelineWorktreeContext.repoChoices)
          }
          defaultRepoId={state.repoId || undefined}
          onRepoChange={setPickerRepoId}
          executionScope={pipelineExecutionScope}
          onClose={(): void => setPipelinePickerOpen(false)}
          onRun={applyPipelineSelection}
          runLabel="Use workflow"
          ownerDocument={ownerDocument}
        />
      )}
    </>
  );
}

/** The read-only schedule's pickers are disabled, so they never change. */
function ignoreReadOnlyChange(): void {}

/**
 * One labelled field of the automation form. A single control takes the
 * shared `FormField` through a render prop; a composite editor (buttons and
 * fields together) is a named group with the same label.
 */
function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode | ((control: FormFieldControlProps) => ReactNode);
}): JSX.Element {
  if (typeof children === 'function') {
    return <FormField label={label}>{children}</FormField>;
  }
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-1.5">
      <span className={FORM_FIELD_LABEL_CLASS}>{label}</span>
      {children}
    </div>
  );
}

function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
  testId,
  disabled = false,
}: {
  label: string;
  /** `undefined` renders with no segment selected (edit-only action types). */
  value: T | undefined;
  options: Array<{ label: string; value: T }>;
  onChange: (value: T) => void;
  testId: string;
  disabled?: boolean;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1 text-xs fg-secondary">
      <span>{label}</span>
      <SharedSegmentedControl
        value={value ?? null}
        options={options.map((option) => ({
          value: option.value,
          label: option.label,
          dataTestId: `${testId}-${option.value}`,
        }))}
        onChange={onChange}
        label={label}
        width="content"
        disabled={disabled}
        dataTestId={testId}
      />
    </div>
  );
}
