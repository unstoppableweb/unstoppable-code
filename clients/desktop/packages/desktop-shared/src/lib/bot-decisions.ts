/*
 * CAN-10156 (Bot modes S8): a Bot's decision event and its Override.
 *
 * A decision is one RecordDecision tool call: its input is the closed record
 * below, and the chat history keeps it with the call. `parseBotDecision` is
 * the one check, run by the tool when it is called and again by the chat row
 * when it reads the call back, so an old or garbled call shows as an
 * ordinary tool call instead.
 *
 * An Override is an appended system message whose text block carries
 * `botDecisionOverride`. Main writes it once per decision and derives its
 * kind from the recorded `undoable`; the person's follow-up message to the
 * Bot then quotes the decision as data.
 */
import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';
import {
  parseBotDecisionToolInput,
  type BotDecision,
  type BotDecisionOverrideKind,
} from '@canopy/protocol/bot-decisions';

// CAN-9199 L2-2: the pure decision and Override code lives in
// @canopy/protocol/bot-decisions, shared with the daemon chat host.
export * from '@canopy/protocol/bot-decisions';

/**
 * The decision a chat's tool call records, or `null`: a successful
 * `record_decision` call with a valid record. The Decided row and the rule
 * that keeps it on its own row when a turn folds both read a call through
 * this one check, so the row never shows unfolded only. The call's own
 * tool-use id names it; a read-back result carries no id of its own.
 */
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

/**
 * The person's follow-up to the Bot. The decision's text is the Bot's own
 * words, so it is quoted as data, never phrased as an instruction.
 */
export function botDecisionOverrideFollowUp(
  kind: BotDecisionOverrideKind,
  decision: BotDecision,
): string {
  return kind === 'undo'
    ? `Override: undo your decision "${decision.what}".`
    : `Override: don't do this again in this chat ("${decision.what}").`;
}
