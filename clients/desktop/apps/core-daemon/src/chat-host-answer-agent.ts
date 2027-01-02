import type { CoreChatTurnLaunchIntent } from '@canopy/protocol/canopy-core';
import type { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  harnessOf,
  movedFromAttempts,
  type ChatTab,
} from './chat-turn-dispatch-match';
import {
  chooseLaunchModel,
  runsHere,
  type DaemonTurnModelDefault,
} from './chat-turn-model-default';

export const REASON_ANSWER_AGENT_UNSERVED =
  "This chat's agent can't take an answer on the background service yet, so your answer was not sent. Switch the chat to Claude or Codex, then answer again.";

const storesNoAgent = (
  tab: Pick<ChatTab, 'providerType'>,
  intent: CoreChatTurnLaunchIntent,
): boolean => (intent.defaultRoute?.provider ?? tab.providerType) === undefined;

export async function defaultAgentUnserved(
  workspaceId: string,
  tab: Pick<ChatTab, 'providerType' | 'model'>,
  intent: CoreChatTurnLaunchIntent | undefined,
  modelDefault: DaemonTurnModelDefault | undefined,
): Promise<boolean> {
  if (!intent || !storesNoAgent(tab, intent)) return false;
  const chosen = await chooseLaunchModel({
    workspaceId,
    tab,
    intent,
    retry: false,
    routeTrusted: false,
    modelDefault,
  });
  return chosen.ok ? chosen.route === undefined : chosen.reason === 'harness';
}

export function workerRunsAnswer(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
  defaultUnserved: boolean,
): boolean {
  if (!intent) return true;
  if (storesNoAgent(tab, intent)) return !defaultUnserved;
  const harness = harnessOf(
    tab,
    intent.defaultRoute,
    movedFromAttempts(view, tab.id, tab, intent),
  );
  return harness !== null && runsHere(harness);
}
