import { takesOwedHistory } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { CoreChatTurnLaunchIntent } from '@canopy/protocol/canopy-core';
import { daemonProviderOfModel } from './agent-provider-turn-harness';
import { isAgentModelId, nativeModelHarness } from './chat-turn-agents';
import type { ChatTab } from './chat-turn-dispatch-match';
import { agentForIntent } from './chat-turn-launch-builder';
import { isOllamaTurn } from './chat-turn-provider';

export const QUEUED_AGENT_ROW_ENDED = {
  agent:
    "This chat was switched to another agent while this message was waiting, so it wasn't sent.",
  planMode:
    "This chat is now in plan mode, and an agent's message can't run there, so it wasn't sent.",
  autoModel:
    "This chat now chooses its model automatically, and an agent's message can't run there, so it wasn't sent.",
  owedHistory:
    "This chat's agent hasn't read the earlier messages yet, so this waiting message wasn't sent. Send it again after the chat's next turn.",
  payer:
    "What pays for this chat changed while this message was waiting, so it wasn't sent.",
  approval:
    "This chat's approval mode became stricter while this message was waiting, so it wasn't sent.",
} as const;

interface QueuedAgentRowChat {
  readonly tab: ChatTab;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly movedFrom: ReadonlySet<string>;
}

export function wasSwitchedToAnotherAgent({
  tab,
  intent,
  movedFrom,
}: QueuedAgentRowChat): boolean {
  if ((intent.defaultRoute?.provider ?? tab.providerType) === undefined)
    return false;
  const agent = agentForIntent(tab, intent, movedFrom);
  if (!agent) return true;
  const model = intent.model.selectedModelId;
  if (model === null || isAgentModelId(model)) return false;
  if (
    tab.providerType !== undefined &&
    (tab.providerType === 'ollama') !== isOllamaTurn({ model })
  )
    return true;
  const sentTo = nativeModelHarness(model) ?? daemonProviderOfModel(model);
  return (
    sentTo !== undefined &&
    sentTo !== agent &&
    !(agent === 'opencode' && (sentTo === 'claude' || sentTo === 'codex'))
  );
}

export function queuedAgentRowEnd(
  chat: QueuedAgentRowChat & {
    readonly byAutomation: boolean;
    readonly cowork: boolean;
  },
): string | undefined {
  const { tab, intent, movedFrom, byAutomation, cowork } = chat;
  if (wasSwitchedToAnotherAgent(chat)) return QUEUED_AGENT_ROW_ENDED.agent;
  if (
    !byAutomation &&
    (tab.planMode === true || intent.mode?.planMode === true)
  )
    return QUEUED_AGENT_ROW_ENDED.planMode;
  if (tab.modelSelectionMode === 'auto' || intent.modelSelectionMode === 'auto')
    return QUEUED_AGENT_ROW_ENDED.autoModel;
  return tab.providerSwitchSeedPending === true &&
    !byAutomation &&
    !(cowork && takesOwedHistory(agentForIntent(tab, intent, movedFrom)))
    ? QUEUED_AGENT_ROW_ENDED.owedHistory
    : undefined;
}
