import type { BotWorkChangeNotice } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { notifyBotWorkWritten } from './registry-change-events';
import {
  recordBotCheckInTurnEnd,
  recordBotSuggestion,
  recordBotWorkItemChange,
} from './work-telemetry';

export function applyDaemonBotWorkNotice(
  botId: BotId,
  change: BotWorkChangeNotice,
): void {
  switch (change.kind) {
    case 'item': {
      const { itemId, revision, created, status, statusChanged } = change;
      notifyBotWorkWritten({
        botId,
        item: { itemId, revision },
        deleted: false,
      });
      recordBotWorkItemChange(botId, { created, status, statusChanged });
      return;
    }
    case 'question':
      notifyBotWorkWritten();
      return;
    case 'checkIn.ended':
      notifyBotWorkWritten();
      recordBotCheckInTurnEnd(botId, change.quiet);
      return;
    case 'suggestion.granted':
      recordBotSuggestion(botId, { granted: true });
      return;
    case 'suggestion.refused':
      recordBotSuggestion(botId, { granted: false, reason: change.reason });
  }
}
