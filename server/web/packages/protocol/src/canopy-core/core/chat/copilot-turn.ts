import { z } from 'zod';

export const CORE_CHAT_COPILOT_TURN_REVISION = 8;

export const CORE_CHAT_COPILOT_SECRETS_REVISION = 17;

export const CORE_CHAT_COPILOT_TURN_REASONS = [
  'sign_in_in_app',
  'sign_in_pending',
  'sign_in_expired',
  'sign_in_unread',
  'signed_out',
  'agent_not_installed',
  'other_payer',
  'surface_not_served',
  'runner_not_ready',
] as const;
export type CoreChatCopilotTurnReason =
  (typeof CORE_CHAT_COPILOT_TURN_REASONS)[number];

export const CoreChatCopilotTurnSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('available') }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reasons: z
      .array(z.enum(CORE_CHAT_COPILOT_TURN_REASONS))
      .min(1)
      .max(CORE_CHAT_COPILOT_TURN_REASONS.length),
  }),
]);
export type CoreChatCopilotTurn = z.output<typeof CoreChatCopilotTurnSchema>;
