import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';
import {
  parseBotDecisionToolInput,
  type BotDecision,
  type BotDecisionOverrideKind,
} from '@canopy/protocol/bot-decisions';

export * from '@canopy/protocol/bot-decisions';

export function readBotDecisionToolCall(
  toolName: string,
  input: string,
  result: { readonly isError: boolean } | undefined,
): BotDecision | null {
  if (
    result === undefined ||
    result.isError ||
    getCanonicalAppAdvisorToolKey(toolName) !== 'record_decision'
  ) {
    return null;
  }
  return parseBotDecisionToolInput(input);
}

export function botDecisionOverrideFollowUp(
  kind: BotDecisionOverrideKind,
  decision: BotDecision,
): string {
  return kind === 'undo'
    ? `Override: undo your decision "${decision.what}".`
    : `Override: don't do this again in this chat ("${decision.what}").`;
}
