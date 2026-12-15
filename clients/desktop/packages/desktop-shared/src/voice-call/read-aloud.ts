import { z } from 'zod';
import { VoiceChatTargetSchema } from '@canopy/protocol/canopy-core';

/**
 * Read aloud between a desktop window and main (CAN-8467). The window sends
 * a reply's spoken sentences; main makes sure the voices are downloaded,
 * starts the speech engine and hands the window a port the engine's audio
 * arrives on. The window plays it and says when it finished. Main sees only
 * text and control messages; the audio goes from the engine to the window.
 *
 * One session plays at a time across every window: a new start stops the
 * one before it, which hears `stopped`. A session that reads to the end
 * hears `finished`.
 *
 * With the paid cloud voice, `start` may name the reply's chat, whose work
 * owner pays (none pays personal), and a session that switches to the free
 * voice hears one `notice`.
 */

/** The most sentences one session reads. */
export const READ_ALOUD_MAX_SENTENCES = 400;
/** The longest sentence the engine takes at once, in characters. */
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
    /** The reply's chat, whose work owner pays for a paid voice. */
    chat: VoiceChatTargetSchema.optional(),
  }),
  z.strictObject({ op: z.literal('stop'), sessionId: SessionIdSchema }),
  /** The window played the session's last sentence. */
  z.strictObject({ op: z.literal('played'), sessionId: SessionIdSchema }),
]);
export type ReadAloudRequest = z.output<typeof ReadAloudRequestSchema>;

/**
 * Why a session could not play. `disabled`: voice features are off.
 * `download_failed`: the voices could not be downloaded or verified; the
 * event's `message` says why. `engine_failed`: the speech engine did not
 * start or stopped.
 */
export type ReadAloudFailure = 'disabled' | 'download_failed' | 'engine_failed';

/**
 * A session's state. `preparing`: the voices are downloading (`progress`
 * in bytes) or being checked. `loading`: the engine is starting.
 * `playing`: audio is on its way; a sentence the engine can't say is
 * skipped. `finished`: the window played the last sentence. `stopped`: the
 * session ended early, by a stop, because another started, or because its
 * window went away. `failed`: it could not play, or the engine stopped.
 */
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

/**
 * Why a session switched from the paid cloud voice to the free voice.
 * `unfunded`: no AI Credits. `policy_blocked`: the organization's model
 * policy doesn't allow the voice. `unavailable`: anything else.
 */
export type ReadAloudFallbackReason =
  | 'unfunded'
  | 'policy_blocked'
  | 'unavailable';

/** Main → window on `voice:read-aloud-event`. */
export type ReadAloudEvent =
  | ({ readonly type: 'state'; readonly sessionId: string } & ReadAloudState)
  /** Carries the audio port as the message's only transferred port. */
  | { readonly type: 'port'; readonly sessionId: string }
  /** At most once per session: it switched to the free voice. */
  | {
      readonly type: 'notice';
      readonly sessionId: string;
      readonly notice: 'cloud_voice_fallback';
      readonly reason: ReadAloudFallbackReason;
    };

/** The window message the preload forwards a session's audio port with. */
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
