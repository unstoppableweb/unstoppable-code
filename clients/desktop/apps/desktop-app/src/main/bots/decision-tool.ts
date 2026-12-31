/**
 * RecordDecision (CAN-10156): a Bot records a decision it made on its own.
 * The call itself is the record: the chat history keeps its input, and the
 * chat shows it as a "Decided" row. The handler only checks the input, so it
 * writes nothing and is classed `read`.
 */
import type { AgentJsonSchema } from '@canopy/agent-actions';
import {
  BOT_DECISION_REASON_MAX_LENGTH,
  BOT_DECISION_WHAT_MAX_LENGTH,
  parseBotDecision,
} from '@canopy/desktop-shared/lib/bot-decisions';
import { BOT_ACTION_CLASS_IDS } from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { isBotModesEnabled } from './bot-modes-rollout';

export const RECORD_DECISION_DESCRIPTION =
  'Record a decision you made on your own, right after you act on it, so the person sees it in this chat as a "Decided" row they can override. One call per decision. `what` says what you did and `reason` why, each one plain line without double quotes or backticks; `actionClass` is the kind of action you took; `undoable` is whether you can undo it with your normal actions. If the person overrides it, you get a follow-up message in this chat.';

export const RECORD_DECISION_JSON_SCHEMA: AgentJsonSchema = {
  type: 'object',
  properties: {
    what: {
      type: 'string',
      minLength: 1,
      maxLength: BOT_DECISION_WHAT_MAX_LENGTH,
      pattern: '^[^"`]*$',
      description:
        'What you decided and did, one plain line without double quotes or backticks.',
    },
    reason: {
      type: 'string',
      minLength: 1,
      maxLength: BOT_DECISION_REASON_MAX_LENGTH,
      pattern: '^[^"`]*$',
      description: 'Why, one plain line without double quotes or backticks.',
    },
    actionClass: {
      type: 'string',
      enum: [...BOT_ACTION_CLASS_IDS],
      description:
        'read, local-change, external (push, pull request, CI), merge, send-message, share-settings-delete or shell.',
    },
    undoable: {
      type: 'boolean',
      description: 'Whether you can undo it with your normal actions.',
    },
  },
  required: ['what', 'reason', 'actionClass', 'undoable'],
  additionalProperties: false,
};

/**
 * Runs a RecordDecision call. `sessionHasTool` is the calling session's
 * start-time binding; the switch is read again here, at the call.
 */
export function runRecordDecisionTool(
  rawArgs: unknown,
  sessionHasTool: boolean,
): CanopyInjectedToolTextResult {
  if (!sessionHasTool || !isBotModesEnabled())
    return {
      text: 'RecordDecision is not available in this chat.',
      isError: true,
    };
  if (parseBotDecision(rawArgs) === null)
    return {
      text: `RecordDecision needs exactly what (1-${BOT_DECISION_WHAT_MAX_LENGTH} characters, one line, no double quotes or backticks), reason (1-${BOT_DECISION_REASON_MAX_LENGTH} characters, the same), actionClass (${BOT_ACTION_CLASS_IDS.join(', ')}) and undoable (true or false).`,
      isError: true,
    };
  return { text: 'Recorded. The chat shows it as decided.' };
}
