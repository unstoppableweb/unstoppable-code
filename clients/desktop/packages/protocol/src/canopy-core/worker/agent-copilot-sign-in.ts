import { z } from 'zod';

const generation = z.string().min(1).max(128);

export const WORKER_AGENT_COPILOT_SIGN_IN_REFUSALS = [
  'moving',
  'moved',
  'expired',
  'signed_out',
  'unread',
] as const;
export type WorkerAgentCopilotSignInRefusal =
  (typeof WORKER_AGENT_COPILOT_SIGN_IN_REFUSALS)[number];

export const WorkerAgentCopilotSignInRequestSchema = z.strictObject({
  kind: z.literal('owner.copilot.signIn'),
  call: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('check') }),
    z.strictObject({ op: z.literal('lend') }),
    z.strictObject({ op: z.literal('hold'), generation }),
  ]),
});
export type WorkerAgentCopilotSignInRequest = z.output<
  typeof WorkerAgentCopilotSignInRequestSchema
>;

export const WorkerAgentCopilotSignInAnswerSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({ state: z.literal('ready') }),
    z.strictObject({
      state: z.literal('lent'),
      accessToken: z
        .string()
        .max(16_384)
        .regex(/^[\x21-\x7e]+$/),
      expiresAtMs: z.int().positive(),
      account: z.strictObject({
        host: z.string().min(1).max(512),
        id: z.string().regex(/^[0-9]{1,128}$/),
        login: z.string().min(1).max(512),
      }),
      generation,
    }),
    z.strictObject({ state: z.literal('ended') }),
    z.strictObject({
      state: z.literal('unavailable'),
      reason: z.enum(WORKER_AGENT_COPILOT_SIGN_IN_REFUSALS),
    }),
  ],
);
export type WorkerAgentCopilotSignInAnswer = z.output<
  typeof WorkerAgentCopilotSignInAnswerSchema
>;
