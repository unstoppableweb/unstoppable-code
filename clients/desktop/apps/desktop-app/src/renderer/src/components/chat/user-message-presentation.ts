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

/** What a user bubble shows and copies in place of its raw text blocks. */
export interface UserMessagePresentation {
  /**
   * A delegate's steering request arrives as a hidden instruction block; the
   * bubble shows the request and its sender instead.
   */
  readonly steeringRequest:
    | (SteeringRequestPresentation & { readonly textBlockIndex: number })
    | null;
  /** A subagent reference leading a person's message, shown as a tile. */
  readonly attachedSubagentReference: {
    readonly firstTextBlockIndex: number;
    readonly body: string;
    readonly title: string;
  } | null;
  /**
   * A live share message the person attached (CAN-10119): the quote marker
   * leading the text, shown as the "Quoted <name>'s message" chip; and the
   * room messages an `@agent` send attached (CAN-10563), shown as "N room
   * messages attached".
   */
  readonly attachedLiveShareQuote: {
    readonly firstTextBlockIndex: number;
    /** The message Attach to prompt quoted, if any. */
    readonly quotedCommentId: string | null;
    readonly roomCount: number;
    readonly body: string;
  } | null;
  /** The message's own text as the bubble shows it, `@file` references included. */
  readonly copyText: string;
}

/** A rendered message, or a transcript list's persisted one. */
interface PresentedMessage {
  readonly agentSent?: AgentSentInfo;
  readonly blocks: readonly (DisplayBlock | PersistedChatBlock)[];
}

/**
 * The one place a user message's presented text comes from: the bubble's
 * body and Copy, and the text an agent-sent run reads aloud.
 */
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
  // An outside agent controls its message text, so text-derived presentation
  // never applies to it: only a managed delegate's request keeps one.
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
        // A pathless stand-in (a daemon archive keeps paths home) copies
        // nothing rather than a bare `@`.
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

/** A user message's own text as its bubble shows and copies it. */
export function userMessageCopyText(message: PresentedMessage): string {
  return userMessagePresentation(message).copyText;
}

// The Read aloud keys of agent-sent footers live with the shared frame that
// draws them (CAN-9126).
export {
  agentSentReadKey,
  agentSentReadKeyMessageId,
} from '@canopy/ui-app/voice';
