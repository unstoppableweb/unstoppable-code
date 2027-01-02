import { chatTurnPausedDurationMs } from '@canopy/agent-transcript/turn';
import type { ChatTurnStateChange } from '../services/chat-turn-state-handoff';
import type { ObservabilityService } from './service';

export function installTurnStateAudit(
  observability: ObservabilityService,
  chatState: {
    onTurnStateChange(
      listener: (change: ChatTurnStateChange) => void,
    ): () => void;
  },
): () => void {
  observability.enableTurnStateAudit();
  return chatState.onTurnStateChange((change) => {
    if (change.cause === 'lifecycle')
      observability.observeTurnState(change.scope, change.state);
    const ended = change.state.lastEnded;
    for (const effect of change.effects) {
      if (
        effect.type !== 'timer.close' ||
        effect.durationMs === undefined ||
        ended === undefined ||
        ended.id !== effect.turnId
      )
        continue;
      observability.recordCanonicalTurnDuration(
        change.scope.projectId,
        change.scope.worktreeId,
        change.scope.chatId,
        {
          turnId: effect.turnId,
          ...(ended.userMessageId === undefined
            ? {}
            : { userMessageId: ended.userMessageId }),
          durationMs: effect.durationMs,
          pausedMs: chatTurnPausedDurationMs(ended),
        },
      );
    }
  });
}
