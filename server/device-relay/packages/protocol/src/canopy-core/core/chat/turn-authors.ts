import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

/*
 * Who sent each user turn of a shared cloud chat (CAN-6924). A member's turn
 * usually arrives with its author on `core.chat.transcript.page` and
 * `core.chat.events`; this reads the ones whose attribution trailed the
 * event. Served by the web core only and not composed into the core
 * registry, so the desktop core answers `capability_unavailable`: a desktop
 * chat has no other members.
 */

/** The most request ids one read names. */
export const CORE_CHAT_TURN_AUTHORS_MAX_IDS = 50;

// `isUuid`'s pattern, any case: owner turns keep the casing Core received.
const ClientRequestIdSchema = z
  .string()
  .regex(
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/,
  );

export const CoreChatTurnAuthorsGetParamsSchema = z.strictObject({
  chatId: z.string().min(1).max(512),
  clientRequestIds: z
    .array(ClientRequestIdSchema)
    .min(1)
    .max(CORE_CHAT_TURN_AUTHORS_MAX_IDS),
});

// The transcript's turn author (`core.chat.transcript.page`), unbounded as there.
export const CoreChatTurnAuthorSchema = z.strictObject({
  /** The member's external user id. */
  userId: z.string().min(1),
  name: z.string(),
  image: z.string().nullable(),
});
export type CoreChatTurnAuthor = z.output<typeof CoreChatTurnAuthorSchema>;

export const CoreChatTurnAuthorsGetResultSchema = z.strictObject({
  /** By request id as sent; an id with no recorded author is absent. */
  authors: z.record(ClientRequestIdSchema, CoreChatTurnAuthorSchema),
});

export const CoreChatTurnAuthorsGetErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });

/** Served by the web core only, so kept out of the composed registries. */
export const CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.turn.authors.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatTurnAuthorsGetParamsSchema,
      result: CoreChatTurnAuthorsGetResultSchema,
      error: CoreChatTurnAuthorsGetErrorSchema,
    }),
  });
