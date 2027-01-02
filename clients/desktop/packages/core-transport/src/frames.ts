import { z } from 'zod';
import { CanopyErrorPayloadSchema } from '@canopy/protocol/canopy-core';

const IdentifierSchema = z.string().min(1).max(512);
const Base64UrlSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(1_024);

export const CanopyDataRootHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const CanopyChannelIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const CanopyAuthChallengeFrameSchema = z.strictObject({
  type: z.literal('auth.challenge'),
  nonce: Base64UrlSchema,
  dataRootHash: CanopyDataRootHashSchema,
});

export const CanopyAuthResponseFrameSchema = z.strictObject({
  type: z.literal('auth.response'),
  proof: Base64UrlSchema,
  dataRootHash: CanopyDataRootHashSchema,
});

export const CanopyAuthOkFrameSchema = z.strictObject({
  type: z.literal('auth.ok'),
  connectionId: IdentifierSchema,
});

export const CanopyAuthFailedFrameSchema = z.strictObject({
  type: z.literal('auth.failed'),
  error: CanopyErrorPayloadSchema,
});

export const CanopyChannelCapsSchema = z.strictObject({
  maxChunkBytes: z.number().int().min(1).max(16_777_216),
  maxBufferedChunks: z.number().int().min(1).max(65_536),
});
export type CanopyChannelCaps = z.output<typeof CanopyChannelCapsSchema>;

export const CanopyChannelOpenFrameSchema = z.strictObject({
  type: z.literal('channel.open'),
  channelId: CanopyChannelIdSchema,
  kind: z.string().regex(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/),
  leaseId: IdentifierSchema,
  caps: CanopyChannelCapsSchema,
});

export const CanopyChannelOpenedFrameSchema = z.strictObject({
  type: z.literal('channel.opened'),
  channelId: CanopyChannelIdSchema,
  caps: CanopyChannelCapsSchema,
});

export const CanopyChannelCloseFrameSchema = z.strictObject({
  type: z.literal('channel.close'),
  channelId: CanopyChannelIdSchema,
  error: CanopyErrorPayloadSchema.nullable(),
});

export const CanopyChannelCreditFrameSchema = z.strictObject({
  type: z.literal('channel.credit'),
  channelId: CanopyChannelIdSchema,
  chunks: z.number().int().min(1).max(65_536),
});

export const CanopyConnectionCloseFrameSchema = z.strictObject({
  type: z.literal('connection.close'),
  error: CanopyErrorPayloadSchema.nullable(),
});

export const CanopyBindingFrameSchema = z.discriminatedUnion('type', [
  CanopyAuthChallengeFrameSchema,
  CanopyAuthResponseFrameSchema,
  CanopyAuthOkFrameSchema,
  CanopyAuthFailedFrameSchema,
  CanopyChannelOpenFrameSchema,
  CanopyChannelOpenedFrameSchema,
  CanopyChannelCloseFrameSchema,
  CanopyChannelCreditFrameSchema,
  CanopyConnectionCloseFrameSchema,
]);
export type CanopyBindingFrame = z.output<typeof CanopyBindingFrameSchema>;
