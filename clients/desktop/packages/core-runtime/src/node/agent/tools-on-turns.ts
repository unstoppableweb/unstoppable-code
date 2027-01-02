import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  CoreChatTurnLaunchIntent,
  WorkerAgentHarness,
} from '@canopy/protocol/canopy-core';
import {
  CODEX_HOME_REFUSAL,
  CODEX_SETTINGS_UNREAD,
  TURN_VARIABLES_UNREADABLE,
} from '../../user-environment';
import type { SecretPresence } from './secrets';
import { TURN_MODEL_POLICY_BLOCKED_MESSAGE } from './turn-model-policy';

export const SENT_BY_APP_FIELDS = [
  'autoResume',
  'resumesInterruptedTurn',
  'watcherFired',
  'watcherDeliveryId',
  'internalRow',
  'agentSent',
  'managedDelegationDeliveryId',
  'admittedApproval',
] as const;

export type ToolsOnGap =
  | 'load_more_tools'
  | 'base_branch_tool'
  | 'delegation'
  | 'inherited_plugins'
  | 'forked_history'
  | 'shorter_command_output'
  | 'turns_in_core_daemon'
  | 'agent_messages_only_in_app'
  | 'senders_only_in_app';

export interface ToolsOnGaps {
  readonly everyChat: readonly ToolsOnGap[];
}

export const TOOLS_ON_GAPS: Readonly<Record<WorkerAgentHarness, ToolsOnGaps>> =
  {
    claude: {
      everyChat: [],
    },
    codex: {
      everyChat: [],
    },
    cursor: {
      everyChat: [],
    },
    copilot: {
      everyChat: [],
    },
    opencode: {
      everyChat: [],
    },
    antigravity: {
      everyChat: [],
    },
  };

export type ToolsOnMainReason =
  | ToolsOnGap
  | 'billing'
  | 'credits_cannot_pay'
  | 'codex_settings_unread'
  | 'service_uses_own_login'
  | 'service_kind_unread'
  | 'other_chat_kind'
  | 'agent_unknown'
  | 'not_a_persons_message'
  | 'paired_device'
  | 'plan_mode'
  | 'model_only_in_app'
  | 'model_blocked'
  | 'agent_unavailable'
  | 'persistent_effort'
  | 'earlier_messages_owed'
  | 'session_gone'
  | 'model_removed'
  | 'model_of_another_agent'
  | 'settings_unread'
  | 'secrets_present'
  | 'secrets_unread'
  | 'settings_environment'
  | 'variables_unread'
  | 'home_for_codex'
  | 'picks_not_ready'
  | 'sign_in_in_app'
  | 'work_left_in_app'
  | 'refused_in_core_daemon';

export function gapsWithToolsOff(
  gaps: Readonly<Record<string, ToolsOnGaps>> = TOOLS_ON_GAPS,
): Readonly<Record<string, ToolsOnGaps>> {
  return Object.fromEntries(
    Object.entries(gaps).map(([agent, { everyChat }]) => [
      agent,
      { everyChat: everyChat.filter((gap) => gap !== 'load_more_tools') },
    ]),
  );
}

export function usesPersonalTurnHost(
  agent: string | undefined,
): agent is 'cursor' | 'copilot' | 'opencode' | 'antigravity' {
  return (
    agent === 'cursor' ||
    agent === 'copilot' ||
    agent === 'opencode' ||
    agent === 'antigravity'
  );
}

export function takesOwedHistory(agent: string | undefined): boolean {
  return (
    agent === 'claude' ||
    agent === 'codex' ||
    agent === 'cursor' ||
    agent === 'copilot' ||
    agent === 'opencode' ||
    agent === 'antigravity'
  );
}

export function owedHistoryNeedsBothSides(agent: string | undefined): boolean {
  return agent !== 'claude' && agent !== 'codex' && takesOwedHistory(agent);
}

export const agentMessagesGetSecrets = (): boolean => false;

export function hidesSavedSecrets(agent: string): boolean {
  return (
    agent === 'claude' ||
    agent === 'codex' ||
    agent === 'cursor' ||
    agent === 'copilot' ||
    agent === 'opencode' ||
    agent === 'antigravity'
  );
}

export function turnCapabilityProvider(
  agent: string,
): 'claude' | 'codex' | 'opencode' | undefined {
  if (agent === 'cursor' || agent === 'copilot' || agent === 'antigravity')
    return 'claude';
  if (agent === 'claude' || agent === 'codex' || agent === 'opencode')
    return agent;
  return undefined;
}

export function turnStartChoices(request: {
  readonly model?: string;
  readonly providerType?: AgentProviderType;
  readonly executionHarness?: WorkerAgentHarness;
  readonly modelConfig?: AgentModelConfig;
  readonly thinkingLevel?: AgentModelConfig['thinkingLevel'];
  readonly codexFastModeEnabled?: boolean;
  readonly quickTurn?: true;
}): Pick<CoreChatTurnLaunchIntent, 'model' | 'harness' | 'quickTurn'> {
  const config = request.modelConfig;
  const thinkingLevel = request.thinkingLevel ?? config?.thinkingLevel ?? null;
  const fast =
    config?.fastMode === true || request.codexFastModeEnabled === true;
  const persistent =
    thinkingLevel === 'persistent' && request.model
      ? ({
          model: request.model,
          harness: 'codex',
          route: 'codex-native',
        } as const)
      : undefined;
  const native = persistent ? 'codex' : null;
  return {
    model: {
      selectedModelId: request.model ?? null,
      thinkingLevel,
      speed: config?.speed ?? (fast ? 'fast' : null),
      contextWindow: config?.contextWindow ?? null,
      ...(persistent && { persistent }),
    },
    harness: {
      providerType: request.providerType ?? native,
      executionHarness: request.executionHarness ?? native,
    },
    ...(request.quickTurn !== undefined && { quickTurn: request.quickTurn }),
  };
}

export interface ToolsOnTurn {
  readonly agent: string | undefined;
  readonly unread: boolean;
  readonly personsMessage: boolean;
  readonly pairedDevice: boolean;
  readonly planMode: boolean;
  readonly modelOnlyInApp: boolean;
  readonly modelOfAnotherAgent?: boolean;
  readonly thinkingLevel?: string | null;
  readonly owesHistory: boolean;
}

export function toolsOnTurnReason(
  turn: ToolsOnTurn,
  gaps: Readonly<Record<string, ToolsOnGaps>> = TOOLS_ON_GAPS,
): ToolsOnMainReason | undefined {
  const { agent } = turn;
  if (agent === undefined || !Object.prototype.hasOwnProperty.call(gaps, agent))
    return 'agent_unknown';
  const missing = gaps[agent]?.everyChat[0];
  if (missing) return missing;
  if (turn.unread) return 'settings_unread';
  if (!turn.personsMessage) return 'not_a_persons_message';
  if (turn.pairedDevice) return 'paired_device';
  if (
    turn.planMode &&
    agent !== 'claude' &&
    agent !== 'codex' &&
    !usesPersonalTurnHost(agent)
  )
    return 'plan_mode';
  if (turn.modelOfAnotherAgent) return 'model_of_another_agent';
  if (turn.modelOnlyInApp) return 'model_only_in_app';
  if (turn.thinkingLevel === 'persistent' && agent !== 'codex')
    return 'persistent_effort';
  return turn.owesHistory && !takesOwedHistory(agent)
    ? 'earlier_messages_owed'
    : undefined;
}

export function toolsOnUseReason(
  agent: string,
  chat: {
    readonly paidInApp:
      | boolean
      | 'credits_cannot_pay'
      | 'codex_settings_unread';
    readonly secrets: SecretPresence;
    readonly checksSecrets?: boolean;
    readonly settingsVariables:
      | boolean
      | 'settings_environment'
      | 'variables_unread'
      | 'home_for_codex';
  },
  gaps: Readonly<Record<string, ToolsOnGaps>> = TOOLS_ON_GAPS,
): ToolsOnMainReason | undefined {
  if (chat.secrets === 'unknown') return 'secrets_unread';
  if (
    chat.secrets === 'present' &&
    !(hidesSavedSecrets(agent) && chat.checksSecrets)
  )
    return 'secrets_present';
  if (chat.settingsVariables)
    return chat.settingsVariables === true
      ? 'settings_environment'
      : chat.settingsVariables;
  if (!Object.prototype.hasOwnProperty.call(gaps, agent))
    return 'agent_unknown';
  if (typeof chat.paidInApp === 'string') return chat.paidInApp;
  return chat.paidInApp ? 'billing' : undefined;
}

export const CREDITS_CANNOT_PAY_MESSAGE =
  "AI Credits can't pay for this message, so it wasn't sent. Check your AI Credits balance, or choose another provider below the message box, then send it again.";
const AGENT_NAMES: Readonly<Record<string, readonly [string, string]>> = {
  cursor: ['Cursor', 'a Cursor'],
  copilot: ['Copilot', 'a Copilot'],
  opencode: ['OpenCode', 'an OpenCode'],
  antigravity: ['Google', 'a Google'],
};

export function modelOfAnotherAgentRefusal(agent: string | undefined): string {
  const names = AGENT_NAMES[agent ?? ''];
  return names
    ? `This chat runs on ${names[0]}, but its model belongs to another agent. Choose ${names[1]} model, then send again.`
    : "This chat's model belongs to another agent. Choose another model, then send again.";
}

export function turnPreparationRefusal(
  reason:
    | ToolsOnMainReason
    | 'ready'
    | 'unread'
    | 'unanswered'
    | 'no_app'
    | undefined,
  agent?: string,
): string | undefined {
  if (reason === 'model_of_another_agent')
    return modelOfAnotherAgentRefusal(agent);
  if (reason === 'picks_not_ready')
    return "This chat's skills or plugins aren't ready. Try again once they're available.";
  if (reason === 'unanswered')
    return "The app couldn't check this chat's skills, plugins and MCP servers, so this message wasn't sent. Check that its MCP servers work, then send it again.";
  if (reason === 'no_app')
    return "The app isn't open, so this chat's skills, plugins and MCP servers couldn't be checked and this message wasn't sent. Open the app, then send it again.";
  if (reason === 'secrets_unread')
    return "Couldn't check saved secrets. Try again when the secret store is available.";
  if (reason === 'credits_cannot_pay') return CREDITS_CANNOT_PAY_MESSAGE;
  if (reason === 'codex_settings_unread') return CODEX_SETTINGS_UNREAD;
  if (reason === 'variables_unread') return TURN_VARIABLES_UNREADABLE;
  if (reason === 'home_for_codex') return CODEX_HOME_REFUSAL;
  if (reason === 'model_blocked') return TURN_MODEL_POLICY_BLOCKED_MESSAGE;
  if (reason === 'settings_unread')
    return "Couldn't read this chat's settings. Try sending again.";
  if (reason === 'session_gone')
    return "This chat's session can no longer be resumed. Continue in a new chat.";
  if (reason === 'model_removed')
    return 'This model is no longer available. Pick another model to continue.';
  return undefined;
}
