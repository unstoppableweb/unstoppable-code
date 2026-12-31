import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const VOICE_TURN_GRANT = 'core.voice.turnCredentials';

export const VOICE_TURN_ERROR_CODES = {
  rateLimited: 'core.voice.turnCredentials.rateLimited',
} as const;

export const VOICE_TURN_MAX_ICE_SERVERS = 4;

export const VoiceTurnIceServerSchema = z.strictObject({
  urls: z
    .array(
      z
        .string()
        .max(256)
        .regex(/^(stun|turn|turns):/u),
    )
    .min(1)
    .max(4),
  username: z.string().min(1).max(256).optional(),
  credential: z.string().min(1).max(256).optional(),
});
export type VoiceTurnIceServer = z.output<typeof VoiceTurnIceServerSchema>;

export const VoiceTurnCredentialsIssueParamsSchema = z.strictObject({});

export const VoiceTurnCredentialsSchema = z.strictObject({
  iceServers: z
    .array(VoiceTurnIceServerSchema)
    .min(1)
    .max(VOICE_TURN_MAX_ICE_SERVERS),
  expiresAt: z.number().int().positive(),
});
export type VoiceTurnCredentials = z.output<typeof VoiceTurnCredentialsSchema>;

export const CORE_VOICE_TURN_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.voice.turnCredentials.issue': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [VOICE_TURN_GRANT],
      error: inherentOperationErrorSchema([VOICE_TURN_ERROR_CODES.rateLimited]),
      params: VoiceTurnCredentialsIssueParamsSchema,
      result: VoiceTurnCredentialsSchema,
    }),
  },
);
