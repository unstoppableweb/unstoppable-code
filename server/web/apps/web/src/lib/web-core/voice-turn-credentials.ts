import 'server-only';
import {
  CORE_VOICE_TURN_INSTRUCTIONS,
  VOICE_TURN_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { isPhoneVoiceCallsEnabledFor } from '@/lib/feature-flags/phone-voice-calls';
import { readVoiceTurnConfig } from '@/lib/voice-turn/config';
import { mintVoiceTurnCredentials } from '@/lib/voice-turn/credentials';
import { voiceTurnIssueLimiter } from '@/lib/voice-turn/rate-limit';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse } from './operations';

/**
 * `core.voice.turnCredentials.issue` (CAN-8471, CAN-8781): short-lived TURN
 * credentials for a phone voice call, minted for the signed-in desktop. The
 * TURN secret never leaves this server. A desktop key only (desktop main is
 * the only caller), an active non-guest account, while the TURN host and
 * secret are configured and `canopy-shared-phone-voice-calls` is on for the
 * account. The dispatcher runs `available` on every call.
 */

export const ISSUE_METHOD = 'core.voice.turnCredentials.issue';

function available(session: WebCoreSession): boolean | Promise<boolean> {
  if (
    session.auth.kind !== 'desktop-key' ||
    session.user.isAnonymous ||
    session.user.status !== 'ACTIVE' ||
    readVoiceTurnConfig() === null
  )
    return false;
  return isPhoneVoiceCallsEnabledFor(session.user);
}

export const WEB_CORE_VOICE_TURN_OPERATIONS = {
  [ISSUE_METHOD]: defineWebCoreOperation(
    ISSUE_METHOD,
    CORE_VOICE_TURN_INSTRUCTIONS[ISSUE_METHOD],
    ({ session }) => {
      const config = readVoiceTurnConfig();
      if (config === null)
        throw refuse(
          'capability_unavailable',
          'Phone call relays are unavailable.',
        );
      const now = Date.now();
      const limit = voiceTurnIssueLimiter.consume(
        `user:${session.user.id}`,
        now,
      );
      if (!limit.ok)
        throw refuse(
          'resource_exhausted',
          'Too many phone call relay requests. Try again later.',
          {
            code: VOICE_TURN_ERROR_CODES.rateLimited,
            retry: {
              kind: 'same_request',
              delayMs: limit.retryAfterSeconds * 1000,
            },
          },
        );
      return Promise.resolve(
        mintVoiceTurnCredentials({
          ...config,
          // Stable and not personal; the TURN server logs it.
          userId: session.user.externalId,
          now,
        }),
      );
    },
    available,
  ),
};
