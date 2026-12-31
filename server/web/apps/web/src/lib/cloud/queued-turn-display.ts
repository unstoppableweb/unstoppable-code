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

export interface QueuedTurnHolds {
  readonly hold?: boolean;
  readonly holdPreview?: boolean;
}

export interface QueuedTurnDisplay {
  readonly text: string;
  readonly promptSource: 'human' | 'automated';
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly agentSent?: AgentSentInfo;
  readonly hasAttachments: boolean;
  readonly waitingReason?: 'background_work';
  readonly restartHeldChanges?: readonly SettingsHeldChange[];
}

export function queuedTurnDisplay(
  turn: ConversationTurn,
  message: ConversationMessage | undefined,
  holds: QueuedTurnHolds | undefined,
): QueuedTurnDisplay {
  const watcherFired = cloudWatcherFiredFromContext(message?.additionalContext);
  const agentSent = agentSentFromCoreSender(message?.sender);
  const held = holds?.hold === true && turn.waitingReason === 'background_work';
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
