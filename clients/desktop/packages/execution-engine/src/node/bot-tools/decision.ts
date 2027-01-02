import {
  BOT_ACTION_CLASS_IDS,
  BOT_DECISION_REASON_MAX_LENGTH,
  BOT_DECISION_WHAT_MAX_LENGTH,
  parseBotDecision,
} from '@canopy/protocol/bot-decisions';
import type { CanopyToolTextResult } from '../canopy-tools/executor-ports';

export function executeRecordDecision(rawArgs: unknown): CanopyToolTextResult {
  return parseBotDecision(rawArgs) === null
    ? {
        text: `RecordDecision needs exactly what (1-${BOT_DECISION_WHAT_MAX_LENGTH} characters, one line, no double quotes or backticks), reason (1-${BOT_DECISION_REASON_MAX_LENGTH} characters, the same), actionClass (${BOT_ACTION_CLASS_IDS.join(', ')}) and undoable (true or false).`,
        isError: true,
      }
    : { text: 'Recorded. The chat shows it as decided.' };
}
