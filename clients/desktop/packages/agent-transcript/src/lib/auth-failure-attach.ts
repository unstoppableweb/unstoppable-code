import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import type { PersistedChatBlock, PersistedChatMessage } from '../types';
import { isClaudeAuthenticationFailureMessage } from './provider-errors';

export interface AuthFailureAttachment {
  toolUseId?: string;
  failure: AuthDependencyFailure;
  failures?: readonly AuthDependencyFailure[];
}

function authFailureFields(event: AuthFailureAttachment): {
  authFailure: AuthDependencyFailure;
  authFailures: AuthDependencyFailure[];
} {
  const failures =
    event.failures !== undefined && event.failures.length > 0
      ? [...event.failures]
      : [event.failure];
  return { authFailure: event.failure, authFailures: failures };
}

export function attachAuthFailureToBlocks(
  blocks: PersistedChatBlock[],
  event: AuthFailureAttachment,
): PersistedChatBlock[] {
  if (event.toolUseId !== undefined) {
    const target = event.toolUseId;
    let changed = false;
    const next = blocks.map((block) => {
      if (block.type !== 'tool_result' || block.toolUseId !== target) {
        return block;
      }
      changed = true;
      return { ...block, ...authFailureFields(event) };
    });
    return changed ? next : blocks;
  }

  let lastTextIndex = -1;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].type === 'text') {
      lastTextIndex = i;
      break;
    }
  }
  if (lastTextIndex === -1) return blocks;

  return blocks.map((block, index) =>
    index === lastTextIndex && block.type === 'text'
      ? { ...block, ...authFailureFields(event) }
      : block,
  );
}

function findCurrentTurnStart(messages: PersistedChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return i;
  }
  return -1;
}

function isAuthoredFailureNoticeText(text: string): boolean {
  return (
    text.startsWith('Error: ') || isClaudeAuthenticationFailureMessage(text)
  );
}

function readLastTextBlockText(
  blocks: PersistedChatBlock[],
): string | undefined {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.type === 'text') return block.text;
  }
  return undefined;
}

function findProviderFailureAnchor(messages: PersistedChatMessage[]): number {
  const turnStart = findCurrentTurnStart(messages);
  for (let i = messages.length - 1; i > turnStart; i -= 1) {
    const message = messages[i];
    if (message.role !== 'system') continue;
    const text = readLastTextBlockText(message.blocks);
    if (text === undefined || !isAuthoredFailureNoticeText(text)) continue;
    return i;
  }
  return -1;
}

export function attachAuthFailureToMessages(
  messages: PersistedChatMessage[],
  event: AuthFailureAttachment,
): PersistedChatMessage[] {
  if (event.toolUseId !== undefined) {
    const target = event.toolUseId;
    let changed = false;
    const next = messages.map((message) => {
      const hasMatch = message.blocks.some(
        (block) => block.type === 'tool_result' && block.toolUseId === target,
      );
      if (!hasMatch) return message;
      changed = true;
      return {
        ...message,
        blocks: attachAuthFailureToBlocks(message.blocks, event),
      };
    });
    return changed ? next : messages;
  }

  const anchorIndex = findProviderFailureAnchor(messages);
  if (anchorIndex === -1) return messages;

  return messages.map((message, index) =>
    index === anchorIndex
      ? {
          ...message,
          blocks: attachAuthFailureToBlocks(message.blocks, event),
        }
      : message,
  );
}
