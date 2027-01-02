import type { AgentJsonSchema } from '@canopy/agent-actions';
import {
  BOT_DECISION_REASON_MAX_LENGTH,
  BOT_DECISION_WHAT_MAX_LENGTH,
} from '@canopy/desktop-shared/lib/bot-decisions';
import { BOT_ACTION_CLASS_IDS } from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import { executeRecordDecision } from '@canopy/execution-engine/node/bot-tools/decision';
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

export function runRecordDecisionTool(
  rawArgs: unknown,
  sessionHasTool: boolean,
): CanopyInjectedToolTextResult {
  if (!sessionHasTool || !isBotModesEnabled())
    return {
      text: 'RecordDecision is not available in this chat.',
      isError: true,
    };
  return executeRecordDecision(rawArgs);
}
