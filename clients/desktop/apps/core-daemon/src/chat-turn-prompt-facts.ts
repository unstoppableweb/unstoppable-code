import type { ChatTurnLaunchAttemptGiven } from './chat-host-ports';

export interface DaemonTurnPromptFacts {
  readonly given: ChatTurnLaunchAttemptGiven;
  readonly carriesHistory: boolean;
  readonly startedByOther?: boolean;
  readonly withoutSecrets?: true;
  readonly fromDevice?: true;
  readonly requestsCheckedByApp?: true;
  readonly followsAppTurn?: boolean;
}

const prompts = new Map<string, DaemonTurnPromptFacts>();

export function noteDaemonTurnPrompt(
  turnRunId: string,
  prompt: DaemonTurnPromptFacts,
): () => void {
  prompts.set(turnRunId, prompt);
  return () => void prompts.delete(turnRunId);
}

export function daemonTurnPrompt(
  turnRunId: string,
): DaemonTurnPromptFacts | undefined {
  return prompts.get(turnRunId);
}
