import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';

import { botTargetName } from '@canopy/protocol/ui-labels';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
} from '@canopy/protocol/chat-targets';
import {
  AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX,
  AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX,
  automationIfCommandIdempotencyVarNames,
  parseIfCommandOutput,
  validateSharedAutomationTargetRequirement,
} from '@canopy/protocol/automations';
import {
  AUTOMATION_ENABLED_ERROR,
  AUTOMATION_NAME_ERROR,
  AUTOMATION_REQUEST_OBJECT_ERROR,
} from '@canopy/protocol/automations/schedule-manage';
import type {
  AgentModelConfig,
  AutomationAction,
  AutomationDependencies,
  AutomationTrigger,
  ParsedAutomationIfCommandOutput,
  ScheduledActivity,
} from '../types';
import {
  codexSpeedFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  APP_ADVISOR_PROJECT_ID,
  THINKING_LEVELS,
  isChatAttachmentPromptKind,
} from '../types';
import { isShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import {
  automationPipelineTargetError,
  resolveAutomationPipelineTarget,
} from './automation-pipeline-target';
import { isChatTabPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { brandEnvCandidates } from '@canopy/execution-engine/brand/env';
import { isApprovalMode } from './approval-engine';
import {
  mapConfiguredPromptText,
  validateConfiguredPromptReferences,
} from '@canopy/protocol/configured-prompt-references';
import {
  isPipelineContentHash,
  isPipelinePackageDigest,
  isPipelinePackageIdentifier,
  PIPELINE_PACKAGE_VERSION,
} from '@canopy/protocol/pipelines';
import { SIDEBAR_ITEM_GROUP_NAME_LIMIT } from '@canopy/protocol/sidebar';

import {
  getNextAutomationTriggerRun,
  validateAutomationTrigger,
} from '@canopy/pipeline-interop/cron-schedule';

export {
  CRON_LOOKAHEAD_MINUTES,
  CRON_NO_FUTURE_RUNS,
  getNextAutomationTriggerRun,
  getNextCronRun,
  parseFiveFieldCron,
  validateAutomationTrigger,
  type ParsedCron,
  type ParsedCronField,
} from '@canopy/pipeline-interop/cron-schedule';

export function getAutomationTriggerLabel(trigger: AutomationTrigger): string {
  switch (trigger.kind) {
    case 'cron':
      return 'Scheduled';
    case 'one_time':
      return 'One-time';
    default:
      return 'Unknown';
  }
}

export interface AutomationOccurrence {
  key: string;
  activity: ScheduledActivity;
  occursAt: Date;
}

export interface EnumerateOccurrencesOptions {
  rangeStart: Date;
  rangeEnd: Date;
  maxOccurrencesPerActivity?: number;
  includeDisabled?: boolean;
}

export interface EnumerateOccurrencesResult {
  occurrences: AutomationOccurrence[];
  truncated: boolean;
}

export const DEFAULT_MAX_OCCURRENCES_PER_ACTIVITY = 2000;

export function enumerateAutomationTriggerOccurrences(
  trigger: AutomationTrigger,
  rangeStart: Date,
  rangeEnd: Date,
  maxOccurrences: number,
): { occurrences: Date[]; truncated: boolean } {
  const occurrences: Date[] = [];
  const rangeEndTime = rangeEnd.getTime();
  let cursor = new Date(rangeStart.getTime() - 1);

  while (occurrences.length < maxOccurrences) {
    const next = getNextAutomationTriggerRun(trigger, cursor);
    if (next === null || next.getTime() >= rangeEndTime) {
      return { occurrences, truncated: false };
    }

    occurrences.push(next);
    cursor = next;
  }

  const next = getNextAutomationTriggerRun(trigger, cursor);
  return {
    occurrences,
    truncated: next !== null && next.getTime() < rangeEndTime,
  };
}

export function enumerateAutomationOccurrences(
  activities: ScheduledActivity[],
  options: EnumerateOccurrencesOptions,
): EnumerateOccurrencesResult {
  const maxOccurrencesPerActivity =
    options.maxOccurrencesPerActivity ?? DEFAULT_MAX_OCCURRENCES_PER_ACTIVITY;
  const occurrences: AutomationOccurrence[] = [];
  let truncated = false;

  for (const activity of activities) {
    if (!activity.enabled && !options.includeDisabled) {
      continue;
    }

    const result = enumerateAutomationTriggerOccurrences(
      activity.schedule,
      options.rangeStart,
      options.rangeEnd,
      maxOccurrencesPerActivity,
    );

    if (result.truncated) {
      truncated = true;
    }

    for (const occursAt of result.occurrences) {
      occurrences.push({
        key: `${activity.id}:${occursAt.getTime()}`,
        activity,
        occursAt,
      });
    }
  }

  occurrences.sort((left, right) => {
    return left.occursAt.getTime() - right.occursAt.getTime();
  });

  return { occurrences, truncated };
}

export function validateAutomationAction(action: unknown): string | null {
  if (!isPlainObject(action)) {
    return 'Action must be an object.';
  }
  if (
    action.resumeWhen !== undefined ||
    action.usageResumeInterruption !== undefined
  ) {
    if (
      action.type !== 'worktree_session_prompt' ||
      action.purpose !== 'usage_limit_resume' ||
      action.resumeWhen !== 'provider_usage_clear'
    )
      return 'A provider usage check requires a chat resume action.';
    const binding = action.usageResumeInterruption;
    if (
      binding !== undefined &&
      (!isPlainObject(binding) ||
        (binding.provider !== 'claude' && binding.provider !== 'codex') ||
        !isNonEmptyString(binding.accountEmail) ||
        !isNonEmptyString(binding.userMessageId) ||
        typeof binding.detectedAt !== 'number' ||
        !Number.isFinite(binding.detectedAt) ||
        binding.detectedAt <= 0)
    )
      return 'The provider usage check has an invalid interruption.';
  }
  if (action.sidebarGroupName !== undefined) {
    if (
      action.type !== 'app_advisor_prompt' &&
      action.type !== 'standalone_prompt' &&
      action.type !== 'worktree_prompt'
    ) {
      return 'sidebarGroupName is only supported for prompt automation actions.';
    }
    if (typeof action.sidebarGroupName !== 'string') {
      return 'Prompt action sidebarGroupName, when provided, must be a string.';
    }
    if (
      Array.from(action.sidebarGroupName.trim()).length >
      SIDEBAR_ITEM_GROUP_NAME_LIMIT
    ) {
      return `Prompt action sidebarGroupName must be at most ${SIDEBAR_ITEM_GROUP_NAME_LIMIT} Unicode code points after trimming.`;
    }
  }
  if (typeof action.prompt === 'string') {
    const referencesError = validateConfiguredPromptReferences(
      action.prompt,
      action.promptReferences,
    );
    if (referencesError) return referencesError;
    if (
      action.promptReferences !== undefined &&
      action.fileReferences !== undefined
    ) {
      return 'promptReferences and legacy fileReferences cannot both be written.';
    }
  }
  switch (action.type) {
    case 'app_advisor_prompt':
      if (!isNonEmptyString(action.prompt)) {
        return 'This prompt action requires a non-empty prompt.';
      }
      if (
        action.approvalMode !== undefined &&
        !isApprovalMode(action.approvalMode)
      ) {
        return "This prompt action's approvalMode, when provided, must be a valid approval mode.";
      }
      if (action.planMode !== undefined && typeof action.planMode !== 'boolean')
        return "This prompt action's planMode must be a boolean.";
      if (
        action.botId !== undefined &&
        (typeof action.botId !== 'string' || !isBotId(action.botId))
      )
        return 'The Bot ID (botId) of this prompt action is not valid.';
      if (
        action.botId !== undefined &&
        action.botId !== APP_ADVISOR_BOT_ID &&
        action.sidebarGroupName !== undefined
      )
        return "A Bot's prompt action can't set sidebarGroupName yet.";
      if (
        action.workEntryId !== undefined &&
        !isNonEmptyString(action.workEntryId)
      ) {
        return "This prompt action's workEntryId, when provided, must be a non-empty string.";
      }
      return validateAutomationPromptChatSettings(
        action,
        "This prompt action's",
      );
    case 'standalone_prompt':
      if (!isNonEmptyString(action.chatProjectId)) {
        return 'Standalone prompt action requires a chatProjectId.';
      }
      if (!isNonEmptyString(action.prompt)) {
        return 'Standalone prompt action requires a non-empty prompt.';
      }
      if (
        action.approvalMode !== undefined &&
        !isApprovalMode(action.approvalMode)
      ) {
        return 'Standalone prompt action approvalMode, when provided, must be a valid approval mode.';
      }
      if (action.planMode !== undefined && typeof action.planMode !== 'boolean')
        return 'Standalone prompt action planMode must be a boolean.';
      if (
        action.workEntryId !== undefined &&
        !isNonEmptyString(action.workEntryId)
      ) {
        return 'Standalone prompt action workEntryId, when provided, must be a non-empty string.';
      }
      return validateAutomationPromptChatSettings(
        action,
        'Standalone prompt action',
      );
    case 'worktree_prompt':
      if (!isNonEmptyString(action.workspaceId)) {
        return 'Worktree prompt action requires a workspaceId.';
      }
      if (
        action.baseWorktreeId !== undefined &&
        !isNonEmptyString(action.baseWorktreeId)
      ) {
        return 'Worktree prompt action baseWorktreeId, when provided, must be a non-empty string.';
      }
      if (
        action.baseBranch !== undefined &&
        !isNonEmptyString(action.baseBranch)
      ) {
        return 'Worktree prompt action baseBranch, when provided, must be a non-empty string.';
      }
      if (
        action.existingBranch !== undefined &&
        !isNonEmptyString(action.existingBranch)
      ) {
        return 'Worktree prompt action existingBranch, when provided, must be a non-empty string.';
      }
      if (
        action.existingWorktreeId !== undefined &&
        !isNonEmptyString(action.existingWorktreeId)
      ) {
        return 'Worktree prompt action existingWorktreeId, when provided, must be a non-empty string.';
      }
      if (
        [
          action.existingWorktreeId,
          action.existingBranch,
          action.baseWorktreeId,
          action.baseBranch,
        ].filter((value) => value !== undefined).length > 1
      ) {
        return 'Worktree prompt action existingWorktreeId, existingBranch, baseWorktreeId, and baseBranch are mutually exclusive.';
      }
      if (!isNonEmptyString(action.prompt)) {
        return 'Worktree prompt action requires a non-empty prompt.';
      }
      {
        const settingsError = validateAutomationPromptChatSettings(
          action,
          'Worktree prompt action',
        );
        if (settingsError) return settingsError;
      }
      if (
        action.planMode !== undefined &&
        typeof action.planMode !== 'boolean'
      ) {
        return 'Worktree prompt action planMode, when provided, must be a boolean.';
      }
      if (
        action.approvalMode !== undefined &&
        !isApprovalMode(action.approvalMode)
      ) {
        return 'Worktree prompt action approvalMode, when provided, must be a valid approval mode.';
      }
      if (
        action.interfaceMode !== undefined &&
        action.interfaceMode !== 'canopy' &&
        action.interfaceMode !== 'claude-code' &&
        action.interfaceMode !== 'auto'
      ) {
        return 'Worktree prompt action interfaceMode, when provided, must be canopy, claude-code, or auto.';
      }
      if (action.purpose !== undefined && action.purpose !== 'scheduled_task') {
        return 'Worktree prompt action purpose, when provided, must be scheduled_task.';
      }
      if (
        action.workspaceName !== undefined &&
        typeof action.workspaceName !== 'string'
      ) {
        return 'Worktree prompt action workspaceName, when provided, must be a string.';
      }
      return null;
    case 'worktree_session_prompt':
      if (!isNonEmptyString(action.workspaceId)) {
        return 'Worktree Session prompt action requires a workspaceId.';
      }
      if (!isNonEmptyString(action.worktreeId)) {
        return 'Worktree Session prompt action requires a worktreeId.';
      }
      if (!isNonEmptyString(action.chatId)) {
        return 'Worktree Session prompt action requires a chatId.';
      }
      if (!isNonEmptyString(action.prompt)) {
        return 'Worktree Session prompt action requires a non-empty prompt.';
      }
      if (action.planMode !== undefined && typeof action.planMode !== 'boolean')
        return 'Worktree Session prompt action planMode must be a boolean.';
      if (
        action.approvalMode !== undefined &&
        !isApprovalMode(action.approvalMode)
      )
        return 'Worktree Session prompt action approvalMode must be valid.';
      {
        const settingsError = validateAutomationPromptChatSettings(
          action,
          'Worktree Session prompt action',
        );
        if (settingsError) return settingsError;
      }
      if (
        action.inputMode !== undefined &&
        action.inputMode !== 'typed' &&
        action.inputMode !== 'voice'
      ) {
        return 'Worktree Session prompt action inputMode, when provided, must be typed or voice.';
      }
      if (
        action.attachmentPaths !== undefined &&
        !isStringArray(action.attachmentPaths)
      ) {
        return 'Worktree Session prompt action attachmentPaths, when provided, must be an array of strings.';
      }
      if (
        action.fileReferences !== undefined &&
        (!Array.isArray(action.fileReferences) ||
          !action.fileReferences.every(isSerializableFileReference))
      ) {
        return 'Worktree Session prompt action fileReferences, when provided, must be an array of file references.';
      }
      if (
        action.attachmentPromptContexts !== undefined &&
        (!Array.isArray(action.attachmentPromptContexts) ||
          !action.attachmentPromptContexts.every(isChatAttachmentPromptContext))
      ) {
        return 'Worktree Session prompt action attachmentPromptContexts, when provided, must be an array of attachment prompt contexts.';
      }
      if (
        action.purpose !== undefined &&
        action.purpose !== 'usage_limit_resume' &&
        action.purpose !== 'scheduled_send'
      ) {
        return 'Worktree Session prompt action purpose, when provided, must be usage_limit_resume or scheduled_send.';
      }
      if (
        action.workspaceName !== undefined &&
        typeof action.workspaceName !== 'string'
      ) {
        return 'Worktree Session prompt action workspaceName, when provided, must be a string.';
      }
      if (
        action.worktreeName !== undefined &&
        typeof action.worktreeName !== 'string'
      ) {
        return 'Worktree Session prompt action worktreeName, when provided, must be a string.';
      }
      if (
        action.chatTitle !== undefined &&
        typeof action.chatTitle !== 'string'
      ) {
        return 'Worktree Session prompt action chatTitle, when provided, must be a string.';
      }
      return null;
    case 'worktree_pipeline': {
      const targetError = automationPipelineTargetError(action);
      if (targetError) return targetError;
      if (!isNonEmptyString(action.pipelineId)) {
        return 'Worktree pipeline action requires a pipelineId.';
      }
      if (
        action.pipelineSource !== undefined &&
        action.pipelineSource !== 'bundled' &&
        action.pipelineSource !== 'user' &&
        action.pipelineSource !== 'project' &&
        action.pipelineSource !== 'shared' &&
        action.pipelineSource !== 'curated'
      ) {
        return 'Worktree pipeline action pipelineSource, when provided, must be bundled, user, project, shared, or curated.';
      }
      if (
        action.baseWorktreeId !== undefined &&
        !isNonEmptyString(action.baseWorktreeId)
      ) {
        return 'Worktree pipeline action baseWorktreeId, when provided, must be a non-empty string.';
      }
      if (
        action.pipelineName !== undefined &&
        typeof action.pipelineName !== 'string'
      ) {
        return 'Worktree pipeline action pipelineName, when provided, must be a string.';
      }
      if (action.repoId !== undefined && !isNonEmptyString(action.repoId)) {
        return 'Worktree pipeline action repoId, when provided, must be a non-empty string.';
      }
      if (
        action.projectPipelineFilename !== undefined &&
        !isNonEmptyString(action.projectPipelineFilename)
      ) {
        return 'Worktree pipeline action projectPipelineFilename, when provided, must be a non-empty string.';
      }
      if (action.sharedPipeline !== undefined) {
        if (
          !isPlainObject(action.sharedPipeline) ||
          !isNonEmptyString(action.sharedPipeline.serverId) ||
          !isNonEmptyString(action.sharedPipeline.remoteId)
        ) {
          return 'Worktree pipeline action sharedPipeline, when provided, must include serverId and remoteId.';
        }
        const installPin = action.sharedPipeline.installPin;
        if (
          installPin !== undefined &&
          (!isPlainObject(installPin) ||
            !isPipelineContentHash(installPin.pipelineContentHash) ||
            (installPin.distributionMode !== 'package' &&
              installPin.distributionMode !== 'definition_only') ||
            (installPin.distributionMode === 'package'
              ? !isPipelinePackageDigest(installPin.packageDigest)
              : installPin.packageDigest !== undefined))
        ) {
          return 'Worktree pipeline action sharedPipeline.installPin must be a valid pipeline install pin.';
        }
      }
      if (action.pipelineSource === 'shared' && !action.sharedPipeline) {
        return 'Worktree pipeline action sharedPipeline is required for shared pipelines.';
      }
      if (action.inputs !== undefined) {
        const inputsError = validateStringRecord(action.inputs, 'inputs');
        if (inputsError) {
          return `Worktree pipeline action ${inputsError}`;
        }
      }
      if (
        action.pluginCollectionPreferences !== undefined &&
        !isPlainObject(action.pluginCollectionPreferences)
      ) {
        return 'Worktree pipeline action pluginCollectionPreferences, when provided, must be an object.';
      }
      if (action.modelAliasPreferences !== undefined) {
        const aliasPreferenceError = validateAutomationModelAliasPreferences(
          action.modelAliasPreferences,
        );
        if (aliasPreferenceError) {
          return `Worktree pipeline action ${aliasPreferenceError}`;
        }
      }
      if (action.modelConfig !== undefined) {
        const modelConfigError = validateAutomationModelConfig(
          action.modelConfig,
          'Worktree pipeline action modelConfig',
        );
        if (modelConfigError) return modelConfigError;
      }
      return null;
    }
    case 'pipeline_execution_resume':
      if (!isNonEmptyString(action.executionId)) {
        return 'Pipeline execution resume action requires an executionId.';
      }
      if (
        !Array.isArray(action.statusReasonIds) ||
        action.statusReasonIds.length === 0 ||
        !action.statusReasonIds.every(isNonEmptyString) ||
        new Set(action.statusReasonIds).size !== action.statusReasonIds.length
      ) {
        return 'Pipeline execution resume action statusReasonIds must be a non-empty unique string array.';
      }
      if (action.provider !== 'claude' && action.provider !== 'codex') {
        return 'Pipeline execution resume action provider must be claude or codex.';
      }
      if (action.purpose !== 'usage_limit_resume') {
        return 'Pipeline execution resume action purpose must be usage_limit_resume.';
      }
      if (!isNonEmptyString(action.pipelineName)) {
        return 'Pipeline execution resume action requires a pipelineName.';
      }
      for (const [name, value] of [
        ['projectId', action.projectId],
        ['worktreeId', action.worktreeId],
        ['workspaceName', action.workspaceName],
        ['worktreeName', action.worktreeName],
      ] as const) {
        if (value !== undefined && typeof value !== 'string') {
          return `Pipeline execution resume action ${name}, when provided, must be a string.`;
        }
      }
      return null;
    default:
      return `Unknown action type: ${String(action.type)}`;
  }
}

function isThinkingLevelValue(value: unknown): boolean {
  return typeof value === 'string' && THINKING_LEVELS.includes(value as never);
}

function validateAutomationPromptChatSettings(
  action: unknown,
  label: string,
): string | null {
  if (!isPlainObject(action)) {
    return `${label} must be an object.`;
  }
  if (action.model !== undefined && !isNonEmptyString(action.model)) {
    return `${label} model, when provided, must be a non-empty string.`;
  }
  if (action.thinking !== undefined && !isThinkingLevelValue(action.thinking)) {
    return `${label} thinking, when provided, must be a valid thinking level.`;
  }
  if (action.modelConfig !== undefined) {
    const modelConfigError = validateAutomationModelConfig(
      action.modelConfig,
      `${label} modelConfig`,
    );
    if (modelConfigError) return modelConfigError;
  }
  if (action.plugins !== undefined) {
    if (!Array.isArray(action.plugins)) {
      return `${label} plugins, when provided, must be an array.`;
    }
    if (!action.plugins.every((plugin) => isShareablePluginRef(plugin))) {
      return `${label} plugins must contain only shareable plugin refs.`;
    }
  }
  if (
    action.pluginSelections !== undefined &&
    !isChatTabPluginSelections(action.pluginSelections)
  ) {
    return `${label} pluginSelections, when provided, must be valid chat plugin selections.`;
  }
  if (
    action.sharedConnectionWrites !== undefined &&
    !isSharedConnectionWriteList(action.sharedConnectionWrites)
  ) {
    return `${label} sharedConnectionWrites, when provided, must list at most 64 tool names for each of at most 16 shared connections.`;
  }
  return null;
}

export function isSharedConnectionWriteList(
  value: unknown,
): value is Record<string, string[]> {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 16) return false;
  const isName = (name: unknown): name is string =>
    typeof name === 'string' && name.length > 0 && name.length <= 128;
  return (
    entries.every(
      ([id, tools]) =>
        isName(id) &&
        Array.isArray(tools) &&
        tools.length <= 64 &&
        tools.every(isName),
    ) && JSON.stringify(value).length <= 2048
  );
}

function validateAutomationModelAliasPreferences(
  value: unknown,
): string | null {
  if (!isPlainObject(value)) {
    return 'modelAliasPreferences, when provided, must be an object.';
  }
  for (const [aliasId, rawPreference] of Object.entries(value)) {
    const trimmedAliasId = aliasId.trim();
    if (!trimmedAliasId) {
      return 'modelAliasPreferences keys must be non-empty alias ids.';
    }
    if (!isPlainObject(rawPreference)) {
      return `modelAliasPreferences.${trimmedAliasId} must be an object.`;
    }
    if (rawPreference.mode === 'reset') {
      continue;
    }
    if (rawPreference.mode === 'agent') {
      const agentId =
        typeof rawPreference.agent_id === 'string'
          ? rawPreference.agent_id.trim()
          : '';
      if (!agentId || !agentId.startsWith('agent_model_')) {
        return `modelAliasPreferences.${trimmedAliasId}.agent_id must be an Agent model id.`;
      }
      const parsed = parsePipelineAgentAliasRoute({
        agent_id: agentId,
        base: rawPreference.base,
      });
      if (!parsed.ok)
        return `modelAliasPreferences.${trimmedAliasId}: ${parsed.error}`;
      continue;
    }
    if (rawPreference.mode === 'inline') {
      const base =
        typeof rawPreference.base === 'string' ? rawPreference.base.trim() : '';
      if (!base) {
        return `modelAliasPreferences.${trimmedAliasId}.base must be a non-empty string.`;
      }
      if (
        rawPreference.instructions !== undefined &&
        typeof rawPreference.instructions !== 'string'
      ) {
        return `modelAliasPreferences.${trimmedAliasId}.instructions, when provided, must be a string.`;
      }
      if (
        rawPreference.plugin_collection_id !== undefined &&
        !(
          typeof rawPreference.plugin_collection_id === 'string' &&
          rawPreference.plugin_collection_id.trim().length > 0
        )
      ) {
        return `modelAliasPreferences.${trimmedAliasId}.plugin_collection_id, when provided, must be a non-empty string.`;
      }
      continue;
    }
    return `modelAliasPreferences.${trimmedAliasId}.mode must be inline, agent, or reset.`;
  }
  return null;
}

function validateAutomationModelConfig(
  config: unknown,
  label: string,
): string | null {
  if (!isPlainObject(config)) {
    return `${label}, when provided, must be an object.`;
  }
  if (
    config.thinkingLevel !== undefined &&
    !isThinkingLevelValue(config.thinkingLevel)
  ) {
    return `${label}.thinkingLevel, when provided, must be a valid thinking level.`;
  }
  if (config.fastMode !== undefined && typeof config.fastMode !== 'boolean') {
    return `${label}.fastMode, when provided, must be a boolean.`;
  }
  if (config.speed !== undefined) {
    if (!isCodexSpeed(config.speed)) {
      return `${label}.speed, when provided, must be standard, fast, or ultrafast.`;
    }
    if (
      config.fastMode !== undefined &&
      config.fastMode !== codexSpeedFastMode(config.speed)
    ) {
      return `${label}.fastMode must match its speed.`;
    }
  }
  return null;
}

export function automationPipelineSpeedError(
  config: AgentModelConfig | undefined,
): string | null {
  return readCodexSpeedRecord(config) === 'ultrafast'
    ? 'Workflow schedules do not support Ultra fast. Choose Regular or Fast.'
    : null;
}

export function validateAutomationActionForWrite(
  action: unknown,
): string | null {
  const actionError = validateAutomationAction(action);
  if (actionError) return actionError;
  if (isPlainObject(action) && action.usageResumeArmedBy !== undefined)
    return 'Only the app can mark a usage check as armed by a Bot setting.';
  if (
    isPlainObject(action) &&
    action.type === 'worktree_pipeline' &&
    isPlainObject(action.modelConfig)
  ) {
    return automationPipelineSpeedError({
      speed: isCodexSpeed(action.modelConfig.speed)
        ? action.modelConfig.speed
        : undefined,
      fastMode:
        typeof action.modelConfig.fastMode === 'boolean'
          ? action.modelConfig.fastMode
          : undefined,
    });
  }
  return null;
}

const INSTALLED_FROM_REMOTE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const INSTALLED_FROM_CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const INSTALLED_FROM_PIPELINE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export const MAX_AUTOMATION_PIPELINE_DEPENDENCIES = 50;
const MAX_AUTOMATION_PIPELINE_DEPENDENCY_ID_CHARS = 1024;

function isParseableTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function validateAutomationSharedPipelineReview(
  value: unknown,
): string | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    return 'Automation sharedPipelineReview, when provided, must be an object.';
  }
  if (!isParseableTimestamp(value.detectedAt)) {
    return 'Automation sharedPipelineReview.detectedAt must be a parseable timestamp.';
  }
  if (!isNonEmptyString(value.remoteId)) {
    return 'Automation sharedPipelineReview.remoteId must be a non-empty string.';
  }
  if (
    value.pipelineName !== undefined &&
    typeof value.pipelineName !== 'string'
  ) {
    return 'Automation sharedPipelineReview.pipelineName, when provided, must be a string.';
  }
  return null;
}

export function normalizeAutomationSharedPipelineReview(
  value: ScheduledActivity['sharedPipelineReview'],
): ScheduledActivity['sharedPipelineReview'] {
  if (!value) return undefined;
  const pipelineName = value.pipelineName?.trim();
  return {
    detectedAt: value.detectedAt,
    remoteId: value.remoteId,
    ...(pipelineName ? { pipelineName } : {}),
  };
}

export function validateAutomationInstalledFrom(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    return 'Automation installedFrom, when provided, must be an object.';
  }
  if (
    !isNonEmptyString(value.remoteId) ||
    !INSTALLED_FROM_REMOTE_ID_PATTERN.test(value.remoteId)
  ) {
    return 'Automation installedFrom.remoteId must be a valid shared resource id.';
  }
  if (
    !isNonEmptyString(value.contentHash) ||
    !INSTALLED_FROM_CONTENT_HASH_PATTERN.test(value.contentHash)
  ) {
    return 'Automation installedFrom.contentHash must be a 64-character hex hash.';
  }
  if (!isParseableTimestamp(value.installedAt)) {
    return 'Automation installedFrom.installedAt must be a parseable timestamp.';
  }
  if (
    value.sourceKind !== undefined &&
    value.sourceKind !== 'shared' &&
    value.sourceKind !== 'public' &&
    value.sourceKind !== 'curated'
  ) {
    return 'Automation installedFrom.sourceKind must be shared, public, or curated.';
  }
  if (
    value.bundledPipelineLocalId !== undefined &&
    (!isNonEmptyString(value.bundledPipelineLocalId) ||
      !INSTALLED_FROM_PIPELINE_ID_PATTERN.test(value.bundledPipelineLocalId))
  ) {
    return 'Automation installedFrom.bundledPipelineLocalId must be a valid local pipeline id.';
  }
  if (
    value.bundledPipelineContentHash !== undefined &&
    (!isNonEmptyString(value.bundledPipelineContentHash) ||
      !INSTALLED_FROM_CONTENT_HASH_PATTERN.test(
        value.bundledPipelineContentHash,
      ))
  ) {
    return 'Automation installedFrom.bundledPipelineContentHash must be a 64-character hex hash.';
  }
  const pipelineDependenciesError = validateInstalledPipelineDependencies(
    value.pipelineDependencies,
  );
  if (pipelineDependenciesError) return pipelineDependenciesError;
  if (
    value.capabilityPackage !== undefined &&
    (!isPlainObject(value.capabilityPackage) ||
      value.capabilityPackage.version !== PIPELINE_PACKAGE_VERSION ||
      !isPipelinePackageDigest(value.capabilityPackage.digest))
  ) {
    return 'Automation installedFrom.capabilityPackage must be a valid package reference.';
  }
  if (
    value.approvedRunCondition !== undefined &&
    (!isNonEmptyString(value.approvedRunCondition) ||
      validateAutomationIfCommand(value.approvedRunCondition) !== null)
  ) {
    return 'Automation installedFrom.approvedRunCondition, when provided, must be a valid run-condition command.';
  }
  for (const key of [
    'staleAt',
    'firstEnableReportedAt',
    'firstSuccessReportedAt',
  ] as const) {
    if (value[key] !== undefined && !isParseableTimestamp(value[key])) {
      return `Automation installedFrom.${key}, when provided, must be a parseable timestamp.`;
    }
  }
  return null;
}

function validateInstalledPipelineDependencies(value: unknown): string | null {
  if (value === undefined) return null;
  const invalid =
    'Automation installedFrom.pipelineDependencies must list { key, localPipelineId, pipelineContentHash } entries.';
  if (
    !Array.isArray(value) ||
    value.length > MAX_AUTOMATION_PIPELINE_DEPENDENCIES
  ) {
    return invalid;
  }
  const entries: unknown[] = value;
  const keys = new Set<string>();
  for (const entry of entries) {
    if (
      !isPlainObject(entry) ||
      !isPipelinePackageIdentifier(entry.key) ||
      !isNonEmptyString(entry.localPipelineId) ||
      !INSTALLED_FROM_PIPELINE_ID_PATTERN.test(entry.localPipelineId) ||
      !isNonEmptyString(entry.pipelineContentHash) ||
      !INSTALLED_FROM_CONTENT_HASH_PATTERN.test(entry.pipelineContentHash)
    ) {
      return invalid;
    }
    if (keys.has(entry.key)) {
      return `Automation installedFrom.pipelineDependencies lists "${entry.key}" more than once.`;
    }
    keys.add(entry.key);
  }
  return null;
}

export function validateAutomationDependencies(
  value: unknown,
  options: { allowNull?: boolean } = {},
): string | null {
  if (value === undefined) return null;
  if (value === null && options.allowNull === true) return null;
  if (!isPlainObject(value) || !Array.isArray(value.pipelines)) {
    return 'Automation dependencies must be an object with a pipelines list.';
  }
  const pipelines: unknown[] = value.pipelines;
  if (pipelines.length > MAX_AUTOMATION_PIPELINE_DEPENDENCIES) {
    return `A workflow can list at most ${MAX_AUTOMATION_PIPELINE_DEPENDENCIES} pipelines.`;
  }
  for (const pipeline of pipelines) {
    if (
      !isPlainObject(pipeline) ||
      !isNonEmptyString(pipeline.pipelineId) ||
      pipeline.pipelineId.trim() !== pipeline.pipelineId ||
      pipeline.pipelineId.length >
        MAX_AUTOMATION_PIPELINE_DEPENDENCY_ID_CHARS ||
      (pipeline.source !== 'user' && pipeline.source !== 'project')
    ) {
      return 'Each automation pipeline dependency needs a pipelineId and a source of user or project.';
    }
  }
  return null;
}

export function normalizeAutomationDependencies(
  value: AutomationDependencies,
): AutomationDependencies | undefined {
  const seen = new Set<string>();
  const pipelines: AutomationDependencies['pipelines'] = [];
  for (const pipeline of value.pipelines) {
    const identity = `${pipeline.source}:${pipeline.pipelineId}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    pipelines.push({
      pipelineId: pipeline.pipelineId,
      source: pipeline.source,
    });
  }
  return pipelines.length > 0 ? { pipelines } : undefined;
}

const ARTIFACT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateAutomationArtifactRepublishRequest(
  input: unknown,
): string | null {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input))
    return 'Automation artifactRepublish must be an object or null.';
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== 'artifactId')
    return 'Automation artifactRepublish accepts only artifactId.';
  if (
    typeof input.artifactId !== 'string' ||
    !ARTIFACT_ID_PATTERN.test(input.artifactId)
  )
    return 'Automation artifactRepublish.artifactId must be an artifact id.';
  return null;
}

export function validateAutomationCreateRequest(input: unknown): string | null {
  if (!isPlainObject(input)) {
    return AUTOMATION_REQUEST_OBJECT_ERROR;
  }
  if (!isNonEmptyString(input.name)) {
    return AUTOMATION_NAME_ERROR;
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    return AUTOMATION_ENABLED_ERROR;
  }
  const scheduleError = validateAutomationTrigger(input.schedule);
  if (scheduleError) return scheduleError;
  const actionError = validateAutomationActionForWrite(input.action);
  if (actionError) return actionError;
  if (
    isPlainObject(input.action) &&
    input.action.resumeWhen === 'provider_usage_clear' &&
    (!isPlainObject(input.schedule) ||
      input.schedule.kind !== 'one_time' ||
      input.ifCommand !== undefined ||
      input.dependencies !== undefined ||
      input.targetRequirement !== undefined ||
      input.installedFrom !== undefined)
  )
    return 'A provider usage check requires a local one-time schedule without other conditions.';
  const ifCommandError = validateAutomationIfCommand(input.ifCommand);
  if (ifCommandError) return ifCommandError;
  const installedFromError = validateAutomationInstalledFrom(
    input.installedFrom,
  );
  if (installedFromError) return installedFromError;
  const dependenciesError = validateAutomationDependencies(input.dependencies);
  if (dependenciesError) return dependenciesError;
  if (
    input.executionContext !== undefined &&
    typeof input.executionContext !== 'string'
  ) {
    return 'Automation executionContext, when provided, must be a string.';
  }
  if (input.targetRequirement !== undefined) {
    const result = validateSharedAutomationTargetRequirement(
      input.targetRequirement,
    );
    if (!result.ok) return result.error;
  }
  return validateAutomationArtifactRepublishRequest(input.artifactRepublish);
}

export function formatCronValidationError(error: string): string {
  if (typeof error !== 'string' || error.length === 0) return error;
  return error.charAt(0).toUpperCase() + error.slice(1);
}

export interface AutomationActionNameResolver {
  botName?: (botId: string) => string | undefined;
  standaloneChatProjectName?: (chatProjectId: string) => string | undefined;
  workspaceName?: (workspaceId: string) => string | undefined;
  worktreeName?: (
    workspaceId: string,
    worktreeId: string,
  ) => string | undefined;
  chatTitle?: (
    workspaceId: string,
    worktreeId: string,
    chatId: string,
  ) => string | undefined;
}

export type AutomationChatRunMode =
  | 'new_chat'
  | 'existing_chat'
  | 'primary_chat';

export function isBotPrimaryChatEntry(
  workEntryId: string | undefined,
): boolean {
  return workEntryId === BOT_PRIMARY_SCOPE_ID;
}

export function getAutomationChatRunMode(
  action: AutomationAction,
): AutomationChatRunMode | undefined {
  switch (action.type) {
    case 'app_advisor_prompt':
      return isBotPrimaryChatEntry(action.workEntryId)
        ? 'primary_chat'
        : action.workEntryId
          ? 'existing_chat'
          : 'new_chat';
    case 'standalone_prompt':
      return action.workEntryId ? 'existing_chat' : 'new_chat';
    case 'worktree_prompt':
      return action.existingWorktreeId ? 'existing_chat' : 'new_chat';
    case 'worktree_session_prompt':
      return 'existing_chat';
    case 'worktree_pipeline':
    case 'pipeline_execution_resume':
      return undefined;
    default:
      return undefined;
  }
}

export interface AutomationExistingChatTarget {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
  workspaceName?: string;
  worktreeName?: string;
  chatTitle?: string;
}

export function getAutomationExistingChatTarget(
  action: AutomationAction,
): AutomationExistingChatTarget | undefined {
  switch (action.type) {
    case 'worktree_session_prompt':
      return {
        workspaceId: action.workspaceId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
        ...(action.workspaceName
          ? { workspaceName: action.workspaceName }
          : {}),
        ...(action.worktreeName ? { worktreeName: action.worktreeName } : {}),
        ...(action.chatTitle ? { chatTitle: action.chatTitle } : {}),
      };
    case 'worktree_prompt':
      return action.existingWorktreeId
        ? {
            workspaceId: action.workspaceId,
            worktreeId: action.existingWorktreeId,
            chatId: '',
            ...(action.workspaceName
              ? { workspaceName: action.workspaceName }
              : {}),
          }
        : undefined;
    case 'standalone_prompt':
      return action.workEntryId
        ? {
            workspaceId: action.chatProjectId,
            worktreeId: action.workEntryId,
            chatId: '',
          }
        : undefined;
    case 'app_advisor_prompt':
      return action.workEntryId && !isBotPrimaryChatEntry(action.workEntryId)
        ? {
            workspaceId: APP_ADVISOR_PROJECT_ID,
            worktreeId: action.workEntryId,
            chatId: '',
          }
        : undefined;
    case 'worktree_pipeline':
    case 'pipeline_execution_resume':
      return undefined;
  }
}

export function getAutomationChatRunModeLabel(
  mode: AutomationChatRunMode,
): string {
  switch (mode) {
    case 'new_chat':
      return 'New chat each run';
    case 'existing_chat':
      return 'Existing chat';
    case 'primary_chat':
      return 'Primary chat';
  }
}

function botPromptLabel(
  botId: string,
  nameResolver: AutomationActionNameResolver,
): string {
  const name = nameResolver.botName?.(botId);
  return botId === APP_ADVISOR_BOT_ID
    ? botTargetName(botId, () => name)
    : (name ?? 'Bot');
}

export function describeAutomationAction(
  action: AutomationAction,
  nameResolver: AutomationActionNameResolver = {},
): string {
  switch (action.type) {
    case 'app_advisor_prompt':
      return `${botPromptLabel(action.botId ?? APP_ADVISOR_BOT_ID, nameResolver)} prompt: ${truncatePrompt(action.prompt)}`;
    case 'standalone_prompt': {
      const chatProjectName =
        nameResolver.standaloneChatProjectName?.(action.chatProjectId) ??
        action.chatProjectId;
      return `Standalone chat (${chatProjectName}): ${truncatePrompt(action.prompt)}`;
    }
    case 'worktree_prompt': {
      const workspaceName =
        action.workspaceName ??
        nameResolver.workspaceName?.(action.workspaceId) ??
        action.workspaceId;
      return `Worktree chat (${workspaceName}): ${truncatePrompt(action.prompt)}`;
    }
    case 'worktree_session_prompt': {
      const workspaceName =
        action.workspaceName ??
        nameResolver.workspaceName?.(action.workspaceId) ??
        action.workspaceId;
      const worktreeName =
        action.worktreeName ??
        nameResolver.worktreeName?.(action.workspaceId, action.worktreeId) ??
        action.worktreeId;
      const chatTitle =
        action.chatTitle ??
        nameResolver.chatTitle?.(
          action.workspaceId,
          action.worktreeId,
          action.chatId,
        ) ??
        action.chatId;
      return `Existing chat (${workspaceName} / ${worktreeName} / ${chatTitle}): ${truncatePrompt(action.prompt)}`;
    }
    case 'worktree_pipeline': {
      const name = action.pipelineName ?? action.pipelineId;
      const target = resolveAutomationPipelineTarget(action);
      if (target?.kind === 'global') {
        return `Run workflow "${name}" with no project`;
      }
      const workspaceId = target?.workspaceId ?? action.workspaceId ?? '';
      const workspaceName =
        nameResolver.workspaceName?.(workspaceId) ?? workspaceId;
      if (target?.kind === 'task') {
        const taskName =
          nameResolver.worktreeName?.(workspaceId, target.taskId) ??
          target.taskId;
        return `Run workflow "${name}" in ${taskName} on project ${workspaceName}`;
      }
      if (target?.kind === 'project') {
        return `Run workflow "${name}" in the ${workspaceName} project folder`;
      }
      return `Run workflow "${name}" on project ${workspaceName}`;
    }
    case 'pipeline_execution_resume': {
      const provider = action.provider === 'claude' ? 'Claude' : 'Codex';
      return `Resume workflow "${action.pipelineName}" after ${provider} usage reset`;
    }
    default:
      return 'Unknown automation action';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function isSerializableFileReference(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.displayPath !== 'string') return false;
  if (typeof value.absolutePath !== 'string') return false;
  if (value.repoName !== undefined && typeof value.repoName !== 'string') {
    return false;
  }
  return true;
}

function isChatAttachmentPromptContext(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.attachmentPath !== 'string') return false;
  if (!isChatAttachmentPromptKind(value.promptKind)) return false;
  return true;
}

function validateStringRecord(
  value: unknown,
  fieldName: string,
): string | null {
  if (!isPlainObject(value)) {
    return `${fieldName} must be a string record.`;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      return `${fieldName}[${key}] must be a string.`;
    }
  }
  return null;
}

function truncatePrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (trimmed.length <= 80) return trimmed;
  return `${trimmed.slice(0, 77)}...`;
}

export const AUTOMATION_IF_CMD_OUTPUT_SUFFIX = 'AUTOMATION_IF_CMD_OUTPUT';

export const AUTOMATION_IF_CMD_OUTPUT_VAR_NAMES: string[] = brandEnvCandidates(
  AUTOMATION_IF_CMD_OUTPUT_SUFFIX,
);

const AUTOMATION_IF_CMD_OUTPUT_VAR_NAME_SET = new Set<string>(
  AUTOMATION_IF_CMD_OUTPUT_VAR_NAMES,
);

export const AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES: string[] =
  automationIfCommandIdempotencyVarNames(
    brandEnvCandidates(AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX),
    AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX,
  );

export const AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_VAR_NAMES: string[] =
  automationIfCommandIdempotencyVarNames(
    brandEnvCandidates(AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX),
    AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX,
  );

const AUTOMATION_IF_CMD_IDEMPOTENCY_VAR_NAMES = {
  key: new Set(AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES),
  scope: new Set(AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_VAR_NAMES),
};

export function getAutomationIfCommandVariableDefinitions(): Array<{
  name: string;
  description: string;
}> {
  return [
    {
      name:
        AUTOMATION_IF_CMD_OUTPUT_VAR_NAMES[0] ??
        AUTOMATION_IF_CMD_OUTPUT_SUFFIX,
      description: 'Standard output captured from the activity If Command.',
    },
  ];
}

export function createAutomationPromptVariableToken(name: string): string {
  return `{{${name}}}`;
}

export function interpolateAutomationIfCommandOutput(
  text: string,
  output: string,
): string {
  return text.replace(
    /\{\{\s*([A-Z0-9_]+)\s*\}\}/g,
    (match: string, variableName: string): string =>
      AUTOMATION_IF_CMD_OUTPUT_VAR_NAME_SET.has(variableName) ? output : match,
  );
}

export function interpolateAutomationActionIfCommandOutput(
  action: AutomationAction,
  output: string,
): AutomationAction {
  switch (action.type) {
    case 'app_advisor_prompt':
    case 'standalone_prompt':
    case 'worktree_prompt':
    case 'worktree_session_prompt': {
      const configured = mapConfiguredPromptText(
        action.prompt,
        action.promptReferences,
        (text) => interpolateAutomationIfCommandOutput(text, output),
      );
      return { ...action, ...configured };
    }
    case 'worktree_pipeline':
    case 'pipeline_execution_resume':
      return action;
  }
}

export function parseAutomationIfCommandOutput(
  stdout: string,
): ParsedAutomationIfCommandOutput {
  return parseIfCommandOutput(stdout, AUTOMATION_IF_CMD_IDEMPOTENCY_VAR_NAMES);
}

export const MAX_AUTOMATION_IF_COMMAND_CHARS = 20_000;

export function validateAutomationIfCommand(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    return 'Automation ifCommand, when provided, must be a string.';
  }
  if (value.length > MAX_AUTOMATION_IF_COMMAND_CHARS) {
    return `Automation ifCommand is too long (max ${MAX_AUTOMATION_IF_COMMAND_CHARS} characters).`;
  }
  return null;
}
