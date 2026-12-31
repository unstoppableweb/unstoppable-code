import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';

import type {
  AgentModelConfig,
  ApprovalMode,
  AutomationAction,
  AutomationArtifactRepublishBinding,
  AutomationCreateRequest,
  AutomationDependencies,
  AutomationPipelineDependency,
  AutomationTrigger,
  AutomationUpdateRequest,
  ChatAttachmentPromptContext,
  ChatInterfaceMode,
  ChatModel,
  ChatTabPluginSelections,
  ConfiguredPromptReference,
  FileReference,
  ScheduledActivity,
  ThinkingLevel,
  UsageLimitResumeInterruption,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  hasAnySelections,
} from '@canopy/desktop-shared/types';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { canonicalizeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import { CHAT_LABEL, ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { isUsageResumeCheck } from '@canopy/protocol/automations';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { validateConfiguredPromptReferences } from '@canopy/protocol/configured-prompt-references';
import {
  normalizeSidebarItemGroupName,
  type SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import { type ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import {
  formatCronValidationError,
  isBotPrimaryChatEntry,
  isSharedConnectionWriteList,
  validateAutomationTrigger,
  type AutomationChatRunMode,
} from '@canopy/desktop-shared/lib/automations';
import type { PipelineModelAlias } from '@canopy/execution-engine/types/pipeline';
import type { deriveWorkflowTargetBots } from '@canopy/app-state/bots';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import {
  buildWorktreeSessionPromptAction,
  type WorktreeSessionTarget,
} from '@/components/automations/worktreeSessionPrompt';
import {
  AUTOMATION_CHAT_TARGET_INCOMPLETE_ERROR,
  type AutomationChatTargetStatus,
} from '@/components/automations/AutomationChatTargetPicker';
import type { AutomationDraftSeed } from '@/lib/workflows/edit-target';
import {
  PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR,
  pipelineAutomationWorkspaceId,
  resolveAutomationPipelineTarget,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import type { AutomationPipelineTargetKind } from '@canopy/protocol/automations';

type ActionType = AutomationAction['type'];
type TriggerKind = AutomationTrigger['kind'];
export type ActionCategory = 'app_advisor' | 'workspace' | 'global';
export type WorkspaceActionMode = 'chat' | 'pipeline';
type WorktreePipelineAction = Extract<
  AutomationAction,
  { type: 'worktree_pipeline' }
>;
type PromptAction = Extract<
  AutomationAction,
  { type: 'app_advisor_prompt' | 'standalone_prompt' | 'worktree_prompt' }
>;

export function getAutomationWorktreeLabel(worktree: {
  displayName: string;
  branchName: string;
}): string {
  return getWorktreeBranchDisplayName({
    rawBranch: worktree.branchName,
    worktreeName: worktreeNameOf(worktree),
    hasMultipleBranches: false,
    getBranchDisplayName: (branchName) => branchName,
  });
}

export interface FormState {
  mode: 'create' | 'edit';
  id?: string;
  name: string;
  enabled: boolean;
  triggerKind: TriggerKind;
  cronExpression: string;
  oneTimeDate: string;
  oneTimeTime: string;
  actionType: ActionType;
  prompt: string;
  workspaceId: string;
  baseWorktreeId: string;
  existingWorktreeId: string;
  workEntryId: string;
  botId: string;
  sidebarGroupName: string;
  baseBranch?: string;
  model: ChatModel | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  fastMode: boolean | undefined;
  plugins: ShareablePluginRef[];
  pluginSelections: ChatTabPluginSelections;
  sharedConnectionWrites?: Record<string, string[]>;
  artifactRepublish?: { artifactId: string | null; reselected?: true };
  artifactRepublishStored?: AutomationArtifactRepublishBinding;
  planMode: boolean | undefined;
  approvalMode?: ApprovalMode;
  promptReferences?: ConfiguredPromptReference[];
  chatModelConfig?: AgentModelConfig;
  interfaceMode: ChatInterfaceMode | '';
  pipelineId: string;
  pipelineName: string;
  pipelineSource: WorktreePipelineAction['pipelineSource'];
  projectPipelineFilename: string;
  sharedPipeline?: WorktreePipelineAction['sharedPipeline'];
  repoId: string;
  pipelineInputs: Array<{ key: string; value: string }>;
  pluginCollectionPreferences?: WorktreePipelineAction['pluginCollectionPreferences'];
  modelAliasPreferences?: WorktreePipelineAction['modelAliasPreferences'];
  pipelineModelAliases?: PipelineModelAlias[];
  pipelinePluginCollectionIds?: string[];
  modelConfig?: WorktreePipelineAction['modelConfig'];
  chatProjectId: string;
  worktreeSessionTarget?: WorktreeSessionTarget;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  purpose?: 'usage_limit_resume' | 'scheduled_send';
  resumeWhen?: 'provider_usage_clear';
  usageResumeInterruption?: UsageLimitResumeInterruption;
  chatAuthoredPayload: boolean;
  ifCommand: string;
  targetRequirement?: ScheduledActivity['targetRequirement'];
  pipelineDependencies?: AutomationPipelineDependency[];
  installed: boolean;
  pipelineTargetKind: AutomationPipelineTargetKind;
  pipelineTaskId: string;
  pipelineTargetExplicit: boolean;
  executionContext?: string;
}

export function actionTypeTakesPipelineDependencies(
  actionType: AutomationAction['type'],
): boolean {
  return (
    actionType === 'app_advisor_prompt' ||
    actionType === 'standalone_prompt' ||
    actionType === 'worktree_prompt'
  );
}

function savedPipelineDependencies(
  state: FormState,
): AutomationPipelineDependency[] {
  return actionTypeTakesPipelineDependencies(state.actionType)
    ? (state.pipelineDependencies ?? [])
    : [];
}

function createDependenciesField(state: FormState): {
  dependencies?: AutomationDependencies;
} {
  const pipelines = savedPipelineDependencies(state);
  return pipelines.length > 0 ? { dependencies: { pipelines } } : {};
}

function updateDependenciesField(state: FormState): {
  dependencies?: AutomationDependencies | null;
} {
  if (state.pipelineDependencies === undefined) return {};
  const pipelines = savedPipelineDependencies(state);
  return { dependencies: pipelines.length > 0 ? { pipelines } : null };
}

export function emptyFormState(): FormState {
  return {
    installed: false,
    mode: 'create',
    name: '',
    enabled: true,
    triggerKind: 'cron',
    cronExpression: '0 9 * * *',
    oneTimeDate: '',
    oneTimeTime: '',
    actionType: 'app_advisor_prompt',
    prompt: '',
    workspaceId: '',
    baseWorktreeId: '',
    existingWorktreeId: '',
    workEntryId: '',
    botId: '',
    sidebarGroupName: '',
    baseBranch: '',
    model: undefined,
    thinkingLevel: undefined,
    fastMode: undefined,
    plugins: [],
    pluginSelections: emptyPluginSelections(),
    planMode: undefined,
    interfaceMode: '',
    pipelineId: '',
    pipelineName: '',
    pipelineSource: undefined,
    projectPipelineFilename: '',
    sharedPipeline: undefined,
    repoId: '',
    pipelineInputs: [],
    pluginCollectionPreferences: undefined,
    modelAliasPreferences: undefined,
    pipelineModelAliases: undefined,
    pipelinePluginCollectionIds: undefined,
    modelConfig: undefined,
    chatProjectId: '',
    chatAuthoredPayload: false,
    ifCommand: '',
    pipelineTargetKind: 'new_worktree',
    pipelineTaskId: '',
    pipelineTargetExplicit: false,
  };
}

function pipelineTargetFormFields(
  action: AutomationAction,
): Pick<
  FormState,
  'pipelineTargetKind' | 'pipelineTaskId' | 'pipelineTargetExplicit'
> {
  const resolved =
    action.type === 'worktree_pipeline'
      ? resolveAutomationPipelineTarget(action)
      : null;
  if (!resolved)
    return {
      pipelineTargetKind: 'new_worktree',
      pipelineTaskId: '',
      pipelineTargetExplicit: false,
    };
  return {
    pipelineTargetKind: resolved.kind,
    pipelineTaskId: resolved.kind === 'task' ? resolved.taskId : '',
    pipelineTargetExplicit:
      resolved.kind !== 'new_worktree' || resolved.explicit,
  };
}

export function activityToFormState(activity: ScheduledActivity): FormState {
  const base: FormState = {
    targetRequirement: activity.targetRequirement,
    ...(activity.dependencies
      ? { pipelineDependencies: activity.dependencies.pipelines }
      : {}),
    installed: activity.installedFrom !== undefined,
    mode: 'edit',
    id: activity.id,
    name: activity.name,
    enabled: activity.enabled,
    triggerKind: activity.schedule.kind,
    cronExpression:
      activity.schedule.kind === 'cron' ? activity.schedule.expression : '',
    oneTimeDate: '',
    oneTimeTime: '',
    actionType: activity.action.type,
    prompt:
      activity.action.type === 'worktree_pipeline' ||
      activity.action.type === 'pipeline_execution_resume'
        ? ''
        : (activity.action.prompt ?? ''),
    workspaceId:
      activity.action.type === 'worktree_prompt'
        ? activity.action.workspaceId
        : activity.action.type === 'worktree_pipeline'
          ? (pipelineAutomationWorkspaceId(activity.action) ?? '')
          : '',
    baseWorktreeId:
      (activity.action.type === 'worktree_prompt' ||
        activity.action.type === 'worktree_pipeline') &&
      activity.action.baseWorktreeId
        ? activity.action.baseWorktreeId
        : '',
    existingWorktreeId:
      activity.action.type === 'worktree_prompt' &&
      activity.action.existingWorktreeId
        ? activity.action.existingWorktreeId
        : '',
    workEntryId:
      (activity.action.type === 'app_advisor_prompt' ||
        activity.action.type === 'standalone_prompt') &&
      activity.action.workEntryId
        ? activity.action.workEntryId
        : '',
    botId:
      activity.action.type === 'app_advisor_prompt'
        ? (activity.action.botId ?? '')
        : '',
    sidebarGroupName:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt'
        ? (activity.action.sidebarGroupName ?? '')
        : '',
    baseBranch:
      activity.action.type === 'worktree_prompt' && activity.action.baseBranch
        ? activity.action.baseBranch
        : '',
    model:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt'
        ? activity.action.model
        : undefined,
    thinkingLevel:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt'
        ? (activity.action.modelConfig?.thinkingLevel ??
          ('thinking' in activity.action
            ? activity.action.thinking
            : undefined))
        : undefined,
    fastMode:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt'
        ? activity.action.modelConfig?.fastMode
        : undefined,
    plugins:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt'
        ? (activity.action.plugins ?? [])
        : [],
    pluginSelections:
      activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt'
        ? (activity.action.pluginSelections ?? emptyPluginSelections())
        : emptyPluginSelections(),
    ...((activity.action.type === 'app_advisor_prompt' ||
      activity.action.type === 'standalone_prompt' ||
      activity.action.type === 'worktree_prompt' ||
      activity.action.type === 'worktree_session_prompt') &&
    activity.action.sharedConnectionWrites !== undefined
      ? { sharedConnectionWrites: activity.action.sharedConnectionWrites }
      : {}),
    ...(activity.artifactRepublish
      ? {
          artifactRepublish: {
            artifactId: activity.artifactRepublish.artifactId,
          },
          artifactRepublishStored: activity.artifactRepublish,
        }
      : {}),
    planMode:
      'planMode' in activity.action ? activity.action.planMode : undefined,
    approvalMode:
      'approvalMode' in activity.action
        ? activity.action.approvalMode
        : undefined,
    promptReferences:
      'promptReferences' in activity.action
        ? activity.action.promptReferences
        : undefined,
    chatModelConfig:
      'model' in activity.action || 'prompt' in activity.action
        ? activity.action.modelConfig
        : undefined,
    interfaceMode:
      activity.action.type === 'worktree_prompt'
        ? (activity.action.interfaceMode ?? '')
        : '',
    pipelineId:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.pipelineId
        : '',
    pipelineName:
      activity.action.type === 'worktree_pipeline'
        ? (activity.action.pipelineName ?? activity.action.pipelineId)
        : '',
    pipelineSource:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.pipelineSource
        : undefined,
    projectPipelineFilename:
      activity.action.type === 'worktree_pipeline'
        ? (activity.action.projectPipelineFilename ?? '')
        : '',
    sharedPipeline:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.sharedPipeline
        : undefined,
    repoId:
      activity.action.type === 'worktree_pipeline'
        ? (activity.action.repoId ?? '')
        : '',
    pipelineInputs:
      activity.action.type === 'worktree_pipeline' && activity.action.inputs
        ? Object.entries(activity.action.inputs).map(([key, value]) => ({
            key,
            value,
          }))
        : [],
    pluginCollectionPreferences:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.pluginCollectionPreferences
        : undefined,
    modelAliasPreferences:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.modelAliasPreferences
        : undefined,
    pipelineModelAliases: undefined,
    pipelinePluginCollectionIds: undefined,
    modelConfig:
      activity.action.type === 'worktree_pipeline'
        ? activity.action.modelConfig
        : undefined,
    chatProjectId:
      activity.action.type === 'standalone_prompt'
        ? activity.action.chatProjectId
        : '',
    chatAuthoredPayload:
      activity.action.type === 'worktree_session_prompt' &&
      (activity.action.purpose !== undefined ||
        (activity.action.attachmentPaths?.length ?? 0) > 0 ||
        (activity.action.fileReferences?.length ?? 0) > 0),
    ifCommand: activity.ifCommand ?? '',
    ...pipelineTargetFormFields(activity.action),
    ...(activity.executionContext !== undefined
      ? { executionContext: activity.executionContext }
      : {}),
    ...(activity.action.type === 'worktree_session_prompt'
      ? {
          worktreeSessionTarget: {
            workspaceId: activity.action.workspaceId,
            worktreeId: activity.action.worktreeId,
            chatId: activity.action.chatId,
            ...(activity.action.workspaceName
              ? { workspaceName: activity.action.workspaceName }
              : {}),
            ...(activity.action.worktreeName
              ? { worktreeName: activity.action.worktreeName }
              : {}),
            ...(activity.action.chatTitle
              ? { chatTitle: activity.action.chatTitle }
              : {}),
          },
          ...(activity.action.fileReferences
            ? { fileReferences: activity.action.fileReferences }
            : {}),
          ...(activity.action.attachmentPaths
            ? { attachmentPaths: activity.action.attachmentPaths }
            : {}),
          ...(activity.action.attachmentPromptContexts
            ? {
                attachmentPromptContexts:
                  activity.action.attachmentPromptContexts,
              }
            : {}),
          ...(activity.action.inputMode
            ? { inputMode: activity.action.inputMode }
            : { inputMode: 'typed' as const }),
          ...(activity.action.purpose
            ? { purpose: activity.action.purpose }
            : {}),
          ...(activity.action.resumeWhen
            ? { resumeWhen: activity.action.resumeWhen }
            : {}),
          ...(activity.action.usageResumeInterruption
            ? {
                usageResumeInterruption:
                  activity.action.usageResumeInterruption,
              }
            : {}),
        }
      : {}),
  };
  if (activity.schedule.kind === 'one_time') {
    const runAt = new Date(activity.schedule.runAt);
    if (!Number.isNaN(runAt.getTime())) {
      const yyyy = runAt.getFullYear().toString().padStart(4, '0');
      const mm = (runAt.getMonth() + 1).toString().padStart(2, '0');
      const dd = runAt.getDate().toString().padStart(2, '0');
      const hh = runAt.getHours().toString().padStart(2, '0');
      const mi = runAt.getMinutes().toString().padStart(2, '0');
      base.oneTimeDate = `${yyyy}-${mm}-${dd}`;
      base.oneTimeTime = `${hh}:${mi}`;
    }
  }
  return base;
}

export const FUTURE_TIME_ERROR = 'Choose a future time.';

export function buildTrigger(state: FormState): {
  trigger?: AutomationTrigger;
  error?: string;
} {
  if (state.triggerKind === 'cron') {
    const trigger: AutomationTrigger = {
      kind: 'cron',
      expression: state.cronExpression.trim(),
      timezone: 'local',
    };
    const error = validateAutomationTrigger(trigger);
    return error ? { error: formatCronValidationError(error) } : { trigger };
  }
  if (!state.oneTimeDate || !state.oneTimeTime) {
    return {
      error: 'Pick a date and time for the one-time trigger.',
    };
  }
  const iso = `${state.oneTimeDate}T${state.oneTimeTime}:00`;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return { error: 'Choose a valid date and time.' };
  }
  if (dt.getTime() <= Date.now()) {
    return { error: FUTURE_TIME_ERROR };
  }
  return {
    trigger: { kind: 'one_time', runAt: dt.toISOString(), timezone: 'local' },
  };
}

export function actionCategoryForType(
  actionType: ActionType,
): ActionCategory | undefined {
  if (actionType === 'app_advisor_prompt') return 'app_advisor';
  if (
    actionType === 'worktree_prompt' ||
    actionType === 'worktree_pipeline' ||
    actionType === 'standalone_prompt'
  ) {
    return 'workspace';
  }
  return undefined;
}

export function workspaceActionModeForType(
  actionType: ActionType,
): WorkspaceActionMode {
  return actionType === 'worktree_pipeline' ? 'pipeline' : 'chat';
}

export function isAppAdvisorSessionPrompt(state: FormState): boolean {
  return (
    state.actionType === 'worktree_session_prompt' &&
    state.worktreeSessionTarget?.workspaceId === APP_ADVISOR_PROJECT_ID
  );
}

export function automationFormActionCategory(
  state: FormState,
): ActionCategory | undefined {
  if (state.actionType === 'worktree_session_prompt') {
    return isAppAdvisorSessionPrompt(state) ? 'app_advisor' : 'workspace';
  }
  if (
    state.actionType === 'worktree_pipeline' &&
    state.pipelineTargetKind === 'global'
  ) {
    return 'global';
  }
  return actionCategoryForType(state.actionType);
}

export function automationFormChatRunMode(
  state: FormState,
): AutomationChatRunMode | undefined {
  switch (state.actionType) {
    case 'app_advisor_prompt':
      return isBotPrimaryChatEntry(state.workEntryId)
        ? 'primary_chat'
        : state.workEntryId
          ? 'existing_chat'
          : 'new_chat';
    case 'standalone_prompt':
      return state.workEntryId ? 'existing_chat' : 'new_chat';
    case 'worktree_prompt':
      return state.existingWorktreeId ? 'existing_chat' : 'new_chat';
    case 'worktree_session_prompt':
      return 'existing_chat';
    default:
      return undefined;
  }
}

export function automationFormChatTarget(
  state: FormState,
): WorktreeSessionTarget | undefined {
  switch (state.actionType) {
    case 'worktree_session_prompt':
      return state.worktreeSessionTarget;
    case 'worktree_prompt':
      return state.existingWorktreeId
        ? {
            workspaceId: state.workspaceId,
            worktreeId: state.existingWorktreeId,
            chatId: '',
          }
        : undefined;
    case 'standalone_prompt':
      return state.workEntryId
        ? {
            workspaceId: state.chatProjectId,
            worktreeId: state.workEntryId,
            chatId: '',
          }
        : undefined;
    case 'app_advisor_prompt':
      return state.workEntryId && !isBotPrimaryChatEntry(state.workEntryId)
        ? {
            workspaceId: APP_ADVISOR_PROJECT_ID,
            worktreeId: state.workEntryId,
            chatId: '',
          }
        : undefined;
    default:
      return undefined;
  }
}

export function applyChatTargetSelection(
  state: FormState,
  workspaceId: string,
  isCowork: boolean,
  target: WorktreeSessionTarget | undefined,
): FormState {
  const isAppAdvisor = workspaceId === APP_ADVISOR_PROJECT_ID;
  const cleared: FormState = {
    ...state,
    existingWorktreeId: '',
    workEntryId: '',
    worktreeSessionTarget: undefined,
    ...(isAppAdvisor ? {} : { workspaceId: '', chatProjectId: '' }),
  };
  if (!target?.worktreeId || target.chatId) {
    return {
      ...cleared,
      actionType: 'worktree_session_prompt',
      worktreeSessionTarget: target?.worktreeId
        ? target
        : workspaceId
          ? { workspaceId, worktreeId: '', chatId: '' }
          : undefined,
    };
  }
  if (isAppAdvisor) {
    return {
      ...cleared,
      actionType: 'app_advisor_prompt',
      workEntryId: target.worktreeId,
    };
  }
  if (isCowork) {
    return {
      ...cleared,
      actionType: 'standalone_prompt',
      chatProjectId: workspaceId,
      workEntryId: target.worktreeId,
    };
  }
  return {
    ...cleared,
    actionType: 'worktree_prompt',
    workspaceId,
    existingWorktreeId: target.worktreeId,
    baseWorktreeId: '',
    baseBranch: '',
  };
}

export function applyAppAdvisorRunModeSelection(
  state: FormState,
  runMode: AutomationChatRunMode,
): FormState {
  if (
    automationFormActionCategory(state) === 'app_advisor' &&
    automationFormChatRunMode(state) === runMode
  ) {
    return state;
  }
  if (runMode === 'existing_chat') {
    return applyChatTargetSelection(
      state,
      APP_ADVISOR_PROJECT_ID,
      false,
      undefined,
    );
  }
  return {
    ...state,
    actionType: 'app_advisor_prompt',
    existingWorktreeId: '',
    workEntryId: runMode === 'primary_chat' ? BOT_PRIMARY_SCOPE_ID : '',
    ...(runMode === 'primary_chat' ? { sidebarGroupName: '' } : {}),
    worktreeSessionTarget:
      state.worktreeSessionTarget?.workspaceId === APP_ADVISOR_PROJECT_ID
        ? undefined
        : state.worktreeSessionTarget,
  };
}

export function automationFormCustomBotId(state: FormState): BotId | undefined {
  return state.actionType === 'app_advisor_prompt' &&
    state.botId !== APP_ADVISOR_BOT_ID &&
    isBotId(state.botId)
    ? state.botId
    : undefined;
}

export function applyAutomationFormBot(
  state: FormState,
  botId: string,
): FormState {
  if (botId === APP_ADVISOR_BOT_ID || !isBotId(botId)) {
    const withDefault = { ...state, botId: '' };
    return automationFormActionCategory(state) === 'app_advisor'
      ? withDefault
      : applyAppAdvisorRunModeSelection(withDefault, 'new_chat');
  }
  const runMode =
    automationFormActionCategory(state) === 'app_advisor' &&
    automationFormChatRunMode(state) === 'new_chat'
      ? 'new_chat'
      : 'primary_chat';
  const next = applyAppAdvisorRunModeSelection({ ...state, botId }, runMode);
  return { ...next, sidebarGroupName: '' };
}

export function botTargetRunMode(
  botsOn: boolean,
  current: AutomationChatRunMode | undefined,
): AutomationChatRunMode {
  if (botsOn) return 'primary_chat';
  return current === 'existing_chat' ? 'existing_chat' : 'new_chat';
}

export function botRunInModes(
  botsOn: boolean,
  state: FormState,
): AutomationChatRunMode[] {
  const modes: AutomationChatRunMode[] = [];
  if (botsOn || automationFormChatRunMode(state) === 'primary_chat')
    modes.push('primary_chat');
  modes.push('new_chat');
  if (automationFormCustomBotId(state) === undefined)
    modes.push('existing_chat');
  return modes;
}

export function chatTargetStatusAfterBotPick(
  before: FormState,
  after: FormState,
  current: AutomationChatTargetStatus,
): AutomationChatTargetStatus {
  if (automationFormChatRunMode(after) !== 'existing_chat') return 'ready';
  const was = automationFormChatTarget(before);
  const now = automationFormChatTarget(after);
  return automationFormChatRunMode(before) === 'existing_chat' &&
    was?.workspaceId === now?.workspaceId &&
    was?.worktreeId === now?.worktreeId &&
    was?.chatId === now?.chatId
    ? current
    : 'incomplete';
}

export function applyAppAdvisorActionCategorySelection(
  state: FormState,
  runMode: AutomationChatRunMode,
): FormState {
  return applyAppAdvisorRunModeSelection(
    {
      ...state,
      actionType: 'app_advisor_prompt',
      existingWorktreeId: '',
      workEntryId: '',
      botId: '',
      sidebarGroupName: '',
    },
    runMode,
  );
}

export function hasChatAuthoredPayload(state: FormState): boolean {
  return state.chatAuthoredPayload;
}

export function usageCheckFormTarget(
  state: FormState,
): WorktreeSessionTarget | undefined {
  return isUsageResumeCheck({
    type: state.actionType,
    resumeWhen: state.resumeWhen,
  })
    ? state.worktreeSessionTarget
    : undefined;
}

export function selectedAutomationWorkspaceId(state: FormState): string {
  if (state.actionType === 'standalone_prompt') return state.chatProjectId;
  if (state.actionType === 'worktree_session_prompt') {
    return state.worktreeSessionTarget?.workspaceId ?? '';
  }
  return state.workspaceId;
}

export function automationFormSidebarGroupScope(
  state: FormState,
): SidebarItemGroupScope | undefined {
  switch (state.actionType) {
    case 'app_advisor_prompt':
      return state.workEntryId || automationFormCustomBotId(state)
        ? undefined
        : { appAdvisor: true };
    case 'worktree_prompt':
      return state.existingWorktreeId ||
        state.baseWorktreeId ||
        !state.workspaceId
        ? undefined
        : { workspaceLocalId: state.workspaceId };
    case 'standalone_prompt':
      return state.workEntryId || !state.chatProjectId
        ? undefined
        : { workspaceLocalId: state.chatProjectId };
    default:
      return undefined;
  }
}

export function clearedPipelineSelection(): Pick<
  FormState,
  | 'pipelineId'
  | 'pipelineName'
  | 'pipelineSource'
  | 'projectPipelineFilename'
  | 'sharedPipeline'
  | 'repoId'
  | 'pipelineInputs'
  | 'pluginCollectionPreferences'
  | 'modelAliasPreferences'
  | 'pipelineModelAliases'
  | 'pipelinePluginCollectionIds'
  | 'modelConfig'
> {
  return {
    pipelineId: '',
    pipelineName: '',
    pipelineSource: undefined,
    projectPipelineFilename: '',
    sharedPipeline: undefined,
    repoId: '',
    pipelineInputs: [],
    pluginCollectionPreferences: undefined,
    modelAliasPreferences: undefined,
    pipelineModelAliases: undefined,
    pipelinePluginCollectionIds: undefined,
    modelConfig: undefined,
  };
}

export function applyWorkspaceActionSelection(
  state: FormState,
  mode: WorkspaceActionMode,
  selected: { id: string; isCowork: boolean } | null,
  runMode: AutomationChatRunMode = automationFormChatRunMode(state) ??
    'new_chat',
): FormState {
  const isCowork = selected?.isCowork === true;
  const selectedId = selected?.id ?? '';
  const previousId = selectedAutomationWorkspaceId(state);
  const workspaceChanged = selectedId !== previousId;
  const workspaceScopedReset: Partial<FormState> = {
    ...(workspaceChanged
      ? { baseWorktreeId: '', baseBranch: '', ...clearedPipelineSelection() }
      : {}),
    ...(workspaceChanged || automationFormActionCategory(state) !== 'workspace'
      ? { sidebarGroupName: '' }
      : {}),
  };
  if (mode === 'chat' && runMode === 'existing_chat') {
    const preserved =
      !workspaceChanged && automationFormActionCategory(state) === 'workspace'
        ? automationFormChatTarget(state)
        : undefined;
    return {
      ...applyChatTargetSelection(state, selectedId, isCowork, preserved),
      ...workspaceScopedReset,
    };
  }
  const actionType: ActionType =
    mode === 'pipeline'
      ? 'worktree_pipeline'
      : isCowork
        ? 'standalone_prompt'
        : 'worktree_prompt';
  return {
    ...state,
    actionType,
    workspaceId: actionType === 'standalone_prompt' ? '' : selectedId,
    chatProjectId: actionType === 'standalone_prompt' ? selectedId : '',
    worktreeSessionTarget: undefined,
    existingWorktreeId: '',
    workEntryId: '',
    ...workspaceScopedReset,
    ...projectPipelineTarget(state, workspaceChanged, isCowork),
  };
}

function projectPipelineTarget(
  state: FormState,
  workspaceChanged: boolean,
  isCowork: boolean,
): Pick<
  FormState,
  'pipelineTargetKind' | 'pipelineTaskId' | 'pipelineTargetExplicit'
> {
  const kind = state.pipelineTargetKind;
  if (kind === 'global')
    return {
      pipelineTargetKind: 'new_worktree',
      pipelineTaskId: '',
      pipelineTargetExplicit: false,
    };
  if (kind === 'new_worktree' && isCowork && state.pipelineTargetExplicit)
    return {
      pipelineTargetKind: 'project',
      pipelineTaskId: '',
      pipelineTargetExplicit: true,
    };
  return {
    pipelineTargetKind: kind,
    pipelineTaskId: workspaceChanged ? '' : state.pipelineTaskId,
    pipelineTargetExplicit: state.pipelineTargetExplicit,
  };
}

export function applyGlobalPipelineSelection(state: FormState): FormState {
  const projectPipeline = state.pipelineSource === 'project';
  return {
    ...state,
    actionType: 'worktree_pipeline',
    pipelineTargetKind: 'global',
    pipelineTaskId: '',
    pipelineTargetExplicit: true,
    workspaceId: '',
    chatProjectId: '',
    worktreeSessionTarget: undefined,
    existingWorktreeId: '',
    workEntryId: '',
    baseWorktreeId: '',
    baseBranch: '',
    sidebarGroupName: '',
    targetRequirement: undefined,
    ...(projectPipeline
      ? clearedPipelineSelection()
      : { repoId: '', projectPipelineFilename: '' }),
  };
}

export function applyPipelineRunInSelection(
  state: FormState,
  kind: Exclude<AutomationPipelineTargetKind, 'global'>,
  displayed: Exclude<AutomationPipelineTargetKind, 'global'>,
): FormState {
  if (kind === displayed) return state;
  return {
    ...state,
    pipelineTargetKind: kind,
    pipelineTargetExplicit: true,
    pipelineTaskId: kind === 'task' ? state.pipelineTaskId : '',
    ...(kind === 'new_worktree' ? {} : { baseWorktreeId: '', baseBranch: '' }),
  };
}

export function displayedPipelineRunIn(
  state: Pick<FormState, 'pipelineTargetKind' | 'pipelineTargetExplicit'>,
  isCowork: boolean,
): Exclude<AutomationPipelineTargetKind, 'global'> {
  const kind = state.pipelineTargetKind;
  if (kind === 'global') return isCowork ? 'project' : 'new_worktree';
  if (!state.pipelineTargetExplicit && isCowork) return 'project';
  return kind;
}

export function applyChatRunModeSelection(
  state: FormState,
  runMode: AutomationChatRunMode,
  selected: { id: string; isCowork: boolean } | null,
): FormState {
  if (automationFormChatRunMode(state) === runMode) return state;
  return applyWorkspaceActionSelection(state, 'chat', selected, runMode);
}

function sharedConnectionWritesPayload(state: FormState): {
  sharedConnectionWrites?: Record<string, string[]>;
} {
  if (
    state.actionType !== 'app_advisor_prompt' &&
    state.actionType !== 'standalone_prompt' &&
    state.actionType !== 'worktree_prompt' &&
    state.actionType !== 'worktree_session_prompt'
  )
    return {};
  const writes = Object.entries(state.sharedConnectionWrites ?? {}).filter(
    ([, tools]) => tools.length > 0,
  );
  return writes.length > 0
    ? { sharedConnectionWrites: Object.fromEntries(writes) }
    : {};
}

function buildPromptChatSettings(
  state: FormState,
): Partial<
  Pick<
    PromptAction,
    | 'model'
    | 'modelConfig'
    | 'plugins'
    | 'pluginSelections'
    | 'planMode'
    | 'approvalMode'
  >
> {
  const modelConfig = canonicalizeAgentModelConfig({
    ...state.chatModelConfig,
    ...(state.thinkingLevel !== undefined
      ? { thinkingLevel: state.thinkingLevel }
      : {}),
    ...(state.fastMode !== undefined ? { fastMode: state.fastMode } : {}),
  });
  return {
    ...(state.model ? { model: state.model } : {}),
    ...(Object.keys(modelConfig).length ? { modelConfig } : {}),
    ...(state.planMode !== undefined ? { planMode: state.planMode } : {}),
    ...(state.approvalMode !== undefined
      ? { approvalMode: state.approvalMode }
      : {}),
    ...(state.plugins.length > 0 ? { plugins: state.plugins } : {}),
    ...(hasAnySelections(state.pluginSelections)
      ? { pluginSelections: state.pluginSelections }
      : {}),
  };
}

function modelAliasPreferenceField(
  preference: unknown,
  key: 'mode' | 'base' | 'plugin_collection_id' | 'agent_id',
): string | undefined {
  if (typeof preference !== 'object' || preference === null) return undefined;
  const value: unknown = Object.entries(preference).find(
    ([entryKey]) => entryKey === key,
  )?.[1];
  return typeof value === 'string' ? value : undefined;
}

export interface ModelAliasBlock {
  readonly alias: PipelineModelAlias;
  readonly kind:
    | 'unconfigured'
    | 'missing_base'
    | 'missing_plugin_collection'
    | 'missing_agent'
    | 'agent_model';
}

export function findModelAliasBlock(
  aliases: readonly PipelineModelAlias[],
  preferences: Readonly<Record<string, unknown>> | undefined,
  pluginCollectionIds: ReadonlySet<string>,
): ModelAliasBlock | undefined {
  for (const alias of aliases) {
    const preference: unknown =
      preferences !== undefined &&
      Object.prototype.hasOwnProperty.call(preferences, alias.id)
        ? preferences[alias.id]
        : undefined;
    const mode = modelAliasPreferenceField(preference, 'mode');
    if (!preference || mode === 'reset') {
      if (!alias.defaults) return { alias, kind: 'unconfigured' };
      continue;
    }
    if (mode === 'inline') {
      const base = modelAliasPreferenceField(preference, 'base');
      if (!base || base.trim().length === 0)
        return { alias, kind: 'missing_base' };
      const pluginCollectionId = modelAliasPreferenceField(
        preference,
        'plugin_collection_id',
      );
      if (
        pluginCollectionId &&
        !pluginCollectionIds.has(pluginCollectionId.trim())
      )
        return { alias, kind: 'missing_plugin_collection' };
      continue;
    }
    const agentId = modelAliasPreferenceField(preference, 'agent_id');
    if (mode === 'agent' && (!agentId || agentId.trim().length === 0))
      return { alias, kind: 'missing_agent' };
    if (
      mode === 'agent' &&
      agentId &&
      typeof preference === 'object' &&
      preference !== null
    ) {
      const parsed = parsePipelineAgentAliasRoute({
        agent_id: agentId.trim(),
        base: Reflect.get(preference, 'base'),
      });
      if (!parsed.ok) return { alias, kind: 'agent_model' };
    }
  }
  return undefined;
}

export function getPipelineModelAliasBlockingError(
  state: FormState,
): string | undefined {
  if (
    state.actionType !== 'worktree_pipeline' ||
    !state.pipelineModelAliases ||
    state.pipelineModelAliases.length === 0
  ) {
    return undefined;
  }
  const block = findModelAliasBlock(
    state.pipelineModelAliases,
    state.modelAliasPreferences,
    new Set((state.pipelinePluginCollectionIds ?? []).map((id) => id.trim())),
  );
  if (block === undefined) return undefined;
  const label = block.alias.name || block.alias.id;
  switch (block.kind) {
    case 'unconfigured':
    case 'missing_base':
      return `Configure the ${label} model alias before saving this workflow.`;
    case 'missing_plugin_collection':
      return `Choose an existing plugin collection for the ${label} model alias.`;
    case 'missing_agent':
      return `Choose a model preset for the ${label} model alias before saving this workflow.`;
    case 'agent_model':
      return `Choose a concrete model for the ${label} model alias.`;
  }
}

function getFilteredModelAliasPreferences(
  state: FormState,
): WorktreePipelineAction['modelAliasPreferences'] {
  if (!state.modelAliasPreferences || !state.pipelineModelAliases) {
    return state.modelAliasPreferences;
  }
  const aliasIds = new Set(state.pipelineModelAliases.map((alias) => alias.id));
  const filtered = Object.fromEntries(
    Object.entries(state.modelAliasPreferences).filter(([aliasId]) =>
      aliasIds.has(aliasId),
    ),
  );
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

export function buildAction(state: FormState): {
  action?: AutomationAction;
  error?: string;
} {
  const prompt = state.prompt.trim();
  const normalizedSidebarGroupName = normalizeSidebarItemGroupName(
    state.sidebarGroupName,
  );
  const referenceError = validateConfiguredPromptReferences(
    state.prompt,
    state.promptReferences,
  );
  if (
    referenceError &&
    state.actionType !== 'worktree_pipeline' &&
    state.actionType !== 'pipeline_execution_resume'
  )
    return { error: referenceError };
  const promptReferences = state.promptReferences?.map((ref) => ({
    ...ref,
    textStart:
      ref.textStart - (state.prompt.length - state.prompt.trimStart().length),
  }));
  const referencePayload = promptReferences?.length ? { promptReferences } : {};
  const writes = sharedConnectionWritesPayload(state);
  if (
    writes.sharedConnectionWrites !== undefined &&
    !isSharedConnectionWriteList(writes.sharedConnectionWrites)
  )
    return { error: AUTOMATION_SHARED_WRITES_TOO_MANY_ERROR };
  switch (state.actionType) {
    case 'app_advisor_prompt': {
      const customBotId = automationFormCustomBotId(state);
      if (!prompt)
        return {
          error: customBotId
            ? 'Enter a prompt for the Bot.'
            : `Enter a prompt for ${ORCHESTRATOR_LABEL}.`,
        };
      return {
        action: {
          type: 'app_advisor_prompt',
          ...(customBotId ? { botId: customBotId } : {}),
          ...(state.workEntryId &&
          (!customBotId || isBotPrimaryChatEntry(state.workEntryId))
            ? { workEntryId: state.workEntryId }
            : {}),
          ...(!customBotId && !state.workEntryId && normalizedSidebarGroupName
            ? { sidebarGroupName: normalizedSidebarGroupName }
            : {}),
          prompt,
          ...buildPromptChatSettings(state),
          ...writes,
          ...referencePayload,
        },
      };
    }
    case 'standalone_prompt':
      if (!state.chatProjectId) return { error: 'Pick a project.' };
      if (!prompt)
        return { error: `Enter a prompt for the ${CHAT_LABEL} chat.` };
      return {
        action: {
          type: 'standalone_prompt',
          chatProjectId: state.chatProjectId,
          ...(state.workEntryId ? { workEntryId: state.workEntryId } : {}),
          ...(!state.workEntryId && normalizedSidebarGroupName
            ? { sidebarGroupName: normalizedSidebarGroupName }
            : {}),
          prompt,
          ...buildPromptChatSettings(state),
          ...writes,
          ...referencePayload,
        },
      };
    case 'worktree_prompt':
      if (!state.workspaceId) return { error: 'Pick a project.' };
      if (!prompt) return { error: 'Enter a prompt for the worktree chat.' };
      return {
        action: {
          type: 'worktree_prompt',
          workspaceId: state.workspaceId,
          ...(state.existingWorktreeId
            ? { existingWorktreeId: state.existingWorktreeId }
            : state.baseWorktreeId
              ? { baseWorktreeId: state.baseWorktreeId }
              : state.baseBranch
                ? { baseBranch: state.baseBranch }
                : {}),
          ...(!state.existingWorktreeId &&
          !state.baseWorktreeId &&
          normalizedSidebarGroupName
            ? { sidebarGroupName: normalizedSidebarGroupName }
            : {}),
          prompt,
          ...buildPromptChatSettings(state),
          ...writes,
          ...referencePayload,
          ...(state.interfaceMode
            ? { interfaceMode: state.interfaceMode }
            : {}),
        },
      };
    case 'worktree_pipeline': {
      const global = state.pipelineTargetKind === 'global';
      if (!global && !state.workspaceId) return { error: 'Pick a project.' };
      if (
        state.pipelineTargetKind === 'task' &&
        state.pipelineTargetExplicit &&
        !state.pipelineTaskId
      )
        return { error: AUTOMATION_PIPELINE_TASK_REQUIRED_ERROR };
      if (!state.pipelineId) return { error: 'Pick a workflow to run.' };
      if (global && state.pipelineSource === 'project')
        return { error: PIPELINE_TARGET_GLOBAL_PROJECT_PIPELINE_ERROR };
      {
        const modelAliasError = getPipelineModelAliasBlockingError(state);
        if (modelAliasError) return { error: modelAliasError };
      }
      {
        const modelAliasPreferences = getFilteredModelAliasPreferences(state);
        const seedsWorktree = state.pipelineTargetKind === 'new_worktree';
        return {
          action: {
            type: 'worktree_pipeline',
            ...pipelineTargetPayload(state),
            pipelineId: state.pipelineId,
            ...(state.pipelineSource
              ? { pipelineSource: state.pipelineSource }
              : {}),
            ...(state.pipelineName ? { pipelineName: state.pipelineName } : {}),
            ...(state.projectPipelineFilename
              ? { projectPipelineFilename: state.projectPipelineFilename }
              : {}),
            ...(state.sharedPipeline
              ? { sharedPipeline: state.sharedPipeline }
              : {}),
            ...(seedsWorktree && state.baseWorktreeId
              ? { baseWorktreeId: state.baseWorktreeId }
              : {}),
            ...(!global && state.repoId ? { repoId: state.repoId } : {}),
            ...(state.pipelineInputs.length > 0
              ? {
                  inputs: Object.fromEntries(
                    state.pipelineInputs
                      .filter((row) => row.key.trim().length > 0)
                      .map((row) => [row.key.trim(), row.value]),
                  ),
                }
              : {}),
            ...(state.pluginCollectionPreferences
              ? {
                  pluginCollectionPreferences:
                    state.pluginCollectionPreferences,
                }
              : {}),
            ...(modelAliasPreferences ? { modelAliasPreferences } : {}),
            ...(state.modelConfig ? { modelConfig: state.modelConfig } : {}),
          },
        };
      }
    }
    case 'worktree_session_prompt':
      if (
        !state.worktreeSessionTarget?.worktreeId ||
        !state.worktreeSessionTarget.chatId
      ) {
        return { error: AUTOMATION_CHAT_TARGET_INCOMPLETE_ERROR };
      }
      return buildWorktreeSessionPromptAction({
        target: state.worktreeSessionTarget,
        prompt: state.prompt,
        ...(!hasChatAuthoredPayload(state)
          ? buildPromptChatSettings(state)
          : {}),
        ...writes,
        ...(state.promptReferences?.length
          ? { promptReferences: state.promptReferences }
          : {}),
        ...(state.fileReferences
          ? { fileReferences: state.fileReferences }
          : {}),
        ...(state.attachmentPaths
          ? { attachmentPaths: state.attachmentPaths }
          : {}),
        ...(state.attachmentPromptContexts
          ? { attachmentPromptContexts: state.attachmentPromptContexts }
          : {}),
        ...(state.inputMode ? { inputMode: state.inputMode } : {}),
        ...(state.purpose ? { purpose: state.purpose } : {}),
        ...(state.resumeWhen ? { resumeWhen: state.resumeWhen } : {}),
        ...(state.usageResumeInterruption
          ? { usageResumeInterruption: state.usageResumeInterruption }
          : {}),
      });
    case 'pipeline_execution_resume':
      return {
        error: 'Scheduled workflow resumes cannot be edited.',
      };
  }
}

export const AUTOMATION_SHARED_WRITES_TOO_MANY_ERROR =
  "That's more write actions than a scheduled run can carry. Allow fewer.";

export function automationSharedWritesTooMany(state: FormState): boolean {
  const writes = state.sharedConnectionWrites;
  return writes !== undefined && !isSharedConnectionWriteList(writes);
}

export const AUTOMATION_PIPELINE_TASK_REQUIRED_ERROR =
  'Pick a task to run the workflow in.';

function pipelineTargetPayload(
  state: FormState,
): Pick<WorktreePipelineAction, 'target' | 'workspaceId'> {
  if (state.pipelineTargetKind === 'global')
    return { target: { kind: 'global' } };
  if (!state.pipelineTargetExplicit) return { workspaceId: state.workspaceId };
  return {
    workspaceId: state.workspaceId,
    target:
      state.pipelineTargetKind === 'task'
        ? { kind: 'task', taskId: state.pipelineTaskId }
        : { kind: state.pipelineTargetKind },
  };
}

export function resolveRepickedSharedPipeline(
  previous: WorktreePipelineAction['sharedPipeline'],
  info: { source: string; serverId?: string; remoteId?: string },
): WorktreePipelineAction['sharedPipeline'] {
  if (info.source !== 'shared' || !info.serverId || !info.remoteId) {
    return undefined;
  }
  const next = { serverId: info.serverId, remoteId: info.remoteId };
  if (
    previous?.installPin &&
    previous.serverId === info.serverId &&
    previous.remoteId === info.remoteId
  ) {
    return { ...next, installPin: previous.installPin };
  }
  return next;
}

export function isPreviouslyTriggeredOneTime(
  activity: ScheduledActivity,
  now = Date.now(),
): boolean {
  if (
    activity.schedule.kind !== 'one_time' ||
    activity.lastResult?.status !== 'success'
  ) {
    return false;
  }

  const nextRunAtMs = activity.nextRunAt ? Date.parse(activity.nextRunAt) : NaN;

  return !Number.isFinite(nextRunAtMs) || nextRunAtMs <= now;
}

export type AutomationFormField =
  | 'cronExpression'
  | 'oneTimeDate'
  | 'oneTimeTime'
  | 'workspace'
  | 'prompt'
  | 'pipeline'
  | 'chatTarget';

export type AutomationFormSection = 'definition' | 'trigger';

export type AutomationMutationRequestResult =
  | { ok: true; mode: 'create'; request: AutomationCreateRequest }
  | { ok: true; mode: 'update'; request: AutomationUpdateRequest }
  | {
      ok: false;
      error: string;
      field?: AutomationFormField;
      section: AutomationFormSection;
    };

function triggerErrorField(state: FormState): AutomationFormField {
  if (state.triggerKind === 'cron') return 'cronExpression';
  if (!state.oneTimeDate) return 'oneTimeDate';
  if (!state.oneTimeTime) return 'oneTimeTime';
  return 'oneTimeDate';
}

function actionErrorField(state: FormState): AutomationFormField | undefined {
  if (state.actionType === 'pipeline_execution_resume') return undefined;
  if (
    state.actionType !== 'worktree_pipeline' &&
    validateConfiguredPromptReferences(state.prompt, state.promptReferences)
  ) {
    return 'prompt';
  }
  switch (state.actionType) {
    case 'app_advisor_prompt':
      return 'prompt';
    case 'standalone_prompt':
      return state.chatProjectId ? 'prompt' : 'workspace';
    case 'worktree_prompt':
      return state.workspaceId ? 'prompt' : 'workspace';
    case 'worktree_pipeline':
      return state.pipelineTargetKind === 'global' || state.workspaceId
        ? 'pipeline'
        : 'workspace';
    case 'worktree_session_prompt':
      return !state.worktreeSessionTarget?.worktreeId ||
        !state.worktreeSessionTarget.chatId
        ? 'chatTarget'
        : 'prompt';
  }
  return undefined;
}

export function buildAutomationMutationRequest(
  formState: FormState,
): AutomationMutationRequestResult {
  const state = withEligibleArtifactRepublish(formState);
  const triggerResult = buildTrigger(state);
  if (!triggerResult.trigger) {
    return {
      ok: false,
      error: triggerResult.error ?? 'Please complete the trigger fields.',
      field: triggerErrorField(state),
      section: 'trigger',
    };
  }
  const actionResult = buildAction(state);
  if (!actionResult.action) {
    const field = actionErrorField(state);
    return {
      ok: false,
      error: actionResult.error ?? 'Please complete the action.',
      ...(field ? { field } : {}),
      section: 'definition',
    };
  }
  if (state.artifactRepublish && state.artifactRepublish.artifactId === null)
    return {
      ok: false,
      error: 'Choose an artifact to keep updated, or turn the option off.',
      section: 'definition',
    };
  if (state.mode === 'create') {
    return {
      ok: true,
      mode: 'create',
      request: {
        ...createArtifactRepublishField(state),
        name: state.name.trim() || 'Untitled workflow',
        schedule: triggerResult.trigger,
        action: actionResult.action,
        ...(state.targetRequirement
          ? { targetRequirement: state.targetRequirement }
          : {}),
        ...createDependenciesField(state),
        enabled: state.enabled,
        ...(state.ifCommand.trim()
          ? { ifCommand: state.ifCommand.trim() }
          : {}),
      },
    };
  }
  if (!state.id) {
    return {
      ok: false,
      error: 'This workflow could not be saved. Close it and try again.',
      section: 'definition',
    };
  }
  return {
    ok: true,
    mode: 'update',
    request: {
      id: state.id,
      name: state.name.trim() || undefined,
      schedule: triggerResult.trigger,
      action: actionResult.action,
      ...(!state.installed
        ? { targetRequirement: state.targetRequirement ?? null }
        : {}),
      ...updateDependenciesField(state),
      ...updateArtifactRepublishField(state),
      enabled: state.enabled,
      ifCommand: state.ifCommand.trim(),
    },
  };
}

const ARTIFACT_REPUBLISH_ACTION_TYPES: ReadonlySet<FormState['actionType']> =
  new Set([
    'worktree_prompt',
    'standalone_prompt',
    'worktree_session_prompt',
    'worktree_pipeline',
  ]);

export function isArtifactRepublishEligibleForm(state: FormState): boolean {
  return (
    ARTIFACT_REPUBLISH_ACTION_TYPES.has(state.actionType) &&
    (state.actionType !== 'worktree_pipeline' ||
      state.pipelineSource === 'user')
  );
}

export function withEligibleArtifactRepublish(state: FormState): FormState {
  if (!state.artifactRepublish || isArtifactRepublishEligibleForm(state))
    return state;
  const next: FormState = { ...state };
  delete next.artifactRepublish;
  return next;
}

export function withArtifactRepublishForFormChange(
  state: FormState,
): FormState {
  if (state.actionType === 'worktree_pipeline' && !state.pipelineId)
    return state;
  return withEligibleArtifactRepublish(state);
}

function createArtifactRepublishField(
  state: FormState,
): Pick<AutomationCreateRequest, 'artifactRepublish'> {
  const artifactId = state.artifactRepublish?.artifactId;
  return artifactId ? { artifactRepublish: { artifactId } } : {};
}

function updateArtifactRepublishField(
  state: FormState,
): Pick<AutomationUpdateRequest, 'artifactRepublish'> {
  const stored = state.artifactRepublishStored;
  const artifactId = state.artifactRepublish?.artifactId ?? null;
  if (artifactId === null) return stored ? { artifactRepublish: null } : {};
  if (stored?.artifactId === artifactId && !state.artifactRepublish?.reselected)
    return {};
  return { artifactRepublish: { artifactId } };
}

function stableSnapshotValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSnapshotValue);
  if (typeof value !== 'object' || value === null) return value;
  const entries: Array<[string, unknown]> = Object.entries(value);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries.sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (entry !== undefined) out[key] = stableSnapshotValue(entry);
  }
  return out;
}

export function rebaseAutomationFormEdits<T extends FormState>(
  saved: T,
  submitted: T,
  draft: T,
): T {
  const rebased = { ...saved };
  for (const key in { ...submitted, ...draft }) {
    if (key === 'artifactRepublish' || key === 'artifactRepublishStored')
      continue;
    if (
      !Object.is(submitted[key], draft[key]) &&
      JSON.stringify(stableSnapshotValue(submitted[key])) !==
        JSON.stringify(stableSnapshotValue(draft[key]))
    )
      rebased[key] = draft[key];
  }
  if (draft.triggerKind !== submitted.triggerKind) {
    if (draft.triggerKind === 'one_time') {
      rebased.oneTimeDate = draft.oneTimeDate;
      rebased.oneTimeTime = draft.oneTimeTime;
    } else {
      rebased.cronExpression = draft.cronExpression;
    }
  }
  return rebased;
}

export function automationFormSnapshot(state: FormState): string {
  const modelConfig = canonicalizeAgentModelConfig({
    ...state.chatModelConfig,
    ...(state.thinkingLevel !== undefined
      ? { thinkingLevel: state.thinkingLevel }
      : {}),
    ...(state.fastMode !== undefined ? { fastMode: state.fastMode } : {}),
  });
  return JSON.stringify(
    stableSnapshotValue({
      ...state,
      chatModelConfig: Object.keys(modelConfig).length
        ? modelConfig
        : undefined,
      thinkingLevel: undefined,
      fastMode: undefined,
      promptReferences: state.promptReferences?.length
        ? state.promptReferences
        : undefined,
      pluginSelections: hasAnySelections(state.pluginSelections)
        ? state.pluginSelections
        : undefined,
      pipelineModelAliases: undefined,
      pipelinePluginCollectionIds: undefined,
      pipelineDependencies: state.pipelineDependencies?.length
        ? state.pipelineDependencies
        : undefined,
      sharedConnectionWrites:
        sharedConnectionWritesPayload(state).sharedConnectionWrites,
    }),
  );
}

export function automationDraftFromSeed(seed?: AutomationDraftSeed): FormState {
  if (!seed) return applyGlobalPipelineSelection(emptyFormState());
  if ('botId' in seed)
    return applyAutomationFormBot(
      applyAppAdvisorActionCategorySelection(emptyFormState(), 'primary_chat'),
      seed.botId,
    );
  if ('trigger' in seed)
    return {
      ...applyGlobalPipelineSelection(emptyFormState()),
      name: seed.name,
      triggerKind: seed.trigger,
    };
  const selected = applyWorkspaceActionSelection(emptyFormState(), 'chat', {
    id: seed.projectId,
    isCowork: seed.isCowork,
  });
  const state = {
    ...selected,
    ...(seed.name !== undefined ? { name: seed.name } : {}),
    ...(seed.prompt !== undefined ? { prompt: seed.prompt } : {}),
  };
  return !seed.isCowork && seed.existingWorktreeId
    ? { ...state, existingWorktreeId: seed.existingWorktreeId }
    : state;
}

export function customBotOfInput(
  value: string | undefined,
): string | undefined {
  return value === undefined || value === '' || value === APP_ADVISOR_BOT_ID
    ? undefined
    : value;
}

export type BotPickerBots = ReturnType<typeof deriveWorkflowTargetBots>;

export function botPickerShown(
  bots: BotPickerBots,
  customBotId: string | undefined,
): boolean {
  return bots !== null || customBotId !== undefined;
}
