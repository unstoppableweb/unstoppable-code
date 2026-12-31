import { CoreChatCommandReceiptSchema } from '@canopy/protocol/canopy-core';
import type { ChatCommandRoute } from './core-chat-command-adapter';

/**
 * `chat.input_delivery_action` as `core.chat.inputDelivery.action`
 * (CAN-9077). Its own module so the chat command table can name it without
 * loading the handler, which reads the table's capture.
 */
export const INPUT_DELIVERY_ACTION_ROUTE: ChatCommandRoute = {
  instruction: 'core.chat.inputDelivery.action',
  toParams: (command, request) => {
    if (command.type !== 'chat.input_delivery_action')
      throw new Error('Expected chat.input_delivery_action chat command.');
    return {
      scope: { workspaceId: request.projectId, worktreeId: request.worktreeId },
      commandId: request.commandId,
      chatId: command.chatId,
      rowId: command.rowId,
      rowRevision: command.rowRevision,
      action: command.action,
      ...(command.text === undefined ? {} : { text: command.text }),
      ...(command.editToken === undefined
        ? {}
        : { editToken: command.editToken }),
      _meta: { idempotencyKey: request.commandId },
    };
  },
  toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
};
