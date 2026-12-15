import 'server-only';
import {
  CLOUD_SPEECH_MODELS,
  CORE_VOICE_SPEECH_INSTRUCTIONS,
  isCloudSpeechModelPriced,
  VOICE_SPEECH_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { readSpeechGatewayConfig } from '@/lib/voice-speech/gateway';
import { synthesizeSpeech } from '@/lib/voice-speech/service';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse } from './operations';

/**
 * `core.voice.speech.synthesize`: one phrase in a paid cloud voice, billed to
 * AI Credits. A desktop key only (desktop main is the one caller), an active
 * non-guest account, while a catalog model can be priced, the gateway key and
 * a derivable speech URL are set, and `canopy-billing-enabled` is on for the
 * account. The dispatcher runs
 * `available` on every call; the desktop reads the manifest to decide whether
 * the paid voice is offered at all.
 */

export const SYNTHESIZE_METHOD = 'core.voice.speech.synthesize';

function available(session: WebCoreSession): boolean | Promise<boolean> {
  if (
    session.auth.kind !== 'desktop-key' ||
    session.user.isAnonymous ||
    session.user.status !== 'ACTIVE' ||
    // Until a price is known the gateway would be paid for speech that
    // cannot be billed, so the paid voice is not offered at all.
    !CLOUD_SPEECH_MODELS.some(isCloudSpeechModelPriced) ||
    readSpeechGatewayConfig() === null
  )
    return false;
  // Fails closed: a flag context that cannot be built answers off.
  return isCanopyBillingEnabledForBrowserUser(session.user);
}

export const WEB_CORE_VOICE_SPEECH_OPERATIONS = {
  [SYNTHESIZE_METHOD]: defineWebCoreOperation(
    SYNTHESIZE_METHOD,
    CORE_VOICE_SPEECH_INSTRUCTIONS[SYNTHESIZE_METHOD],
    async ({ session, params }) => {
      const outcome = await synthesizeSpeech(session.user, params);
      if (outcome.ok) return outcome.result;
      const { refusal } = outcome;
      switch (refusal.kind) {
        case 'rate_limited':
          throw refuse(
            'resource_exhausted',
            'Too many speech requests. Try again later.',
            {
              code: VOICE_SPEECH_ERROR_CODES.rateLimited,
              retry: {
                kind: 'same_request',
                delayMs: refusal.retryAfterSeconds * 1000,
              },
            },
          );
        case 'permission_denied':
          throw refuse('permission_denied', refusal.message);
        case 'gateway_failed':
          throw refuse('unavailable', 'The voice service is unavailable.', {
            code: VOICE_SPEECH_ERROR_CODES.gatewayFailed,
          });
        case 'internal':
          throw refuse('internal', 'The operation failed.');
      }
    },
    available,
  ),
};
