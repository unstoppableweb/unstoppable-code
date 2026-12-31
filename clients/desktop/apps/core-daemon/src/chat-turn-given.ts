import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import {
  messageHostAttachments,
  namedHostFiles,
  type ChatHostAttachments,
} from './chat-host-attachments';
import type { ChatTurnLaunchAttemptGiven } from './chat-host-ports';

export function givenBy(
  message: Omit<ChatHostAttachments, 'fileReferences'> & {
    readonly blocks: readonly {
      readonly type: string;
      readonly text?: string;
      readonly references?: ChatHostAttachments['fileReferences'];
    }[];
  },
): ChatTurnLaunchAttemptGiven {
  const texts = message.blocks.flatMap(({ type, text }) =>
    type === 'text' && text !== undefined ? [text] : [],
  );
  const quotes = texts.flatMap(
    (text) => parseLiveShareQuoteMarker(text)?.commentIds ?? [],
  );
  return {
    digest: createHash('sha256')
      .update(
        stableStringify([
          texts,
          namedHostFiles(messageHostAttachments(message)) ?? null,
        ]),
      )
      .digest('hex'),
    ...(quotes.length > 0 && { quotes }),
  };
}
