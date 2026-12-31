import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';

type Send = CanopyInstructionParams<'core.chat.message.send'>;

export function buildHookTerminalPrompt({
  scope,
  chatId,
  messageId,
  text,
  fileReferences,
}: Pick<Send, 'scope' | 'chatId' | 'messageId' | 'text'> & {
  fileReferences?: NonNullable<Send['hostAttachments']>['fileReferences'];
}): { params: Send; metadata: { idempotencyKey: string } } {
  const commandId = `main-prompt-terminal-${messageId}`;
  const metadata = { idempotencyKey: commandId };
  return {
    metadata,
    params: {
      scope,
      chatId,
      messageId,
      text,
      commandId,
      _meta: metadata,
      origin: { kind: 'terminalInitialPrompt' },
      initiationSource: 'hook',
      ...(fileReferences?.length && { hostAttachments: { fileReferences } }),
    },
  };
}
