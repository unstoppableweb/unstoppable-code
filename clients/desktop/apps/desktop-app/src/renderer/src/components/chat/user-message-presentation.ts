import {
  steeringRequestPresentation,
  type SteeringRequestPresentation,
} from '@canopy/ui-shared';
import {
  SUBAGENT_REFERENCE_PREFIX,
  splitSubagentReference,
} from '@canopy/ui-shared/components';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import type { PersistedChatBlock } from '@canopy/desktop-shared/types';
import type { DisplayBlock } from './types';

export interface UserMessagePresentation {
  readonly steeringRequest:
    | (SteeringRequestPresentation & { readonly textBlockIndex: number })
    | null;
  readonly attachedSubagentReference: {
    readonly firstTextBlockIndex: number;
    readonly body: string;
    readonly title: string;
  } | null;
  readonly attachedLiveShareQuote: {
    readonly firstTextBlockIndex: number;
    readonly quotedCommentId: string | null;
    readonly roomCount: number;
    readonly body: string;
  } | null;
  readonly copyText: string;
}

interface PresentedMessage {
  readonly agentSent?: AgentSentInfo;
  readonly blocks: readonly (DisplayBlock | PersistedChatBlock)[];
}

export function userMessagePresentation({
  agentSent,
  blocks,
}: PresentedMessage): UserMessagePresentation {
  const firstTextBlockIndex = blocks.findIndex(
    (block) => block.type === 'text',
  );
  const firstTextBlock = blocks[firstTextBlockIndex];
  const firstText =
    firstTextBlock?.type === 'text' ? firstTextBlock.text : undefined;
  const request =
    firstText === undefined || (agentSent && !('kind' in agentSent))
      ? undefined
      : steeringRequestPresentation(firstText, agentSent);
  const steeringRequest = request
    ? { ...request, textBlockIndex: firstTextBlockIndex }
    : null;
  const split =
    agentSent ||
    firstText === undefined ||
    !firstText.startsWith(`${SUBAGENT_REFERENCE_PREFIX} `)
      ? null
      : splitSubagentReference(firstText);
  const attachedSubagentReference = split?.reference
    ? { firstTextBlockIndex, body: split.body, title: split.reference.title }
    : null;
  const quote =
    agentSent || firstText === undefined || attachedSubagentReference
      ? null
      : parseLiveShareQuoteMarker(firstText);
  const attachedLiveShareQuote = quote
    ? {
        firstTextBlockIndex,
        quotedCommentId: quote.quotedCommentId,
        roomCount: quote.roomCommentIds.length,
        body: quote.rest,
      }
    : null;
  const copyText = blocks
    .flatMap((block, blockIndex) => {
      if (block.type === 'text') {
        return [
          steeringRequest?.textBlockIndex === blockIndex
            ? steeringRequest.text
            : attachedSubagentReference?.firstTextBlockIndex === blockIndex
              ? attachedSubagentReference.body
              : attachedLiveShareQuote?.firstTextBlockIndex === blockIndex
                ? attachedLiveShareQuote.body
                : block.text,
        ];
      }
      if (block.type === 'file_references') {
        return block.references.flatMap((reference) =>
          reference.displayPath.trim() ? [`@${reference.displayPath}`] : [],
        );
      }
      return [];
    })
    .join('\n');
  return {
    steeringRequest,
    attachedSubagentReference,
    attachedLiveShareQuote,
    copyText,
  };
}

export function userMessageCopyText(message: PresentedMessage): string {
  return userMessagePresentation(message).copyText;
}

export {
  agentSentReadKey,
  agentSentReadKeyMessageId,
} from '@canopy/ui-app/voice';
