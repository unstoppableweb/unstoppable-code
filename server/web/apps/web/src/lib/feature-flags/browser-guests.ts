import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { isOrdinaryLocalDevelopmentWithoutLaunchDarkly } from './local-development';

const BROWSER_GUESTS_FLAG = SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled;

/**
 * Browser guests are, by definition, evaluated before any user exists — there
 * is nothing to key a per-user context on, so this mirrors the constant
 * anonymous context `isEmailPasswordAuthEnabledForAnonymous` uses. Targeting is
 * therefore all-or-nothing per environment, which is what a mint kill switch
 * wants.
 */
const ANONYMOUS_BROWSER_GUESTS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-browser-guests',
  anonymous: true,
};

export async function isBrowserGuestsEnabledForAnonymous(): Promise<boolean> {
  // The /work hero composer is intentionally available in an
  // ordinary local `next dev` session with no LaunchDarkly setup. This opens
  // the COMPLETE guest path rather than only rendering a composer whose mint
  // endpoint would still reject it. Production, test, and explicitly
  // configured development runtimes continue through the flag/default
  // contract below.
  if (isOrdinaryLocalDevelopmentWithoutLaunchDarkly()) {
    return true;
  }

  // The Portal browser harness is hermetic and deliberately runs without a
  // LaunchDarkly SDK key, so the dark-launched guest gate would never render
  // for a capture spec. This paired marker + opt-in mirrors the identical seam
  // in `cloud.ts`: the harness owns both variables, and neither production
  // fallback is weakened. A production build strips it (CAN-8179).
  //
  // Scope, stated precisely: this predicate also guards `mintBrowserGuest` and
  // the protected-layout entry, so the pair enables the whole browser-guest
  // path inside the harness, not just the gate's rendering. What is unchanged
  // is the mint's OWN requirements — it still needs a user gesture and a
  // challenge — which is what keeps the seam from being a way in.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_BROWSER_GUESTS === '1'
  ) {
    return true;
  }
  return serverOnlyVariation(
    BROWSER_GUESTS_FLAG.key,
    ANONYMOUS_BROWSER_GUESTS_CONTEXT,
  );
}
