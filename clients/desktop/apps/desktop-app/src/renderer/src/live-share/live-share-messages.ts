import { isPersistedChatMessage } from '@canopy/agent-transcript/lib/transcript-search';
import { sanitizePairedMessage } from '@/stores/chat/paired-computer/translate';
import type { ChatMessage } from '@/stores/chat/types';

/** The device id paired sanitizing qualifies question ids with. */
const LIVE_SHARE_SANITIZE_SCOPE = 'live-share';

/**
 * Rows from the owner's computer, which is another account's: each block is
 * rebuilt from Remote Control's per-type allowlist (unknown kinds, keys and
 * external refs dropped), and an image keeps its place but never a path or
 * inline bytes, so nothing is read on this computer.
 */
export function toViewerMessages(values: readonly unknown[]): ChatMessage[] {
  return values.filter(isPersistedChatMessage).map((row) => {
    const message = sanitizePairedMessage(LIVE_SHARE_SANITIZE_SCOPE, row);
    return {
      ...message,
      blocks: message.blocks.map((block) =>
        block.type === 'image'
          ? { type: 'image', path: '', alt: block.alt }
          : block,
      ),
    };
  });
}

/** A live change to the selected chat, kept while its page loads. */
export type LiveChange =
  | { readonly type: 'upsert'; readonly message: ChatMessage }
  | { readonly type: 'remove'; readonly messageId: string }
  | {
      readonly type: 'replace';
      readonly removedMessageIds: readonly string[];
      readonly messages: readonly ChatMessage[];
    };

export function applyLive(
  messages: ChatMessage[],
  changes: readonly LiveChange[],
): ChatMessage[] {
  return changes.reduce(applyChange, messages);
}

/** One live change applied to the messages shown. */
export function applyChange(
  messages: ChatMessage[],
  change: LiveChange,
): ChatMessage[] {
  switch (change.type) {
    case 'upsert':
      return upsert(messages, change.message);
    case 'remove':
      return messages.filter((message) => message.id !== change.messageId);
    case 'replace': {
      const removed = new Set(change.removedMessageIds);
      return change.messages.reduce(
        upsert,
        messages.filter((message) => !removed.has(message.id)),
      );
    }
  }
}

/** Replaces the message with the same id, or adds it at the end. */
export function upsert(
  messages: ChatMessage[],
  next: ChatMessage,
): ChatMessage[] {
  const index = messages.findIndex((message) => message.id === next.id);
  if (index === -1) return [...messages, next];
  const copy = [...messages];
  copy[index] = next;
  return copy;
}
