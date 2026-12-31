import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { DisplayBlock, DisplayMessage } from '../../message-display';
import type { PersistedChatMessage } from '../../types';

export interface SubagentChatTaskItem {
  readonly kind: 'task';
  readonly key: string;
  readonly sender: string;
  readonly text: string;
  readonly shownTexts?: readonly string[];
}

interface SubagentChatDividerItem {
  readonly kind: 'divider';
  readonly key: string;
  readonly runGeneration: number;
}

interface SubagentChatFollowUpItem {
  readonly kind: 'follow_up';
  readonly key: string;
  readonly sender: string;
  readonly text: string;
}

interface SubagentChatUserItem {
  readonly kind: 'user';
  readonly key: string;
  readonly text: string;
  readonly steering: boolean;
  readonly agentSent?: AgentSentInfo;
}

interface SubagentChatBlocksItem {
  readonly kind: 'blocks';
  readonly key: string;
  readonly displayMessage: DisplayMessage;
  readonly blocks: readonly DisplayBlock[];
}

interface SubagentChatTruncatedItem {
  readonly kind: 'truncated';
  readonly key: string;
  readonly omittedSubBlocks: number;
}

interface SubagentChatPartItem {
  readonly kind: 'part';
  readonly key: string;
  readonly part: RemoteControlChatPart;
}

export type SubagentChatTranscriptItem =
  | SubagentChatTaskItem
  | SubagentChatDividerItem
  | SubagentChatFollowUpItem
  | SubagentChatUserItem
  | SubagentChatBlocksItem;

export type RemoteControlSubagentChatTranscriptItem =
  | SubagentChatTaskItem
  | SubagentChatDividerItem
  | SubagentChatFollowUpItem
  | SubagentChatUserItem
  | SubagentChatTruncatedItem
  | SubagentChatPartItem;

export type AnySubagentChatTranscriptItem =
  | SubagentChatTranscriptItem
  | RemoteControlSubagentChatTranscriptItem;

export interface SubagentChatTranscript {
  readonly items: readonly SubagentChatTranscriptItem[];
  readonly missingBeginning: boolean;
}

export interface RemoteControlSubagentChatTranscript {
  readonly items: readonly RemoteControlSubagentChatTranscriptItem[];
}

export interface SubagentTranscriptRunSource {
  readonly runGeneration: number;
  readonly agentBlockId?: string;
  readonly prompt?: string;
  readonly pagedMessages?: readonly PersistedChatMessage[];
  readonly replacesRootRows?: boolean;
}

export interface RemoteControlSubagentRunObservation {
  readonly runGeneration: number;
  readonly prompt?: string;
  readonly finalText?: string;
  readonly subBlocks: readonly RemoteControlChatPart[];
  readonly subBlocksTruncated: boolean;
  readonly omittedSubBlocks: number;
}
