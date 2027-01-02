import { useBotsOn } from '@canopy/ui-app/workflows';
import { automationAgentPluginsMatch } from '@/lib/agentSharing';
import { extractIpcErrorMessage } from '@/lib/errors';
import { modelPresetErrorMessage } from '@/lib/modelPresetErrors';
import { Fieldset } from '@canopy/ui-shared/components';
import { findInstalledAutomationAgent } from '@canopy/desktop-shared/lib/automation-agent';
import {
  type JSX,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CHAT_LABEL } from '@canopy/protocol';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  inheritedPluginSelections,
  accountMcpConnectionForRef,
  accountMcpPinnedRef,
  accountMcpPinnedServerKey,
  legacyAccountMcpConnectionId,
  organizationLayersFor,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type {
  ScheduledActivity,
  ChatTabPluginSelections,
  InstallAutomationPipelinesRequest,
  InstallAutomationPipelinesResponse,
  InstallSharedAutomationResponse,
  PreviewAutomationPipelinesResponse,
} from '@canopy/desktop-shared/types';
import type {
  PipelineData,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import {
  projectKindToTargetContext,
  type SharedAutomationInstallSource,
  type SharedAutomationPipelineRef,
  type TargetContext,
} from '@canopy/protocol/automations';
import {
  resolveAutomationTargetRequirement,
  type AutomationPipelineResolution,
} from '@canopy/pipeline-interop/automation-target';
import type { AutomationSessionTargetKind } from '@canopy/desktop-shared/lib/automation-target';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import {
  automationConfigurationRevision,
  planAutomationPipelineUpdate,
  automationSendAsRefreshCandidates,
  shareApprovedRunCondition,
  type InstallSharedAutomationBindings,
} from '@canopy/desktop-shared/lib/automation-install';
import { automationActionUsesIfCommandOutput } from '@canopy/desktop-shared/lib/automation-sharing';
import {
  sharedPipelineInputKinds,
  type SharedWorkflowProjectKind,
} from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import {
  MAX_AUTOMATION_IF_COMMAND_CHARS,
  validateAutomationIfCommand,
} from '@canopy/desktop-shared/lib/automations';
import { ShareCheckbox } from '@canopy/ui-app/sharing';
import { AutomationSendAs } from '@canopy/ui-app/capability';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isDroppedLegacyCustomAccountRef,
  useAutomationSendAs,
  useScheduledAdvisorPluginDefaults,
  withInheritedAutomationSendAsPinned,
  withPinnedAutomationSendAs,
} from './form/useAutomationSendAs';
import { formatAutomationTargetContexts } from '@canopy/ui-shared/components/AutomationDefinitionSummary';
import { postShareToast } from '@/lib/share-toast';
import { ShareInstallDialog } from '@canopy/ui-shared/components/ShareInstallDialog';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import {
  shareInstallDefaultDescription,
  shareInstallEntityNoun,
  shareInstallTypeLabel,
} from '@canopy/ui-app/sharing/share-install-copy';
import { Button, ErrorBanner } from '@canopy/ui-shared';
import {
  AutomationPipelineTaskField,
  Disclosure,
  FormField,
  isAutomationPipelineTaskStale,
  Select,
  TextArea,
  TextInput,
  Heading,
} from '@canopy/ui-shared/components';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { usePipelineTaskList } from '@/components/automations/usePipelineTaskList';
import { useCapabilityPackageReadiness } from '@/components/shared/capability-package/useCapabilityPackageReadiness';
import {
  PACKAGED_PIPELINE_STATUS_LABELS,
  packagedPipelineFileChangeLines,
  packagedPipelineReviewRows,
  sharedPackagedPipelines,
  stagedActionPipelineId,
} from './packagedPipelineInstall';
import { InlinePipelineYamlPreview } from './InlinePipelineYamlPreview';
import {
  buildShareablePluginDisplay,
  equivalentShareablePluginRefKeys,
  sharedPluginMatches,
} from '@canopy/execution-engine/plugin-refs';
import {
  rowShareKeys,
  useUnifiedTableData,
  type UnifiedTableRow,
} from '@/hooks/useUnifiedTableData';
import { tryParseAndValidateYaml } from '@/lib/pipeline-yaml';
import {
  hashPipelineDocumentYaml,
  loadAutomationPipelineDocument,
  loadPipelineDocument,
  pipelineInfoToDocumentLocator,
  type PipelineDocumentLocator,
} from '@/lib/pipelineDocument';
import {
  pipelineResolutionFromRaw,
  resolveAutomationPipelineScopes,
  resolveAutomationProjectCreationContexts,
} from '@/lib/automationTargets';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useGlobalPluginDefaultsStore } from '@/stores/globalPluginDefaultsStore';
import { useOrganizationLayer } from '@/stores/organizationLayerStore';
import { connectorScopeForOwner } from '@/stores/chat/tab-utils';
import { HOME_DRAFT_WORKTREE_ID } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  pipelineEditLinkFromLocator,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { useWorkflowSendAs } from '@/components/workflows/edit/useWorkflowSendAs';

type InstalledWorkflowTarget = Extract<
  WorkflowEditTarget,
  { kind: 'pipeline' }
>;

interface InstalledWorkflowAccountCheck {
  activityId: string;
  data: PipelineData;
  target: InstalledWorkflowTarget;
  inputs: Record<string, string>;
  overriddenCollections: ReadonlySet<string>;
  packagePinned: boolean;
}

function warnWorkflowAccountCheck(): void {
  postShareToast({
    tone: 'warning',
    message:
      "Couldn't check which accounts the workflow sends as. Open the workflow to check its send steps.",
  });
}

function warnPinnedWorkflowAccounts(): void {
  postShareToast({
    tone: 'warning',
    message:
      "A send step in this workflow needs an account, but the workflow came with the automation and can't be changed here. Ask its publisher for an updated version.",
  });
}

function CheckInstalledWorkflowAccounts({
  check,
  onChecked,
}: {
  check: InstalledWorkflowAccountCheck;
  onChecked: (
    target: InstalledWorkflowTarget | undefined,
    unavailable: boolean,
    pinned: boolean,
  ) => void;
}): null {
  const {
    checking,
    resolutionFailed,
    discoveryIncomplete,
    unchosenSteps,
    pinnedUnchosenSteps,
  } = useWorkflowSendAs({
    pipeline: check.data.content,
    info: check.data.info,
    inputValues: check.inputs,
    scheduled: true,
    skipCollections: check.overriddenCollections,
    packagePinned: check.packagePinned,
    active: true,
  });
  const firstUnchosenStep = unchosenSteps[0];
  const reported = useRef(false);
  useEffect(() => {
    if (checking || reported.current) return;
    reported.current = true;
    onChecked(
      !resolutionFailed && firstUnchosenStep
        ? {
            ...check.target,
            focusSendStep: {
              jobId: firstUnchosenStep.jobId,
              stepIndex: firstUnchosenStep.stepIndex,
              activityId: check.activityId,
            },
          }
        : undefined,
      resolutionFailed || discoveryIncomplete,
      !resolutionFailed && pinnedUnchosenSteps.length > 0,
    );
  }, [
    check,
    checking,
    discoveryIncomplete,
    firstUnchosenStep,
    onChecked,
    pinnedUnchosenSteps.length,
    resolutionFailed,
  ]);
  return null;
}

const ITEM_NOUN = shareInstallEntityNoun('automation');
const INSTALL_LABEL = 'Install and enable';
const UPDATE_LABEL = 'Apply update';
const ENABLE_FAILED_MESSAGE = `The ${ITEM_NOUN} couldn't be turned on, so it wasn't installed. Try again.`;
const SEND_AS_CHECK_FAILED =
  "Couldn't check which accounts this automation sends as.";
const ENABLE_REFUSED_SUFFIX = `The ${ITEM_NOUN} wasn't installed.`;
const LEFT_OFF_CLOSE_LABEL = 'Close';
const SUBMIT_REASON_PROJECT = 'Choose a project to continue';
const SUBMIT_REASON_COWORK_PROJECT = `Choose a ${CHAT_LABEL} project to continue`;
const SUBMIT_REASON_PIPELINE = 'Choose a workflow to continue';
const SUBMIT_REASON_TASK = 'Pick a task to run the workflow in.';
const SUBMIT_REASON_RUN_CONDITION_EMPTY =
  'Enter a command or turn the run condition off';
const SUBMIT_REASON_RUN_CONDITION_TOO_LONG = `Shorten the command to ${MAX_AUTOMATION_IF_COMMAND_CHARS.toLocaleString('en-US')} characters or turn the run condition off`;
const COPY_PICKER_LABEL = 'Installed copy to update';
const COPY_PICKER_NOTE = `Several installed copies of this ${ITEM_NOUN} are out of date. Each copy is updated separately.`;
const WORKSPACE_LABEL = 'Project';
const WORKSPACE_PLACEHOLDER = 'Choose a project…';
const COWORK_WORKSPACE_LABEL = `${CHAT_LABEL} project`;
const COWORK_WORKSPACE_PLACEHOLDER = `Choose a ${CHAT_LABEL} project…`;
const COWORK_WORKSPACE_NOTE = `The author's ${CHAT_LABEL} project stays on their machine. Pick one of yours for this ${ITEM_NOUN} to post into.`;
const NO_CODE_PROJECTS_NOTE = `You have no code projects yet. Add one, then install this ${ITEM_NOUN}.`;
const NO_COWORK_PROJECTS_NOTE = `You have no ${CHAT_LABEL} projects yet. Add one, then install this ${ITEM_NOUN}.`;
const NO_PROJECTS_NOTE = `You have no projects yet. Add one, then install this ${ITEM_NOUN}.`;
const PIPELINE_LABEL = 'Workflow';
const PIPELINE_PLACEHOLDER = 'Choose a workflow…';
const PIPELINE_NOTE = `This ${ITEM_NOUN} runs a workflow that only exists on the author’s machine. Pick one of your own workflows to run instead.`;
const PIPELINE_LOADING_LABEL = 'Loading your workflows…';
const PIPELINE_EMPTY_LABEL = `You have no workflows yet. Create one, then install this ${ITEM_NOUN}.`;
const PIN_VERIFYING_LABEL = 'Checking the pinned workflow version…';
const BUNDLED_PIPELINE_MISMATCH =
  'The bundled workflow definition does not match the version the author pinned. Ask them to share it again.';
const PUBLIC_SHARED_PIPELINE_BLOCKED = `This ${ITEM_NOUN} points at a workflow hosted on the author’s server, which a public link cannot reach. Ask them to share it again from an updated app.`;
const TARGET_CHECKING_LABEL = 'Checking where this workflow can run…';
const PIPELINE_STAGE_RUNNING_LABEL = 'Preparing the workflows in this share…';
const PIPELINE_STAGE_FAILED =
  'The workflows in this share could not be installed. Try again.';
const PACKAGED_PIPELINES_HEADING = 'Workflows';
const PACKAGED_PIPELINES_NOTE =
  'Each workflow is saved as your own copy. The prompt points at your copies.';
const PACKAGED_PIPELINE_REVIEW_LABEL = 'Review the updated workflow';
const TARGET_UNCHECKABLE_LABEL = `This workflow can’t be checked here, so this ${ITEM_NOUN} can’t be installed with it. Choose one of your saved workflows instead.`;
const TARGET_CHOOSE_PIPELINE_LABEL =
  'Choose a workflow to see which projects it can run in.';
const PACKAGE_INVALID_LABEL = `This ${ITEM_NOUN}’s packaged dependencies could not be verified. Ask the author to share it again.`;
const REVISION_CHANGED_LABEL =
  'This share changed while you created the project. Check your choices before installing.';
const SHARED_PIPELINE_CHANGED =
  'The shared workflow changed after it was verified. Close this and try again.';

export type InstallAutomationOutcome = 'installed' | 'updated';

type InstallLeftOff = NonNullable<
  Extract<InstallSharedAutomationResponse, { ok: true }>['leftOff']
>;

function installLeftOffMessage(leftOff: InstallLeftOff): string {
  const head = `${ITEM_NOUN.charAt(0).toUpperCase()}${ITEM_NOUN.slice(1)} installed, but it's off.`;
  const turnOn = `then turn the ${ITEM_NOUN} on.`;
  const named = leftOff.missingPlugins;
  const total = Math.max(leftOff.missingCount, named.length, 1);
  const several = total > 1;
  const plugins = several ? 'the plugins' : 'the plugin';
  if (named.length === 0)
    return `${head} It needs ${several ? `${total} required plugins that aren't` : "a required plugin that isn't"} on this computer. Install ${several ? 'them' : 'it'}, ${turnOn}`;
  const more = total - named.length;
  const items = named.map(
    (plugin) => `the ${plugin.pluginName} plugin from ${plugin.marketplace}`,
  );
  if (more > 0)
    items.push(`${more} more required plugin${more === 1 ? '' : 's'}`);
  const list =
    items.length === 1
      ? items[0]
      : `${items.slice(0, -1).join(', ')}${items.length > 2 ? ',' : ''} and ${items[items.length - 1]}`;
  const marketplaces = new Set(named.map((plugin) => plugin.marketplace));
  const action =
    more === 0 && named.every((plugin) => plugin.marketplaceAdded)
      ? `Install ${several ? 'them' : 'it'}, ${turnOn}`
      : more === 0 && named.every((plugin) => !plugin.marketplaceAdded)
        ? `Add ${marketplaces.size > 1 ? 'those marketplaces' : 'that marketplace'} and install ${plugins}, ${turnOn}`
        : `Add any marketplace that isn't added yet and install ${plugins}, ${turnOn}`;
  return `${head} It needs ${list}. ${action}`;
}

interface InstallWorkspaceOption {
  id: string;
  name: string;
  type: 'single-repo' | 'multi-repo' | 'cowork';
  lacksProjectFolder?: boolean;
}

type PipelinePreviewState =
  | { status: 'idle' }
  | { status: 'running' }
  | { status: 'done'; result: PreviewAutomationPipelinesResponse }
  | { status: 'error'; message: string };

type PipelineScopeState =
  | { status: 'idle' }
  | { status: 'loading'; key: string }
  | {
      status: 'done';
      key: string;
      resolution: AutomationPipelineResolution;
      projects?: Record<string, AutomationPipelineResolution>;
    };

async function loadPipelineScopes(
  locator: PipelineDocumentLocator,
): Promise<AutomationPipelineResolution> {
  const result = await loadPipelineDocument(locator);
  return result.data
    ? { status: 'resolved', scopes: result.data.content.scope }
    : { status: 'error', error: result.error };
}

export type InstallAutomationSource = 'shared' | 'public' | 'curated';

export interface AutomationInstallDraft {
  targetActivityId?: string;
  workspaceId: string;
  coworkWorkspaceId: string;
  existingBranch: string;
  inputs: Record<string, string>;
  chosenPipelineId: string;
  taskId?: string;
  runConditionEnabled?: boolean;
  runConditionCommand?: string;
}

export interface AutomationProjectCreationRequest {
  context: 'cowork' | 'worktree';
  detail: SharedAutomationInstallSource;
  source: InstallAutomationSource;
  staleActivities?: ScheduledActivity[];
  subtitle?: ReactNode;
  draft: AutomationInstallDraft;
  onDone: (activityId?: string, outcome?: InstallAutomationOutcome) => void;
}

interface InstallSharedAutomationModalProps {
  onCreateProject?: (request: AutomationProjectCreationRequest) => void;
  initialDraft?: AutomationInstallDraft;
  createdProjectId?: string;
  revisionChanged?: boolean;
  detail: SharedAutomationInstallSource;
  source?: InstallAutomationSource;
  publicShare?: boolean;
  staleActivities?: ScheduledActivity[];
  workspaces: InstallWorkspaceOption[];
  subtitle?: ReactNode;
  leaveDisabled?: boolean;
  onSubmittingChange?: (submitting: boolean) => void;
  onClose: () => void;
  onDone: (activityId?: string, outcome?: InstallAutomationOutcome) => void;
}

interface InstallSharedAutomationFormProps {
  onCreateProject?: (
    context: 'cowork' | 'worktree',
    draft: AutomationInstallDraft,
  ) => void;
  initialDraft?: AutomationInstallDraft;
  createdProjectId?: string;
  revisionChanged?: boolean;
  detail: SharedAutomationInstallSource;
  source: InstallAutomationSource;
  existingActivity?: ScheduledActivity;
  copyPicker: JSX.Element | null;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  workspaces: InstallWorkspaceOption[];
  subtitle?: ReactNode;
  leaveDisabled?: boolean;
  onSubmittingChange?: (submitting: boolean) => void;
  onClose: () => void;
  onDone: (activityId?: string, outcome?: InstallAutomationOutcome) => void;
}

function resolveLocalSelections(
  refs: ShareablePluginRef[],
  rows: readonly UnifiedTableRow[],
):
  | { ok: true; selections: ChatTabPluginSelections | undefined }
  | { ok: false; missing: string[] } {
  if (refs.length === 0) {
    return { ok: true, selections: undefined };
  }
  const portable = rows.filter(
    (row) => row.kind === 'skill' || row.kind === 'plugin',
  );
  const selections: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
  };
  const missing: string[] = [];
  for (const ref of refs) {
    const [row] = sharedPluginMatches(
      equivalentShareablePluginRefKeys(ref),
      portable,
      rowShareKeys,
    );
    if (!row) {
      missing.push(buildShareablePluginDisplay(ref).title);
      continue;
    }
    const prefix = row.key.slice(0, row.key.length - row.name.length - 1);
    if (row.kind === 'skill') {
      selections.skillRefs.push({ sourceId: prefix, skillName: row.name });
    } else {
      selections.pluginRefs.push({
        marketplaceId: prefix,
        pluginName: row.name,
      });
    }
  }
  if (missing.length > 0) {
    return { ok: false, missing };
  }
  return { ok: true, selections };
}

function automationForSharedUpdate(
  activity: ScheduledActivity,
): ScheduledActivity {
  const chatAction = activity.ownedPipeline?.chatAction;
  return chatAction === undefined
    ? activity
    : { ...activity, action: chatAction };
}

export function InstallSharedAutomationModal({
  detail,
  source,
  publicShare,
  staleActivities,
  workspaces,
  subtitle,
  leaveDisabled = false,
  onSubmittingChange,
  onClose,
  onDone,
  onCreateProject,
  initialDraft,
  createdProjectId,
  revisionChanged,
}: InstallSharedAutomationModalProps): JSX.Element {
  const staleList = staleActivities ?? [];
  const [submitting, setSubmitting] = useState(false);
  const [targetActivity, setTargetActivity] = useState(() =>
    initialDraft?.targetActivityId === undefined
      ? staleList[0]
      : staleList.find(
          (activity) => activity.id === initialDraft.targetActivityId,
        ),
  );
  const targetActivityId = targetActivity?.id;
  const existingActivity =
    targetActivity && automationForSharedUpdate(targetActivity);
  const workspaceNameById = new Map(
    workspaces.map((workspace) => [workspace.id, workspace.name]),
  );
  const copyPicker =
    staleList.length > 1 ? (
      <FormField label={COPY_PICKER_LABEL} description={COPY_PICKER_NOTE}>
        {(control) => (
          <Select
            {...control}
            value={targetActivityId ?? null}
            onValueChange={(id): void => {
              const selected = staleList.find((activity) => activity.id === id);
              if (selected) setTargetActivity(selected);
            }}
            disabled={submitting}
            data-testid="install-automation-copy"
            options={staleList.map((activity) => {
              const workspaceId =
                activity.action.type === 'worktree_pipeline'
                  ? pipelineAutomationWorkspaceId(activity.action)
                  : 'workspaceId' in activity.action
                    ? activity.action.workspaceId
                    : undefined;
              const activityWorkspace = workspaceId
                ? workspaceNameById.get(workspaceId)
                : undefined;
              return {
                value: activity.id,
                label: `${activity.name}${activityWorkspace ? ` — ${activityWorkspace}` : ''}${activity.enabled ? '' : ' (disabled)'}`,
              };
            })}
          />
        )}
      </FormField>
    ) : null;
  return (
    <InstallSharedAutomationForm
      key={existingActivity?.id ?? 'install'}
      detail={detail}
      source={source ?? (publicShare ? 'public' : 'shared')}
      existingActivity={existingActivity}
      copyPicker={copyPicker}
      workspaces={workspaces}
      {...(subtitle !== undefined ? { subtitle } : {})}
      leaveDisabled={leaveDisabled}
      submitting={submitting}
      setSubmitting={setSubmitting}
      {...(onSubmittingChange !== undefined ? { onSubmittingChange } : {})}
      onClose={onClose}
      onDone={onDone}
      initialDraft={initialDraft}
      createdProjectId={createdProjectId}
      revisionChanged={revisionChanged}
      {...(onCreateProject
        ? {
            onCreateProject: (
              context: 'cowork' | 'worktree',
              draft: AutomationInstallDraft,
            ): void => {
              onClose();
              onCreateProject({
                context,
                detail,
                source: source ?? (publicShare ? 'public' : 'shared'),
                staleActivities,
                subtitle,
                draft: { ...draft, targetActivityId },
                onDone,
              });
            },
          }
        : {})}
    />
  );
}

function InstallSharedAutomationForm({
  detail,
  source,
  existingActivity: openedActivity,
  copyPicker,
  submitting,
  setSubmitting,
  workspaces,
  subtitle,
  leaveDisabled = false,
  onSubmittingChange,
  onClose,
  onDone,
  onCreateProject,
  initialDraft,
  createdProjectId,
  revisionChanged,
}: InstallSharedAutomationFormProps): JSX.Element {
  const botsOn = useBotsOn();
  const existingActivity = openedActivity;
  const action = detail.automation.action;
  const publicShare = source === 'public';
  const existingAction = existingActivity?.action;
  const targetRequirement = detail.automation.targetRequirement;
  const needsCoworkWorkspace = action.type === 'standalone_prompt';
  const destination =
    action.type === 'worktree_pipeline' && action.target.kind !== 'workspace'
      ? action.target.kind
      : undefined;
  const needsWorkspace =
    action.type !== 'app_advisor_prompt' &&
    !needsCoworkWorkspace &&
    destination !== 'global';
  const pipelineRef: SharedAutomationPipelineRef | null =
    action.type === 'worktree_pipeline' ? action.pipeline : null;
  const inputKeys = action.type === 'worktree_pipeline' ? action.inputKeys : [];
  const inputKinds = useMemo(
    () =>
      action.type === 'worktree_pipeline'
        ? sharedPipelineInputKinds(action)
        : {},
    [action],
  );
  const projectInputs = inputKeys.flatMap((key) => {
    const kind = inputKinds[key];
    return kind?.kind === 'project'
      ? [{ key, projectKind: kind.projectKind }]
      : [];
  });
  const textInputKeys = inputKeys.filter(
    (key) => (inputKinds[key]?.kind ?? 'text') === 'text',
  );
  const documentPlugins = useMemo(
    () => (action.type === 'worktree_pipeline' ? [] : action.plugins),
    [action],
  );

  const [workspaceId, setWorkspaceId] = useState<string>(
    initialDraft?.workspaceId ??
      (existingAction?.type === 'worktree_pipeline'
        ? (pipelineAutomationWorkspaceId(existingAction) ?? '')
        : existingAction && 'workspaceId' in existingAction
          ? (existingAction.workspaceId ?? '')
          : ''),
  );
  const [taskId, setTaskId] = useState<string>(
    initialDraft?.taskId ??
      (existingAction?.type === 'worktree_pipeline'
        ? (pipelineAutomationTaskId(existingAction) ?? '')
        : ''),
  );
  const taskWorkspaceRef = useRef(workspaceId);
  useEffect(() => {
    if (taskWorkspaceRef.current === workspaceId) return;
    taskWorkspaceRef.current = workspaceId;
    setTaskId('');
  }, [workspaceId]);
  const taskList = usePipelineTaskList(
    destination === 'task' && workspaceId !== '' ? workspaceId : undefined,
  );
  const [existingBranch, setExistingBranch] = useState<string>(
    initialDraft?.existingBranch ??
      (existingAction?.type === 'worktree_prompt'
        ? (existingAction.existingBranch ?? '')
        : action.type === 'worktree_prompt'
          ? (action.existingBranch ?? '')
          : ''),
  );
  const [inputs, setInputs] = useState<Record<string, string>>(() => {
    const storedExistingAction =
      existingActivity?.ownedPipeline?.storedAction ?? existingAction;
    const existingInputs =
      initialDraft?.inputs ??
      (storedExistingAction?.type === 'worktree_pipeline'
        ? (storedExistingAction.inputs ?? {})
        : {});
    const chatProjectId =
      existingAction?.type === 'standalone_prompt'
        ? existingAction.chatProjectId
        : existingAction?.type === 'worktree_prompt' ||
            existingAction?.type === 'worktree_session_prompt'
          ? existingAction.workspaceId
          : undefined;
    const seeded: Record<string, string> = {};
    for (const key of inputKeys) {
      const value =
        existingInputs[key] ??
        (initialDraft === undefined && inputKinds[key]?.kind === 'project'
          ? chatProjectId
          : undefined);
      if (value !== undefined) seeded[key] = value;
    }
    return seeded;
  });
  const [coworkWorkspaceId, setCoworkWorkspaceId] = useState<string>(
    initialDraft?.coworkWorkspaceId ??
      (existingAction?.type === 'standalone_prompt'
        ? existingAction.chatProjectId
        : ''),
  );
  const sharedRunCondition = detail.automation.runCondition?.command ?? null;
  const [runConditionEnabled, setRunConditionEnabled] = useState<boolean>(
    initialDraft?.runConditionEnabled ?? false,
  );
  const [runConditionCommand, setRunConditionCommand] = useState<string>(
    initialDraft?.runConditionCommand ?? sharedRunCondition ?? '',
  );
  const runConditionApproved =
    sharedRunCondition !== null && runConditionEnabled;
  const approvedRunCondition = runConditionCommand.trim();
  const runConditionReason = !runConditionApproved
    ? null
    : approvedRunCondition === ''
      ? SUBMIT_REASON_RUN_CONDITION_EMPTY
      : validateAutomationIfCommand(approvedRunCondition) !== null
        ? SUBMIT_REASON_RUN_CONDITION_TOO_LONG
        : null;
  const runConditionOutputName =
    sharedRunCondition === null || action.type === 'worktree_pipeline'
      ? null
      : automationActionUsesIfCommandOutput({
          type: 'app_advisor_prompt',
          prompt: action.prompt,
        });
  const existingRunCondition = existingActivity?.ifCommand?.trim() ?? '';
  const runConditionReplacesExisting =
    sharedRunCondition !== null &&
    existingRunCondition !== '' &&
    existingRunCondition !== sharedRunCondition.trim();
  const runConditionAlreadyCurrent =
    sharedRunCondition !== null &&
    existingRunCondition !== '' &&
    existingRunCondition === sharedRunCondition.trim();
  const runConditionTurnsOff =
    existingActivity?.enabled === true &&
    runConditionApproved &&
    approvedRunCondition !== '' &&
    approvedRunCondition !== existingRunCondition;
  const runConditionRemoved =
    !detail.automation.hasRunCondition &&
    existingActivity !== undefined &&
    shareApprovedRunCondition(existingActivity) !== null;
  const [workflowAccountCheck, setWorkflowAccountCheck] =
    useState<InstalledWorkflowAccountCheck | null>(null);
  const submitInFlightRef = useRef(false);
  const onSubmittingChangeRef = useRef(onSubmittingChange);
  onSubmittingChangeRef.current = onSubmittingChange;
  useEffect(() => {
    if (!submitting) return undefined;
    const notify = onSubmittingChangeRef.current;
    notify?.(true);
    return (): void => {
      notify?.(false);
    };
  }, [submitting]);
  const [error, setError] = useState<string | null>(null);
  const [leftOff, setLeftOff] = useState<{
    automationId: string;
    message: string;
  } | null>(null);
  const leftOffReportedRef = useRef(false);

  const recordedInstall = existingActivity?.installedFrom;
  const reconcilesRecordedPipelines =
    recordedInstall?.capabilityPackage !== undefined ||
    recordedInstall?.bundledPipelineLocalId !== undefined ||
    (recordedInstall?.pipelineDependencies?.length ?? 0) > 0;
  const needsPipelineCatalog =
    pipelineRef?.source === 'curated' ||
    pipelineRef?.source === 'unresolved' ||
    pipelineRef?.source === 'inline' ||
    reconcilesRecordedPipelines;
  const [pipelines, setPipelines] = useState<PipelineInfo[] | null>(null);
  const [pipelineCatalogError, setPipelineCatalogError] = useState<
    string | null
  >(null);
  const [pipelineCatalogAttempt, setPipelineCatalogAttempt] = useState(0);
  const [pipelinesLoading, setPipelinesLoading] =
    useState(needsPipelineCatalog);

  useEffect(() => {
    if (!needsPipelineCatalog) {
      setPipelinesLoading(false);
      return undefined;
    }
    const listPipelines = window.pipelines?.list?.bind(window.pipelines);
    if (!listPipelines) {
      setPipelines(null);
      setPipelineCatalogError('The local workflow catalog is unavailable.');
      setPipelinesLoading(false);
      return undefined;
    }
    let cancelled = false;
    setPipelinesLoading(true);
    setPipelineCatalogError(null);
    void listPipelines()
      .then((result) => {
        if (cancelled) return;
        if (!result.success) {
          setPipelines(null);
          setPipelineCatalogError(
            result.error ?? 'The local workflow catalog could not be read.',
          );
          return;
        }
        setPipelines(result.data ?? []);
      })
      .catch((catalogError: unknown) => {
        if (!cancelled) {
          setPipelines(null);
          setPipelineCatalogError(
            catalogError instanceof Error
              ? catalogError.message
              : 'The local workflow catalog could not be read.',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setPipelinesLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [needsPipelineCatalog, pipelineCatalogAttempt]);

  const localPipelines = useMemo(
    () =>
      (pipelines ?? []).filter(
        (pipeline) =>
          pipeline.source !== 'shared' &&
          (!pipeline.readonly || pipeline.source === 'project'),
      ),
    [pipelines],
  );

  const [chosenPipelineId, setChosenPipelineId] = useState<string>(
    initialDraft?.chosenPipelineId ??
      (existingAction?.type === 'worktree_pipeline'
        ? (existingAction.pipelineId ?? '')
        : ''),
  );

  const curatedMatch = useMemo(() => {
    if (pipelineRef?.source !== 'curated' || pipelines === null) return null;
    return (
      pipelines.find(
        (pipeline) =>
          pipeline.curatedOrigin?.key === pipelineRef.curatedKey ||
          pipeline.curatedKey === pipelineRef.curatedKey,
      ) ?? null
    );
  }, [pipelineRef, pipelines]);

  const [verifiedPin, setVerifiedPin] =
    useState<PipelineShareInstallPin | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinVerifying, setPinVerifying] = useState(false);

  const [inlinePipelineVerified, setInlinePipelineVerified] = useState(false);
  useEffect(() => {
    if (pipelineRef?.source !== 'inline') {
      setInlinePipelineVerified(false);
      return undefined;
    }
    let cancelled = false;
    setInlinePipelineVerified(false);
    setPinError(null);
    void hashPipelineDocumentYaml(pipelineRef.rawPipeline)
      .then((hash) => {
        if (cancelled) return;
        const matches =
          hash !== null &&
          hash === pipelineRef.pipelineContentHash &&
          (pipelineRef.origin === undefined ||
            hash === pipelineRef.origin.installPin.pipelineContentHash);
        setInlinePipelineVerified(matches);
        if (!matches) setPinError(BUNDLED_PIPELINE_MISMATCH);
      })
      .catch(() => {
        if (!cancelled) setPinError(BUNDLED_PIPELINE_MISMATCH);
      });
    return (): void => {
      cancelled = true;
    };
  }, [pipelineRef]);

  const packagedPipelines = useMemo(
    () => sharedPackagedPipelines(detail.automation),
    [detail.automation],
  );
  const needsPipelineStage =
    detail.automation.capabilityPackage !== undefined &&
    packagedPipelines.length > 0;
  const pipelineUpdatePlan = useMemo(
    () =>
      needsPipelineStage && existingActivity
        ? planAutomationPipelineUpdate(
            existingActivity.installedFrom,
            detail.automation,
          )
        : null,
    [detail.automation, existingActivity, needsPipelineStage],
  );
  const [pipelinePreview, setPipelinePreview] = useState<PipelinePreviewState>({
    status: 'idle',
  });
  const packagedActionLocalId =
    pipelineRef?.source === 'packaged' && existingActivity
      ? existingActivity.installedFrom?.bundledPipelineLocalId
      : undefined;
  const packagedActionRawPipeline =
    pipelineRef?.source === 'packaged' &&
    !existingActivity &&
    pipelinePreview.status === 'done'
      ? pipelinePreview.result.pipelines.find(
          (entry) => entry.key === pipelineRef.key,
        )?.rawPipeline
      : undefined;

  useEffect(() => {
    if (pipelineRef?.source !== 'shared') {
      setVerifiedPin(null);
      if (pipelineRef?.source !== 'inline') setPinError(null);
      return undefined;
    }
    if (publicShare) {
      setVerifiedPin(null);
      setPinError(PUBLIC_SHARED_PIPELINE_BLOCKED);
      return undefined;
    }
    if (pipelineRef.installPin === undefined) {
      setVerifiedPin(null);
      setPinError(
        `The pinned version of "${pipelineRef.name ?? 'this workflow'}" could not be verified. Refresh and try again.`,
      );
      return undefined;
    }
    const verifyPin =
      window.api.automations.verifySharedPipelineInstallPin?.bind(
        window.api.automations,
      );
    if (!verifyPin) {
      setVerifiedPin(null);
      setPinError(null);
      return undefined;
    }
    let cancelled = false;
    setPinVerifying(true);
    setPinError(null);
    void verifyPin({
      remoteId: pipelineRef.remoteId,
      installPin: pipelineRef.installPin,
    })
      .then((pin) => {
        if (cancelled) return;
        setVerifiedPin(pin);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setVerifiedPin(null);
        setPinError(
          err instanceof Error
            ? err.message
            : `The pinned version of "${pipelineRef.name ?? 'this workflow'}" could not be verified. Refresh and try again.`,
        );
      })
      .finally(() => {
        if (!cancelled) setPinVerifying(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [pipelineRef, publicShare]);

  const chosenPipeline = useMemo(
    () =>
      pipelineRef?.source === 'unresolved'
        ? (localPipelines.find(
            (pipeline) => pipeline.id === chosenPipelineId,
          ) ?? null)
        : null,
    [chosenPipelineId, localPipelines, pipelineRef],
  );
  const pipelineScopeKey = JSON.stringify([
    detail.contentHash,
    pipelineRef,
    chosenPipeline,
    curatedMatch,
    verifiedPin,
    packagedActionLocalId ?? null,
    packagedActionRawPipeline !== undefined,
    workspaces,
  ]);
  const scopeLoaderRef = useRef<
    (() => Promise<AutomationPipelineResolution>) | null
  >(null);
  const [pipelineScopeState, setPipelineScopeState] =
    useState<PipelineScopeState>({ status: 'idle' });
  useEffect(() => {
    let key: string | null = null;
    let projectResolutions:
      | Record<string, AutomationPipelineResolution>
      | undefined;
    let load: (() => Promise<AutomationPipelineResolution>) | null = null;
    if (pipelineRef?.source === 'inline' && inlinePipelineVerified) {
      const raw = pipelineRef.rawPipeline;
      key = `inline:${pipelineRef.pipelineContentHash}`;
      load = (): Promise<AutomationPipelineResolution> =>
        Promise.resolve(pipelineResolutionFromRaw(raw));
    } else if (
      pipelineRef?.source === 'packaged' &&
      packagedActionLocalId !== undefined
    ) {
      const pipelineId = packagedActionLocalId;
      key = `packaged:${pipelineRef.pipelineContentHash}:${pipelineId}`;
      load = (): Promise<AutomationPipelineResolution> =>
        loadPipelineScopes({ pipelineId, pipelineSource: 'user' });
    } else if (
      pipelineRef?.source === 'packaged' &&
      packagedActionRawPipeline !== undefined
    ) {
      const raw = packagedActionRawPipeline;
      key = `packaged:${pipelineRef.pipelineContentHash}:preview`;
      load = (): Promise<AutomationPipelineResolution> =>
        Promise.resolve(pipelineResolutionFromRaw(raw));
    } else if (pipelineRef?.source === 'bundled') {
      const pipelineId = pipelineRef.pipelineId;
      key = `bundled:${pipelineId}`;
      load = (): Promise<AutomationPipelineResolution> =>
        loadPipelineScopes({ pipelineId, pipelineSource: 'bundled' });
    } else if (pipelineRef?.source === 'curated' && curatedMatch) {
      const locator = pipelineInfoToDocumentLocator(curatedMatch);
      key = `curated:${curatedMatch.id}`;
      load = (): Promise<AutomationPipelineResolution> =>
        loadPipelineScopes(locator);
    } else if (chosenPipeline?.source === 'project') {
      key = pipelineScopeKey;
      load = async (): Promise<AutomationPipelineResolution> => {
        const entries = await Promise.all(
          workspaces.map(async (workspace) => {
            const resolution = await resolveAutomationPipelineScopes({
              type: 'worktree_pipeline',
              workspaceId: workspace.id,
              pipelineId: chosenPipeline.id,
              pipelineSource: 'project',
              projectPipelineFilename: chosenPipeline.filename,
              ...(existingAction?.type === 'worktree_pipeline' &&
              existingAction.workspaceId === workspace.id
                ? {
                    baseWorktreeId: existingAction.baseWorktreeId,
                    repoId: existingAction.repoId,
                  }
                : {}),
            });
            return [workspace.id, resolution] as const;
          }),
        );
        projectResolutions = Object.fromEntries(entries);
        const scopes = entries.flatMap(([, resolution]) =>
          resolution.status === 'resolved'
            ? resolveAutomationTargetRequirement(
                'worktree_pipeline',
                targetRequirement,
                resolution,
              ).contexts
            : [],
        );
        return scopes.length > 0
          ? {
              status: 'resolved',
              scopes: scopes.includes('cowork') ? 'directory' : 'worktree',
            }
          : {
              status: 'error',
              error:
                'This project workflow could not be verified for an accessible project. Choose another workflow.',
            };
      };
    } else if (chosenPipeline) {
      const locator = pipelineInfoToDocumentLocator(chosenPipeline);
      key = `local:${chosenPipeline.source}:${chosenPipeline.id}`;
      load = (): Promise<AutomationPipelineResolution> =>
        loadPipelineScopes(locator);
    } else if (pipelineRef?.source === 'shared' && verifiedPin) {
      const resolvePin =
        window.api.automations.resolveSharedPipelineInstallPin?.bind(
          window.api.automations,
        );
      if (resolvePin) {
        const remoteId = pipelineRef.remoteId;
        const expectedHash = verifiedPin.pipelineContentHash;
        key = `shared:${remoteId}:${expectedHash}`;
        load = async (): Promise<AutomationPipelineResolution> => {
          const resolved = await resolvePin({ remoteId });
          const hash = await hashPipelineDocumentYaml(resolved.rawPipeline);
          return hash === expectedHash
            ? pipelineResolutionFromRaw(resolved.rawPipeline)
            : { status: 'error', error: SHARED_PIPELINE_CHANGED };
        };
      }
    }
    scopeLoaderRef.current = load;
    if (key === null || load === null) {
      setPipelineScopeState({ status: 'idle' });
      return undefined;
    }
    const loadKey = pipelineScopeKey;
    let cancelled = false;
    setPipelineScopeState({ status: 'loading', key: loadKey });
    void load()
      .catch((scopeError: unknown): AutomationPipelineResolution => ({
        status: 'error',
        error:
          scopeError instanceof Error
            ? scopeError.message
            : 'The selected workflow could not be read.',
      }))
      .then((resolution) => {
        if (!cancelled)
          setPipelineScopeState({
            status: 'done',
            key: loadKey,
            resolution,
            projects: projectResolutions,
          });
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    chosenPipeline,
    curatedMatch,
    inlinePipelineVerified,
    packagedActionLocalId,
    packagedActionRawPipeline,
    pipelineRef,
    verifiedPin,
    pipelineScopeKey,
    workspaces,
    existingAction,
    targetRequirement,
  ]);

  const pipelineResolution = useMemo(
    (): AutomationPipelineResolution | undefined =>
      pipelineScopeState.status === 'done' &&
      pipelineScopeState.key === pipelineScopeKey
        ? pipelineScopeState.resolution
        : action.type === 'worktree_pipeline'
          ? { status: 'pending' }
          : undefined,
    [action.type, pipelineScopeState, pipelineScopeKey],
  );
  const targetResolution = useMemo(
    () =>
      resolveAutomationTargetRequirement(
        action.type,
        targetRequirement,
        pipelineResolution,
        destination,
      ),
    [action.type, destination, pipelineResolution, targetRequirement],
  );
  const targetsLoading =
    action.type === 'worktree_pipeline' &&
    (pipelineScopeState.status === 'loading' ||
      (pipelineScopeState.status !== 'idle' &&
        pipelineScopeState.key !== pipelineScopeKey));
  const targetError =
    targetResolution.status === 'error' ? targetResolution.error : null;
  const targetPendingBlocked =
    !targetsLoading && targetResolution.status === 'pending';
  const allowedContexts: readonly TargetContext[] =
    targetResolution.status === 'resolved' ? targetResolution.contexts : [];
  const isCompatibleWorkspace = (
    workspace: InstallWorkspaceOption,
  ): boolean => {
    const context = projectKindToTargetContext(workspace.type);
    if (!context || !allowedContexts.includes(context)) return false;
    if (destination === 'project' && workspace.lacksProjectFolder) return false;
    if (chosenPipeline?.source !== 'project') return true;
    const facts =
      pipelineScopeState.status === 'done' &&
      pipelineScopeState.key === pipelineScopeKey
        ? pipelineScopeState.projects?.[workspace.id]
        : undefined;
    const resolved = resolveAutomationTargetRequirement(
      action.type,
      targetRequirement,
      facts,
      destination,
    );
    return (
      resolved.status === 'resolved' && resolved.contexts.includes(context)
    );
  };
  const eligibleWorkspaces = workspaces.filter(isCompatibleWorkspace);
  const coworkWorkspaces = eligibleWorkspaces.filter(
    (workspace) => workspace.type === 'cowork',
  );
  const pickerWorkspaces = needsCoworkWorkspace
    ? coworkWorkspaces
    : eligibleWorkspaces;
  const targetsSettled =
    !targetsLoading && targetError === null && !targetPendingBlocked;
  const awaitingPipelineChoice =
    targetPendingBlocked &&
    pipelineRef?.source === 'unresolved' &&
    chosenPipelineId === '';
  const pipelineUncheckable = targetPendingBlocked && !awaitingPipelineChoice;
  const noCompatibleProjects =
    (needsWorkspace || needsCoworkWorkspace) &&
    targetsSettled &&
    allowedContexts.length > 0 &&
    pickerWorkspaces.length === 0;

  const selectedContext = useWorkspaceContextStore(
    (state) => state.state.context,
  );
  const creationKey = JSON.stringify([
    selectedContext,
    allowedContexts,
    noCompatibleProjects,
  ]);
  const [creation, setCreation] = useState<{
    key: string;
    contexts: Array<'cowork' | 'worktree'>;
  }>();
  useEffect(() => {
    if (!noCompatibleProjects || !onCreateProject) return;
    let active = true;
    void resolveAutomationProjectCreationContexts()
      .catch(() => [])
      .then((contexts) => {
        if (active) setCreation({ key: creationKey, contexts });
      });
    return (): void => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creationKey, onCreateProject]);
  const creationChecked = creation?.key === creationKey;
  const creationContexts = creationChecked
    ? creation.contexts.filter((context) => allowedContexts.includes(context))
    : [];

  const eligibleIdsKey = eligibleWorkspaces.map((w) => w.id).join('\n');
  useEffect(() => {
    if (!targetsSettled) return;
    const eligible = new Set(eligibleIdsKey.split('\n'));
    if (workspaceId !== '' && !eligible.has(workspaceId)) setWorkspaceId('');
    if (coworkWorkspaceId !== '' && !eligible.has(coworkWorkspaceId))
      setCoworkWorkspaceId('');
  }, [
    coworkWorkspaceId,
    eligibleIdsKey,
    targetsSettled,
    workspaceId,
    workspaces.length,
  ]);

  const onlyPickerWorkspaceId =
    existingActivity === undefined && pickerWorkspaces.length === 1
      ? (pickerWorkspaces[0]?.id ?? '')
      : '';
  useEffect(() => {
    if (!targetsSettled || onlyPickerWorkspaceId === '') return;
    if (needsCoworkWorkspace) {
      if (coworkWorkspaceId === '') setCoworkWorkspaceId(onlyPickerWorkspaceId);
    } else if (needsWorkspace && workspaceId === '') {
      setWorkspaceId(onlyPickerWorkspaceId);
    }
  }, [
    coworkWorkspaceId,
    needsCoworkWorkspace,
    needsWorkspace,
    onlyPickerWorkspaceId,
    targetsSettled,
    workspaceId,
  ]);

  useEffect(() => {
    if (
      !createdProjectId ||
      !targetsSettled ||
      eligibleIdsKey !== createdProjectId
    )
      return;
    if (needsCoworkWorkspace) setCoworkWorkspaceId(createdProjectId);
    else if (needsWorkspace) setWorkspaceId(createdProjectId);
  }, [
    createdProjectId,
    targetsSettled,
    eligibleIdsKey,
    needsCoworkWorkspace,
    needsWorkspace,
  ]);

  const projectInputOptions = (
    projectKind: SharedWorkflowProjectKind,
  ): InstallWorkspaceOption[] =>
    workspaces.filter((workspace) =>
      projectKind === 'any'
        ? true
        : projectKind === 'cowork'
          ? workspace.type === 'cowork'
          : workspace.type !== 'cowork',
    );
  const invalidProjectInput = projectInputs.find(
    ({ key, projectKind }) =>
      !projectInputOptions(projectKind).some(
        (workspace) => workspace.id === inputs[key],
      ),
  );
  const onlyProjectInputChoices = (
    existingActivity === undefined
      ? projectInputs.flatMap(({ key, projectKind }) => {
          const [only, ...rest] = projectInputOptions(projectKind);
          return only !== undefined && rest.length === 0
            ? [`${key}\t${only.id}`]
            : [];
        })
      : []
  ).join('\n');
  useEffect(() => {
    if (onlyProjectInputChoices === '') return;
    setInputs((prev) => {
      const next = { ...prev };
      for (const line of onlyProjectInputChoices.split('\n')) {
        const [key, id] = line.split('\t');
        if (key !== undefined && id !== undefined && !next[key]) next[key] = id;
      }
      return next;
    });
  }, [onlyProjectInputChoices]);

  const selectedTargetId = needsCoworkWorkspace
    ? coworkWorkspaceId
    : needsWorkspace
      ? workspaceId
      : '';
  const selectedTargetKind = ((): AutomationSessionTargetKind | undefined => {
    if (action.type === 'app_advisor_prompt') return 'app_advisor';
    return workspaces.find((workspace) => workspace.id === selectedTargetId)
      ?.type;
  })();

  const capabilityPackage = detail.automation.capabilityPackage;
  const packageReadinessOwner = useMemo(
    () =>
      capabilityPackage
        ? {
            kind: 'automation' as const,
            remoteId: detail.id,
            packageRef: capabilityPackage,
            ...(source !== 'shared' ? { source } : {}),
            ...(publicShare ? { publicShare: true } : {}),
          }
        : null,
    [capabilityPackage, detail.id, publicShare, source],
  );
  const { readiness: packageReadiness, loading: packageReadinessLoading } =
    useCapabilityPackageReadiness(packageReadinessOwner);

  const pipelineStageRequest = (): Omit<
    InstallAutomationPipelinesRequest,
    'stage'
  > => {
    if (!capabilityPackage) throw new Error(PIPELINE_STAGE_FAILED);
    if (pipelineUpdatePlan && !pipelineUpdatePlan.ok) {
      throw new Error(pipelineUpdatePlan.error);
    }
    return {
      remoteId: detail.id,
      packageRef: capabilityPackage,
      ...(source !== 'shared' ? { source } : {}),
      ...(publicShare ? { publicShare: true } : {}),
      ...(existingActivity ? { localAutomationId: existingActivity.id } : {}),
    };
  };

  const runPipelineStage =
    async (): Promise<InstallAutomationPipelinesResponse> => {
      const install = window.api.automations.installCapabilityPackage?.bind(
        window.api.automations,
      );
      if (!install) throw new Error(PIPELINE_STAGE_FAILED);
      return install({
        stage: 'pipelines',
        ...pipelineStageRequest(),
        ...(existingActivity
          ? {
              reviewedConfiguration:
                automationConfigurationRevision(existingActivity),
            }
          : {}),
        shareContentHash: detail.contentHash,
      });
    };
  const runPipelinePreview =
    async (): Promise<PreviewAutomationPipelinesResponse> => {
      const install = window.api.automations.installCapabilityPackage?.bind(
        window.api.automations,
      );
      if (!install) throw new Error(PIPELINE_STAGE_FAILED);
      return install({
        stage: 'pipelines-preview',
        ...pipelineStageRequest(),
      });
    };
  const runPipelinePreviewRef = useRef(runPipelinePreview);
  runPipelinePreviewRef.current = runPipelinePreview;
  const pipelinePreviewPackageDigest =
    needsPipelineStage &&
    (pipelineUpdatePlan === null || pipelineUpdatePlan.ok) &&
    !packageReadinessLoading &&
    packageReadiness !== null &&
    packageReadiness.status !== 'invalid'
      ? (capabilityPackage?.digest ?? null)
      : null;
  useEffect(() => {
    if (pipelinePreviewPackageDigest === null) return undefined;
    let cancelled = false;
    setPipelinePreview({ status: 'running' });
    void runPipelinePreviewRef
      .current()
      .then((result) => {
        if (!cancelled) setPipelinePreview({ status: 'done', result });
      })
      .catch((previewError: unknown) => {
        if (cancelled) return;
        setPipelinePreview({
          status: 'error',
          message:
            previewError instanceof Error && previewError.message.trim()
              ? previewError.message
              : PIPELINE_STAGE_FAILED,
        });
      });
    return (): void => {
      cancelled = true;
    };
  }, [pipelinePreviewPackageDigest]);
  const pipelineStageBlocking =
    needsPipelineStage &&
    (pipelinePreview.status === 'error' ||
      (!existingActivity && pipelinePreview.status === 'running'));
  const packagedPipelineRows = useMemo(
    () =>
      needsPipelineStage
        ? packagedPipelineReviewRows({
            pipelines: packagedPipelines,
            updatePlan:
              pipelineUpdatePlan?.ok === true ? pipelineUpdatePlan.value : null,
            preview:
              pipelinePreview.status === 'done' ? pipelinePreview.result : null,
            localPipelineName: (id) =>
              localPipelines.find((pipeline) => pipeline.id === id)?.name,
          })
        : [],
    [
      localPipelines,
      needsPipelineStage,
      packagedPipelines,
      pipelinePreview,
      pipelineUpdatePlan,
    ],
  );

  const pipelineBindingError = ((): string | null => {
    if (pipelineRef === null || pipelinesLoading) return null;
    if (pipelineRef.source === 'curated' && curatedMatch === null) {
      return `Import the "${pipelineRef.name ?? pipelineRef.curatedKey}" curated workflow before installing.`;
    }
    return null;
  })();

  const pipelineBindingValid =
    pipelineRef === null ||
    pipelineRef.source === 'bundled' ||
    (pipelineRef.source === 'packaged' && capabilityPackage !== undefined) ||
    (pipelineRef.source === 'curated' && curatedMatch !== null) ||
    (pipelineRef.source === 'shared' && verifiedPin !== null) ||
    (pipelineRef.source === 'inline' && inlinePipelineVerified) ||
    (pipelineRef.source === 'unresolved' && chosenPipelineId !== '');

  const { rows, loading: catalogLoading } = useUnifiedTableData({
    includeCollections: false,
    includeMcp: false,
  });
  const pluginResolution = useMemo(
    () => resolveLocalSelections(documentPlugins, rows),
    [documentPlugins, rows],
  );
  const mentionResolution = useMemo(
    () =>
      resolveLocalSelections(
        action.type === 'worktree_pipeline'
          ? []
          : (action.promptReferences ?? []).flatMap((reference) =>
              reference.kind === 'plugin' &&
              reference.plugin.kind === 'portable'
                ? [reference.plugin.ref]
                : [],
            ),
        rows.filter((row) => row.kind === 'plugin'),
      ),
    [action, rows],
  );
  const missingPlugins = [
    ...(pluginResolution.ok ? [] : pluginResolution.missing),
    ...(mentionResolution.ok ? [] : mentionResolution.missing),
  ];
  const pluginsBlocked = !catalogLoading && missingPlugins.length > 0;

  const isUpdate = existingActivity !== undefined;

  const workspaceBindingValid =
    !needsWorkspace ||
    eligibleWorkspaces.some((workspace) => workspace.id === workspaceId);
  const coworkBindingValid =
    !needsCoworkWorkspace ||
    coworkWorkspaces.some((workspace) => workspace.id === coworkWorkspaceId);
  const taskBindingValid =
    destination !== 'task' ||
    (taskId !== '' &&
      taskList.tasks.status === 'ready' &&
      !isAutomationPipelineTaskStale(taskId, taskList.tasks));
  const advisorPrompt = action.type === 'app_advisor_prompt';
  const {
    defaults: advisorDefaults,
    checking: advisorChecking,
    failed: advisorReadFailed,
    retry: retryAdvisorDefaults,
  } = useScheduledAdvisorPluginDefaults(advisorPrompt);
  const promptProjectId =
    (action.type === 'standalone_prompt' ||
      action.type === 'worktree_prompt') &&
    selectedTargetId !== '' &&
    chatSurfaceUsesGlobalPluginDefaults(selectedTargetId)
      ? selectedTargetId
      : undefined;
  const project = useProjectsStore((state) =>
    state.projects.find((item) => item.id === promptProjectId),
  );
  const global = useGlobalPluginDefaultsStore((state) => state.selections);
  const globalRead = useGlobalPluginDefaultsStore((state) => state.hydrated);
  const globalReading = useGlobalPluginDefaultsStore(
    (state) => state.loadInFlight,
  );
  const [failedDefaultsProject, setFailedDefaultsProject] = useState<string>();
  const [defaultsReadAttempt, setDefaultsReadAttempt] = useState(0);
  const globalReadFailed =
    promptProjectId !== undefined &&
    !globalRead &&
    failedDefaultsProject === promptProjectId;
  const organizationLayer = useOrganizationLayer(
    promptProjectId,
    action.type === 'standalone_prompt'
      ? COWORK_HOME_WORKTREE_ID
      : HOME_DRAFT_WORKTREE_ID,
  );
  useEffect(() => {
    if (promptProjectId === undefined) return;
    let current = true;
    void useGlobalPluginDefaultsStore
      .getState()
      .hydrate()
      .then((read) => {
        if (current)
          setFailedDefaultsProject(read ? undefined : promptProjectId);
      });
    return (): void => {
      current = false;
    };
  }, [promptProjectId, defaultsReadAttempt]);
  const inherited = advisorPrompt
    ? advisorDefaults
    : promptProjectId === undefined
      ? undefined
      : inheritedPluginSelections({
          projectDefaults: project?.defaultPluginSelections,
          global,
          projectTombstones: project?.disabledGlobalPluginSelections,
          connectorScope: connectorScopeForOwner(project?.owner),
          ...organizationLayersFor(organizationLayer, true),
        });
  const pluginSelections = pluginResolution.ok
    ? pluginResolution.selections
    : undefined;
  const sendAsKey = JSON.stringify([
    detail.contentHash,
    action.type,
    selectedTargetId,
  ]);
  const [accountChoices, setAccountChoices] = useState<{
    key: string;
    refs: ChatTabPluginSelections['mcpServerRefs'];
  }>();
  const retainedRefs = automationSendAsRefreshCandidates(
    action,
    existingAction,
    {
      workspaceId,
      coworkWorkspaceId,
      ...(pluginSelections ? { pluginSelections } : {}),
    },
  );
  const sendAsRefs =
    accountChoices?.key === sendAsKey
      ? accountChoices.refs
      : retainedRefs.length > 0
        ? retainedRefs
        : undefined;
  const promptSelections = {
    ...(pluginSelections ?? emptyPluginSelections()),
    ...(sendAsRefs !== undefined ? { mcpServerRefs: sendAsRefs } : {}),
  };
  const sendAsActive =
    action.type !== 'worktree_pipeline' &&
    workspaceBindingValid &&
    coworkBindingValid &&
    !catalogLoading &&
    pluginResolution.ok &&
    mentionResolution.ok &&
    !advisorChecking &&
    !advisorReadFailed;
  const {
    connectors: sendAsConnectors,
    ready: sendAsReady,
    connections: sendAsConnections,
    accountsFailed: sendAsAccountsFailed,
    discoveryFailed: sendAsDiscoveryFailed,
    retryAccounts: retrySendAsAccounts,
  } = useAutomationSendAs(
    mentionResolution.ok && mentionResolution.selections
      ? {
          ...promptSelections,
          pluginRefs: [
            ...promptSelections.pluginRefs,
            ...mentionResolution.selections.pluginRefs,
          ],
        }
      : promptSelections,
    inherited,
    sendAsActive,
    {
      canonicalizeLegacyRefs: true,
      requireUsableAccounts: true,
      dropsLegacyCustomAccounts: true,
    },
  );
  const keptSendAsRefs = (sendAsRefs ?? []).filter(
    (ref) => !isDroppedLegacyCustomAccountRef(ref, sendAsConnections),
  );
  const curatedSendAsConnections = sendAsConnections.filter(
    (row) => row.kind === 'CURATED',
  );
  const unavailableSendAs =
    sendAsReady &&
    (sendAsConnectors.some((connector) => connector.accounts.length === 0) ||
      keptSendAsRefs.some((ref) => {
        const serverKey = accountMcpPinnedServerKey(ref.serverId);
        return (
          serverKey !== undefined &&
          !accountMcpConnectionForRef(ref, curatedSendAsConnections) &&
          !sendAsConnectors.some(
            (connector) => connector.serverKey === serverKey,
          )
        );
      }));
  const goneLegacySendAs =
    sendAsReady &&
    keptSendAsRefs.some(
      (ref) =>
        !ref.owner &&
        legacyAccountMcpConnectionId(ref.serverId) !== undefined &&
        accountMcpPinnedServerKey(ref.serverId) === undefined &&
        !accountMcpConnectionForRef(ref, sendAsConnections),
    );
  const droppedCustomSendAs = existingActivity
    ? Array.from(
        new Set(
          (sendAsRefs ?? []).flatMap((ref) => {
            if (!isDroppedLegacyCustomAccountRef(ref, sendAsConnections))
              return [];
            const connection = accountMcpConnectionForRef(
              ref,
              sendAsConnections,
            );
            return connection ? [connection.displayName] : [];
          }),
        ),
      )
    : [];
  const sendAsBlocked = sendAsConnectors.some(
    (connector) => connector.value === null,
  );
  const pinnedSelections = withInheritedAutomationSendAsPinned(
    promptSelections,
    sendAsConnectors,
    curatedSendAsConnections,
  );
  const submittedSendAsRefs =
    pinnedSelections === promptSelections
      ? sendAsRefs
      : pinnedSelections.mcpServerRefs;
  const submitDisabled =
    submitting ||
    advisorChecking ||
    advisorReadFailed ||
    (sendAsActive &&
      (!sendAsReady || (promptProjectId !== undefined && !globalRead))) ||
    sendAsBlocked ||
    unavailableSendAs ||
    goneLegacySendAs ||
    catalogLoading ||
    pipelinesLoading ||
    pinVerifying ||
    targetsLoading ||
    targetError !== null ||
    targetPendingBlocked ||
    (capabilityPackage !== undefined &&
      (packageReadinessLoading ||
        packageReadiness === null ||
        packageReadiness.status === 'invalid')) ||
    pipelineStageBlocking ||
    (pipelineUpdatePlan !== null && !pipelineUpdatePlan.ok) ||
    pinError !== null ||
    pluginsBlocked ||
    !workspaceBindingValid ||
    !coworkBindingValid ||
    !taskBindingValid ||
    !pipelineBindingValid ||
    invalidProjectInput !== undefined ||
    runConditionReason !== null;

  const blockedByOtherCondition =
    submitting ||
    catalogLoading ||
    pipelinesLoading ||
    pinVerifying ||
    targetsLoading ||
    targetError !== null ||
    pipelineUncheckable ||
    noCompatibleProjects ||
    (capabilityPackage !== undefined &&
      (packageReadinessLoading ||
        packageReadiness === null ||
        packageReadiness.status === 'invalid')) ||
    pipelineStageBlocking ||
    (pipelineUpdatePlan !== null && !pipelineUpdatePlan.ok) ||
    pinError !== null ||
    pipelineBindingError !== null ||
    pluginsBlocked ||
    (pipelineRef !== null &&
      pipelineRef.source !== 'unresolved' &&
      !pipelineBindingValid);
  const submitReason = ((): string | null => {
    if (blockedByOtherCondition) return null;
    if (awaitingPipelineChoice) return SUBMIT_REASON_PIPELINE;
    if (!workspaceBindingValid) return SUBMIT_REASON_PROJECT;
    if (!coworkBindingValid) return SUBMIT_REASON_COWORK_PROJECT;
    if (invalidProjectInput !== undefined)
      return invalidProjectInput.projectKind === 'cowork'
        ? SUBMIT_REASON_COWORK_PROJECT
        : SUBMIT_REASON_PROJECT;
    if (!taskBindingValid && taskId === '') return SUBMIT_REASON_TASK;
    if (pipelineRef?.source === 'unresolved' && chosenPipelineId === '') {
      return localPipelines.length === 0 ? null : SUBMIT_REASON_PIPELINE;
    }
    return runConditionReason;
  })();

  const resolvedPipelineBinding = ((): Pick<
    InstallSharedAutomationBindings,
    | 'pipelineId'
    | 'pipelineSource'
    | 'projectPipelineFilename'
    | 'verifiedSharedPipelineInstallPin'
  > => {
    if (pipelineRef === null) return {};
    if (pipelineRef.source === 'curated' && curatedMatch) {
      return { pipelineId: curatedMatch.id, pipelineSource: 'curated' };
    }
    if (pipelineRef.source === 'shared' && verifiedPin) {
      return {
        verifiedSharedPipelineInstallPin: verifiedPin,
      };
    }
    if (pipelineRef.source === 'unresolved' && chosenPipelineId) {
      const chosen = localPipelines.find(
        (pipeline) => pipeline.id === chosenPipelineId,
      );
      if (!chosen) return {};
      return {
        pipelineId: chosen.id,
        ...(chosen.source === 'project'
          ? { projectPipelineFilename: chosen.filename }
          : {}),
        pipelineSource:
          chosen.source === 'project' || chosen.source === 'curated'
            ? chosen.source
            : 'user',
      };
    }
    return {};
  })();

  const selectedBindings: InstallSharedAutomationBindings = {
    ...(selectedTargetKind ? { targetKind: selectedTargetKind } : {}),
    ...(chosenPipeline?.source === 'project' &&
    pipelineScopeState.status === 'done'
      ? { pipelineResolution: pipelineScopeState.projects?.[selectedTargetId] }
      : pipelineResolution && pipelineResolution.status !== 'pending'
        ? { pipelineResolution }
        : {}),
    ...(workspaceId && destination !== 'global' ? { workspaceId } : {}),
    ...(destination === 'task' && taskId ? { taskId } : {}),
    ...(coworkWorkspaceId ? { coworkWorkspaceId } : {}),
    ...resolvedPipelineBinding,
    ...(action.type === 'worktree_prompt' && existingBranch.trim()
      ? { existingBranch: existingBranch.trim() }
      : {}),
    ...(inputKeys.length > 0 ? { inputs } : {}),
    ...(pluginSelections !== undefined || submittedSendAsRefs !== undefined
      ? {
          pluginSelections: {
            ...(pluginSelections ?? emptyPluginSelections()),
            ...(submittedSendAsRefs !== undefined
              ? { mcpServerRefs: submittedSendAsRefs }
              : {}),
          },
        }
      : {}),
    ...(runConditionApproved && approvedRunCondition
      ? { approvedRunCondition }
      : {}),
  };

  const handleSubmit = async (): Promise<void> => {
    if (submitDisabled || submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    const bindings: InstallSharedAutomationBindings = { ...selectedBindings };
    const now = new Date().toISOString();
    setSubmitting(true);
    setError(null);
    const createdPipelineIds: string[] = [];
    let installCommitted = false;
    let checkingWorkflowAccounts = false;
    try {
      if (
        submittedSendAsRefs !== undefined &&
        bindings.pluginSelections !== undefined
      ) {
        const candidates = submittedSendAsRefs.filter(
          (ref) =>
            ref.owner === undefined &&
            legacyAccountMcpConnectionId(ref.serverId) === undefined &&
            curatedSendAsConnections.some(
              (row) =>
                row.serverKey === ref.serverId && row.configId === ref.configId,
            ),
        );
        const detected =
          candidates.length === 0
            ? []
            : await window.mcpServers
                .listDetected({
                  selections: {
                    ...emptyPluginSelections(),
                    mcpServerRefs: candidates,
                  },
                })
                .then(({ servers }) => servers)
                .catch((error: unknown): never => {
                  reportClientAppError(error);
                  throw new Error(SEND_AS_CHECK_FAILED);
                });
        bindings.pluginSelections = {
          ...bindings.pluginSelections,
          mcpServerRefs: submittedSendAsRefs.flatMap((ref) => {
            if (ref.owner) return [ref];
            const explicit = legacyAccountMcpConnectionId(ref.serverId);
            const connection =
              explicit !== undefined
                ? accountMcpConnectionForRef(ref, sendAsConnections)
                : curatedSendAsConnections.find(
                    (row) =>
                      row.serverKey === ref.serverId &&
                      row.configId === ref.configId &&
                      detected.some(
                        (entry) =>
                          entry.standaloneAccountFallback &&
                          entry.accountConnectionId === row.id,
                      ),
                  );
            if (connection?.kind === 'CUSTOM') return [];
            return connection ? [accountMcpPinnedRef(connection)] : [ref];
          }),
        };
      }
      const inventory =
        selectedTargetId || projectInputs.length > 0
          ? await window.api.loadProjects()
          : null;
      if (selectedTargetId) {
        const current = inventory?.items.find(
          (project) => project.id === selectedTargetId,
        );
        if (!current || current.type !== selectedTargetKind) {
          setWorkspaceId('');
          setCoworkWorkspaceId('');
          throw new Error(
            'The selected project changed or is no longer accessible. Choose a compatible project again.',
          );
        }
      }
      for (const { key, projectKind } of projectInputs) {
        const current = inventory?.items.find(
          (project) => project.id === inputs[key],
        );
        const chosen = workspaces.find(
          (workspace) => workspace.id === inputs[key],
        );
        if (
          !current ||
          !chosen ||
          current.type !== chosen.type ||
          !projectInputOptions(projectKind).includes(chosen)
        ) {
          setInputs((prev) => ({ ...prev, [key]: '' }));
          throw new Error(
            'The selected project changed or is no longer accessible. Choose a compatible project again.',
          );
        }
      }
      if (reconcilesRecordedPipelines && pipelines === null) {
        setPipelineCatalogAttempt((attempt) => attempt + 1);
        throw new Error(
          pipelineCatalogError ??
            'The local workflow catalog could not be read. Try again.',
        );
      }
      let stagedPipelines: InstallAutomationPipelinesResponse | null = null;
      if (needsPipelineStage) {
        stagedPipelines = await runPipelineStage();
        const revisions = stagedPipelines.pipelines.filter(
          (pipeline) => pipeline.outcome === 'created',
        );
        createdPipelineIds.push(
          ...revisions.map(({ localPipelineId }) => localPipelineId),
        );
        if (existingActivity) {
          const recorded =
            pipelineUpdatePlan?.ok === true
              ? pipelineUpdatePlan.value.existingPipelines
              : [];
          if (recorded.length > 0 && pipelines === null)
            throw new Error(
              pipelineCatalogError ??
                'The local workflow catalog could not be read. Try again.',
            );
        }
        bindings.pipelineDependencies = stagedPipelines.pipelines.map(
          ({ key, localPipelineId, pipelineContentHash }) => ({
            key,
            localPipelineId,
            pipelineContentHash,
          }),
        );
      }
      const stagedActionId =
        pipelineRef?.source === 'packaged' && stagedPipelines
          ? stagedActionPipelineId(stagedPipelines)
          : undefined;
      if (pipelineRef?.source === 'packaged' && stagedActionId === undefined) {
        throw new Error(PIPELINE_STAGE_FAILED);
      }
      if (action.type === 'worktree_pipeline') {
        const facts =
          stagedActionId !== undefined
            ? await loadPipelineScopes({
                pipelineId: stagedActionId,
                pipelineSource: 'user',
              })
            : chosenPipeline?.source === 'project'
              ? await resolveAutomationPipelineScopes({
                  type: 'worktree_pipeline',
                  workspaceId: selectedTargetId,
                  pipelineId: chosenPipeline.id,
                  pipelineSource: 'project',
                  projectPipelineFilename: chosenPipeline.filename,
                  ...(existingAction?.type === 'worktree_pipeline' &&
                  existingAction.workspaceId === selectedTargetId
                    ? {
                        baseWorktreeId: existingAction.baseWorktreeId,
                        repoId: existingAction.repoId,
                      }
                    : {}),
                })
              : await scopeLoaderRef.current?.();
        const resolved = resolveAutomationTargetRequirement(
          action.type,
          targetRequirement,
          facts,
          destination,
        );
        const context = projectKindToTargetContext(selectedTargetKind);
        if (
          resolved.status !== 'resolved' ||
          (destination !== 'global' &&
            (!context || !resolved.contexts.includes(context)))
        ) {
          throw new Error(
            resolved.status === 'error'
              ? resolved.error
              : 'The workflow changed. Choose a compatible project or workflow again.',
          );
        }
        bindings.pipelineResolution = facts;
      }
      if (
        'promptReferences' in action &&
        action.promptReferences?.some(
          (ref) => ref.kind === 'file' && ref.root.kind === 'repo',
        )
      ) {
        if (!workspaceId)
          throw new Error('Choose a project for the referenced repositories.');
        const settings = await window.api.getWorkspaceSettingsData({
          workspaceId,
        });
        bindings.repoIds = settings.effectiveRepos.map((repo) => repo.id);
      }
      if (pipelineRef?.source === 'inline') {
        const parsed = tryParseAndValidateYaml(pipelineRef.rawPipeline);
        if (!parsed.success) {
          setError(`The bundled workflow could not be parsed: ${parsed.error}`);
          setSubmitting(false);
          submitInFlightRef.current = false;
          return;
        }
      }
      const config =
        'modelConfig' in detail.automation.action
          ? detail.automation.action.modelConfig
          : undefined;
      if (config?.agent && config.model) {
        const agent = await window.agents.getShared(config.agent.remoteId);
        bindings.agent = await findInstalledAutomationAgent(
          config.model,
          config.agent,
          agent,
          (await window.agents.list()).agents,
          (local, detail) => automationAgentPluginsMatch(local, detail, rows),
        );
      }
      const installed = await window.api.automations.installShared({
        share: {
          id: detail.id,
          contentHash: detail.contentHash,
          automation: detail.automation,
        },
        bindings,
        installedAt: now,
        source,
        ...(existingActivity
          ? {
              existingAutomationId: existingActivity.id,
              reviewedConfiguration:
                automationConfigurationRevision(existingActivity),
            }
          : {}),
        ...(leaveDisabled ? { leaveDisabled: true } : {}),
      });
      if (!installed.ok) {
        let errorMessage = installed.error;
        if (installed.enableRefused) {
          const refusal = installed.error.trim();
          errorMessage =
            refusal.length === 0
              ? ENABLE_FAILED_MESSAGE
              : `${/[.!?]$/.test(refusal) ? refusal : `${refusal}.`} ${ENABLE_REFUSED_SUFFIX}`;
        }
        for (const failure of installed.rollbackFailures ?? []) {
          errorMessage =
            failure.part === 'workflow'
              ? `${errorMessage} The previous bundled workflow could not be restored: ${failure.message}`
              : `${errorMessage} The previous ${ITEM_NOUN} could not be restored: ${failure.message}`;
        }
        throw new Error(errorMessage);
      }
      installCommitted = true;
      if (installed.leftOff !== undefined) {
        setLeftOff({
          automationId: installed.automationId,
          message: installLeftOffMessage(installed.leftOff),
        });
        return;
      }
      if (action.type === 'worktree_pipeline') {
        const savedActivity = installed.activity;
        const savedAction =
          savedActivity?.ownedPipeline?.storedAction ?? savedActivity?.action;
        if (
          savedAction?.type === 'worktree_pipeline' &&
          (savedAction.pipelineSource === 'user' ||
            savedAction.pipelineSource === 'project')
        ) {
          const loaded = await loadAutomationPipelineDocument(
            savedAction,
          ).catch((error: unknown): undefined => {
            reportClientAppError(error);
            return undefined;
          });
          if (loaded?.data && !loaded.data.info.readonly) {
            const { data } = loaded;
            const installedFrom = savedActivity?.installedFrom;
            checkingWorkflowAccounts = true;
            setWorkflowAccountCheck({
              activityId: installed.automationId,
              data,
              target: {
                kind: 'pipeline',
                section: 'definition',
                ...pipelineEditLinkFromLocator(
                  loaded.locator ?? pipelineInfoToDocumentLocator(data.info),
                ),
                ...(loaded.worktree !== undefined
                  ? { worktree: loaded.worktree }
                  : {}),
              },
              inputs: savedAction.inputs ?? {},
              overriddenCollections: new Set(
                Object.keys(savedAction.pluginCollectionPreferences ?? {}),
              ),
              packagePinned:
                installedFrom?.capabilityPackage !== undefined &&
                installedFrom.bundledPipelineLocalId === savedAction.pipelineId,
            });
            return;
          }
          if (!loaded?.data) warnWorkflowAccountCheck();
        }
        if (!savedActivity) warnWorkflowAccountCheck();
      }
      onDone(installed.automationId, installed.outcome);
      onClose();
    } catch (err: unknown) {
      const errorMessage =
        err instanceof Error
          ? modelPresetErrorMessage(extractIpcErrorMessage(err))
          : 'Installation failed.';
      if (!installCommitted) {
        for (const id of createdPipelineIds) {
          try {
            const deleted = await window.pipelines.delete(id, {
              discardInstallAssets: true,
            });
            if (!deleted.success)
              reportClientAppError(new Error(deleted.error));
          } catch (cleanupError) {
            reportClientAppError(cleanupError);
          }
        }
      }
      setError(errorMessage);
      submitInFlightRef.current = false;
    } finally {
      if (!checkingWorkflowAccounts) setSubmitting(false);
    }
  };

  const finishLeftOff = (): void => {
    if (leftOff !== null && !leftOffReportedRef.current) {
      leftOffReportedRef.current = true;
      onDone(leftOff.automationId, 'installed');
    }
    onClose();
  };

  const blocker = ((): JSX.Element | null => {
    if (error) {
      return <span data-testid="install-automation-error">{error}</span>;
    }
    if (goneLegacySendAs) {
      return (
        <span>
          An account this automation sends as was removed. Edit the automation
          to choose another account, then update it.
        </span>
      );
    }
    if (unavailableSendAs) {
      return <span>Connect an account to continue with Send as.</span>;
    }
    if (pipelineUpdatePlan !== null && !pipelineUpdatePlan.ok) {
      return (
        <span data-testid="install-automation-pipelines-blocked">
          {pipelineUpdatePlan.error}
        </span>
      );
    }
    if (pipelinePreview.status === 'error') {
      return (
        <span data-testid="install-automation-pipelines-blocked">
          {pipelinePreview.message}
        </span>
      );
    }
    if (pinError !== null) {
      return (
        <span data-testid="install-automation-shared-pipeline-blocked">
          {pinError}
        </span>
      );
    }
    if (pipelineBindingError !== null) {
      return (
        <span data-testid="install-automation-pipeline-blocked">
          {pipelineBindingError}
        </span>
      );
    }
    if (targetError !== null || pipelineUncheckable) {
      return (
        <span data-testid="install-automation-target-blocked">
          {targetError ?? TARGET_UNCHECKABLE_LABEL}
        </span>
      );
    }
    if (pluginsBlocked) {
      return (
        <span data-testid="install-automation-plugins-blocked">
          {`Install these before continuing: ${[...new Set(missingPlugins)].join(', ')}. This ${ITEM_NOUN} references plugins that are not available on this machine.`}
        </span>
      );
    }
    if (
      capabilityPackage !== undefined &&
      packageReadiness?.status === 'invalid'
    ) {
      return (
        <span data-testid="install-automation-package-invalid">
          {PACKAGE_INVALID_LABEL}
        </span>
      );
    }
    if (revisionChanged) {
      return (
        <span data-testid="install-automation-revision-changed">
          {REVISION_CHANGED_LABEL}
        </span>
      );
    }
    if (pipelineRef?.source === 'shared' && pinVerifying) {
      return (
        <span data-testid="install-automation-pin-verifying">
          {PIN_VERIFYING_LABEL}
        </span>
      );
    }
    if (pipelinePreview.status === 'running' && !existingActivity) {
      return (
        <span data-testid="install-automation-pipelines-preparing">
          {PIPELINE_STAGE_RUNNING_LABEL}
        </span>
      );
    }
    if (targetsLoading) {
      return (
        <span data-testid="install-automation-target-checking">
          {TARGET_CHECKING_LABEL}
        </span>
      );
    }
    return null;
  })();

  const description =
    markdownDescriptionToPlainText(detail.automation.description) ||
    shareInstallDefaultDescription('automation');

  const inputFields = (
    <>
      {copyPicker}

      {awaitingPipelineChoice && (
        <p
          className="text-s fg-secondary"
          data-testid="install-automation-target-checking"
        >
          {TARGET_CHOOSE_PIPELINE_LABEL}
        </p>
      )}

      {noCompatibleProjects && (
        <p
          className="text-s fg-secondary"
          data-testid="install-automation-target-empty"
        >
          {`This ${ITEM_NOUN} runs in ${formatAutomationTargetContexts(allowedContexts, botsOn ? 'your default Bot' : undefined)}. ${onCreateProject ? (creationChecked ? (creationContexts.length > 0 ? 'Create a compatible project to continue.' : 'Choose a context that supports compatible project creation.') : 'Checking project creation availability…') : 'Create a compatible project from the sidebar, then open this installation again.'}`}
        </p>
      )}

      {noCompatibleProjects &&
        onCreateProject &&
        creationContexts.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {creationContexts.map((context) => (
              <Button
                key={context}
                variant="secondary"
                data-testid={`install-automation-create-${context}`}
                onClick={(): void =>
                  onCreateProject(context, {
                    workspaceId,
                    coworkWorkspaceId,
                    existingBranch,
                    inputs,
                    chosenPipelineId,
                    taskId,
                    runConditionEnabled,
                    runConditionCommand,
                  })
                }
              >
                {context === 'cowork'
                  ? `Create a ${CHAT_LABEL} project`
                  : 'Create a code project'}
              </Button>
            ))}
          </div>
        )}

      {noCompatibleProjects &&
        onCreateProject &&
        creationChecked &&
        creationContexts.length === 0 && (
          <p
            className="text-s fg-secondary"
            data-testid="install-automation-creation-unavailable"
          >
            Compatible project creation isn’t available here. Choose another
            organization or Personal from the sidebar, then open this
            installation again.
          </p>
        )}

      {packagedPipelineRows.length > 0 && (
        <section
          className="flex flex-col gap-1.5"
          data-testid="install-automation-packaged-pipelines"
        >
          <Heading level={3} variant="title">
            {PACKAGED_PIPELINES_HEADING}
          </Heading>
          <p className="text-xs fg-secondary">{PACKAGED_PIPELINES_NOTE}</p>
          <ul className="divide-y divide-line-base">
            {packagedPipelineRows.map((row) => (
              <li
                key={`${row.status}:${row.key}`}
                className="flex flex-col py-1.5 text-s gap-1"
                data-testid={`install-automation-packaged-pipeline-${row.key}`}
                data-status={row.status}
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate fg-primary">
                    {row.name}
                  </span>
                  <span className="shrink-0 text-xs fg-secondary">
                    {PACKAGED_PIPELINE_STATUS_LABELS[row.status]}
                  </span>
                </div>
                {row.fileChanges && (
                  <ul
                    className="flex flex-col text-xs gap-0.5"
                    data-testid={`install-automation-packaged-pipeline-${row.key}-files`}
                  >
                    {packagedPipelineFileChangeLines(row.fileChanges).map(
                      (line) => (
                        <li
                          key={line.text}
                          className={
                            line.tone === 'warning'
                              ? 'fg-warning'
                              : 'fg-secondary'
                          }
                        >
                          {line.text}
                        </li>
                      ),
                    )}
                  </ul>
                )}
                {row.rawPipeline !== undefined && (
                  <Disclosure
                    className=""
                    label={PACKAGED_PIPELINE_REVIEW_LABEL}
                    dataTestId={`install-automation-packaged-pipeline-${row.key}-review-disclosure`}
                    toggleTestId={`install-automation-packaged-pipeline-${row.key}-review`}
                  >
                    <InlinePipelineYamlPreview
                      rawPipeline={row.rawPipeline}
                      testId={`install-automation-packaged-pipeline-${row.key}-yaml`}
                    />
                  </Disclosure>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {needsWorkspace && !noCompatibleProjects && (
        <FormField label={WORKSPACE_LABEL}>
          {(control) => (
            <Select
              {...control}
              value={workspaceId === '' ? null : workspaceId}
              onValueChange={setWorkspaceId}
              placeholder={WORKSPACE_PLACEHOLDER}
              disabled={submitting || !targetsSettled}
              data-testid="install-automation-workspace"
              options={eligibleWorkspaces.map((workspace) => ({
                value: workspace.id,
                label: workspace.name,
              }))}
            />
          )}
        </FormField>
      )}

      {destination === 'task' &&
        needsWorkspace &&
        !noCompatibleProjects &&
        workspaceId !== '' && (
          <AutomationPipelineTaskField
            projectKind={selectedTargetKind === 'cowork' ? 'cowork' : 'code'}
            taskId={taskId}
            tasks={taskList.tasks}
            onTaskChange={setTaskId}
            onRetryTasks={taskList.retry}
            disabled={submitting}
            testIdPrefix="install-automation"
          />
        )}

      {needsCoworkWorkspace && !noCompatibleProjects && (
        <FormField
          label={COWORK_WORKSPACE_LABEL}
          description={COWORK_WORKSPACE_NOTE}
        >
          {(control) => (
            <Select
              {...control}
              value={coworkWorkspaceId === '' ? null : coworkWorkspaceId}
              onValueChange={setCoworkWorkspaceId}
              placeholder={COWORK_WORKSPACE_PLACEHOLDER}
              disabled={submitting || !targetsSettled}
              data-testid="install-automation-cowork-project"
              options={coworkWorkspaces.map((workspace) => ({
                value: workspace.id,
                label: workspace.name,
              }))}
            />
          )}
        </FormField>
      )}

      {pipelineRef?.source === 'unresolved' && (
        <FormField
          label={PIPELINE_LABEL}
          description={
            !pipelinesLoading && localPipelines.length === 0
              ? PIPELINE_EMPTY_LABEL
              : PIPELINE_NOTE
          }
        >
          {(control) => (
            <Select
              {...control}
              value={chosenPipelineId === '' ? null : chosenPipelineId}
              onValueChange={setChosenPipelineId}
              placeholder={
                pipelinesLoading ? PIPELINE_LOADING_LABEL : PIPELINE_PLACEHOLDER
              }
              disabled={submitting || pipelinesLoading}
              data-testid="install-automation-pipeline"
              options={localPipelines.map((pipeline) => ({
                value: pipeline.id,
                label: pipeline.name,
              }))}
            />
          )}
        </FormField>
      )}

      {action.type === 'worktree_prompt' && (
        <FormField label="Branch (optional, suggested by the author)">
          {(control) => (
            <TextInput
              {...control}
              type="text"
              value={existingBranch}
              onChange={(e) => setExistingBranch(e.target.value)}
              disabled={submitting}
              data-testid="install-automation-branch"
            />
          )}
        </FormField>
      )}

      {projectInputs.map(({ key, projectKind }) => {
        const options = projectInputOptions(projectKind);
        const cowork = projectKind === 'cowork';
        const label = cowork ? COWORK_WORKSPACE_LABEL : WORKSPACE_LABEL;
        const value = inputs[key] ?? '';
        return (
          <FormField
            key={key}
            label={projectInputs.length > 1 ? `${label} (${key})` : label}
            {...(options.length === 0
              ? {
                  description:
                    projectKind === 'code'
                      ? NO_CODE_PROJECTS_NOTE
                      : cowork
                        ? NO_COWORK_PROJECTS_NOTE
                        : NO_PROJECTS_NOTE,
                }
              : {})}
          >
            {(control) => (
              <Select
                {...control}
                value={
                  options.some((workspace) => workspace.id === value)
                    ? value
                    : null
                }
                onValueChange={(next) =>
                  setInputs((prev) => ({ ...prev, [key]: next }))
                }
                placeholder={
                  cowork ? COWORK_WORKSPACE_PLACEHOLDER : WORKSPACE_PLACEHOLDER
                }
                disabled={submitting || options.length === 0}
                data-testid={`install-automation-input-${key}`}
                options={options.map((workspace) => ({
                  value: workspace.id,
                  label: workspace.name,
                  maskInReplay: true,
                }))}
              />
            )}
          </FormField>
        );
      })}

      {textInputKeys.length > 0 && (
        <Fieldset
          gap="inline"
          legend={<span className="text-s fg-secondary">Workflow inputs</span>}
          data-testid="install-automation-inputs"
        >
          {textInputKeys.map((key) => (
            <FormField key={key} label={key}>
              {(control) => (
                <TextInput
                  {...control}
                  type="text"
                  value={inputs[key] ?? ''}
                  onChange={(e) =>
                    setInputs((prev) => ({ ...prev, [key]: e.target.value }))
                  }
                  disabled={submitting}
                  data-testid={`install-automation-input-${key}`}
                />
              )}
            </FormField>
          ))}
        </Fieldset>
      )}

      {sharedRunCondition !== null && (
        <div
          className="flex flex-col gap-1.5"
          data-testid="install-automation-run-condition"
        >
          <ShareCheckbox
            checked={runConditionEnabled}
            onChange={setRunConditionEnabled}
            disabled={submitting}
            inputTestId="install-automation-run-condition-toggle"
          >
            Check a command before each run
          </ShareCheckbox>
          <TextArea
            mono
            value={runConditionCommand}
            onChange={(e) => setRunConditionCommand(e.target.value)}
            disabled={submitting}
            readOnly={!runConditionEnabled}
            aria-label="Run condition command"
            spellCheck={false}
            rows={2}
            data-testid="install-automation-run-condition-command"
            className="field-sizing-content"
          />
          {!runConditionEnabled &&
            runConditionOutputName !== null &&
            existingRunCondition === '' && (
              <p
                className="text-xs fg-secondary"
                data-testid="install-automation-run-condition-output-note"
              >
                {`{{${runConditionOutputName}}} won't be filled in without the run condition.`}
              </p>
            )}
          {runConditionReplacesExisting && (
            <p
              className="text-xs fg-secondary"
              data-testid="install-automation-run-condition-keeps-current"
            >
              Leaving this off keeps your current command.
            </p>
          )}
          {runConditionAlreadyCurrent && (
            <p
              className="text-xs fg-secondary"
              data-testid="install-automation-run-condition-already-current"
            >
              Your copy already uses this command.
            </p>
          )}
          {runConditionTurnsOff && (
            <p
              className="text-xs fg-secondary"
              data-testid="install-automation-run-condition-turns-off"
            >
              The workflow turns off after this update so you can check it
              first.
            </p>
          )}
        </div>
      )}

      {runConditionRemoved && (
        <p
          className="text-xs fg-secondary"
          data-testid="install-automation-run-condition-removed"
        >
          The author removed the run condition, so this update removes yours
          too.
        </p>
      )}

      {(globalReadFailed || advisorReadFailed) && (
        <ErrorBanner
          error="Couldn't load the default plugins."
          errorSource="shared-automation-default-plugins"
          testId="install-automation-defaults-error"
          retrying={advisorReadFailed ? advisorChecking : globalReading}
          onRetry={
            advisorReadFailed
              ? retryAdvisorDefaults
              : (): void => setDefaultsReadAttempt((attempt) => attempt + 1)
          }
        />
      )}
      {(sendAsAccountsFailed || sendAsDiscoveryFailed) && (
        <ErrorBanner
          error={
            sendAsAccountsFailed
              ? "Couldn't load your connected accounts."
              : SEND_AS_CHECK_FAILED
          }
          errorSource="shared-automation-send-as-accounts"
          testId="install-automation-accounts-error"
          onRetry={retrySendAsAccounts}
        />
      )}
      <AutomationSendAs
        connectors={sendAsConnectors}
        disabled={
          submitting ||
          !sendAsReady ||
          (promptProjectId !== undefined && !globalRead)
        }
        onChange={(serverKey, configId): void => {
          const selections = withPinnedAutomationSendAs(
            promptSelections,
            serverKey,
            configId,
            curatedSendAsConnections,
          );
          setAccountChoices({
            key: sendAsKey,
            refs: selections.mcpServerRefs,
          });
        }}
      />
      {droppedCustomSendAs.length > 0 && (
        <p
          className="text-xs fg-secondary"
          data-testid="install-automation-dropped-custom-send-as"
        >
          This update leaves out {droppedCustomSendAs.join(', ')}. Add{' '}
          {droppedCustomSendAs.length === 1 ? 'it' : 'them'} to the automation
          again after updating if it still needs{' '}
          {droppedCustomSendAs.length === 1 ? 'it' : 'them'}.
        </p>
      )}
      {submitReason !== null && (
        <p
          className="text-xs fg-secondary"
          data-testid="install-automation-submit-reason"
        >
          {submitReason}
        </p>
      )}
    </>
  );
  const hasInputs =
    copyPicker !== null ||
    packagedPipelineRows.length > 0 ||
    awaitingPipelineChoice ||
    noCompatibleProjects ||
    (needsWorkspace && !noCompatibleProjects) ||
    (needsCoworkWorkspace && !noCompatibleProjects) ||
    pipelineRef?.source === 'unresolved' ||
    action.type === 'worktree_prompt' ||
    projectInputs.length > 0 ||
    textInputKeys.length > 0 ||
    sharedRunCondition !== null ||
    runConditionRemoved ||
    sendAsConnectors.length > 0 ||
    droppedCustomSendAs.length > 0 ||
    globalReadFailed ||
    advisorReadFailed ||
    sendAsAccountsFailed ||
    sendAsDiscoveryFailed ||
    submitReason !== null;

  return (
    <>
      {workflowAccountCheck && (
        <CheckInstalledWorkflowAccounts
          check={workflowAccountCheck}
          onChecked={(target, unavailable, pinned): void => {
            const { heldShareInstall } = useNavigationStore.getState();
            onDone(
              workflowAccountCheck.activityId,
              isUpdate ? 'updated' : 'installed',
            );
            onClose();
            setSubmitting(false);
            setWorkflowAccountCheck(null);
            if (unavailable) {
              warnWorkflowAccountCheck();
            }
            if (pinned) warnPinnedWorkflowAccounts();
            if (target && !heldShareInstall)
              useNavigationStore.getState().openWorkflowEdit(target);
          }}
        />
      )}
      <ShareInstallDialog
        title={detail.automation.name}
        typeLabel={shareInstallTypeLabel('automation')}
        publisher={subtitle}
        description={description}
        {...(hasInputs && leftOff === null ? { inputs: inputFields } : {})}
        {...(leftOff === null
          ? { blocker }
          : {
              status: leftOff.message,
              statusTestId: 'install-automation-left-off',
            })}
        primary={
          leftOff === null
            ? {
                label: isUpdate ? UPDATE_LABEL : INSTALL_LABEL,
                testId: 'install-automation-submit',
                spinnerTestId: 'install-automation-submit-spinner',
                busy: submitting,
                disabled: submitDisabled,
                onClick: (): void => {
                  void handleSubmit();
                },
              }
            : {
                label: LEFT_OFF_CLOSE_LABEL,
                testId: 'install-automation-left-off-close',
                onClick: finishLeftOff,
              }
        }
        busy={submitting}
        onClose={leftOff === null ? onClose : finishLeftOff}
        titleId="install-shared-automation-title"
        dataTestId="install-shared-automation-modal"
      />
    </>
  );
}
