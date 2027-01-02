import {
  BOT_ACTION_TYPES,
  BROWSER_ACTION_TYPES,
  TRANSCRIPT_READ_ACTION_TYPES,
  PROJECT_ACTION_TYPES,
  EXPERIMENT_ACTION_TYPES,
  INVENTORY_SYNC_ACTION_TYPES,
  REMOTE_CONTROL_ACTION_TYPES,
  INSTALLED_ITEM_ACTION_TYPES,
  CAPABILITY_PACKAGE_ACTION_TYPES,
  PIPELINE_EXECUTIONS_ACTION_TYPES,
  PIPELINES_ACTION_TYPES,
  PULL_REQUEST_REVIEW_ACTION_TYPES,
  SHARED_ARTIFACT_ACTION_TYPES,
  SHARED_RUN_COMMENT_ACTION_TYPES,
  SLACK_MESSAGE_ACTION_TYPES,
  SEARCHABLE_WATCHER_TRIGGERS,
  SETTINGS_ACTION_TYPES,
  type AgentActionExecutionScope,
  type AgentActionHostCapabilities,
  type AgentChatCreatePlacement,
} from '@canopy/agent-actions';
import {
  DESKTOP_COWORK_CHAT_PLACEMENTS,
  DESKTOP_WORKTREE_CHAT_PLACEMENTS,
} from '../canopy-tools/definitions';
import { DESKTOP_LEGACY_ACTION_TYPES } from '../canopy-tools/worktree-actions';
import { isBotDecisionsEnabled } from '../bots/bot-decisions-rollout';
import { isBotsExperimentEnabled } from '../bots/visibility';

export function desktopActionTypes(): readonly string[] {
  return [
    'models.list',
    ...TRANSCRIPT_READ_ACTION_TYPES,
    ...PROJECT_ACTION_TYPES,
    ...BOT_ACTION_TYPES,
    ...EXPERIMENT_ACTION_TYPES,
    ...INVENTORY_SYNC_ACTION_TYPES,
    ...REMOTE_CONTROL_ACTION_TYPES,
    ...INSTALLED_ITEM_ACTION_TYPES,
    ...SETTINGS_ACTION_TYPES,
    ...CAPABILITY_PACKAGE_ACTION_TYPES,
    ...PIPELINES_ACTION_TYPES,
    ...PIPELINE_EXECUTIONS_ACTION_TYPES,
    ...BROWSER_ACTION_TYPES,
    ...PULL_REQUEST_REVIEW_ACTION_TYPES,
    ...SHARED_ARTIFACT_ACTION_TYPES,
    ...SHARED_RUN_COMMENT_ACTION_TYPES,
    ...SLACK_MESSAGE_ACTION_TYPES,
    ...DESKTOP_LEGACY_ACTION_TYPES,
  ];
}

export function desktopChatCreatePlacements(
  executionScope: AgentActionExecutionScope,
): readonly AgentChatCreatePlacement[] {
  return executionScope === 'worktree'
    ? DESKTOP_WORKTREE_CHAT_PLACEMENTS
    : DESKTOP_COWORK_CHAT_PLACEMENTS;
}

export function desktopCapabilities(options: {
  executionScope: AgentActionExecutionScope;
  allowedActionTypes?: readonly string[];
}): AgentActionHostCapabilities {
  const { executionScope } = options;
  const actionTypes = options.allowedActionTypes ?? desktopActionTypes();
  return {
    executionScope,
    actionTypes,
    botsRegistry: isBotsExperimentEnabled(),
    botDecisions: isBotDecisionsEnabled(),
    chatCreatePlacements: desktopChatCreatePlacements(executionScope),
    watcherTriggers: SEARCHABLE_WATCHER_TRIGGERS,
    watcherTargetScope: 'any',
    split: { forked: true, branched: executionScope === 'worktree' },
    hiddenInstructions: true,
    limits: true,
  };
}
