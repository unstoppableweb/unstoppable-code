import { z } from 'zod';
import { VoiceChatTargetSchema } from '@canopy/protocol/canopy-core';

export const READ_ALOUD_MAX_SENTENCES = 400;
export const READ_ALOUD_MAX_SENTENCE_LENGTH = 1_000;

const SessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

export const ReadAloudRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('start'),
    sessionId: SessionIdSchema,
    sentences: z
      .array(z.string().min(1).max(READ_ALOUD_MAX_SENTENCE_LENGTH))
      .min(1)
      .max(READ_ALOUD_MAX_SENTENCES),
    chat: VoiceChatTargetSchema.optional(),
  }),
  z.strictObject({ op: z.literal('stop'), sessionId: SessionIdSchema }),
  z.strictObject({ op: z.literal('played'), sessionId: SessionIdSchema }),
]);
export type ReadAloudRequest = z.output<typeof ReadAloudRequestSchema>;

export type ReadAloudFailure = 'disabled' | 'download_failed' | 'engine_failed';

export type ReadAloudState =
  | {
      readonly state: 'preparing';
      readonly progress: {
        readonly receivedBytes: number;
        readonly totalBytes: number;
      } | null;
    }
  | { readonly state: 'loading' }
  | { readonly state: 'playing' }
  | { readonly state: 'finished' }
  | { readonly state: 'stopped' }
  | {
      readonly state: 'failed';
      readonly reason: ReadAloudFailure;
      readonly message?: string;
    };

export type ReadAloudFallbackReason =
  | 'unfunded'
  | 'policy_blocked'
  | 'payer_unknown'
  | 'unavailable';

export type ReadAloudEvent =
  | ({ readonly type: 'state'; readonly sessionId: string } & ReadAloudState)
  | { readonly type: 'port'; readonly sessionId: string }
  | {
      readonly type: 'notice';
      readonly sessionId: string;
      readonly notice: 'cloud_voice_fallback';
      readonly reason: ReadAloudFallbackReason;
    };

export const READ_ALOUD_PORT_MESSAGE = 'canopy-read-aloud-port';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isProgress(value: unknown): boolean {
  return (
    value === null ||
    (isRecord(value) &&
      typeof value.receivedBytes === 'number' &&
      typeof value.totalBytes === 'number')
  );
}

export function isReadAloudEvent(value: unknown): value is ReadAloudEvent {
  if (!isRecord(value) || typeof value.sessionId !== 'string') return false;
  if (value.type === 'port') return true;
  if (value.type === 'notice')
    return (
      value.notice === 'cloud_voice_fallback' &&
      (value.reason === 'unfunded' ||
        value.reason === 'policy_blocked' ||
        value.reason === 'payer_unknown' ||
        value.reason === 'unavailable')
    );
  if (value.type !== 'state') return false;
  switch (value.state) {
    case 'preparing':
      return isProgress(value.progress);
    case 'loading':
    case 'playing':
    case 'finished':
    case 'stopped':
      return true;
    case 'failed':
      return (
        (value.reason === 'disabled' ||
          value.reason === 'download_failed' ||
          value.reason === 'engine_failed') &&
        (value.message === undefined || typeof value.message === 'string')
      );
    default:
      return false;
  }
}
