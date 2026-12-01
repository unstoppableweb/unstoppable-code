import type {
  ChatWatcherFiredInfo,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type {
  ConversationMessage,
  ConversationTurn,
} from './conversation-v2-wire';
import { agentSentFromCoreSender } from './cloud-agent-sender';
import {
  cloudWatcherFiredFromContext,
  hasVisibleContextItems,
} from './cloud-hidden-context';

// ---------------------------------------------------------------------------
// A queued Core turn's row, as REST's conversation v2 projection shows it and
// the web core's `core.chat.snapshot.get` serves it (CAN-6509): one reading
// of Core's turn and prompt message for both.
// ---------------------------------------------------------------------------

/** A prompt's text: a string, or its text parts joined. */
export function conversationContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (
        typeof part === 'object' &&
        part !== null &&
        'text' in part &&
        typeof part.text === 'string'
      ) {
        return part.text;
      }
      return '';
    })
    .join('');
}

/** The holds Core's session reports (`backgroundWorkHold`, `backgroundWorkHoldPreview`). */
export interface QueuedTurnHolds {
  readonly hold?: boolean;
  readonly holdPreview?: boolean;
}

export interface QueuedTurnDisplay {
  readonly text: string;
  readonly promptSource: 'human' | 'automated';
  readonly watcherFired?: ChatWatcherFiredInfo;
  /** As Core stored it: a cloud chat sender names Core's project id. */
  readonly agentSent?: AgentSentInfo;
  readonly hasAttachments: boolean;
  readonly waitingReason?: 'background_work';
  readonly restartHeldChanges?: readonly SettingsHeldChange[];
}

/** `turn`'s row, from its prompt `message` when the read holds it. */
export function queuedTurnDisplay(
  turn: ConversationTurn,
  message: ConversationMessage | undefined,
  holds: QueuedTurnHolds | undefined,
): QueuedTurnDisplay {
  const watcherFired = cloudWatcherFiredFromContext(message?.additionalContext);
  const agentSent = agentSentFromCoreSender(message?.sender);
  // Core holds this queued turn until background work ends, because its
  // settings would stop that work (agentic-core REG-3081 W12). Run now
  // promotes it onto the work's settings.
  const held = holds?.hold === true && turn.waitingReason === 'background_work';
  // The settings that make Core hold this turn if it were sent now, on a Core
  // that previews holds; undefined when Core would not hold it or does not say.
  const restartHeldChanges =
    holds?.holdPreview === true ? turn.backgroundWorkHold?.changes : undefined;
  return {
    text: conversationContentText(message?.content),
    promptSource:
      watcherFired === undefined && agentSent === undefined
        ? 'human'
        : 'automated',
    ...(watcherFired === undefined ? {} : { watcherFired }),
    ...(agentSent === undefined ? {} : { agentSent }),
    hasAttachments: hasVisibleContextItems(message?.additionalContext),
    ...(held ? { waitingReason: 'background_work' as const } : {}),
    ...(restartHeldChanges === undefined ? {} : { restartHeldChanges }),
  };
}
