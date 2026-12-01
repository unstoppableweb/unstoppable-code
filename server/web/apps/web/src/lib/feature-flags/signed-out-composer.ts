import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { isOrdinaryLocalDevelopmentWithoutLaunchDarkly } from './local-development';

const HOME_COMPOSER_FLAG = SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled;

/**
 * The signed-out composers are evaluated before a user exists, so rollout is
 * intentionally all-or-nothing per environment rather than per-user.
 */
const ANONYMOUS_HOME_COMPOSER_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-home-composer',
  anonymous: true,
};

/**
 * Gates the composers a signed-out visitor can type into: the /work hero, the
 * /chat entry screen, and the marketing chat link that leads to it. Since
 * CAN-4769 a signed-out send saves the prompt and signs in rather than minting
 * a guest, so this no longer depends on `canopy-web-browser-guests`, which now
 * governs only the mint and mobile guests.
 */
export async function isSignedOutComposerEnabledForAnonymous(): Promise<boolean> {
  // Open in an ordinary local `next dev` session with no LaunchDarkly setup,
  // the same review shortcut the browser-guests gate uses. Production, test,
  // and explicitly configured development runtimes use the flag defaults.
  if (isOrdinaryLocalDevelopmentWithoutLaunchDarkly()) {
    return true;
  }

  // The hermetic browser harness runs without a LaunchDarkly SDK key. The
  // paired marker and opt-in mirror the browser-guests seam: the harness owns
  // both variables, and a production build strips the seam (CAN-8179).
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER === '1'
  ) {
    return true;
  }
  return serverOnlyVariation(
    HOME_COMPOSER_FLAG.key,
    ANONYMOUS_HOME_COMPOSER_CONTEXT,
  );
}
