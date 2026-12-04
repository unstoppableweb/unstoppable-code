import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * `core.voice.turnCredentials.issue` (CAN-8471, CAN-8781): short-lived TURN
 * credentials for one phone voice call, issued by the web core to a
 * signed-in desktop. The TURN server's shared secret stays on the web
 * server; a desktop never holds it. Credentials follow the TURN REST
 * convention coturn's `use-auth-secret` verifies: the username is
 * `<expiry seconds>:<user id>` and the credential is the base64 HMAC-SHA1 of
 * the username under the secret, so they lapse on their own.
 */

/** Signed-in personal accounts only; guests and service accounts never hold it. */
export const VOICE_TURN_GRANT = 'core.voice.turnCredentials';

/** Too many credentials minted for this account recently; `retry` says when. */
export const VOICE_TURN_ERROR_CODES = {
  rateLimited: 'core.voice.turnCredentials.rateLimited',
} as const;

/** The most ICE servers one issue returns. */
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
  /** Absent for a STUN-only server. */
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
  /** Epoch ms after which the TURN server refuses the credentials. */
  expiresAt: z.number().int().positive(),
});
export type VoiceTurnCredentials = z.output<typeof VoiceTurnCredentialsSchema>;

// Web-core only. Do not compose into desktop or daemon definitions: the
// desktop calls it on the web core and serves it nowhere itself.
export const CORE_VOICE_TURN_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.voice.turnCredentials.issue': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      // Each issue mints fresh credentials and changes nothing but the
      // account's rate count, so a retry is safe.
      idempotency: 'inherent',
      requiredGrants: [VOICE_TURN_GRANT],
      error: inherentOperationErrorSchema([VOICE_TURN_ERROR_CODES.rateLimited]),
      params: VoiceTurnCredentialsIssueParamsSchema,
      result: VoiceTurnCredentialsSchema,
    }),
  },
);
