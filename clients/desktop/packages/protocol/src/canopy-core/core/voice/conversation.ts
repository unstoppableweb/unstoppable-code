import { z } from 'zod';
import { VoiceDeliveryCueSchema } from './speech';

/**
 * `core.voice.agent.*` and `core.voice.handoff.*` (CAN-8468): voice mode's
 * conversation. The person talks with a light voice agent tied to one chat;
 * the agent hands real work to that chat's own agent as a normal message.
 * Core owns the agent's prompt and speech rules, the chat context it sees,
 * whether a handoff asks first, the handed-off message and the progress it
 * reports. Only text crosses this wire: the microphone, playback and the
 * speech engine stay in the host. Both sides of each voice turn are saved
 * in the chat.
 */

/** Longest spoken turn or reply, in characters. */
export const VOICE_TURN_MAX_CHARS = 2_000;

const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u);

/** One voice mode session: a start of voice mode, until it ends. */
export const VoiceSessionIdSchema = OpaqueIdSchema;
/** One finished utterance: its voice turn's identity in the chat. */
export const VoiceUtteranceIdSchema = OpaqueIdSchema;
/** One handoff: the handed-off message's id in the chat. */
export const VoiceHandoffIdSchema = OpaqueIdSchema;

/** The chat voice mode runs in. */
export const VoiceChatTargetSchema = z.strictObject({
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(256),
});
export type VoiceChatTarget = z.output<typeof VoiceChatTargetSchema>;

/**
 * A handoff's progress. `proposed` waits for the person's yes or no (the
 * ask-first setting); `sent` reached the chat's agent; `working`, `waiting`
 * (on the person: an approval or a question) and `done` follow its turn.
 * `declined` and `failed` end it. Ending voice mode stops reporting; it
 * never cancels the work.
 */
export const VoiceAgentHandoffStatusSchema = z.enum([
  'proposed',
  'sent',
  'working',
  'waiting',
  'done',
  'failed',
  'declined',
]);
export type VoiceAgentHandoffStatus = z.output<
  typeof VoiceAgentHandoffStatusSchema
>;

export const VoiceAgentHandoffSchema = z.strictObject({
  handoffId: VoiceHandoffIdSchema,
  /** A short title, for spoken progress. */
  title: z.string().min(1).max(200),
  /** The request as the chat's agent receives it. */
  request: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
  status: VoiceAgentHandoffStatusSchema,
});
export type VoiceAgentHandoff = z.output<typeof VoiceAgentHandoffSchema>;

const SpokenTextSchema = z.string().max(VOICE_TURN_MAX_CHARS);

export const VoiceAgentReplyParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  sessionId: VoiceSessionIdSchema,
  utteranceId: VoiceUtteranceIdSchema,
  /** What the person said, as recognized. */
  text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
});
export type VoiceAgentReplyParams = z.output<
  typeof VoiceAgentReplyParamsSchema
>;

/**
 * The voice agent's turn: what to say (already fit for speech), and the
 * handoff it made or proposed, if any.
 */
export const VoiceAgentReplySchema = z.strictObject({
  say: SpokenTextSchema,
  handoff: VoiceAgentHandoffSchema.nullable(),
  /**
   * How `say` opens: a delivery cue for the cloud voice, which the host
   * passes with the first phrase. `say` itself never carries markup.
   */
  delivery: VoiceDeliveryCueSchema.optional(),
});
export type VoiceAgentReply = z.output<typeof VoiceAgentReplySchema>;

export const VoiceHandoffAnswerParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  sessionId: VoiceSessionIdSchema,
  handoffId: VoiceHandoffIdSchema,
  /** The person's yes (`send`) or no (`decline`) to a proposed handoff. */
  answer: z.enum(['send', 'decline']),
  /**
   * What the person said, as recognized, when they answered aloud: saved
   * in the chat as their voice turn, between the proposal and the voice
   * agent's answer (CAN-8621). Absent for an answer given without speaking.
   */
  spoken: z
    .strictObject({
      utteranceId: VoiceUtteranceIdSchema,
      text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
    })
    .optional(),
});
export type VoiceHandoffAnswerParams = z.output<
  typeof VoiceHandoffAnswerParamsSchema
>;

export const VoiceHandoffReportParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  sessionId: VoiceSessionIdSchema,
  handoffId: VoiceHandoffIdSchema,
});
export type VoiceHandoffReportParams = z.output<
  typeof VoiceHandoffReportParamsSchema
>;

/**
 * Follow a message the person already sent the chat as if the voice agent
 * had handed it off: Home's first spoken turn, which Home sends as typed
 * text to open the chat.
 */
export const VoiceHandoffFollowParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  sessionId: VoiceSessionIdSchema,
  /** What the person said, as Home sent it. */
  text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
  /**
   * When the person said it (epoch milliseconds): only a message sent at or
   * after this is followed, never an older one with the same words.
   */
  sentAfter: z.number().int().nonnegative(),
});
export type VoiceHandoffFollowParams = z.output<
  typeof VoiceHandoffFollowParamsSchema
>;

/**
 * The handoff core now follows (status `sent`, its id the message's), the
 * same handoff with its final status once this session finished following
 * it, or null when the chat doesn't show the message yet.
 */
export const VoiceHandoffFollowResultSchema = z.strictObject({
  handoff: VoiceAgentHandoffSchema.nullable(),
});
export type VoiceHandoffFollowResult = z.output<
  typeof VoiceHandoffFollowResultSchema
>;

/**
 * Where a sent handoff stands now, and the line to speak when that changed
 * since the last report (null when nothing new happened).
 */
export const VoiceHandoffReportSchema = z.strictObject({
  status: VoiceAgentHandoffStatusSchema,
  say: SpokenTextSchema.nullable(),
});
export type VoiceHandoffReport = z.output<typeof VoiceHandoffReportSchema>;
