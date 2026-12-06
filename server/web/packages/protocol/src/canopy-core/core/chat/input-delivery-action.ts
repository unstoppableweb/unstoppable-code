import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatCommandReceiptSchema } from './commands-messaging';

const IdentifierSchema = z.string().min(1).max(512);

/** A keyed instruction is retried never, under its key, or after a refresh. */
const KeyedRetrySchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[2],
  CanopyRetryDirectiveSchema.options[3],
]);

/** The row actions a delivery row answers to, as the chat command names them. */
export const CORE_CHAT_INPUT_DELIVERY_ACTIONS = [
  'dismiss',
  'cancel',
  'queue',
  'edit',
  'save-draft',
  'save',
  'resend',
  'resend-original',
  'close-editor',
] as const;

export const CoreChatInputDeliveryActionParamsSchema = z.strictObject({
  scope: z.strictObject({
    workspaceId: IdentifierSchema,
    worktreeId: IdentifierSchema,
  }),
  commandId: IdentifierSchema,
  chatId: IdentifierSchema,
  rowId: IdentifierSchema,
  rowRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  action: z.enum(CORE_CHAT_INPUT_DELIVERY_ACTIONS),
  text: z
    .string()
    .max(512 * 1024)
    .optional(),
  /** A controller's edit session (CAN-8815), sent with its draft, Save and Close. */
  editToken: z.uuid().optional(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: IdentifierSchema,
  }),
});

/**
 * `core.chat.inputDelivery.action` (CAN-9077), served by the desktop
 * dispatcher only: Electron main's delivery coordinator owns the rows.
 */
export const CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.inputDelivery.action': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatInputDeliveryActionParamsSchema,
      result: CoreChatCommandReceiptSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            'core.chat.inputDeliveryActionUnavailable',
            'core.chat.revisionConflict',
          ])
          .optional(),
        retry: KeyedRetrySchema,
      }),
    }),
  });
